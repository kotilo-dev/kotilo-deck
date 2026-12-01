//! Idle auto-switch backend (SPEC §4.1, DECISIONS 17 pattern): whole-session idle time is read
//! through `Platform::idle_seconds` by one backend thread that exists only while the deck page is
//! subscribed. It wakes once a second (a cheap atomic check) and reads the idle time only while
//! the deck window is visible. The page never polls: the thread emits `idle://state` for the
//! first reading after (re)subscribing and then only when the highest crossed threshold changes
//! (including back to active).
//!
//! The deck page is the only owner (a LAN browser never evaluates idle rules, so the `idle_*`
//! commands are not on the LAN allowlist and `idle://state` is host-only).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::platform::{self, PlatformError};
use crate::widgets::watch::{Owner, Subscription};

pub const EVENT_STATE: &str = "idle://state";
const POLL_INTERVAL: Duration = Duration::from_secs(1);
/// More thresholds than this are ignored (one per configured rule is the real use).
const MAX_THRESHOLDS: usize = 32;

/// `level` is the highest crossed threshold in seconds, `null` when the computer is active.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdleState {
    pub level: Option<u32>,
    pub seconds: u64,
}

/// The highest threshold that is `<= seconds`.
pub fn level_for(thresholds: &[u32], seconds: u64) -> Option<u32> {
    thresholds
        .iter()
        .copied()
        .filter(|t| u64::from(*t) <= seconds)
        .max()
}

/// Sorted, de-duplicated, zero-free, capped.
fn normalize(mut thresholds: Vec<u32>) -> Vec<u32> {
    thresholds.retain(|t| *t > 0);
    thresholds.sort_unstable();
    thresholds.dedup();
    thresholds.truncate(MAX_THRESHOLDS);
    thresholds
}

/// Turns raw idle readings into change-only states. Starts "unknown", so the first reading
/// after every (re)subscribe is always reported: the page may have missed the way back to
/// active while it was unsubscribed or the thresholds were being replaced.
struct Tracker {
    last: Option<Option<u32>>,
}

impl Tracker {
    fn new() -> Self {
        Self { last: None }
    }

    fn update(&mut self, thresholds: &[u32], seconds: u64) -> Option<IdleState> {
        let level = level_for(thresholds, seconds);
        if self.last == Some(level) {
            return None;
        }
        self.last = Some(level);
        Some(IdleState { level, seconds })
    }
}

#[derive(Default)]
pub struct IdleWatcher {
    sub: Subscription<Sender<()>>,
    thresholds: Arc<Mutex<Vec<u32>>>,
    /// The deck page holds its (single) subscription.
    deck: AtomicBool,
}

fn spawn_watcher(app: AppHandle, thresholds: Arc<Mutex<Vec<u32>>>) -> Option<Sender<()>> {
    let (tx, rx) = mpsc::channel::<()>();
    let res = std::thread::Builder::new()
        .name("idle-watcher".into())
        .spawn(move || {
            tracing::debug!("idle watcher started");
            let mut tracker = Tracker::new();
            let mut warned = false;
            // A disconnect (sender dropped) ends the loop at once.
            while let Err(RecvTimeoutError::Timeout) = rx.recv_timeout(POLL_INTERVAL) {
                // Hidden deck: nothing to switch. The first poll after showing catches up.
                if !crate::window::is_deck_visible() {
                    continue;
                }
                let seconds = match platform::current().idle_seconds() {
                    Ok(s) => s,
                    Err(e) => {
                        if !warned {
                            warned = true;
                            tracing::warn!("idle time unavailable: {e}");
                        }
                        continue;
                    }
                };
                let th = thresholds.lock().unwrap_or_else(|p| p.into_inner()).clone();
                if let Some(state) = tracker.update(&th, seconds) {
                    let _ = app.emit(EVENT_STATE, state);
                }
            }
            tracing::debug!("idle watcher stopped");
        });
    match res {
        Ok(_) => Some(tx),
        Err(e) => {
            tracing::warn!("cannot start idle watcher: {e}");
            None
        }
    }
}

/// Whether this OS can report idle time (probe; nothing keeps running).
fn supported() -> bool {
    !matches!(
        platform::current().idle_seconds(),
        Err(PlatformError::Unsupported(_))
    )
}

impl IdleWatcher {
    /// Drops the deck subscription on every deck page load (a reload never runs cleanup).
    pub fn reset(&self) {
        if self.deck.swap(false, Ordering::SeqCst) {
            self.sub.reset();
            tracing::debug!("page load: resetting idle watcher");
        }
    }

    /// Sets the thresholds and starts the thread on the first call; calling again while
    /// subscribed only replaces the thresholds (the next poll re-evaluates).
    fn subscribe(&self, app: AppHandle, thresholds: Vec<u32>) -> bool {
        if !supported() {
            return false;
        }
        let thresholds = normalize(thresholds);
        if thresholds.is_empty() {
            return true;
        }
        *self.thresholds.lock().unwrap_or_else(|p| p.into_inner()) = thresholds;
        if !self.deck.swap(true, Ordering::SeqCst) {
            let shared = self.thresholds.clone();
            self.sub
                .subscribe_as(Owner::Deck, || spawn_watcher(app, shared));
        }
        true
    }

    fn unsubscribe(&self) {
        if self.deck.swap(false, Ordering::SeqCst) {
            self.sub.unsubscribe_as(Owner::Deck);
        }
    }
}

/// Starts watching for the given idle thresholds (seconds). Returns whether this system can
/// report idle time at all.
#[tauri::command]
pub async fn idle_subscribe(
    app: AppHandle,
    watcher: State<'_, IdleWatcher>,
    thresholds: Vec<u32>,
) -> Result<bool, String> {
    Ok(watcher.subscribe(app, thresholds))
}

#[tauri::command]
pub async fn idle_unsubscribe(watcher: State<'_, IdleWatcher>) -> Result<(), String> {
    watcher.unsubscribe();
    Ok(())
}

/// For the settings window, which only needs to know whether to show the rule type as usable.
#[tauri::command]
pub async fn idle_supported() -> Result<bool, String> {
    Ok(supported())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn level_is_the_highest_crossed_threshold() {
        let th = [300, 1800];
        assert_eq!(level_for(&th, 0), None);
        assert_eq!(level_for(&th, 299), None);
        assert_eq!(level_for(&th, 300), Some(300));
        assert_eq!(level_for(&th, 1799), Some(300));
        assert_eq!(level_for(&th, 1800), Some(1800));
        assert_eq!(level_for(&th, 99_999), Some(1800));
        assert_eq!(level_for(&[], 99_999), None);
    }

    #[test]
    fn normalize_sorts_dedups_and_drops_zero() {
        assert_eq!(normalize(vec![600, 0, 60, 600]), vec![60, 600]);
        assert_eq!(normalize((1..=100).collect()).len(), MAX_THRESHOLDS);
    }

    #[test]
    fn tracker_emits_only_on_level_changes() {
        let th = [300, 1800];
        let mut t = Tracker::new();
        // The first reading is always reported, even when active.
        assert_eq!(
            t.update(&th, 10),
            Some(IdleState {
                level: None,
                seconds: 10
            })
        );
        assert_eq!(t.update(&th, 299), None);
        assert_eq!(
            t.update(&th, 300),
            Some(IdleState {
                level: Some(300),
                seconds: 300
            })
        );
        assert_eq!(t.update(&th, 301), None);
        assert_eq!(t.update(&th, 1500), None);
        assert_eq!(t.update(&th, 1800).unwrap().level, Some(1800));
        assert_eq!(t.update(&th, 5000), None);
        // Input again: back to active, once.
        assert_eq!(
            t.update(&th, 0),
            Some(IdleState {
                level: None,
                seconds: 0
            })
        );
        assert_eq!(t.update(&th, 1), None);
    }

    #[test]
    fn a_fresh_tracker_reports_the_way_back_to_active() {
        // Thresholds changed mid-idle: the old thread is gone, the new one starts unknown and
        // reports "active" even though the level is `None`.
        let mut t = Tracker::new();
        assert_eq!(
            t.update(&[300], 2),
            Some(IdleState {
                level: None,
                seconds: 2
            })
        );
    }

    #[test]
    fn tracker_follows_threshold_changes() {
        let mut t = Tracker::new();
        assert_eq!(t.update(&[600], 400).unwrap().level, None);
        assert_eq!(t.update(&[600], 401), None);
        // The user shortened the rule while 400 s idle.
        assert_eq!(t.update(&[300], 401).unwrap().level, Some(300));
    }

    #[test]
    fn state_serialises_for_the_page() {
        let v = serde_json::to_value(IdleState {
            level: None,
            seconds: 4,
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({"level": null, "seconds": 4}));
    }
}
