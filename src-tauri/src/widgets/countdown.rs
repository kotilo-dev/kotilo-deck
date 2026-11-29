//! Countdown widget: an OS notification when a countdown reaches its target, even while the
//! deck is hidden to the tray or the countdown sits in an inactive workspace.
//!
//! The widget settings live in the workspace JSON (`{ title, target, notify, repeat }`), so
//! the backend scans every workspace file: at startup and after every workspace write
//! ([`rearm`], called from `WorkspaceStore::save/delete` and the import path). The scheduler
//! sleeps until the next target (at most [`MAX_SLEEP`], so a suspended PC or a wall-clock
//! change is noticed) and fires every instant in `(last check, now]`, with the window
//! never older than [`MAX_CATCH_UP`] (5 min), so a resume after a long suspend does not
//! fire stale targets. Targets that passed while the app was not running are NOT fired.
//! After a rearm, entries that are new or edited only count instants after now (saving a
//! past target never fires); unchanged ones keep their window. A fired set of
//! (workspace, instance, instant) keeps a rearm from notifying the same instant twice.
//! A failed scan keeps the previous entries.
//! The title is user content: never log it.

use std::collections::HashSet;
use std::time::Duration;

use chrono::{DateTime, Datelike, Duration as Span, Local, LocalResult, NaiveDate, NaiveDateTime};
use chrono::{Offset, TimeZone, Utc};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use tokio::sync::Notify;

use crate::i18n::Text;
use crate::workspace::{Workspace, WorkspaceStore};

/// Earliest accepted target year.
const MIN_YEAR: i32 = 1000;
/// A timer wake after a longer gap (suspend) does not fire targets older than this.
const MAX_CATCH_UP: Span = Span::minutes(5);
const WIDGET_ID: &str = "countdown";
const TARGET_FORMAT: &str = "%Y-%m-%dT%H:%M";
/// Upper bound for one scheduler sleep.
const MAX_SLEEP: Duration = Duration::from_secs(60);
/// Fired-set entries older than this are dropped.
const FIRED_KEEP: Span = Span::days(1);

static WAKE: Notify = Notify::const_new();

/// Workspaces changed on disk: rescan on the scheduler's next turn. Cheap and idempotent.
pub fn rearm() {
    WAKE.notify_one();
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Repeat {
    None,
    Weekly,
    Yearly,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub workspace: String,
    pub instance: String,
    pub title: String,
    /// Local wall-clock target.
    pub target: NaiveDateTime,
    pub repeat: Repeat,
}

type Key = (String, String, i64);

/// Countdown instances that can notify: `widget == "countdown"`, `notify` not false and a
/// parseable target. Missing settings keys take their defaults.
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
            let get = |k: &str| settings.and_then(|s| s.get(k));
            if get("notify").and_then(Value::as_bool) == Some(false) {
                continue;
            }
            let Some(target) = get("target")
                .and_then(Value::as_str)
                .and_then(|t| NaiveDateTime::parse_from_str(t.trim(), TARGET_FORMAT).ok())
            else {
                continue;
            };
            // Same bound as the frontend parser.
            if target.year() < MIN_YEAR {
                continue;
            }
            let repeat = match get("repeat").and_then(Value::as_str) {
                Some("weekly") => Repeat::Weekly,
                Some("yearly") => Repeat::Yearly,
                _ => Repeat::None,
            };
            out.push(Entry {
                workspace: ws.id.clone(),
                instance: instance.to_string(),
                title: get("title")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_string(),
                target,
                repeat,
            });
        }
    }
    out
}

/// A wall-clock time in `tz`: an ambiguous (DST overlap) time takes the earlier instant; a
/// nonexistent one (DST gap) is read with the offset from before the gap, so 02:30 in a
/// 02:00 -> 03:00 gap is 03:30 new time (what the frontend's JS `Date` does).
fn resolve<Tz: TimeZone>(tz: &Tz, naive: NaiveDateTime) -> Option<DateTime<Utc>> {
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(d) => Some(d.with_timezone(&Utc)),
        LocalResult::Ambiguous(early, _) => Some(early.with_timezone(&Utc)),
        LocalResult::None => {
            let before = tz
                .from_local_datetime(&(naive - Span::hours(6)))
                .earliest()?;
            let offset = Span::seconds(i64::from(before.offset().fix().local_minus_utc()));
            Some((naive - offset).and_utc())
        }
    }
}

/// The yearly occurrence in `year`; Feb 29 becomes Feb 28 in non-leap years.
fn in_year(target: NaiveDateTime, year: i32) -> Option<NaiveDateTime> {
    let date = NaiveDate::from_ymd_opt(year, target.month(), target.day()).or_else(|| {
        (target.month() == 2 && target.day() == 29)
            .then(|| NaiveDate::from_ymd_opt(year, 2, 28))
            .flatten()
    })?;
    Some(date.and_time(target.time()))
}

/// First fire instant strictly after `after`. `None` when a one-off target has passed.
pub fn next_fire<Tz: TimeZone>(
    tz: &Tz,
    target: NaiveDateTime,
    repeat: Repeat,
    after: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    let local_after = after.with_timezone(tz).naive_local();
    match repeat {
        Repeat::None => resolve(tz, target).filter(|t| *t > after),
        Repeat::Weekly => {
            // Skip whole weeks in one step, then walk the few that remain.
            let weeks = ((local_after - target).num_days() / 7 - 1).max(0);
            (weeks..weeks + 4)
                .filter_map(|k| resolve(tz, target + Span::weeks(k)))
                .find(|t| *t > after)
        }
        Repeat::Yearly => {
            let first = target.year().max(local_after.year() - 1);
            (first..first + 4)
                .filter_map(|y| in_year(target, y).and_then(|n| resolve(tz, n)))
                .find(|t| *t > after)
        }
    }
}

/// Same countdown for "was it already armed": everything but the title.
fn same_schedule(a: &Entry, b: &Entry) -> bool {
    (&a.workspace, &a.instance, a.target, a.repeat)
        == (&b.workspace, &b.instance, b.target, b.repeat)
}

/// Start of the due window `(start, now]`: the last check, but never older than
/// [`MAX_CATCH_UP`] (a resume after a long suspend must not fire stale targets) and never
/// after `now` (clock moved back).
fn window_start(last: DateTime<Utc>, now: DateTime<Utc>) -> DateTime<Utc> {
    last.min(now).max(now - MAX_CATCH_UP)
}

/// Occurrences in `(start, now]`, at most one per entry. Entries that are new or edited
/// relative to the `known` snapshot (a workspace save) only count instants after `now`:
/// saving a target that is already past never fires, while an entry that was already armed
/// still fires when a rearm races its timer.
pub fn due<Tz: TimeZone>(
    tz: &Tz,
    entries: &[Entry],
    known: &[Entry],
    last: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Vec<(Key, String)> {
    let start = window_start(last, now);
    entries
        .iter()
        .filter_map(|e| {
            let from = if known.iter().any(|k| same_schedule(k, e)) {
                start
            } else {
                now
            };
            let at = next_fire(tz, e.target, e.repeat, from).filter(|t| *t <= now)?;
            Some((
                (e.workspace.clone(), e.instance.clone(), at.timestamp()),
                e.title.clone(),
            ))
        })
        .collect()
}

/// Earliest fire instant after `now` over all entries.
pub fn next_wake<Tz: TimeZone>(
    tz: &Tz,
    entries: &[Entry],
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    entries
        .iter()
        .filter_map(|e| next_fire(tz, e.target, e.repeat, now))
        .min()
}

/// How long the scheduler may sleep before checking again.
pub fn sleep_for(next: Option<DateTime<Utc>>, now: DateTime<Utc>) -> Duration {
    next.map_or(MAX_SLEEP, |t| {
        (t - now).to_std().unwrap_or_default().min(MAX_SLEEP)
    })
}

/// Records new fires in `fired` and returns the titles of the ones not seen before.
fn fresh(fired: &mut HashSet<Key>, due: Vec<(Key, String)>) -> Vec<String> {
    due.into_iter()
        .filter(|(k, _)| fired.insert(k.clone()))
        .map(|(_, title)| title)
        .collect()
}

/// Scans every workspace file off the async threads. `None` when the scan failed, so the
/// caller keeps what it had.
async fn load(app: &AppHandle) -> Option<Vec<Entry>> {
    let app = app.clone();
    let scanned = tauri::async_runtime::spawn_blocking(move || {
        app.state::<WorkspaceStore>().list().map(|l| scan(&l))
    })
    .await;
    match scanned {
        Ok(Ok(entries)) => Some(entries),
        Ok(Err(e)) => {
            tracing::warn!("countdown scan failed: {e}");
            None
        }
        Err(e) => {
            tracing::warn!("countdown scan task failed: {e}");
            None
        }
    }
}

fn notify_all(app: &AppHandle, titles: &[String]) {
    let sound = crate::settings::load(app).notification_sound;
    let lang = crate::i18n::lang();
    for (i, title) in titles.iter().enumerate() {
        let title = if title.is_empty() {
            lang.text(Text::Countdown)
        } else {
            title
        };
        super::todo::notify(app, title, lang.text(Text::TimesUp), sound && i == 0);
    }
    tracing::info!(count = titles.len(), "countdowns fired");
}

/// The countdown scheduler. Runs for the app's lifetime, independent of any window.
pub fn spawn_scheduler(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut entries = load(&app).await.unwrap_or_default();
        // The snapshot the previous check ran with; a rearm swaps `entries`, not this.
        let mut known = entries.clone();
        let mut fired: HashSet<Key> = HashSet::new();
        // Startup: nothing that already passed fires (no catch-up).
        let mut last = Utc::now();
        loop {
            let now = Utc::now();
            let titles = fresh(&mut fired, due(&Local, &entries, &known, last, now));
            if !titles.is_empty() {
                notify_all(&app, &titles);
            }
            let horizon = (now - FIRED_KEEP).timestamp();
            fired.retain(|k| k.2 > horizon);
            last = now;
            known = entries.clone();
            let d = sleep_for(next_wake(&Local, &entries, now), Utc::now());
            tokio::select! {
                _ = tokio::time::sleep(d) => {}
                _ = WAKE.notified() => {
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
    use chrono_tz::{America::New_York, Europe::Istanbul};
    use serde_json::json;

    fn naive(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, TARGET_FORMAT).unwrap()
    }

    /// Istanbul is UTC+3 all year, so local wall-clock strings map to fixed instants.
    fn at(s: &str) -> DateTime<Utc> {
        resolve(&Istanbul, naive(s)).unwrap()
    }

    fn next(target: &str, repeat: Repeat, now: &str) -> Option<DateTime<Utc>> {
        next_fire(&Istanbul, naive(target), repeat, at(now))
    }

    #[test]
    fn one_off_fires_only_in_the_future() {
        let t = "2026-12-01T09:30";
        assert_eq!(next(t, Repeat::None, "2026-11-29T10:00"), Some(at(t)));
        assert_eq!(next(t, Repeat::None, t), None, "strictly after");
        assert_eq!(next(t, Repeat::None, "2026-12-01T09:31"), None);
    }

    #[test]
    fn weekly_is_next_occurrence_strictly_after_now() {
        let t = "2026-11-02T08:00"; // a Monday
        assert_eq!(
            next(t, Repeat::Weekly, "2026-10-01T00:00"),
            Some(at(t)),
            "future target"
        );
        assert_eq!(
            next(t, Repeat::Weekly, "2026-11-02T08:00"),
            Some(at("2026-11-09T08:00"))
        );
        assert_eq!(next(t, Repeat::Weekly, "2026-11-02T07:59"), Some(at(t)));
        // Years later, still on the same weekday and time.
        assert_eq!(
            next(t, Repeat::Weekly, "2031-03-05T12:00"),
            Some(at("2031-03-10T08:00"))
        );
    }

    #[test]
    fn yearly_next_occurrence_and_leap_day() {
        let t = "2024-03-15T18:00";
        assert_eq!(
            next(t, Repeat::Yearly, "2026-11-29T00:00"),
            Some(at("2027-03-15T18:00"))
        );
        assert_eq!(
            next(t, Repeat::Yearly, "2026-03-15T17:59"),
            Some(at("2026-03-15T18:00"))
        );
        assert_eq!(
            next(t, Repeat::Yearly, "2026-03-15T18:00"),
            Some(at("2027-03-15T18:00"))
        );
        assert_eq!(
            next("2030-01-01T00:00", Repeat::Yearly, "2026-11-29T00:00"),
            Some(at("2030-01-01T00:00")),
            "future target is itself the first fire"
        );
        let leap = "2028-02-29T12:00";
        assert_eq!(
            next(leap, Repeat::Yearly, "2028-03-01T00:00"),
            Some(at("2029-02-28T12:00"))
        );
        assert_eq!(
            next(leap, Repeat::Yearly, "2029-02-28T12:00"),
            Some(at("2030-02-28T12:00"))
        );
        assert_eq!(
            next(leap, Repeat::Yearly, "2031-03-01T00:00"),
            Some(at("2032-02-29T12:00"))
        );
    }

    #[test]
    fn dst_gap_and_overlap_take_the_earliest_valid_instant() {
        // 2026-03-08 02:30 does not exist in New York; 2026-11-01 01:30 happens twice.
        let gap = resolve(&New_York, naive("2026-03-08T02:30")).unwrap();
        // 02:30 EST (UTC-5) = 07:30Z = 03:30 EDT.
        assert_eq!(gap, Utc.with_ymd_and_hms(2026, 3, 8, 7, 30, 0).unwrap());
        let overlap = resolve(&New_York, naive("2026-11-01T01:30")).unwrap();
        assert_eq!(
            overlap,
            Utc.with_ymd_and_hms(2026, 11, 1, 5, 30, 0).unwrap()
        );
    }

    fn workspaces() -> Vec<Workspace> {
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
        vec![
            ws(
                "a",
                vec![
                    w(
                        "c1",
                        "countdown",
                        json!({"title": " Launch ", "target": "2026-12-01T09:30",
                               "notify": true, "repeat": "weekly"}),
                    ),
                    w(
                        "c2",
                        "countdown",
                        json!({"target": "2026-12-01T09:30", "notify": false}),
                    ),
                    w("c3", "countdown", json!({"title": "x", "target": ""})),
                    w(
                        "c4",
                        "countdown",
                        json!({"title": "x", "target": "tomorrow"}),
                    ),
                    w("c8", "countdown", json!({"target": "0099-05-01T10:00"})),
                    w("t1", "clock", json!({"target": "2026-12-01T09:30"})),
                ],
            ),
            ws(
                "b",
                vec![
                    w(
                        "c5",
                        "countdown",
                        json!({"target": "2027-01-01T00:00", "repeat": "yearly"}),
                    ),
                    w(
                        "c6",
                        "countdown",
                        json!({"target": "2027-01-01T00:00", "repeat": "daily"}),
                    ),
                    json!({"instance": "c7", "widget": "countdown",
                           "x": 0, "y": 0, "w": 1, "h": 1}),
                ],
            ),
        ]
    }

    #[test]
    fn scan_keeps_only_armed_countdowns_with_defaults() {
        let found = scan(&workspaces());
        let ids: Vec<_> = found
            .iter()
            .map(|e| (e.workspace.as_str(), e.instance.as_str()))
            .collect();
        assert_eq!(ids, [("a", "c1"), ("b", "c5"), ("b", "c6")]);
        assert_eq!(found[0].title, "Launch");
        assert_eq!(found[0].repeat, Repeat::Weekly);
        assert_eq!(found[0].target, naive("2026-12-01T09:30"));
        // Missing title -> empty (notification falls back to "Countdown"); notify defaults on.
        assert_eq!(found[1].title, "");
        assert_eq!(found[1].repeat, Repeat::Yearly);
        assert_eq!(found[2].repeat, Repeat::None, "unknown repeat -> none");
    }

    #[test]
    fn due_window_and_dedupe() {
        let entries = scan(&workspaces());
        let (from, to) = (at("2026-12-01T09:29"), at("2026-12-01T09:31"));
        let d = due(&Istanbul, &entries, &entries, from, to);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].0 .0, "a");
        assert_eq!(d[0].1, "Launch");
        // Nothing in an empty or earlier window.
        assert!(due(&Istanbul, &entries, &entries, to, to).is_empty());
        let (a, b) = (at("2026-11-01T00:00"), at("2026-11-02T00:00"));
        assert!(due(&Istanbul, &entries, &entries, a, b).is_empty());

        // A rearm re-evaluates the same window: the fired set suppresses the repeat.
        let mut fired = HashSet::new();
        assert_eq!(fresh(&mut fired, d.clone()), ["Launch"]);
        assert!(fresh(&mut fired, d).is_empty());
        // The next weekly occurrence is a different instant and fires again.
        let (from, to) = (at("2026-12-08T09:29"), at("2026-12-08T09:31"));
        let later = due(&Istanbul, &entries, &entries, from, to);
        assert_eq!(fresh(&mut fired, later), ["Launch"]);
    }

    #[test]
    fn catch_up_is_capped_and_clock_moves_back() {
        let now = at("2026-12-01T12:00");
        assert_eq!(
            window_start(at("2026-12-01T11:59"), now),
            at("2026-12-01T11:59")
        );
        assert_eq!(
            window_start(at("2026-12-01T03:00"), now),
            at("2026-12-01T11:55")
        );
        assert_eq!(window_start(at("2026-12-01T12:30"), now), now);
        // A resume after a long suspend does not fire a stale target...
        let entries = scan(&workspaces());
        let last = at("2026-12-01T08:00");
        assert!(due(&Istanbul, &entries, &entries, last, now).is_empty());
        // ...but one inside the cap still does.
        let now = at("2026-12-01T09:33");
        assert_eq!(due(&Istanbul, &entries, &entries, last, now).len(), 1);
    }

    #[test]
    fn rearm_racing_the_timer_fires_but_edits_do_not() {
        let known = scan(&workspaces());
        let (last, now) = (at("2026-12-01T09:29"), at("2026-12-01T09:31"));
        // A rearm swaps in an unchanged (retitled) snapshot just as 09:30 passes: still due.
        let mut renamed = known.clone();
        renamed[0].title = "Renamed".into();
        let d = due(&Istanbul, &renamed, &known, last, now);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].1, "Renamed");
        // The target is edited to 09:30 (1 min in the past) at 09:31: not due.
        let mut before = known.clone();
        before[0].target = naive("2030-01-01T00:00");
        before[0].repeat = Repeat::None;
        assert!(due(&Istanbul, &known, &before, last, now).is_empty());
        // A brand-new entry with a past target is not due either.
        assert!(due(&Istanbul, &known, &[], last, now).is_empty());
        // ...and an edited one is armed for its next instant (a week later).
        assert_eq!(
            next_wake(&Istanbul, &known[..1], now),
            Some(at("2026-12-08T09:30"))
        );
    }

    #[test]
    fn schedule_identity_ignores_only_the_title() {
        let e = scan(&workspaces())[0].clone();
        let mut t = e.clone();
        t.title = "other".into();
        assert!(same_schedule(&e, &t));
        let edits: [fn(&mut Entry); 4] = [
            |x| x.target += Span::minutes(1),
            |x| x.repeat = Repeat::Yearly,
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
    fn sleep_is_capped_and_never_negative() {
        let now = at("2026-11-29T10:00");
        assert_eq!(sleep_for(None, now), MAX_SLEEP);
        assert_eq!(sleep_for(Some(now + Span::hours(5)), now), MAX_SLEEP);
        assert_eq!(
            sleep_for(Some(now + Span::seconds(5)), now),
            Duration::from_secs(5)
        );
        assert_eq!(sleep_for(Some(now - Span::seconds(5)), now), Duration::ZERO);
        let entries = scan(&workspaces());
        assert_eq!(
            next_wake(&Istanbul, &entries, now),
            Some(at("2026-12-01T09:30"))
        );
    }
}
