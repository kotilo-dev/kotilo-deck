//! Launcher widget: up to eight shortcuts (app, web link, folder, document) per widget
//! instance, stored in `deck.db` (`launcher_items`) and started by the backend.
//!
//! Security model (this widget starts programs, so it is deliberately narrow):
//! - `launcher_launch` takes only a row id and reads the target from the database; the UI
//!   never sends a target to launch.
//! - Every target is validated by `Platform::check_launch` when it is saved and again by
//!   `Platform::launch` when it is started (http/https without credentials, local existing
//!   canonical paths, `file` = allowlisted document/media types only, `app` = an `.exe` / an
//!   installed desktop id, no
//!   arguments, no shell).
//! - Nothing here is reachable from a LAN browser: no `launcher_*` command is on the LAN
//!   allowlist, `launcher://changed` is host-only and LAN clients are not told the
//!   `launcher` capability.
//! - Labels and targets are user content and local paths: never log them (kind + outcome only).
//!
//! Like note, this opens its own connection on the shared database file (WAL +
//! busy_timeout make that safe).

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use super::note::{prune_selection, workspace_instances, WorkspaceInstances};
use crate::migrations;
use crate::platform::{self, LaunchKind, PlatformError};
use crate::workspace::WorkspaceStore;

pub const EVENT_CHANGED: &str = "launcher://changed";
pub const MAX_ITEMS: usize = 8;
const MAX_LABEL: usize = 40;
const MAX_TARGET: usize = 2048;
const MAX_ICON: usize = 64;
const MAX_KEY: usize = 128;

/// Stable error codes the UI maps to i18n (`LauncherErrorCode` in `src/lib/ipc/index.ts`).
pub const UNKNOWN_WORKSPACE: &str = "unknown-workspace";
pub const TOO_MANY: &str = "too-many";
pub const BAD_LABEL: &str = "bad-label";
pub const NOT_FOUND: &str = "not-found";
pub const LAUNCH_FAILED: &str = "launch-failed";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherItem {
    pub id: i64,
    pub label: String,
    pub kind: LaunchKind,
    pub target: String,
    pub icon: Option<String>,
}

/// One shortcut as the UI sends it (no id: the list is replaced as a whole).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewItem {
    pub label: String,
    pub kind: LaunchKind,
    pub target: String,
    #[serde(default)]
    pub icon: Option<String>,
}

/// Validates a target without starting it; `Err` is a stable error code.
pub type CheckFn<'a> = &'a dyn Fn(LaunchKind, &str) -> Result<(), &'static str>;

/// The stable code of a platform refusal. Anything that is not a launch refusal (no such
/// capability on this OS, an OS failure) is `launch-failed`.
pub fn code_of(e: &PlatformError) -> &'static str {
    match e {
        PlatformError::Launch(l) => l.code(),
        _ => LAUNCH_FAILED,
    }
}

/// [`CheckFn`] backed by the running OS's [`Platform`].
pub fn platform_check(kind: LaunchKind, target: &str) -> Result<(), &'static str> {
    platform::current()
        .check_launch(kind, target)
        .map_err(|e| code_of(&e))
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn sql(e: rusqlite::Error) -> String {
    format!("database error: {e}")
}

fn check_key(name: &str, v: &str) -> Result<(), String> {
    if v.is_empty() || v.chars().count() > MAX_KEY {
        return Err(format!("{name} must be 1 to {MAX_KEY} characters"));
    }
    Ok(())
}

fn kind_from_db(s: &str) -> Option<LaunchKind> {
    serde_json::from_value(serde_json::Value::String(s.to_string())).ok()
}

/// Trimmed label of 1 to 40 characters without control characters.
fn clean_label(raw: &str) -> Result<String, &'static str> {
    let label = raw.trim();
    let len = label.chars().count();
    if len == 0 || len > MAX_LABEL || label.chars().any(char::is_control) {
        return Err(BAD_LABEL);
    }
    Ok(label.to_string())
}

/// An icon key (`#lib/ui/icons.ts`): short, `[A-Za-z0-9_-]`. Anything else is dropped, so
/// the widget shows the glyph of the kind instead.
fn clean_icon(raw: Option<&str>) -> Option<String> {
    let icon = raw?.trim();
    let ok = !icon.is_empty()
        && icon.len() <= MAX_ICON
        && icon
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then(|| icon.to_string())
}

/// What `kind` reports for a target that is empty or absurdly long.
fn unusable_target(kind: LaunchKind) -> &'static str {
    match kind {
        LaunchKind::Url => "invalid-url",
        _ => NOT_FOUND,
    }
}

/// Validates a whole list: at most [`MAX_ITEMS`], clean labels, and every target accepted by
/// `check` (the same rules as launch). Returns the cleaned items; the first problem wins.
pub fn validate_items(items: Vec<NewItem>, check: CheckFn) -> Result<Vec<NewItem>, &'static str> {
    if items.len() > MAX_ITEMS {
        return Err(TOO_MANY);
    }
    items
        .into_iter()
        .map(|item| {
            let label = clean_label(&item.label)?;
            let target = item.target.trim().to_string();
            if target.is_empty() || target.chars().count() > MAX_TARGET {
                return Err(unusable_target(item.kind));
            }
            check(item.kind, &target)?;
            Ok(NewItem {
                label,
                kind: item.kind,
                target,
                icon: clean_icon(item.icon.as_deref()),
            })
        })
        .collect()
}

pub struct LauncherDb {
    conn: Connection,
}

impl LauncherDb {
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

    fn row(r: &rusqlite::Row) -> rusqlite::Result<Option<LauncherItem>> {
        let kind: String = r.get(2)?;
        let (id, label, target, icon) = (r.get(0)?, r.get(1)?, r.get(3)?, r.get(4)?);
        // A kind this build does not know (a newer build wrote it) is skipped, not launched.
        Ok(kind_from_db(&kind).map(|kind| LauncherItem {
            id,
            label,
            kind,
            target,
            icon,
        }))
    }

    /// The instance's items in the order they were saved.
    pub fn list(&self, workspace: &str, instance: &str) -> Result<Vec<LauncherItem>, String> {
        check_key("workspace", workspace)?;
        check_key("instance", instance)?;
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, label, kind, target, icon FROM launcher_items
                 WHERE workspace = ?1 AND instance = ?2 ORDER BY position, id",
            )
            .map_err(sql)?;
        let rows = stmt
            .query_map(params![workspace, instance], Self::row)
            .map_err(sql)?;
        let items: Vec<Option<LauncherItem>> =
            rows.collect::<rusqlite::Result<_>>().map_err(sql)?;
        Ok(items.into_iter().flatten().collect())
    }

    pub fn get(&self, id: i64) -> Result<Option<LauncherItem>, String> {
        let item = self
            .conn
            .query_row(
                "SELECT id, label, kind, target, icon FROM launcher_items WHERE id = ?1",
                [id],
                Self::row,
            )
            .optional()
            .map_err(sql)?;
        Ok(item.flatten())
    }

    /// Replaces the instance's whole list in one transaction (new ids every time). `items`
    /// must already be validated ([`validate_items`]); the count is re-checked here.
    pub fn replace(
        &mut self,
        workspace: &str,
        instance: &str,
        items: &[NewItem],
    ) -> Result<Vec<LauncherItem>, String> {
        self.replace_at(workspace, instance, items, now_ms())
    }

    /// [`LauncherDb::replace`] with an explicit save time (unix ms).
    pub fn replace_at(
        &mut self,
        workspace: &str,
        instance: &str,
        items: &[NewItem],
        now: i64,
    ) -> Result<Vec<LauncherItem>, String> {
        check_key("workspace", workspace)?;
        check_key("instance", instance)?;
        if items.len() > MAX_ITEMS {
            return Err(TOO_MANY.into());
        }
        let tx = self.conn.transaction().map_err(sql)?;
        tx.execute(
            "DELETE FROM launcher_items WHERE workspace = ?1 AND instance = ?2",
            params![workspace, instance],
        )
        .map_err(sql)?;
        let mut stored = Vec::with_capacity(items.len());
        for (position, item) in items.iter().enumerate() {
            tx.execute(
                "INSERT INTO launcher_items (workspace, instance, position, label, kind, target, icon, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    workspace,
                    instance,
                    position as i64,
                    item.label,
                    item.kind.as_str(),
                    item.target,
                    item.icon,
                    now
                ],
            )
            .map_err(sql)?;
            stored.push(LauncherItem {
                id: tx.last_insert_rowid(),
                label: item.label.clone(),
                kind: item.kind,
                target: item.target.clone(),
                icon: item.icon.clone(),
            });
        }
        tx.commit().map_err(sql)?;
        Ok(stored)
    }

    pub fn delete_workspace(&self, workspace: &str) -> Result<usize, String> {
        self.conn
            .execute(
                "DELETE FROM launcher_items WHERE workspace = ?1",
                [workspace],
            )
            .map_err(sql)
    }

    /// `(workspace, instance, last saved)` per instance with rows.
    fn keys(&self) -> Result<Vec<(String, String, i64)>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT workspace, instance, MAX(updated_at) FROM launcher_items
                 GROUP BY workspace, instance",
            )
            .map_err(sql)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(sql)?;
        rows.collect::<rusqlite::Result<_>>().map_err(sql)
    }

    /// Deletes what notes' [`prune_selection`] picks (workspace file gone, or instance
    /// absent for 30 days); returns how many rows went.
    pub fn prune(&mut self, workspaces: &WorkspaceInstances, now: i64) -> Result<usize, String> {
        let doomed = prune_selection(&self.keys()?, workspaces, now);
        let tx = self.conn.transaction().map_err(sql)?;
        let mut removed = 0;
        for (ws, inst) in &doomed {
            removed += tx
                .execute(
                    "DELETE FROM launcher_items WHERE workspace = ?1 AND instance = ?2",
                    params![ws, inst],
                )
                .map_err(sql)?;
        }
        tx.commit().map_err(sql)?;
        Ok(removed)
    }
}

pub struct Launcher {
    db: Result<Mutex<LauncherDb>, String>,
}

impl Launcher {
    pub fn open(path: &Path) -> Self {
        let db = LauncherDb::open(path).map(Mutex::new).map_err(|e| {
            tracing::error!(file = %crate::paths::file_label(path), "launcher database unavailable: {e}");
            e
        });
        Self { db }
    }

    fn with<T>(&self, f: impl FnOnce(&mut LauncherDb) -> Result<T, String>) -> Result<T, String> {
        let db = self.db.as_ref().map_err(Clone::clone)?;
        let mut guard = db.lock().unwrap_or_else(|p| p.into_inner());
        f(&mut guard)
    }

    /// Saves a whole list for a workspace whose file exists (a late save after a workspace
    /// delete is "unknown-workspace"), after validating every item with `check`.
    pub fn save_checked(
        &self,
        store: &WorkspaceStore,
        workspace: &str,
        instance: &str,
        items: Vec<NewItem>,
        check: CheckFn,
    ) -> Result<Vec<LauncherItem>, String> {
        if !store.file_exists(workspace) {
            return Err(UNKNOWN_WORKSPACE.into());
        }
        check_key("instance", instance)?;
        let items = validate_items(items, check).map_err(str::to_string)?;
        self.with(|db| db.replace(workspace, instance, &items))
    }

    /// Workspace removed: its shortcuts go with it.
    pub fn delete_workspace(&self, workspace: &str) {
        if let Err(e) = self.with(|db| db.delete_workspace(workspace)) {
            tracing::warn!("cannot delete launcher items of a removed workspace: {e}");
        }
    }

    /// Startup housekeeping (see [`prune_selection`]). Skipped when workspaces cannot be listed.
    pub fn prune_startup(&self, store: &WorkspaceStore) {
        let stored: Vec<String> = self
            .with(|db| db.keys())
            .unwrap_or_default()
            .into_iter()
            .map(|(ws, _, _)| ws)
            .collect();
        let Some(map) = workspace_instances(store, stored) else {
            return;
        };
        match self.with(|db| db.prune(&map, now_ms())) {
            Ok(0) => {}
            Ok(n) => tracing::info!(removed = n, "pruned orphaned launcher items"),
            Err(e) => tracing::warn!("cannot prune launcher items: {e}"),
        }
    }
}

#[tauri::command]
pub async fn launcher_list(
    launcher: State<'_, Launcher>,
    workspace: String,
    instance: String,
) -> Result<Vec<LauncherItem>, String> {
    launcher.with(|db| db.list(&workspace, &instance))
}

#[tauri::command]
pub async fn launcher_save(
    app: AppHandle,
    workspace: String,
    instance: String,
    items: Vec<NewItem>,
) -> Result<Vec<LauncherItem>, String> {
    let (ws, inst, handle) = (workspace.clone(), instance.clone(), app.clone());
    // Target checks touch the file system (possibly a network share): off the async runtime.
    let stored = crate::files::blocking(move || {
        let launcher = handle.state::<Launcher>();
        let store = handle.state::<WorkspaceStore>();
        launcher.save_checked(&store, &ws, &inst, items, &platform_check)
    })
    .await?;
    let _ = app.emit(
        EVENT_CHANGED,
        serde_json::json!({ "workspace": workspace, "instance": instance }),
    );
    Ok(stored)
}

/// Starts a stored shortcut. The target is read from the database by id; the platform
/// validates it again before anything runs. Logs the kind and the outcome only.
#[tauri::command]
pub async fn launcher_launch(launcher: State<'_, Launcher>, id: i64) -> Result<(), String> {
    let item = launcher
        .with(|db| db.get(id))
        .map_err(|_| LAUNCH_FAILED.to_string())?
        .ok_or_else(|| NOT_FOUND.to_string())?;
    let kind = item.kind;
    let result = crate::files::blocking(move || {
        platform::current()
            .launch(item.kind, &item.target)
            .map_err(|e| code_of(&e).to_string())
    })
    .await;
    match &result {
        Ok(()) => tracing::info!(kind = kind.as_str(), "launcher item started"),
        Err(code) => tracing::warn!(
            kind = kind.as_str(),
            code,
            "launcher item refused or failed"
        ),
    }
    result
}

/// What the native picker can choose (URLs are typed).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PickKind {
    App,
    Folder,
    File,
}

impl PickKind {
    fn launch_kind(self) -> LaunchKind {
        match self {
            PickKind::App => LaunchKind::App,
            PickKind::Folder => LaunchKind::Folder,
            PickKind::File => LaunchKind::File,
        }
    }
}

/// The value to store for a picked path: Windows apps and every file/folder keep their
/// path; a Linux app is a desktop id (the file name of the picked `.desktop` file).
fn picked_target(kind: PickKind, path: &Path) -> Result<String, &'static str> {
    let as_text = |p: &Path| p.to_str().map(str::to_string).ok_or(NOT_FOUND);
    if kind == PickKind::App && cfg!(unix) {
        let name = path.file_name().ok_or(NOT_FOUND)?;
        return as_text(Path::new(name));
    }
    as_text(path)
}

/// Native chooser on the computer. The choice is validated like a save would, so a blocked
/// or missing target fails here with its code instead of at save time.
#[tauri::command]
pub async fn launcher_pick(
    window: WebviewWindow,
    kind: PickKind,
) -> Result<Option<String>, String> {
    let mut builder = window.dialog().file().set_parent(&window);
    if kind == PickKind::App {
        if cfg!(unix) {
            builder = builder.add_filter("Applications", &["desktop"]);
            let share = PathBuf::from("/usr/share/applications");
            if share.is_dir() {
                builder = builder.set_directory(share);
            }
        } else {
            builder = builder.add_filter("Programs", &["exe"]);
        }
    }
    let picked = if kind == PickKind::Folder {
        crate::files::wait_for_path(|cb| builder.pick_folder(cb)).await?
    } else {
        crate::files::wait_for_path(|cb| builder.pick_file(cb)).await?
    };
    let Some(path) = picked else {
        return Ok(None);
    };
    crate::files::blocking(move || {
        let target = picked_target(kind, &path).map_err(str::to_string)?;
        platform_check(kind.launch_kind(), &target).map_err(str::to_string)?;
        Ok(Some(target))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::widgets::note::ORPHAN_GRACE_MS;
    use std::collections::{HashMap, HashSet};

    fn db() -> LauncherDb {
        LauncherDb::open_in_memory().unwrap()
    }

    fn item(label: &str, kind: LaunchKind, target: &str) -> NewItem {
        NewItem {
            label: label.into(),
            kind,
            target: target.into(),
            icon: None,
        }
    }

    fn web(label: &str, target: &str) -> NewItem {
        item(label, LaunchKind::Url, target)
    }

    /// Accepts everything: isolates the widget rules from the platform rules.
    fn allow_all(_: LaunchKind, _: &str) -> Result<(), &'static str> {
        Ok(())
    }

    /// Real platform rules for the pure kinds (url) and a fixed answer for the rest.
    fn url_only(kind: LaunchKind, target: &str) -> Result<(), &'static str> {
        match kind {
            LaunchKind::Url => platform_check(kind, target),
            _ => Err(NOT_FOUND),
        }
    }

    fn texts(items: &[LauncherItem]) -> Vec<&str> {
        items.iter().map(|i| i.label.as_str()).collect()
    }

    #[test]
    fn replace_and_list_keep_order_and_assign_fresh_ids() {
        let mut db = db();
        assert_eq!(db.list("w", "l").unwrap(), []);
        let first = db
            .replace(
                "w",
                "l",
                &[
                    web("b", "https://b.test"),
                    NewItem {
                        icon: Some("globe".into()),
                        ..web("a", "https://a.test")
                    },
                    item("c", LaunchKind::Folder, "/tmp"),
                ],
            )
            .unwrap();
        assert_eq!(
            texts(&first),
            ["b", "a", "c"],
            "saved order, not alphabetical"
        );
        assert_eq!(db.list("w", "l").unwrap(), first);
        assert_eq!(first[1].icon.as_deref(), Some("globe"));
        assert_eq!(first[0].icon, None);
        assert_eq!(first[2].kind, LaunchKind::Folder);

        // The whole list is replaced; ids are new.
        let second = db.replace("w", "l", &[web("z", "https://z.test")]).unwrap();
        assert_eq!(texts(&second), ["z"]);
        assert!(second[0].id > first[2].id);
        assert_eq!(db.list("w", "l").unwrap(), second);
        assert_eq!(db.get(first[0].id).unwrap(), None, "old ids are gone");
        assert_eq!(db.get(second[0].id).unwrap(), Some(second[0].clone()));

        // Empty list clears.
        assert_eq!(db.replace("w", "l", &[]).unwrap(), []);
        assert_eq!(db.list("w", "l").unwrap(), []);
    }

    #[test]
    fn lists_are_per_workspace_and_instance() {
        let mut db = db();
        db.replace("w", "a", &[web("wa", "https://x.test")])
            .unwrap();
        db.replace("w", "b", &[web("wb", "https://x.test")])
            .unwrap();
        db.replace("v", "a", &[web("va", "https://x.test")])
            .unwrap();
        db.replace("w", "a", &[web("wa2", "https://x.test")])
            .unwrap();
        assert_eq!(texts(&db.list("w", "a").unwrap()), ["wa2"]);
        assert_eq!(texts(&db.list("w", "b").unwrap()), ["wb"]);
        assert_eq!(texts(&db.list("v", "a").unwrap()), ["va"]);
    }

    #[test]
    fn replace_is_atomic_and_capped() {
        let mut db = db();
        db.replace("w", "l", &[web("keep", "https://x.test")])
            .unwrap();
        let nine: Vec<NewItem> = (0..9)
            .map(|i| web(&format!("{i}"), "https://x.test"))
            .collect();
        assert_eq!(db.replace("w", "l", &nine).unwrap_err(), TOO_MANY);
        assert_eq!(
            texts(&db.list("w", "l").unwrap()),
            ["keep"],
            "untouched on error"
        );
        let eight = &nine[..8];
        assert_eq!(db.replace("w", "l", eight).unwrap().len(), 8);
        assert!(db.replace("", "l", &[]).is_err());
        assert!(db.replace("w", &"i".repeat(129), &[]).is_err());
        assert!(db.list("w", "").is_err());
    }

    #[test]
    fn unknown_kinds_in_the_database_are_never_listed_or_launched() {
        let db = db();
        db.conn
            .execute(
                "INSERT INTO launcher_items (workspace, instance, position, label, kind, target, updated_at)
                 VALUES ('w', 'l', 0, 'x', 'macro', 'rm -rf', 1)",
                [],
            )
            .unwrap();
        assert_eq!(db.list("w", "l").unwrap(), []);
        assert_eq!(db.get(1).unwrap(), None);
    }

    #[test]
    fn delete_workspace_removes_only_its_items() {
        let mut db = db();
        db.replace(
            "w",
            "a",
            &[web("1", "https://x.test"), web("2", "https://x.test")],
        )
        .unwrap();
        db.replace("w", "b", &[web("3", "https://x.test")]).unwrap();
        db.replace("v", "a", &[web("4", "https://x.test")]).unwrap();
        assert_eq!(db.delete_workspace("w").unwrap(), 3);
        assert_eq!(db.list("w", "a").unwrap(), []);
        assert_eq!(db.list("v", "a").unwrap().len(), 1);
    }

    #[test]
    fn label_rules() {
        let ok = |l: &str| validate_items(vec![web(l, "https://x.test")], &allow_all);
        assert_eq!(ok("  Docs ").unwrap()[0].label, "Docs", "trimmed");
        assert!(ok("x").is_ok());
        assert!(ok(&"é".repeat(40)).is_ok(), "40 characters, not bytes");
        for bad in ["", "   ", "\t", &"é".repeat(41), "a\nb", "a\u{0}b"] {
            assert_eq!(ok(bad).unwrap_err(), BAD_LABEL, "{bad:?}");
        }
    }

    #[test]
    fn at_most_eight_items() {
        let many = |n: usize| -> Vec<NewItem> {
            (0..n)
                .map(|i| web(&format!("l{i}"), "https://x.test"))
                .collect()
        };
        assert_eq!(validate_items(many(8), &allow_all).unwrap().len(), 8);
        assert_eq!(validate_items(many(9), &allow_all).unwrap_err(), TOO_MANY);
        assert_eq!(validate_items(many(0), &allow_all).unwrap(), []);
        // The count is judged before the contents.
        let mut bad = many(9);
        bad[0].label.clear();
        assert_eq!(validate_items(bad, &allow_all).unwrap_err(), TOO_MANY);
    }

    #[test]
    fn urls_are_validated_with_the_launch_rules() {
        let ok = |t: &str| validate_items(vec![web("w", t)], &url_only);
        assert_eq!(
            ok(" https://example.com/a ").unwrap()[0].target,
            "https://example.com/a"
        );
        assert!(ok("http://localhost:3000").is_ok());
        for bad in [
            "javascript:alert(1)",
            "file:///C:/Windows/System32/cmd.exe",
            "ms-settings:sound",
            "data:text/html,x",
            "ftp://x.test",
            "example.com",
            "",
            "   ",
            format!("https://x.test/{}", "a".repeat(MAX_TARGET)).as_str(),
        ] {
            assert_eq!(ok(bad).unwrap_err(), "invalid-url", "{bad:?}");
        }
    }

    #[test]
    fn path_kinds_use_not_found_for_unusable_targets() {
        for kind in [LaunchKind::App, LaunchKind::Folder, LaunchKind::File] {
            for bad in ["", "  ", "a".repeat(MAX_TARGET + 1).as_str()] {
                let r = validate_items(vec![item("x", kind, bad)], &allow_all);
                assert_eq!(r.unwrap_err(), NOT_FOUND, "{kind:?} {bad:?}");
            }
        }
        // The platform's verdict is passed through, per item, first problem wins.
        let check = |kind: LaunchKind, t: &str| match (kind, t) {
            (LaunchKind::File, "/x.bat") => Err("blocked-type"),
            (LaunchKind::File, "/missing") => Err(NOT_FOUND),
            _ => Ok(()),
        };
        let items = vec![
            item("a", LaunchKind::File, "/ok.txt"),
            item("b", LaunchKind::File, "/x.bat"),
            item("c", LaunchKind::File, "/missing"),
        ];
        assert_eq!(validate_items(items, &check).unwrap_err(), "blocked-type");
    }

    #[test]
    fn icons_are_short_keys_or_dropped() {
        let icon = |i: Option<&str>| {
            let it = NewItem {
                icon: i.map(str::to_string),
                ..web("w", "https://x.test")
            };
            validate_items(vec![it], &allow_all).unwrap().remove(0).icon
        };
        assert_eq!(icon(Some("globe")).as_deref(), Some("globe"));
        assert_eq!(icon(Some(" git-hub_2 ")).as_deref(), Some("git-hub_2"));
        assert_eq!(icon(None), None);
        assert_eq!(icon(Some("")), None);
        assert_eq!(icon(Some("<img onerror=x>")), None);
        assert_eq!(icon(Some("data:image/png;base64,AAAA")), None);
        assert_eq!(icon(Some(&"a".repeat(65))), None);
    }

    #[test]
    fn save_rejects_unknown_workspace_before_anything_else() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("known.json"), "{}").unwrap();
        let store = WorkspaceStore::new(dir.path().to_path_buf());
        let launcher = Launcher {
            db: Ok(Mutex::new(db())),
        };
        let save = |ws: &str, items: Vec<NewItem>| {
            launcher.save_checked(&store, ws, "l", items, &allow_all)
        };
        for ws in ["ghost", "", "../known", "KNOWN"] {
            // Even an invalid list (too many) reports the workspace first.
            let many = (0..9).map(|_| web("x", "https://x.test")).collect();
            assert_eq!(save(ws, many).unwrap_err(), UNKNOWN_WORKSPACE, "{ws:?}");
        }
        assert_eq!(launcher.with(|db| db.list("ghost", "l")).unwrap(), []);
        let stored = save("known", vec![web("a", "https://x.test")]).unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(save("known", vec![]).unwrap(), []);
        assert_eq!(
            save("known", vec![web("", "https://x.test")]).unwrap_err(),
            BAD_LABEL
        );
        assert!(launcher
            .save_checked(&store, "known", "", vec![], &allow_all)
            .is_err());
    }

    #[test]
    fn save_validates_every_target_before_writing() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("w.json"), "{}").unwrap();
        let store = WorkspaceStore::new(dir.path().to_path_buf());
        let launcher = Launcher {
            db: Ok(Mutex::new(db())),
        };
        launcher
            .save_checked(
                &store,
                "w",
                "l",
                vec![web("old", "https://old.test")],
                &url_only,
            )
            .unwrap();
        let err = launcher
            .save_checked(
                &store,
                "w",
                "l",
                vec![
                    web("good", "https://x.test"),
                    web("bad", "javascript:alert(1)"),
                ],
                &url_only,
            )
            .unwrap_err();
        assert_eq!(err, "invalid-url");
        let kept = launcher.with(|db| db.list("w", "l")).unwrap();
        assert_eq!(texts(&kept), ["old"], "a bad entry changes nothing");
    }

    fn instances(ids: &[&str]) -> Option<HashSet<String>> {
        Some(ids.iter().map(|s| s.to_string()).collect())
    }
    #[test]
    fn prune_keeps_removed_instances_for_thirty_days() {
        let mut db = db();
        let day = 24 * 60 * 60 * 1000;
        let now = 100 * day;
        let one = [web("x", "https://x.test")];
        db.replace_at("gone", "a", &one, now).unwrap();
        db.replace_at("w", "live", &one, 0).unwrap();
        db.replace_at(
            "w",
            "old-orphan",
            &[one[0].clone(), one[0].clone()],
            now - 31 * day,
        )
        .unwrap();
        db.replace_at("w", "fresh-orphan", &one, now - 29 * day)
            .unwrap();
        db.replace_at("unreadable", "a", &one, 0).unwrap();
        let mut ws: WorkspaceInstances = HashMap::new();
        ws.insert("unreadable".into(), None);
        ws.insert("w".into(), instances(&["live"]));
        // Workspace file gone (1 row) and an instance missing for 31 days (2 rows) go; an
        // instance missing for 29 days and an unreadable workspace stay.
        assert_eq!(db.prune(&ws, now).unwrap(), 3);
        assert_eq!(db.list("gone", "a").unwrap(), []);
        assert_eq!(db.list("w", "old-orphan").unwrap(), []);
        assert_eq!(db.list("w", "fresh-orphan").unwrap().len(), 1);
        assert_eq!(db.list("w", "live").unwrap().len(), 1);
        assert_eq!(db.list("unreadable", "a").unwrap().len(), 1);
        // Saving again restarts the clock: the grace is measured from the last save.
        db.replace_at("w", "fresh-orphan", &one, now).unwrap();
        assert_eq!(db.prune(&ws, now + 30 * day).unwrap(), 0);
        assert_eq!(db.prune(&ws, now + 31 * day).unwrap(), 1);
        assert!(ORPHAN_GRACE_MS == 30 * day);
    }

    #[test]
    fn saving_stamps_updated_at() {
        let mut db = db();
        db.replace_at("w", "l", &[web("a", "https://x.test")], 1234)
            .unwrap();
        db.replace("w", "m", &[web("b", "https://x.test")]).unwrap();
        let mut keys = db.keys().unwrap();
        keys.sort();
        assert_eq!(keys[0], ("w".to_string(), "l".to_string(), 1234));
        assert!(keys[1].2 > 1_600_000_000_000, "wall clock in ms");
    }

    #[test]
    fn serialises_the_ipc_contract() {
        let v = serde_json::to_value(LauncherItem {
            id: 3,
            label: "Docs".into(),
            kind: LaunchKind::Url,
            target: "https://x.test".into(),
            icon: None,
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "id": 3, "label": "Docs", "kind": "url",
                "target": "https://x.test", "icon": null
            })
        );
        // The UI may omit the icon or send null; unknown kinds are rejected by serde.
        let parse = |j: serde_json::Value| serde_json::from_value::<NewItem>(j);
        assert_eq!(
            parse(serde_json::json!({"label": "a", "kind": "app", "target": "t"}))
                .unwrap()
                .icon,
            None
        );
        assert!(parse(
            serde_json::json!({"label": "a", "kind": "file", "target": "t", "icon": null})
        )
        .is_ok());
        assert!(parse(serde_json::json!({"label": "a", "kind": "shell", "target": "t"})).is_err());
        assert!(parse(serde_json::json!({"label": "a", "kind": "url"})).is_err());
        let pick = |s: &str| serde_json::from_value::<PickKind>(serde_json::json!(s)).ok();
        assert_eq!(pick("app"), Some(PickKind::App));
        assert_eq!(pick("folder"), Some(PickKind::Folder));
        assert_eq!(pick("file"), Some(PickKind::File));
        assert_eq!(pick("url"), None, "URLs are typed, not picked");
    }

    #[test]
    fn picked_targets() {
        let p = Path::new;
        #[cfg(windows)]
        {
            assert_eq!(
                picked_target(PickKind::App, p(r"C:\Tools\a.exe")).unwrap(),
                r"C:\Tools\a.exe"
            );
        }
        #[cfg(unix)]
        {
            assert_eq!(
                picked_target(PickKind::App, p("/usr/share/applications/calc.desktop")).unwrap(),
                "calc.desktop",
                "an app is its desktop id on Linux"
            );
        }
        assert_eq!(
            picked_target(PickKind::File, p("/a/b.pdf")).unwrap(),
            "/a/b.pdf"
        );
        assert_eq!(picked_target(PickKind::Folder, p("/a")).unwrap(), "/a");
    }

    #[test]
    fn platform_errors_map_to_stable_codes() {
        use crate::platform::{Capability, LaunchError};
        for (e, code) in [
            (
                PlatformError::Launch(LaunchError::BlockedType),
                "blocked-type",
            ),
            (
                PlatformError::Launch(LaunchError::InvalidUrl),
                "invalid-url",
            ),
            (PlatformError::Launch(LaunchError::NotFound), "not-found"),
            (PlatformError::Launch(LaunchError::Failed), "launch-failed"),
            (PlatformError::Os("C:\\secret path".into()), "launch-failed"),
            (
                PlatformError::Unsupported(Capability::Launcher),
                "launch-failed",
            ),
        ] {
            assert_eq!(code_of(&e), code);
        }
    }

    #[test]
    fn file_database_persists() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("deck.db");
        LauncherDb::open(&path)
            .unwrap()
            .replace("w", "l", &[web("keep", "https://x.test")])
            .unwrap();
        let items = LauncherDb::open(&path).unwrap().list("w", "l").unwrap();
        assert_eq!(texts(&items), ["keep"]);
    }
}
