//! `schemaVersion` upgrades for persisted JSON (SPEC §8 cross-cutting "Data & migrations").
//!
//! Each schema has a `CURRENT` version and an ordered list of steps; step `i` upgrades
//! version `i` to `i + 1`. A document without `schemaVersion` is v0. Documents from a
//! future version are rejected (callers skip them and leave the file untouched).
//!
//! The SQLite database (`deck.db`: todos, pomodoro) uses the same idea with `PRAGMA user_version`
//! as its schemaVersion and [`DB_STEPS`] as the ordered list of SQL migrations.

use serde_json::{Map, Value};

pub const WORKSPACE_VERSION: u64 = 1;
pub const SETTINGS_VERSION: u32 = 1;

/// SQL migrations for `deck.db`; step `i` upgrades `user_version` `i` to `i + 1`.
/// Append only — never edit a released step.
pub const DB_STEPS: &[&str] = &[
    // v1: todos (Phase 2).
    "CREATE TABLE todos (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        text         TEXT    NOT NULL,
        done         INTEGER NOT NULL DEFAULT 0,
        due          INTEGER,
        remind_at    INTEGER,
        position     INTEGER NOT NULL,
        created_at   INTEGER NOT NULL,
        completed_at INTEGER
    );
    CREATE INDEX todos_remind_at ON todos (remind_at) WHERE remind_at IS NOT NULL AND done = 0;",
    // v2: pomodoro history + the live timer (Phase 3). `pomodoro_timer` holds one row
    // (id = 1) with the timer as JSON so a restart resumes it.
    "CREATE TABLE pomodoro_sessions (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at INTEGER NOT NULL,
        ended_at   INTEGER NOT NULL,
        phase      TEXT    NOT NULL,
        completed  INTEGER NOT NULL,
        duration_s INTEGER NOT NULL
    );
    CREATE INDEX pomodoro_sessions_ended_at ON pomodoro_sessions (ended_at);
    CREATE TABLE pomodoro_timer (
        id    INTEGER PRIMARY KEY CHECK (id = 1),
        state TEXT    NOT NULL
    );",
    // v3: per-instance plain-text notes (note widget).
    "CREATE TABLE notes (
        workspace  TEXT    NOT NULL,
        instance   TEXT    NOT NULL,
        text       TEXT    NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace, instance)
    );",
    // v4: Launcher shortcuts per widget instance (launcher widget). `position` keeps the
    // order the user arranged; `target` is only ever read back by the backend to launch;
    // `updated_at` (unix ms, set on save) drives the 30-day grace before the rows of a
    // removed instance are pruned, as for notes.
    "CREATE TABLE launcher_items (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace TEXT    NOT NULL,
        instance  TEXT    NOT NULL,
        position  INTEGER NOT NULL,
        label     TEXT    NOT NULL,
        kind      TEXT    NOT NULL,
        target    TEXT    NOT NULL,
        icon      TEXT,
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX launcher_items_instance ON launcher_items (workspace, instance);",
    // v5: today's tally per reminder item (reminders widget). `day` is the local calendar
    // date (YYYY-MM-DD), so the count resets by key; rows older than 30 days are pruned.
    "CREATE TABLE reminder_counts (
        workspace  TEXT    NOT NULL,
        instance   TEXT    NOT NULL,
        item       TEXT    NOT NULL,
        day        TEXT    NOT NULL,
        count      INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace, instance, item, day)
    );",
];

pub const DB_VERSION: i64 = DB_STEPS.len() as i64;

/// Brings `conn` to [`DB_VERSION`], one transaction per step. A database written by a
/// newer build is refused (and left untouched). Returns the version it started from.
pub fn migrate_db(conn: &mut rusqlite::Connection) -> Result<i64, String> {
    let from: i64 = conn
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(|e| format!("cannot read database version: {e}"))?;
    if from > DB_VERSION {
        return Err(format!(
            "database schemaVersion {from} is newer than this build supports"
        ));
    }
    for v in from.max(0)..DB_VERSION {
        let mut step = || -> rusqlite::Result<()> {
            let tx = conn.transaction()?;
            tx.execute_batch(DB_STEPS[v as usize])?;
            tx.pragma_update(None, "user_version", v + 1)?;
            tx.commit()
        };
        step().map_err(|e| format!("database migration from v{v} failed: {e}"))?;
    }
    Ok(from)
}

type Step = fn(Map<String, Value>) -> Result<Map<String, Value>, String>;

/// v0 → v1: pre-release files had no `schemaVersion`; the shape is otherwise identical.
fn workspace_v0_to_v1(doc: Map<String, Value>) -> Result<Map<String, Value>, String> {
    Ok(doc)
}

const WORKSPACE_STEPS: &[Step] = &[workspace_v0_to_v1];

#[derive(Debug, PartialEq)]
pub enum MigrationError {
    NotAnObject,
    BadVersion,
    Future(u64),
    Step { from: u64, reason: String },
}

impl std::fmt::Display for MigrationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotAnObject => write!(f, "document is not a JSON object"),
            Self::BadVersion => write!(f, "schemaVersion is not a non-negative integer"),
            Self::Future(v) => write!(f, "schemaVersion {v} is newer than this build supports"),
            Self::Step { from, reason } => write!(f, "migration from v{from} failed: {reason}"),
        }
    }
}

/// Reads `schemaVersion` (missing → 0).
pub fn version_of(doc: &Value) -> Result<u64, MigrationError> {
    let obj = doc.as_object().ok_or(MigrationError::NotAnObject)?;
    match obj.get("schemaVersion") {
        None => Ok(0),
        Some(v) => v.as_u64().ok_or(MigrationError::BadVersion),
    }
}

fn run(doc: Value, current: u64, steps: &[Step]) -> Result<(Value, bool), MigrationError> {
    debug_assert_eq!(steps.len() as u64, current);
    let from = version_of(&doc)?;
    if from > current {
        return Err(MigrationError::Future(from));
    }
    let Value::Object(mut obj) = doc else {
        return Err(MigrationError::NotAnObject);
    };
    for v in from..current {
        obj = steps[v as usize](obj).map_err(|reason| MigrationError::Step { from: v, reason })?;
        obj.insert("schemaVersion".into(), Value::from(v + 1));
    }
    Ok((Value::Object(obj), from != current))
}

/// Upgrades a workspace document to [`WORKSPACE_VERSION`]. Returns `(doc, changed)`.
pub fn migrate_workspace(doc: Value) -> Result<(Value, bool), MigrationError> {
    run(doc, WORKSPACE_VERSION, WORKSPACE_STEPS)
}

/// Settings live in the plugin store and are read field-by-field with defaults, so the
/// only v0 → v1 change is stamping the version. Future versions are read best-effort.
pub fn migrate_settings(mut entries: Map<String, Value>) -> Map<String, Value> {
    if !entries.contains_key("schemaVersion") {
        entries.insert("schemaVersion".into(), Value::from(SETTINGS_VERSION));
    }
    entries
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn v0_gets_schema_version() {
        let (doc, changed) = migrate_workspace(json!({"id": "a", "widgets": []})).unwrap();
        assert!(changed);
        assert_eq!(doc["schemaVersion"], 1);
        assert_eq!(doc["id"], "a");
    }

    #[test]
    fn current_is_untouched() {
        let input = json!({"schemaVersion": 1, "id": "a"});
        let (doc, changed) = migrate_workspace(input.clone()).unwrap();
        assert!(!changed);
        assert_eq!(doc, input);
    }

    #[test]
    fn future_version_is_rejected() {
        assert_eq!(
            migrate_workspace(json!({"schemaVersion": 99})),
            Err(MigrationError::Future(99))
        );
    }

    #[test]
    fn garbage_is_rejected() {
        assert_eq!(
            migrate_workspace(json!([1, 2])),
            Err(MigrationError::NotAnObject)
        );
        assert_eq!(
            migrate_workspace(json!({"schemaVersion": "1"})),
            Err(MigrationError::BadVersion)
        );
    }

    #[test]
    fn db_migrates_once_and_refuses_future() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        assert_eq!(migrate_db(&mut conn).unwrap(), 0);
        assert_eq!(migrate_db(&mut conn).unwrap(), DB_VERSION);
        let v: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(v, DB_VERSION);
        conn.pragma_update(None, "user_version", DB_VERSION + 1)
            .unwrap();
        assert!(migrate_db(&mut conn).is_err());
    }

    #[test]
    fn phase2_db_gains_pomodoro_tables_and_keeps_todos() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(DB_STEPS[0]).unwrap();
        conn.pragma_update(None, "user_version", 1).unwrap();
        conn.execute(
            "INSERT INTO todos (text, position, created_at) VALUES ('keep', 0, 1)",
            [],
        )
        .unwrap();
        assert_eq!(migrate_db(&mut conn).unwrap(), 1);
        let text: String = conn
            .query_row("SELECT text FROM todos", [], |r| r.get(0))
            .unwrap();
        assert_eq!(text, "keep");
        conn.execute(
            "INSERT INTO pomodoro_sessions (started_at, ended_at, phase, completed, duration_s)
             VALUES (1, 2, 'focus', 1, 1500)",
            [],
        )
        .unwrap();
        // Only one live timer row.
        conn.execute(
            "INSERT INTO pomodoro_timer (id, state) VALUES (1, '{}')",
            [],
        )
        .unwrap();
        assert!(conn
            .execute(
                "INSERT INTO pomodoro_timer (id, state) VALUES (2, '{}')",
                []
            )
            .is_err());
    }

    #[test]
    fn v2_db_gains_notes_table_and_keeps_data() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(DB_STEPS[0]).unwrap();
        conn.execute_batch(DB_STEPS[1]).unwrap();
        conn.pragma_update(None, "user_version", 2).unwrap();
        conn.execute(
            "INSERT INTO todos (text, position, created_at) VALUES ('keep', 0, 1)",
            [],
        )
        .unwrap();
        assert_eq!(migrate_db(&mut conn).unwrap(), 2);
        conn.execute(
            "INSERT INTO notes (workspace, instance, text, updated_at) VALUES ('w', 'n', 'x', 1)",
            [],
        )
        .unwrap();
        // One note per (workspace, instance).
        assert!(conn
            .execute(
                "INSERT INTO notes (workspace, instance, text, updated_at) VALUES ('w', 'n', 'y', 2)",
                [],
            )
            .is_err());
        let todos: i64 = conn
            .query_row("SELECT COUNT(*) FROM todos", [], |r| r.get(0))
            .unwrap();
        assert_eq!(todos, 1);
    }

    #[test]
    fn v4_db_gains_reminder_counts_and_keeps_data() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        for step in &DB_STEPS[..4] {
            conn.execute_batch(step).unwrap();
        }
        conn.pragma_update(None, "user_version", 4).unwrap();
        conn.execute(
            "INSERT INTO notes (workspace, instance, text, updated_at) VALUES ('w', 'n', 'keep', 1)",
            [],
        )
        .unwrap();
        assert_eq!(migrate_db(&mut conn).unwrap(), 4);
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(version, DB_VERSION);
        let insert = |day: &str| {
            conn.execute(
                "INSERT INTO reminder_counts (workspace, instance, item, day, count, updated_at)
                 VALUES ('w', 'r', 'water', ?1, 3, 1)",
                [day],
            )
        };
        insert("2026-11-29").unwrap();
        insert("2026-11-30").unwrap();
        // One row per (workspace, instance, item, day).
        assert!(insert("2026-11-29").is_err());
        let notes: i64 = conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(notes, 1);
        assert!(conn
            .execute(
                "INSERT INTO reminder_counts (workspace, instance, item, day, count)
                 VALUES ('w', 'r', 'x', '2026-11-29', 1)",
                [],
            )
            .is_err());
    }

    #[test]
    fn v3_db_gains_launcher_items_and_keeps_data() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        for step in &DB_STEPS[..3] {
            conn.execute_batch(step).unwrap();
        }
        conn.pragma_update(None, "user_version", 3).unwrap();
        conn.execute(
            "INSERT INTO notes (workspace, instance, text, updated_at) VALUES ('w', 'n', 'keep', 1)",
            [],
        )
        .unwrap();
        assert_eq!(migrate_db(&mut conn).unwrap(), 3);
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(version, DB_VERSION);
        let insert = |label: &str, icon: Option<&str>| {
            conn.execute(
                "INSERT INTO launcher_items (workspace, instance, position, label, kind, target, icon, updated_at)
                 VALUES ('w', 'l', 0, ?1, 'url', 'https://example.com', ?2, 1)",
                rusqlite::params![label, icon],
            )
        };
        insert("a", None).unwrap();
        insert("b", Some("globe")).unwrap();
        let ids: Vec<i64> = conn
            .prepare("SELECT id FROM launcher_items ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(ids, [1, 2], "ids auto-increment");
        let notes: i64 = conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(notes, 1);
        // NOT NULL columns are enforced; only the icon is optional.
        assert!(conn
            .execute(
                "INSERT INTO launcher_items (workspace, instance, position, label, kind, icon)
                 VALUES ('w', 'l', 0, 'x', 'url', NULL)",
                [],
            )
            .is_err());
    }

    #[test]
    fn settings_v0_stamped() {
        let m = migrate_settings(Map::new());
        assert_eq!(m["schemaVersion"], 1);
    }
}
