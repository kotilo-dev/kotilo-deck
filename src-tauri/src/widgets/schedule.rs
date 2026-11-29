//! Pieces shared by the backend notification schedulers (`countdown`, `reminders`):
//! wall-clock resolution with DST rules, the due-window arithmetic, the fired-set dedupe,
//! the sleep bound and the off-thread workspace scan.
//!
//! Both schedulers read their definitions from the workspace JSON, so every workspace write
//! ends in [`workspace_changed`], which wakes each of them to rescan.

use std::collections::HashSet;
use std::hash::Hash;
use std::time::Duration;

use chrono::{DateTime, Duration as Span, LocalResult, NaiveDateTime, Offset, TimeZone, Utc};
use tauri::{AppHandle, Manager};
use tokio::sync::Notify;

use crate::workspace::{Workspace, WorkspaceStore};

/// A timer wake after a longer gap (suspend) does not fire instants older than this.
pub const MAX_CATCH_UP: Span = Span::minutes(5);
/// Upper bound for one scheduler sleep.
pub const MAX_SLEEP: Duration = Duration::from_secs(60);
/// Fired-set entries older than this are dropped.
pub const FIRED_KEEP: Span = Span::days(1);

/// One wake-up channel per scheduler (`notify_one` keeps a permit, so a change that lands
/// while a scheduler is busy is not lost).
pub static COUNTDOWN_WAKE: Notify = Notify::const_new();
pub static REMINDERS_WAKE: Notify = Notify::const_new();

/// Workspaces changed on disk: every scheduler rescans on its next turn. Cheap and idempotent.
pub fn workspace_changed() {
    COUNTDOWN_WAKE.notify_one();
    REMINDERS_WAKE.notify_one();
}

/// A wall-clock time in `tz`: an ambiguous (DST overlap) time takes the earlier instant; a
/// nonexistent one (DST gap) is read with the offset from before the gap, so 02:30 in a
/// 02:00 -> 03:00 gap is 03:30 new time (what the frontend's JS `Date` does).
pub fn resolve<Tz: TimeZone>(tz: &Tz, naive: NaiveDateTime) -> Option<DateTime<Utc>> {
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

/// Start of the due window `(start, now]`: the last check, but never older than
/// [`MAX_CATCH_UP`] (a resume after a long suspend must not fire stale instants) and never
/// after `now` (clock moved back).
pub fn window_start(last: DateTime<Utc>, now: DateTime<Utc>) -> DateTime<Utc> {
    last.min(now).max(now - MAX_CATCH_UP)
}

/// How long a scheduler may sleep before checking again.
pub fn sleep_for(next: Option<DateTime<Utc>>, now: DateTime<Utc>) -> Duration {
    next.map_or(MAX_SLEEP, |t| {
        (t - now).to_std().unwrap_or_default().min(MAX_SLEEP)
    })
}

/// Records new fires in `fired` and returns the payloads of the ones not seen before.
pub fn fresh<K: Hash + Eq + Clone, V>(fired: &mut HashSet<K>, due: Vec<(K, V)>) -> Vec<V> {
    due.into_iter()
        .filter(|(k, _)| fired.insert(k.clone()))
        .map(|(_, v)| v)
        .collect()
}

/// Scans every workspace file off the async threads with `scan`. `None` when the read
/// failed, so the caller keeps what it had.
pub async fn load<T: Send + 'static>(
    app: &AppHandle,
    what: &'static str,
    scan: fn(&[Workspace]) -> Vec<T>,
) -> Option<Vec<T>> {
    let app = app.clone();
    let scanned = tauri::async_runtime::spawn_blocking(move || {
        app.state::<WorkspaceStore>().list().map(|l| scan(&l))
    })
    .await;
    match scanned {
        Ok(Ok(entries)) => Some(entries),
        Ok(Err(e)) => {
            tracing::warn!("{what} scan failed: {e}");
            None
        }
        Err(e) => {
            tracing::warn!("{what} scan task failed: {e}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono_tz::{America::New_York, Europe::Istanbul};

    fn naive(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M").unwrap()
    }

    fn at(s: &str) -> DateTime<Utc> {
        resolve(&Istanbul, naive(s)).unwrap()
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

    #[test]
    fn window_is_capped_and_never_in_the_future() {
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
    }

    #[test]
    fn fired_set_reports_each_key_once() {
        let mut fired = HashSet::new();
        let due = vec![(("a", 1), "x"), (("a", 1), "dup"), (("b", 1), "y")];
        assert_eq!(fresh(&mut fired, due.clone()), ["x", "y"]);
        assert!(fresh(&mut fired, due).is_empty());
    }
}
