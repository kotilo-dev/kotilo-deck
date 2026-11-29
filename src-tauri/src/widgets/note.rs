//! Note widget: one plain-text note per widget instance, in `deck.db` (`notes` table).
//!
//! Like pomodoro, this opens its own connection on the shared database file (WAL +
//! busy_timeout make that safe); todo's connection is private to its scheduler, so sharing
//! it would couple two unrelated widgets for no gain. Every `note_set` emits
//! `note://changed` so the host window and LAN tablets stay in sync.
//! Note text is user content: never log it.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::migrations;
use crate::workspace::{valid_id, WorkspaceStore};

pub const EVENT_CHANGED: &str = "note://changed";
pub const MAX_TEXT: usize = 20_000;
const MAX_KEY: usize = 128;
/// A note whose instance left its workspace is kept this long (Undo of a widget removal).
pub const ORPHAN_GRACE_MS: i64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub workspace: String,
    pub instance: String,
    pub text: String,
    pub updated_at: i64,
}

fn sql(e: rusqlite::Error) -> String {
    format!("database error: {e}")
}

pub(crate) fn check_key(name: &str, v: &str) -> Result<(), String> {
    if v.is_empty() || v.chars().count() > MAX_KEY {
        return Err(format!("{name} must be 1 to {MAX_KEY} characters"));
    }
    Ok(())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Per workspace id: `Some(instances)` when its file was read, `None` when the file exists
/// but could not be read (kept: never delete on a parse failure). Absent key = no file.
pub type WorkspaceInstances = HashMap<String, Option<HashSet<String>>>;

/// `(workspace, instance)` of the notes to delete: workspace file gone, or the instance is
/// absent from its workspace and untouched for [`ORPHAN_GRACE_MS`].
pub fn prune_selection(
    notes: &[(String, String, i64)],
    workspaces: &WorkspaceInstances,
    now: i64,
) -> Vec<(String, String)> {
    notes
        .iter()
        .filter(|(ws, inst, updated)| match workspaces.get(ws) {
            None => true,
            Some(None) => false,
            Some(Some(instances)) => {
                !instances.contains(inst) && now.saturating_sub(*updated) > ORPHAN_GRACE_MS
            }
        })
        .map(|(ws, inst, _)| (ws.clone(), inst.clone()))
        .collect()
}

/// Every workspace and its widget instances, for startup pruning of per-instance data.
/// `stored` are the workspace ids that have rows: those whose file exists but did not parse
/// are kept untouched (`None`). `None` overall when workspaces cannot be listed.
pub fn workspace_instances(
    store: &WorkspaceStore,
    stored: impl IntoIterator<Item = String>,
) -> Option<WorkspaceInstances> {
    let mut map: WorkspaceInstances = store
        .list()
        .ok()?
        .into_iter()
        .map(|ws| {
            let instances = ws
                .widgets
                .iter()
                .filter_map(|w| w.get("instance")?.as_str().map(str::to_string))
                .collect();
            (ws.id, Some(instances))
        })
        .collect();
    for ws in stored {
        if !map.contains_key(&ws) && valid_id(&ws) && store.file_exists(&ws) {
            map.insert(ws, None);
        }
    }
    Some(map)
}

pub struct NotesDb {
    conn: Connection,
}

impl NotesDb {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("cannot create data dir: {e}"))?;
        }
        let conn = Connection::open(path).map_err(sql)?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(sql)?;
        conn.busy_timeout(Duration::from_secs(2)).map_err(sql)?;
        Self::init(conn)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self, String> {
        Self::init(Connection::open_in_memory().map_err(sql)?)
    }

    fn init(mut conn: Connection) -> Result<Self, String> {
        migrations::migrate_db(&mut conn)?;
        Ok(Self { conn })
    }

    pub fn get(&self, workspace: &str, instance: &str) -> Result<Option<Note>, String> {
        check_key("workspace", workspace)?;
        check_key("instance", instance)?;
        self.conn
            .query_row(
                "SELECT text, updated_at FROM notes WHERE workspace = ?1 AND instance = ?2",
                params![workspace, instance],
                |r| {
                    Ok(Note {
                        workspace: workspace.to_string(),
                        instance: instance.to_string(),
                        text: r.get(0)?,
                        updated_at: r.get(1)?,
                    })
                },
            )
            .optional()
            .map_err(sql)
    }

    /// Upserts; text that is empty after trimming deletes the row and returns `None`.
    pub fn set(
        &self,
        workspace: &str,
        instance: &str,
        text: &str,
        now: i64,
    ) -> Result<Option<Note>, String> {
        check_key("workspace", workspace)?;
        check_key("instance", instance)?;
        if text.chars().count() > MAX_TEXT {
            return Err(format!("note is longer than {MAX_TEXT} characters"));
        }
        if text.trim().is_empty() {
            self.conn
                .execute(
                    "DELETE FROM notes WHERE workspace = ?1 AND instance = ?2",
                    params![workspace, instance],
                )
                .map_err(sql)?;
            return Ok(None);
        }
        self.conn
            .execute(
                "INSERT INTO notes (workspace, instance, text, updated_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT (workspace, instance)
                 DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at",
                params![workspace, instance, text, now],
            )
            .map_err(sql)?;
        Ok(Some(Note {
            workspace: workspace.to_string(),
            instance: instance.to_string(),
            text: text.to_string(),
            updated_at: now,
        }))
    }

    pub fn delete_workspace(&self, workspace: &str) -> Result<usize, String> {
        self.conn
            .execute("DELETE FROM notes WHERE workspace = ?1", [workspace])
            .map_err(sql)
    }

    fn keys(&self) -> Result<Vec<(String, String, i64)>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT workspace, instance, updated_at FROM notes")
            .map_err(sql)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(sql)?;
        rows.collect::<rusqlite::Result<_>>().map_err(sql)
    }

    /// Deletes what [`prune_selection`] picks; returns how many rows went.
    pub fn prune(&mut self, workspaces: &WorkspaceInstances, now: i64) -> Result<usize, String> {
        let doomed = prune_selection(&self.keys()?, workspaces, now);
        let tx = self.conn.transaction().map_err(sql)?;
        for (ws, inst) in &doomed {
            tx.execute(
                "DELETE FROM notes WHERE workspace = ?1 AND instance = ?2",
                params![ws, inst],
            )
            .map_err(sql)?;
        }
        tx.commit().map_err(sql)?;
        Ok(doomed.len())
    }
}

pub struct Notes {
    db: Result<Mutex<NotesDb>, String>,
}

impl Notes {
    pub fn open(path: &Path) -> Self {
        let db = NotesDb::open(path).map(Mutex::new).map_err(|e| {
            tracing::error!(file = %crate::paths::file_label(path), "notes database unavailable: {e}");
            e
        });
        Self { db }
    }

    fn with<T>(&self, f: impl FnOnce(&mut NotesDb) -> Result<T, String>) -> Result<T, String> {
        let db = self.db.as_ref().map_err(Clone::clone)?;
        let mut guard = db.lock().unwrap_or_else(|p| p.into_inner());
        f(&mut guard)
    }

    /// `NotesDb::set` for a workspace whose file exists. Unknown workspaces are rejected
    /// (a late write after a workspace delete, or a LAN client inventing keys); clearing
    /// the text of one is a no-op.
    fn set_checked(
        &self,
        store: &WorkspaceStore,
        workspace: &str,
        instance: &str,
        text: &str,
        now: i64,
    ) -> Result<Option<Note>, String> {
        if !store.file_exists(workspace) {
            return if text.trim().is_empty() {
                Ok(None)
            } else {
                Err("unknown workspace".into())
            };
        }
        self.with(|db| db.set(workspace, instance, text, now))
    }

    /// Workspace removed: its notes go with it.
    pub fn delete_workspace(&self, workspace: &str) {
        if let Err(e) = self.with(|db| db.delete_workspace(workspace)) {
            tracing::warn!("cannot delete notes of a removed workspace: {e}");
        }
    }

    /// Startup housekeeping (see [`prune_selection`]). Skipped when workspaces cannot be listed.
    pub fn prune_startup(&self, store: &WorkspaceStore) {
        let known: Vec<String> = self
            .with(|db| db.keys())
            .unwrap_or_default()
            .into_iter()
            .map(|(ws, _, _)| ws)
            .collect();
        let Some(map) = workspace_instances(store, known) else {
            return;
        };
        match self.with(|db| db.prune(&map, now_ms())) {
            Ok(0) => {}
            Ok(n) => tracing::info!(removed = n, "pruned orphaned notes"),
            Err(e) => tracing::warn!("cannot prune notes: {e}"),
        }
    }
}

#[tauri::command]
pub async fn note_get(
    notes: State<'_, Notes>,
    workspace: String,
    instance: String,
) -> Result<Option<Note>, String> {
    notes.with(|db| db.get(&workspace, &instance))
}

#[tauri::command]
pub async fn note_set(
    app: AppHandle,
    notes: State<'_, Notes>,
    store: State<'_, WorkspaceStore>,
    workspace: String,
    instance: String,
    text: String,
) -> Result<Option<Note>, String> {
    let note = notes.set_checked(&store, &workspace, &instance, &text, now_ms())?;
    let _ = app.emit(
        EVENT_CHANGED,
        serde_json::json!({
            "workspace": workspace,
            "instance": instance,
            "text": note.as_ref().map_or("", |n| n.text.as_str()),
            "updatedAt": note.as_ref().map_or_else(now_ms, |n| n.updated_at),
        }),
    );
    Ok(note)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> NotesDb {
        NotesDb::open_in_memory().unwrap()
    }

    fn set(db: &NotesDb, ws: &str, inst: &str, text: &str, at: i64) -> Option<Note> {
        db.set(ws, inst, text, at).unwrap()
    }

    #[test]
    fn crud_round_trip() {
        let db = db();
        assert_eq!(db.get("w", "n1").unwrap(), None);
        let n = set(&db, "w", "n1", "  hello\nworld ", 10).unwrap();
        assert_eq!((n.text.as_str(), n.updated_at), ("  hello\nworld ", 10));
        assert_eq!(db.get("w", "n1").unwrap(), Some(n));
        let n2 = set(&db, "w", "n1", "changed", 20).unwrap();
        assert_eq!(db.get("w", "n1").unwrap(), Some(n2));
        // Per instance and per workspace.
        set(&db, "w", "n2", "other", 1);
        set(&db, "v", "n1", "third", 1);
        assert_eq!(db.get("w", "n1").unwrap().unwrap().text, "changed");
        assert_eq!(db.get("v", "n1").unwrap().unwrap().text, "third");
    }

    #[test]
    fn empty_text_deletes() {
        let db = db();
        set(&db, "w", "n1", "x", 1);
        assert_eq!(set(&db, "w", "n1", " \n\t ", 2), None);
        assert_eq!(db.get("w", "n1").unwrap(), None);
        assert_eq!(set(&db, "w", "n1", "", 3), None); // idempotent
    }

    #[test]
    fn length_and_key_limits() {
        let db = db();
        assert!(db
            .set("w", "n", &"é".repeat(MAX_TEXT), 1)
            .unwrap()
            .is_some());
        assert!(db
            .set("w", "n", &"é".repeat(MAX_TEXT + 1), 1)
            .unwrap_err()
            .contains("20000"));
        assert!(db.set("", "n", "x", 1).is_err());
        assert!(db.set("w", "", "x", 1).is_err());
        assert!(db.set(&"a".repeat(129), "n", "x", 1).is_err());
        assert!(db.set("w", &"a".repeat(129), "x", 1).is_err());
        assert!(db.set("w", &"a".repeat(128), "x", 1).is_ok());
        assert!(db.get("", "n").is_err());
    }

    #[test]
    fn delete_workspace_removes_only_its_notes() {
        let db = db();
        set(&db, "w", "a", "1", 1);
        set(&db, "w", "b", "2", 1);
        set(&db, "v", "a", "3", 1);
        assert_eq!(db.delete_workspace("w").unwrap(), 2);
        assert_eq!(db.get("w", "a").unwrap(), None);
        assert!(db.get("v", "a").unwrap().is_some());
    }

    fn instances(ids: &[&str]) -> Option<HashSet<String>> {
        Some(ids.iter().map(|s| s.to_string()).collect())
    }

    #[test]
    fn prune_selection_rules() {
        let day = 24 * 60 * 60 * 1000;
        let now = 100 * day;
        let notes = vec![
            ("gone".to_string(), "a".to_string(), now),
            ("unreadable".to_string(), "a".to_string(), 0),
            ("w".to_string(), "live".to_string(), 0),
            ("w".to_string(), "old-orphan".to_string(), now - 31 * day),
            ("w".to_string(), "fresh-orphan".to_string(), now - 29 * day),
        ];
        let mut ws: WorkspaceInstances = HashMap::new();
        ws.insert("unreadable".into(), None);
        ws.insert("w".into(), instances(&["live"]));
        let doomed = prune_selection(&notes, &ws, now);
        assert_eq!(
            doomed,
            [
                ("gone".to_string(), "a".to_string()),
                ("w".to_string(), "old-orphan".to_string())
            ]
        );
    }

    #[test]
    fn prune_deletes_selected_rows() {
        let mut db = db();
        set(&db, "gone", "a", "x", 1);
        set(&db, "w", "live", "y", 1);
        let mut ws: WorkspaceInstances = HashMap::new();
        ws.insert("w".into(), instances(&["live"]));
        assert_eq!(db.prune(&ws, 1_000).unwrap(), 1);
        assert_eq!(db.get("gone", "a").unwrap(), None);
        assert!(db.get("w", "live").unwrap().is_some());
    }

    #[test]
    fn set_rejects_unknown_workspace() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("known.json"), "{}").unwrap();
        let store = WorkspaceStore::new(dir.path().to_path_buf());
        let notes = Notes {
            db: Ok(Mutex::new(db())),
        };
        assert_eq!(
            notes.set_checked(&store, "ghost", "n", "x", 1).unwrap_err(),
            "unknown workspace"
        );
        assert!(notes.set_checked(&store, "../x", "n", "x", 1).is_err());
        assert_eq!(notes.set_checked(&store, "ghost", "n", "  ", 1), Ok(None));
        assert!(notes.with(|db| db.get("ghost", "n")).unwrap().is_none());
        let n = notes.set_checked(&store, "known", "n", "hi", 2).unwrap();
        assert_eq!(n.unwrap().text, "hi");
        assert_eq!(notes.set_checked(&store, "known", "n", "", 3), Ok(None));
    }

    #[test]
    fn serialises_camel_case() {
        let n = Note {
            workspace: "w".into(),
            instance: "i".into(),
            text: "t".into(),
            updated_at: 5,
        };
        assert_eq!(
            serde_json::to_value(n).unwrap(),
            serde_json::json!({"workspace": "w", "instance": "i", "text": "t", "updatedAt": 5})
        );
    }

    #[test]
    fn file_database_persists() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("deck.db");
        set(&NotesDb::open(&path).unwrap(), "w", "i", "keep", 1);
        let n = NotesDb::open(&path).unwrap().get("w", "i").unwrap();
        assert_eq!(n.unwrap().text, "keep");
    }
}
