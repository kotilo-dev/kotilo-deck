//! Reminders widget (habits: drink water, stretch, ...): OS notifications on a schedule plus
//! a per-day tally in `deck.db` (`reminder_counts`).
//!
//! The definitions live in the widget settings in the workspace JSON
//! (`{ title, notify, items: [{ id, label, icon, goal, schedule }] }`), so they are editable
//! from a LAN tablet like the countdown. The backend scans every workspace file at startup
//! and after each workspace write ([`super::schedule::workspace_changed`]), computes the next
//! fire per item and sleeps until then (at most [`schedule::MAX_SLEEP`]). The due-window
//! rules are the countdown's: instants in `(last check, now]`, catch-up capped at
//! [`schedule::MAX_CATCH_UP`], new or edited items only count instants after now, nothing
//! fires for time the app was closed, and a fired set of (workspace, instance, item,
//! instant) keeps a rescan from notifying twice. Invalid items are skipped silently.
//!
//! Once today's count reaches the item's goal (`goal > 0`) the notification is skipped.
//! The counts are private to the host database (never exported); the `day` key (local
//! date) resets them. Labels are user content: never log them.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use chrono::{DateTime, Datelike, Duration as Span, Local, NaiveTime, TimeZone, Timelike, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

use super::schedule::{self, fresh, resolve, sleep_for, window_start, FIRED_KEEP, REMINDERS_WAKE};
use crate::i18n::Text;
use crate::migrations;
use crate::widgets::note::{workspace_instances, WorkspaceInstances};
use crate::workspace::{Workspace, WorkspaceStore};

pub const EVENT_CHANGED: &str = "reminders://changed";
const WIDGET_ID: &str = "reminders";
const MAX_ITEMS: usize = 8;
const MAX_ID: usize = 32;
const MAX_LABEL: usize = 40;
const MAX_GOAL: u64 = 50;
const MAX_TIMES: usize = 4;
const MIN_EVERY: u64 = 15;
const MAX_EVERY: u64 = 240;
/// Largest stored tally.
pub const MAX_COUNT: u32 = 999;
/// Count rows older than this many days are pruned.
const KEEP_DAYS: i64 = 30;

/// Error codes returned to the frontend.
pub const UNKNOWN_WORKSPACE: &str = "unknown-workspace";
pub const BAD_KEY: &str = "bad-key";
pub const BAD_ID: &str = "bad-id";
pub const BAD_DELTA: &str = "bad-delta";
pub const DATABASE_ERROR: &str = "database-error";

// ---------------------------------------------------------------------------------------
// Definitions and next-fire math
// ---------------------------------------------------------------------------------------

/// Weekday set, bit `n - 1` for ISO weekday `n` (1 = Monday .. 7 = Sunday).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Days(u8);

impl Days {
    fn has(self, iso_weekday: u32) -> bool {
        (1..=7).contains(&iso_weekday) && self.0 & (1 << (iso_weekday - 1)) != 0
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Schedule {
    /// `from`, `from + every`, ... while <= `to`.
    Interval {
        every: u32,
        from: NaiveTime,
        to: NaiveTime,
        days: Days,
    },
    /// Sorted, deduplicated.
    Times { times: Vec<NaiveTime>, days: Days },
}

impl Schedule {
    fn days(&self) -> Days {
        match self {
            Schedule::Interval { days, .. } | Schedule::Times { days, .. } => *days,
        }
    }

    /// The wall-clock times of one selected day.
    fn slots(&self) -> Vec<NaiveTime> {
        match self {
            Schedule::Times { times, .. } => times.clone(),
            Schedule::Interval {
                every, from, to, ..
            } => {
                let minutes = |t: &NaiveTime| t.num_seconds_from_midnight() / 60;
                let (mut at, end) = (minutes(from), minutes(to));
                let mut out = Vec::new();
                while at <= end && *every > 0 {
                    if let Some(t) = NaiveTime::from_hms_opt(at / 60, at % 60, 0) {
                        out.push(t);
                    }
                    at += every;
                }
                out
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub workspace: String,
    pub instance: String,
    /// Item id.
    pub id: String,
    pub label: String,
    pub goal: u32,
    pub schedule: Schedule,
}

type Key = (String, String, String, i64);

pub fn valid_item_id(id: &str) -> bool {
    !id.is_empty()
        && id.chars().count() <= MAX_ID
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A JSON number that is a whole non-negative number (JS may write `3.0`).
fn whole(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| {
        let f = v.as_f64()?;
        (f >= 0.0 && f.fract() == 0.0 && f <= u32::MAX as f64).then_some(f as u64)
    })
}

/// Strict `HH:MM`.
fn parse_time(v: &Value) -> Option<NaiveTime> {
    let s = v.as_str()?.trim();
    let b = s.as_bytes();
    if b.len() != 5 || b[2] != b':' {
        return None;
    }
    NaiveTime::parse_from_str(s, "%H:%M").ok()
}

fn parse_days(v: Option<&Value>) -> Option<Days> {
    let list = v?.as_array()?;
    let mut bits = 0u8;
    for d in list {
        let n = whole(d).filter(|n| (1..=7).contains(n))?;
        bits |= 1 << (n - 1);
    }
    (bits != 0).then_some(Days(bits))
}

fn parse_schedule(v: &Value) -> Option<Schedule> {
    let days = parse_days(v.get("days"))?;
    match v.get("kind")?.as_str()? {
        "interval" => {
            let every = whole(v.get("every")?).filter(|e| (MIN_EVERY..=MAX_EVERY).contains(e))?;
            let (from, to) = (parse_time(v.get("from")?)?, parse_time(v.get("to")?)?);
            (to >= from).then_some(Schedule::Interval {
                every: every as u32,
                from,
                to,
                days,
            })
        }
        "times" => {
            let list = v.get("times")?.as_array()?;
            if list.is_empty() || list.len() > MAX_TIMES {
                return None;
            }
            let mut times = list.iter().map(parse_time).collect::<Option<Vec<_>>>()?;
            times.sort_unstable();
            times.dedup();
            Some(Schedule::Times { times, days })
        }
        _ => None,
    }
}

/// One item definition; `None` when it is invalid in any way.
fn parse_item(workspace: &str, instance: &str, v: &Value) -> Option<Entry> {
    let id = v.get("id")?.as_str().filter(|i| valid_item_id(i))?;
    let label = v.get("label")?.as_str()?.trim();
    if label.is_empty() || label.chars().count() > MAX_LABEL {
        return None;
    }
    let goal = match v.get("goal") {
        None | Some(Value::Null) => 0,
        Some(g) => whole(g).filter(|g| *g <= MAX_GOAL)? as u32,
    };
    Some(Entry {
        workspace: workspace.to_string(),
        instance: instance.to_string(),
        id: id.to_string(),
        label: label.to_string(),
        goal,
        schedule: parse_schedule(v.get("schedule")?)?,
    })
}

/// Valid items of every `reminders` instance whose `notify` is not false. At most
/// [`MAX_ITEMS`] items per instance are read; a repeated item id keeps the first.
pub fn scan(workspaces: &[Workspace]) -> Vec<Entry> {
    let mut out = Vec::new();
    for ws in workspaces {
        for w in &ws.widgets {
            if w.get("widget").and_then(Value::as_str) != Some(WIDGET_ID) {
                continue;
            }
            let Some(instance) = w.get("instance").and_then(Value::as_str) else {
                continue;
            };
            let settings = w.get("settings");
            if settings
                .and_then(|s| s.get("notify"))
                .and_then(Value::as_bool)
                == Some(false)
            {
                continue;
            }
            let Some(items) = settings
                .and_then(|s| s.get("items"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            let mut seen = HashSet::new();
            for item in items.iter().take(MAX_ITEMS) {
                if let Some(e) = parse_item(&ws.id, instance, item) {
                    if seen.insert(e.id.clone()) {
                        out.push(e);
                    }
                }
            }
        }
    }
    out
}

/// First fire instant strictly after `after`, or `None` when the schedule has no slot.
pub fn next_fire<Tz: TimeZone>(
    tz: &Tz,
    schedule: &Schedule,
    after: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    let slots = schedule.slots();
    let days = schedule.days();
    let today = after.with_timezone(tz).date_naive();
    // From yesterday: a DST gap can push a late slot of the previous date past `after`.
    for offset in -1..=8 {
        let Some(date) = today.checked_add_signed(Span::days(offset)) else {
            continue;
        };
        if !days.has(date.weekday().number_from_monday()) {
            continue;
        }
        let best = slots
            .iter()
            .filter_map(|t| resolve(tz, date.and_time(*t)))
            .filter(|t| *t > after)
            .min();
        if best.is_some() {
            return best;
        }
    }
    None
}

/// Same item for "was it already armed": everything but the label and the goal.
fn same_schedule(a: &Entry, b: &Entry) -> bool {
    (&a.workspace, &a.instance, &a.id, &a.schedule)
        == (&b.workspace, &b.instance, &b.id, &b.schedule)
}

/// Occurrences in `(start, now]`, at most one per item. Items that are new or edited
/// relative to the `known` snapshot only count instants after `now`.
pub fn due<Tz: TimeZone>(
    tz: &Tz,
    entries: &[Entry],
    known: &[Entry],
    last: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Vec<(Key, Entry)> {
    let start = window_start(last, now);
    entries
        .iter()
        .filter_map(|e| {
            let from = if known.iter().any(|k| same_schedule(k, e)) {
                start
            } else {
                now
            };
            let at = next_fire(tz, &e.schedule, from).filter(|t| *t <= now)?;
            Some((
                (
                    e.workspace.clone(),
                    e.instance.clone(),
                    e.id.clone(),
                    at.timestamp(),
                ),
                e.clone(),
            ))
        })
        .collect()
}

/// Earliest fire instant after `now` over all items.
pub fn next_wake<Tz: TimeZone>(
    tz: &Tz,
    entries: &[Entry],
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    entries
        .iter()
        .filter_map(|e| next_fire(tz, &e.schedule, now))
        .min()
}

/// Today's goal is met: no more nagging.
pub fn goal_reached(goal: u32, count: u32) -> bool {
    goal > 0 && count >= goal
}

/// Notification body: the label, plus the progress when there is a goal.
pub fn body(label: &str, goal: u32, count: u32) -> String {
    if goal > 0 {
        format!("{label} \u{b7} {count}/{goal}")
    } else {
        label.to_string()
    }
}

/// The local calendar date of `at` as `YYYY-MM-DD` (the `day` key of the counts).
pub fn day_key<Tz: TimeZone>(tz: &Tz, at: DateTime<Utc>) -> String {
    at.with_timezone(tz)
        .naive_local()
        .format("%Y-%m-%d")
        .to_string()
}

// ---------------------------------------------------------------------------------------
// Counts database
// ---------------------------------------------------------------------------------------

fn sql(e: rusqlite::Error) -> String {
    tracing::warn!("reminders database error: {e}");
    DATABASE_ERROR.to_string()
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn check_keys(workspace: &str, instance: &str) -> Result<(), String> {
    super::note::check_key("workspace", workspace)
        .and_then(|()| super::note::check_key("instance", instance))
        .map_err(|_| BAD_KEY.to_string())
}

/// Workspaces in `stored` that no longer have a file (an unreadable file is kept).
fn gone_workspaces(stored: &[String], workspaces: &WorkspaceInstances) -> Vec<String> {
    stored
        .iter()
        .filter(|ws| !workspaces.contains_key(*ws))
        .cloned()
        .collect()
}

pub struct RemindersDb {
    conn: Connection,
}

impl RemindersDb {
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

    /// One item's tally for `day`.
    pub fn count(
        &self,
        workspace: &str,
        instance: &str,
        item: &str,
        day: &str,
    ) -> Result<u32, String> {
        let n: Option<i64> = self
            .conn
            .query_row(
                "SELECT count FROM reminder_counts
                 WHERE workspace = ?1 AND instance = ?2 AND item = ?3 AND day = ?4",
                params![workspace, instance, item, day],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql)?;
        Ok(n.map_or(0, |n| n.clamp(0, i64::from(MAX_COUNT)) as u32))
    }

    /// Every item's tally for `day`.
    pub fn counts(
        &self,
        workspace: &str,
        instance: &str,
        day: &str,
    ) -> Result<HashMap<String, u32>, String> {
        check_keys(workspace, instance)?;
        let mut stmt = self
            .conn
            .prepare(
                "SELECT item, count FROM reminder_counts
                 WHERE workspace = ?1 AND instance = ?2 AND day = ?3",
            )
            .map_err(sql)?;
        let rows = stmt
            .query_map(params![workspace, instance, day], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })
            .map_err(sql)?;
        let mut out = HashMap::new();
        for row in rows {
            let (item, n) = row.map_err(sql)?;
            if n > 0 {
                out.insert(item, n.clamp(0, i64::from(MAX_COUNT)) as u32);
            }
        }
        Ok(out)
    }

    /// Adds `delta` (+1 or -1) to the tally of `day`, clamped to `0..=MAX_COUNT`; returns the
    /// new count. A tally of 0 has no row.
    pub fn bump(
        &self,
        workspace: &str,
        instance: &str,
        item: &str,
        day: &str,
        delta: i32,
        now: i64,
    ) -> Result<u32, String> {
        check_keys(workspace, instance)?;
        if !valid_item_id(item) {
            return Err(BAD_ID.into());
        }
        if delta != 1 && delta != -1 {
            return Err(BAD_DELTA.into());
        }
        let current = self.count(workspace, instance, item, day)?;
        let next = (i64::from(current) + i64::from(delta)).clamp(0, i64::from(MAX_COUNT)) as u32;
        if next == current {
            return Ok(next);
        }
        if next == 0 {
            self.conn
                .execute(
                    "DELETE FROM reminder_counts
                     WHERE workspace = ?1 AND instance = ?2 AND item = ?3 AND day = ?4",
                    params![workspace, instance, item, day],
                )
                .map_err(sql)?;
        } else {
            self.conn
                .execute(
                    "INSERT INTO reminder_counts (workspace, instance, item, day, count, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                     ON CONFLICT (workspace, instance, item, day)
                     DO UPDATE SET count = excluded.count, updated_at = excluded.updated_at",
                    params![workspace, instance, item, day, next, now],
                )
                .map_err(sql)?;
        }
        Ok(next)
    }

    pub fn delete_workspace(&self, workspace: &str) -> Result<usize, String> {
        self.conn
            .execute(
                "DELETE FROM reminder_counts WHERE workspace = ?1",
                [workspace],
            )
            .map_err(sql)
    }

    fn workspaces(&self) -> Result<Vec<String>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT DISTINCT workspace FROM reminder_counts")
            .map_err(sql)?;
        let rows = stmt.query_map([], |r| r.get(0)).map_err(sql)?;
        rows.collect::<rusqlite::Result<_>>().map_err(sql)
    }

    /// Deletes rows with a `day` before `cutoff_day` and the rows of workspaces whose file
    /// is gone; returns how many rows went.
    pub fn prune(
        &mut self,
        workspaces: &WorkspaceInstances,
        cutoff_day: &str,
    ) -> Result<usize, String> {
        let doomed = gone_workspaces(&self.workspaces()?, workspaces);
        let tx = self.conn.transaction().map_err(sql)?;
        let mut removed = tx
            .execute("DELETE FROM reminder_counts WHERE day < ?1", [cutoff_day])
            .map_err(sql)?;
        for ws in &doomed {
            removed += tx
                .execute("DELETE FROM reminder_counts WHERE workspace = ?1", [ws])
                .map_err(sql)?;
        }
        tx.commit().map_err(sql)?;
        Ok(removed)
    }
}

pub struct Reminders {
    db: Result<Mutex<RemindersDb>, String>,
}

impl Reminders {
    pub fn open(path: &Path) -> Self {
        let db = RemindersDb::open(path).map(Mutex::new).map_err(|e| {
            tracing::error!(file = %crate::paths::file_label(path), "reminders database unavailable: {e}");
            e
        });
        Self { db }
    }

    fn with<T>(&self, f: impl FnOnce(&mut RemindersDb) -> Result<T, String>) -> Result<T, String> {
        let db = self.db.as_ref().map_err(|_| DATABASE_ERROR.to_string())?;
        let mut guard = db.lock().unwrap_or_else(|p| p.into_inner());
        f(&mut guard)
    }

    /// `RemindersDb::bump` for a workspace whose file exists: unknown workspaces are
    /// rejected (a late write after a delete, or a LAN client inventing keys). Input is
    /// validated first so the error does not depend on the file system.
    fn bump_checked(
        &self,
        store: &WorkspaceStore,
        workspace: &str,
        instance: &str,
        item: &str,
        delta: i32,
        day: &str,
    ) -> Result<u32, String> {
        check_keys(workspace, instance)?;
        if !valid_item_id(item) {
            return Err(BAD_ID.into());
        }
        if delta != 1 && delta != -1 {
            return Err(BAD_DELTA.into());
        }
        if !store.file_exists(workspace) {
            return Err(UNKNOWN_WORKSPACE.into());
        }
        self.with(|db| db.bump(workspace, instance, item, day, delta, now_ms()))
    }

    /// Workspace removed: its tallies go with it.
    pub fn delete_workspace(&self, workspace: &str) {
        if let Err(e) = self.with(|db| db.delete_workspace(workspace)) {
            tracing::warn!("cannot delete reminder counts of a removed workspace: {e}");
        }
    }

    /// Startup housekeeping: tallies older than 30 days and those of missing workspaces.
    /// Skipped when workspaces cannot be listed.
    pub fn prune_startup(&self, store: &WorkspaceStore) {
        let stored = self.with(|db| db.workspaces()).unwrap_or_default();
        let Some(map) = workspace_instances(store, stored) else {
            return;
        };
        let cutoff = day_key(&Local, Utc::now() - Span::days(KEEP_DAYS));
        match self.with(|db| db.prune(&map, &cutoff)) {
            Ok(0) => {}
            Ok(n) => tracing::info!(removed = n, "pruned reminder counts"),
            Err(e) => tracing::warn!("cannot prune reminder counts: {e}"),
        }
    }
}

fn today() -> String {
    day_key(&Local, Utc::now())
}

/// Today's tally per item id (items without a tally are absent).
#[tauri::command]
pub async fn reminders_counts(
    reminders: State<'_, Reminders>,
    workspace: String,
    instance: String,
) -> Result<HashMap<String, u32>, String> {
    let day = today();
    reminders.with(|db| db.counts(&workspace, &instance, &day))
}

/// `delta` is +1 or -1; returns the new tally and emits `reminders://changed`.
#[tauri::command]
pub async fn reminders_bump(
    app: AppHandle,
    reminders: State<'_, Reminders>,
    store: State<'_, WorkspaceStore>,
    workspace: String,
    instance: String,
    id: String,
    delta: i32,
) -> Result<u32, String> {
    let count = reminders.bump_checked(&store, &workspace, &instance, &id, delta, &today())?;
    let _ = app.emit(
        EVENT_CHANGED,
        serde_json::json!({ "workspace": workspace, "instance": instance }),
    );
    Ok(count)
}

// ---------------------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------------------

async fn load(app: &AppHandle) -> Option<Vec<Entry>> {
    schedule::load(app, "reminders", scan).await
}

/// The notifications for the fresh `due` items, minus those whose goal is already met.
fn messages(due: Vec<Entry>, count_of: impl Fn(&Entry) -> u32) -> Vec<String> {
    due.iter()
        .filter_map(|e| {
            let count = count_of(e);
            (!goal_reached(e.goal, count)).then(|| body(&e.label, e.goal, count))
        })
        .collect()
}

fn notify_all(app: &AppHandle, bodies: &[String]) {
    let sound = crate::settings::load(app).notification_sound;
    let title = crate::i18n::lang().text(Text::HabitReminder);
    for (i, b) in bodies.iter().enumerate() {
        super::todo::notify(app, title, b, sound && i == 0);
    }
    tracing::info!(count = bodies.len(), "reminders fired");
}

/// The reminders scheduler. Runs for the app's lifetime, independent of any window.
pub fn spawn_scheduler(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut entries = load(&app).await.unwrap_or_default();
        // The snapshot the previous check ran with; a rescan swaps `entries`, not this.
        let mut known = entries.clone();
        let mut fired: HashSet<Key> = HashSet::new();
        // Startup: nothing that already passed fires (no catch-up).
        let mut last = Utc::now();
        loop {
            let now = Utc::now();
            let fresh_due = fresh(&mut fired, due(&Local, &entries, &known, last, now));
            if !fresh_due.is_empty() {
                let day = day_key(&Local, now);
                let reminders = app.state::<Reminders>();
                let bodies = messages(fresh_due, |e| {
                    reminders
                        .with(|db| db.count(&e.workspace, &e.instance, &e.id, &day))
                        .unwrap_or(0)
                });
                if !bodies.is_empty() {
                    notify_all(&app, &bodies);
                }
            }
            let horizon = (now - FIRED_KEEP).timestamp();
            fired.retain(|k| k.3 > horizon);
            last = now;
            known = entries.clone();
            let d = sleep_for(next_wake(&Local, &entries, now), Utc::now());
            tokio::select! {
                _ = tokio::time::sleep(d) => {}
                _ = REMINDERS_WAKE.notified() => {
                    if let Some(scanned) = load(&app).await {
                        entries = scanned;
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{NaiveDate, NaiveDateTime};
    use chrono_tz::{Europe::Berlin, Europe::Istanbul};
    use serde_json::json;

    fn naive(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M").unwrap()
    }

    /// Istanbul is UTC+3 all year: wall-clock strings map to fixed instants.
    fn at(s: &str) -> DateTime<Utc> {
        resolve(&Istanbul, naive(s)).unwrap()
    }

    fn berlin(s: &str) -> DateTime<Utc> {
        resolve(&Berlin, naive(s)).unwrap()
    }

    fn utc(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(y, mo, d, h, mi, 0).unwrap()
    }

    fn t(s: &str) -> NaiveTime {
        NaiveTime::parse_from_str(s, "%H:%M").unwrap()
    }

    const ALL: Days = Days(0b111_1111);
    const WEEKDAYS: Days = Days(0b001_1111);

    fn interval(every: u32, from: &str, to: &str, days: Days) -> Schedule {
        Schedule::Interval {
            every,
            from: t(from),
            to: t(to),
            days,
        }
    }

    fn times(list: &[&str], days: Days) -> Schedule {
        Schedule::Times {
            times: list.iter().map(|s| t(s)).collect(),
            days,
        }
    }

    fn next(s: &Schedule, now: &str) -> Option<DateTime<Utc>> {
        next_fire(&Istanbul, s, at(now))
    }

    // 2026-11-29 is a Sunday, 2026-11-30 a Monday, 2026-12-04 a Friday.

    #[test]
    fn interval_walks_the_window() {
        let s = interval(60, "09:00", "12:00", ALL);
        assert_eq!(next(&s, "2026-11-30T08:00"), Some(at("2026-11-30T09:00")));
        assert_eq!(
            next(&s, "2026-11-30T09:00"),
            Some(at("2026-11-30T10:00")),
            "strictly after"
        );
        assert_eq!(next(&s, "2026-11-30T09:59"), Some(at("2026-11-30T10:00")));
        // The last slot equals `to`...
        assert_eq!(next(&s, "2026-11-30T11:00"), Some(at("2026-11-30T12:00")));
        // ...and the next one is tomorrow's first.
        assert_eq!(next(&s, "2026-11-30T12:00"), Some(at("2026-12-01T09:00")));
        // A window that does not divide evenly stops at the last slot <= to.
        let s = interval(45, "09:00", "11:00", ALL);
        assert_eq!(next(&s, "2026-11-30T10:29"), Some(at("2026-11-30T10:30")));
        assert_eq!(next(&s, "2026-11-30T10:30"), Some(at("2026-12-01T09:00")));
        // from == to is a single slot.
        let s = interval(15, "08:30", "08:30", ALL);
        assert_eq!(next(&s, "2026-11-30T08:30"), Some(at("2026-12-01T08:30")));
    }

    #[test]
    fn days_filter_skips_the_weekend_and_wraps() {
        let s = interval(120, "09:00", "11:00", WEEKDAYS);
        // Friday after the last slot -> Monday.
        assert_eq!(next(&s, "2026-12-04T11:00"), Some(at("2026-12-07T09:00")));
        // Saturday and Sunday -> Monday.
        assert_eq!(next(&s, "2026-11-28T10:00"), Some(at("2026-11-30T09:00")));
        assert_eq!(next(&s, "2026-11-29T10:00"), Some(at("2026-11-30T09:00")));
        // Only Sundays (7): wraps a full week.
        let sun = times(&["10:00"], Days(1 << 6));
        assert_eq!(next(&sun, "2026-11-29T10:00"), Some(at("2026-12-06T10:00")));
        assert_eq!(next(&sun, "2026-11-30T00:00"), Some(at("2026-12-06T10:00")));
        assert_eq!(next(&sun, "2026-11-29T09:59"), Some(at("2026-11-29T10:00")));
    }

    #[test]
    fn times_kind_picks_the_next_of_several() {
        let items = json!({"kind": "times", "times": ["18:00", "08:00", "13:30", "08:00"],
                           "days": [1, 2, 3, 4, 5, 6, 7]});
        let s = parse_schedule(&items).unwrap();
        assert_eq!(
            s,
            times(&["08:00", "13:30", "18:00"], ALL),
            "sorted, deduped"
        );
        assert_eq!(next(&s, "2026-11-30T07:00"), Some(at("2026-11-30T08:00")));
        assert_eq!(next(&s, "2026-11-30T08:00"), Some(at("2026-11-30T13:30")));
        assert_eq!(next(&s, "2026-11-30T13:30"), Some(at("2026-11-30T18:00")));
        assert_eq!(next(&s, "2026-11-30T18:00"), Some(at("2026-12-01T08:00")));
    }

    #[test]
    fn invalid_definitions_are_rejected() {
        let ok = json!({"kind": "interval", "every": 60, "from": "08:00", "to": "20:00",
                        "days": [1, 3]});
        assert!(parse_schedule(&ok).is_some());
        let bad = |patch: Value| {
            let mut v = ok.clone();
            for (k, val) in patch.as_object().unwrap() {
                v[k] = val.clone();
            }
            assert!(parse_schedule(&v).is_none(), "{patch}");
        };
        bad(json!({"every": 14}));
        bad(json!({"every": 241}));
        bad(json!({"every": 0}));
        bad(json!({"every": "60"}));
        bad(json!({"to": "07:59"}));
        bad(json!({"from": "8:00"}));
        bad(json!({"from": "25:00"}));
        bad(json!({"to": "20:60"}));
        bad(json!({"days": []}));
        bad(json!({"days": [0]}));
        bad(json!({"days": [8]}));
        bad(json!({"days": [1, "x"]}));
        bad(json!({"days": "all"}));
        bad(json!({"kind": "cron"}));
        let times_bad = |list: Value| {
            let v = json!({"kind": "times", "times": list, "days": [1]});
            assert!(parse_schedule(&v).is_none());
        };
        times_bad(json!([]));
        times_bad(json!(["01:00", "02:00", "03:00", "04:00", "05:00"]));
        times_bad(json!(["01:00", "nope"]));
        times_bad(json!("08:00"));
        // Whole numbers written as floats are fine.
        let float = json!({"kind": "interval", "every": 60.0, "from": "08:00", "to": "09:00",
                           "days": [1.0]});
        assert!(parse_schedule(&float).is_some());
    }

    fn workspaces() -> Vec<Workspace> {
        let item = |id: &str, label: &str, goal: Value, schedule: Value| {
            json!({"id": id, "label": label, "icon": "droplet", "goal": goal,
                   "schedule": schedule})
        };
        let every = |n: u32| {
            json!({"kind": "interval", "every": n, "from": "09:00", "to": "17:00",
                   "days": [1, 2, 3, 4, 5]})
        };
        let w = |instance: &str, widget: &str, settings: Value| {
            json!({"instance": instance, "widget": widget, "x": 0, "y": 0, "w": 2, "h": 2,
                   "settings": settings})
        };
        let ws = |id: &str, widgets: Vec<Value>| -> Workspace {
            serde_json::from_value(json!({
                "schemaVersion": 1, "id": id, "name": id, "theme": null,
                "grid": {"cols": 8, "rows": 4}, "widgets": widgets
            }))
            .unwrap()
        };
        let many: Vec<Value> = (0..10)
            .map(|i| item(&format!("m{i}"), "x", json!(0), every(60)))
            .collect();
        vec![
            ws(
                "a",
                vec![
                    w(
                        "r1",
                        "reminders",
                        json!({"title": "", "notify": true, "items": [
                            item("water", " Drink water ", json!(8), every(60)),
                            item("stretch", "Stretch", json!(0),
                                 json!({"kind": "times", "times": ["10:00", "15:00"],
                                        "days": [1, 2, 3, 4, 5, 6, 7]})),
                            item("bad id!", "x", json!(0), every(60)),
                            item("empty", "   ", json!(0), every(60)),
                            item("long", &"x".repeat(41), json!(0), every(60)),
                            item("goal", "x", json!(51), every(60)),
                            item("fast", "x", json!(0), every(5)),
                            item("water", "dup", json!(0), every(30)),
                            json!({"id": "noschedule", "label": "x"}),
                            json!("garbage"),
                        ]}),
                    ),
                    w(
                        "r2",
                        "reminders",
                        json!({"notify": false, "items": [
                        item("water", "off", json!(0), every(60))]}),
                    ),
                    w("r3", "reminders", json!({})),
                    w("r4", "reminders", json!({"items": "nope"})),
                    w("r5", "reminders", json!({"items": many})),
                    w(
                        "c1",
                        "countdown",
                        json!({"items": [
                        item("water", "wrong widget", json!(0), every(60))]}),
                    ),
                ],
            ),
            ws(
                "b",
                vec![
                    w(
                        "r1",
                        "reminders",
                        json!({"items": [item("water", "Other", json!(3), every(120))]}),
                    ),
                    json!({"instance": "r6", "widget": "reminders", "x": 0, "y": 0,
                           "w": 1, "h": 1}),
                ],
            ),
        ]
    }

    #[test]
    fn scan_keeps_valid_items_of_armed_instances() {
        let found = scan(&workspaces());
        let ids: Vec<_> = found
            .iter()
            .map(|e| (e.workspace.as_str(), e.instance.as_str(), e.id.as_str()))
            .collect();
        let mut expect = vec![("a", "r1", "water"), ("a", "r1", "stretch")];
        // Only the first 8 items of r5 are read.
        expect.extend((0..8).map(|i| {
            (
                "a",
                "r5",
                ["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7"][i],
            )
        }));
        expect.push(("b", "r1", "water"));
        assert_eq!(ids, expect);
        assert_eq!(found[0].label, "Drink water");
        assert_eq!(found[0].goal, 8);
        assert_eq!(found[0].schedule, interval(60, "09:00", "17:00", WEEKDAYS));
        assert_eq!(found[1].goal, 0);
    }

    #[test]
    fn due_window_dedupe_and_catch_up() {
        let entries = scan(&workspaces());
        // Monday 10:00 is a slot of "water" (hourly 09-17) and "stretch" (10:00).
        let (from, to) = (at("2026-11-30T09:59"), at("2026-11-30T10:01"));
        let d = due(&Istanbul, &entries, &entries, from, to);
        let ids: Vec<_> = d
            .iter()
            .filter(|(k, _)| k.1 == "r1" && k.0 == "a")
            .map(|(k, _)| k.2.as_str())
            .collect();
        assert_eq!(ids, ["water", "stretch"]);
        assert!(d
            .iter()
            .all(|(k, _)| k.3 == at("2026-11-30T10:00").timestamp()));
        // Same item id in another workspace is a different key.
        assert!(
            !d.iter().any(|(k, _)| k.0 == "b"),
            "b: every 2 h from 09:00"
        );
        let (from, to) = (at("2026-11-30T10:59"), at("2026-11-30T11:01"));
        let d = due(&Istanbul, &entries, &entries, from, to);
        assert!(d.iter().any(|(k, _)| k.0 == "b" && k.2 == "water"));
        assert!(d.iter().any(|(k, _)| k.0 == "a" && k.2 == "water"));
        let (from, to) = (at("2026-11-30T09:59"), at("2026-11-30T10:01"));
        let d = due(&Istanbul, &entries, &entries, from, to);

        // A rescan re-evaluating the window is suppressed by the fired set.
        let mut fired = HashSet::new();
        assert_eq!(fresh(&mut fired, d.clone()).len(), d.len());
        assert!(fresh(&mut fired, d).is_empty());

        // Empty / earlier windows fire nothing.
        assert!(due(&Istanbul, &entries, &entries, to, to).is_empty());
        let (a, b) = (at("2026-11-30T10:01"), at("2026-11-30T10:30"));
        assert!(due(&Istanbul, &entries, &entries, a, b).is_empty());

        // After a long suspend only the last 5 minutes count.
        let last = at("2026-11-30T08:00");
        assert!(due(&Istanbul, &entries, &entries, last, at("2026-11-30T10:20")).is_empty());
        assert!(!due(&Istanbul, &entries, &entries, last, at("2026-11-30T10:03")).is_empty());
        // Saturday: weekday-only items stay silent, daily "stretch" fires.
        let (from, to) = (at("2026-11-28T09:59"), at("2026-11-28T10:01"));
        let d = due(&Istanbul, &entries, &entries, from, to);
        assert!(d.iter().all(|(k, _)| k.2 == "stretch"));
        assert_eq!(d.len(), 1);
    }

    #[test]
    fn new_or_edited_items_only_count_after_now() {
        let known = scan(&workspaces());
        let (last, now) = (at("2026-11-30T09:59"), at("2026-11-30T10:01"));
        // Relabelled or goal change = same schedule: still due when a rescan races the timer.
        let mut renamed = known.clone();
        renamed[0].label = "Renamed".into();
        renamed[0].goal = 3;
        let d = due(&Istanbul, &renamed, &known, last, now);
        assert!(d
            .iter()
            .any(|(k, e)| k.2 == "water" && e.label == "Renamed"));
        // A schedule edit, a new item, or an empty snapshot: not due for past instants.
        let mut edited = known.clone();
        edited[0].schedule = interval(60, "09:00", "17:00", ALL);
        assert!(!due(&Istanbul, &renamed, &edited, last, now)
            .iter()
            .any(|(k, _)| k.0 == "a" && k.1 == "r1" && k.2 == "water"));
        assert!(due(&Istanbul, &known, &[], last, now).is_empty());
        // The edited item is armed for its next slot.
        assert_eq!(
            next_wake(&Istanbul, &known[..1], now),
            Some(at("2026-11-30T11:00"))
        );
    }

    #[test]
    fn dst_spring_forward_fires_each_instant_once() {
        // Europe/Berlin 2026-03-29: 02:00 -> 03:00. Hourly 01:00..04:00: the nonexistent
        // 02:00 is read with the offset before the gap (= 03:00 CEST, the same instant as
        // the real 03:00), so three distinct instants fire.
        let s = interval(60, "01:00", "04:00", ALL);
        let mut after = utc(2026, 3, 28, 23, 59);
        let mut seq = Vec::new();
        while let Some(n) = next_fire(&Berlin, &s, after) {
            if n > utc(2026, 3, 29, 12, 0) {
                break;
            }
            seq.push(n);
            after = n;
        }
        assert_eq!(
            seq,
            [
                utc(2026, 3, 29, 0, 0),
                utc(2026, 3, 29, 1, 0),
                utc(2026, 3, 29, 2, 0)
            ]
        );
        assert_eq!(berlin("2026-03-29T02:30"), utc(2026, 3, 29, 1, 30));
        // 02:30 daily (a gap slot) is 03:30 CEST that day, 02:30 CET the next.
        let s = times(&["02:30"], ALL);
        assert_eq!(
            next_fire(&Berlin, &s, utc(2026, 3, 29, 0, 0)),
            Some(utc(2026, 3, 29, 1, 30))
        );
        assert_eq!(
            next_fire(&Berlin, &s, utc(2026, 3, 29, 1, 30)),
            Some(utc(2026, 3, 30, 0, 30))
        );
    }

    #[test]
    fn dst_fall_back_fires_the_repeated_hour_once() {
        // Europe/Berlin 2026-10-25: 03:00 CEST -> 02:00 CET, so 02:xx happens twice.
        let s = interval(60, "01:00", "03:00", ALL);
        let mut after = utc(2026, 10, 24, 20, 0);
        let mut seq = Vec::new();
        while let Some(n) = next_fire(&Berlin, &s, after) {
            if n > utc(2026, 10, 25, 12, 0) {
                break;
            }
            seq.push(n);
            after = n;
        }
        // 01:00 CEST, first 02:00 (CEST), 03:00 CET; the second 02:00 does not fire again.
        assert_eq!(
            seq,
            [
                utc(2026, 10, 24, 23, 0),
                utc(2026, 10, 25, 0, 0),
                utc(2026, 10, 25, 2, 0)
            ]
        );
        // The repeated half hour: 02:30 fires at its first occurrence only.
        let s = times(&["02:30"], ALL);
        assert_eq!(
            next_fire(&Berlin, &s, utc(2026, 10, 24, 22, 0)),
            Some(utc(2026, 10, 25, 0, 30))
        );
        assert_eq!(
            next_fire(&Berlin, &s, utc(2026, 10, 25, 0, 30)),
            Some(utc(2026, 10, 26, 1, 30))
        );
    }

    #[test]
    fn goal_reached_silences_and_body_shows_progress() {
        assert!(!goal_reached(0, 100), "no goal never silences");
        assert!(!goal_reached(8, 7));
        assert!(goal_reached(8, 8));
        assert!(goal_reached(8, 9));
        assert_eq!(body("Water", 0, 3), "Water");
        assert_eq!(body("Water", 8, 3), "Water \u{b7} 3/8");

        let entries = scan(&workspaces());
        let water = entries[0].clone(); // goal 8
        let stretch = entries[1].clone(); // no goal
        let bodies = messages(vec![water.clone(), stretch.clone()], |e| {
            if e.id == "water" {
                8
            } else {
                99
            }
        });
        assert_eq!(bodies, ["Stretch"], "water reached its goal");
        let bodies = messages(vec![water, stretch], |e| u32::from(e.id == "water") * 2);
        assert_eq!(bodies, ["Drink water \u{b7} 2/8", "Stretch"]);
    }

    #[test]
    fn schedule_identity_ignores_label_and_goal_only() {
        let e = scan(&workspaces())[0].clone();
        let mut same = e.clone();
        same.label = "other".into();
        same.goal = 1;
        assert!(same_schedule(&e, &same));
        let edits: [fn(&mut Entry); 5] = [
            |x| x.schedule = interval(30, "09:00", "17:00", WEEKDAYS),
            |x| x.schedule = interval(60, "09:00", "17:00", ALL),
            |x| x.id = "z".into(),
            |x| x.instance = "z".into(),
            |x| x.workspace = "z".into(),
        ];
        for edit in edits {
            let mut c = e.clone();
            edit(&mut c);
            assert!(!same_schedule(&e, &c));
        }
    }

    #[test]
    fn next_wake_is_the_earliest_item() {
        let entries = scan(&workspaces());
        let now = at("2026-11-30T09:30");
        assert_eq!(
            next_wake(&Istanbul, &entries, now),
            Some(at("2026-11-30T10:00"))
        );
        assert_eq!(next_wake(&Istanbul, &[], now), None);
    }

    #[test]
    fn day_key_is_the_local_date() {
        // 22:30Z is already the next day in Istanbul (UTC+3) but not in UTC.
        let instant = utc(2026, 11, 29, 22, 30);
        assert_eq!(day_key(&Istanbul, instant), "2026-11-30");
        assert_eq!(day_key(&Utc, instant), "2026-11-29");
    }

    fn db() -> RemindersDb {
        RemindersDb::open_in_memory().unwrap()
    }

    const DAY: &str = "2026-11-29";

    #[test]
    fn bump_counts_and_clamps() {
        let db = db();
        let bump = |d: i32| db.bump("w", "i", "water", DAY, d, 1);
        assert_eq!(bump(-1), Ok(0), "clamps at 0");
        assert_eq!(db.count("w", "i", "water", DAY), Ok(0));
        assert_eq!(bump(1), Ok(1));
        assert_eq!(bump(1), Ok(2));
        assert_eq!(bump(-1), Ok(1));
        assert_eq!(bump(-1), Ok(0));
        assert!(
            db.counts("w", "i", DAY).unwrap().is_empty(),
            "zero has no row"
        );
        for _ in 0..MAX_COUNT {
            bump(1).unwrap();
        }
        assert_eq!(bump(1), Ok(MAX_COUNT), "clamps at 999");
        assert_eq!(bump(-1), Ok(MAX_COUNT - 1));
    }

    #[test]
    fn bump_validates_delta_and_keys() {
        let db = db();
        for d in [0, 2, -2, 10, i32::MIN, i32::MAX] {
            assert_eq!(db.bump("w", "i", "water", DAY, d, 1), Err(BAD_DELTA.into()));
        }
        for id in ["", "has space", "../x", "a/b", "é", &"x".repeat(33)] {
            assert_eq!(db.bump("w", "i", id, DAY, 1, 1), Err(BAD_ID.into()), "{id}");
        }
        assert_eq!(db.bump("", "i", "a", DAY, 1, 1), Err(BAD_KEY.into()));
        assert_eq!(db.bump("w", "", "a", DAY, 1, 1), Err(BAD_KEY.into()));
        let long = "x".repeat(129);
        assert_eq!(db.bump(&long, "i", "a", DAY, 1, 1), Err(BAD_KEY.into()));
        assert_eq!(db.counts("w", &long, DAY), Err(BAD_KEY.into()));
        assert!(db.bump("w", "i", &"a".repeat(32), DAY, 1, 1).is_ok());
        assert!(db.bump("w", "i", "A_b-9", DAY, 1, 1).is_ok());
    }

    #[test]
    fn counts_are_per_item_instance_workspace_and_day() {
        let db = db();
        db.bump("w", "i", "water", DAY, 1, 1).unwrap();
        db.bump("w", "i", "water", DAY, 1, 1).unwrap();
        db.bump("w", "i", "stretch", DAY, 1, 1).unwrap();
        db.bump("w", "j", "water", DAY, 1, 1).unwrap();
        db.bump("x", "i", "water", DAY, 1, 1).unwrap();
        db.bump("w", "i", "water", "2026-11-28", 1, 1).unwrap();
        let counts = db.counts("w", "i", DAY).unwrap();
        assert_eq!(counts.len(), 2);
        assert_eq!(counts["water"], 2);
        assert_eq!(counts["stretch"], 1);
        // A new day starts from zero.
        assert!(db.counts("w", "i", "2026-11-30").unwrap().is_empty());
        assert_eq!(db.counts("w", "i", "2026-11-28").unwrap()["water"], 1);
    }

    #[test]
    fn bump_rejects_unknown_workspace() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("known.json"), "{}").unwrap();
        let store = WorkspaceStore::new(dir.path().to_path_buf());
        let r = Reminders {
            db: Ok(Mutex::new(db())),
        };
        let bump = |ws: &str, id: &str, d: i32| r.bump_checked(&store, ws, "i", id, d, DAY);
        assert_eq!(bump("ghost", "water", 1), Err(UNKNOWN_WORKSPACE.into()));
        assert_eq!(bump("../x", "water", 1), Err(UNKNOWN_WORKSPACE.into()));
        assert!(r
            .with(|db| db.counts("ghost", "i", DAY))
            .unwrap()
            .is_empty());
        // Input errors win over the file check.
        assert_eq!(bump("ghost", "water", 2), Err(BAD_DELTA.into()));
        assert_eq!(bump("ghost", "bad id", 1), Err(BAD_ID.into()));
        assert_eq!(bump("known", "water", 1), Ok(1));
        assert_eq!(bump("known", "water", 1), Ok(2));
        assert_eq!(bump("known", "water", -1), Ok(1));
        // A broken database reports a code, not its message.
        let broken = Reminders {
            db: Err("boom".into()),
        };
        assert_eq!(
            broken.bump_checked(&store, "known", "i", "water", 1, DAY),
            Err(DATABASE_ERROR.into())
        );
    }

    #[test]
    fn prune_drops_old_days_and_missing_workspaces() {
        let mut db = db();
        db.bump("keep", "i", "water", "2026-11-29", 1, 1).unwrap();
        db.bump("keep", "i", "water", "2026-10-29", 1, 1).unwrap(); // cutoff day: kept
        db.bump("keep", "i", "water", "2026-10-28", 1, 1).unwrap(); // older: pruned
        db.bump("gone", "i", "water", "2026-11-29", 1, 1).unwrap();
        db.bump("broken", "i", "water", "2026-11-29", 1, 1).unwrap();
        let mut map = WorkspaceInstances::new();
        map.insert("keep".into(), Some(HashSet::new()));
        map.insert("broken".into(), None); // unreadable file: kept
        assert_eq!(db.prune(&map, "2026-10-29"), Ok(2));
        assert_eq!(db.counts("keep", "i", "2026-11-29").unwrap()["water"], 1);
        assert_eq!(db.count("keep", "i", "water", "2026-10-29"), Ok(1));
        assert_eq!(db.count("keep", "i", "water", "2026-10-28"), Ok(0));
        assert!(db.counts("gone", "i", "2026-11-29").unwrap().is_empty());
        assert_eq!(db.counts("broken", "i", "2026-11-29").unwrap().len(), 1);
        assert_eq!(db.prune(&map, "2026-10-29"), Ok(0));
        // Deleting a workspace removes its rows.
        assert_eq!(db.delete_workspace("keep"), Ok(2));
        assert!(db.workspaces().unwrap() == ["broken"]);
    }

    #[test]
    fn file_database_persists() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("deck.db");
        RemindersDb::open(&path)
            .unwrap()
            .bump("w", "i", "water", DAY, 1, 1)
            .unwrap();
        let n = RemindersDb::open(&path)
            .unwrap()
            .count("w", "i", "water", DAY);
        assert_eq!(n, Ok(1));
    }

    #[test]
    fn day_helpers_compile_against_naive_date() {
        // `today()` must agree with `day_key(Local, now)` and parse back as a date.
        assert!(NaiveDate::parse_from_str(&today(), "%Y-%m-%d").is_ok());
    }
}
