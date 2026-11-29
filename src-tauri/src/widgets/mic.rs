//! Microphone widget backend (capability `microphone`): the default capture device's level,
//! mute and device list. Same shape as `audio`, but deck-only: remote unmuting would be an
//! eavesdropping risk, so nothing here is on the LAN allowlist and `mic://state` is never
//! forwarded to LAN browsers (`lan::allowlist`, `lan::events`).
//!
//! `mic_subscribe` is ref-counted: while subscribed an OS watcher pushes `mic://state` on
//! level/mute/device changes (debounced, no polling).

use tauri::{AppHandle, Emitter, Manager};

use super::watch::{self, blocking, Live, Owner, Subscription};
use crate::platform::{self, MicState, PlatformError};

pub const EVENT_STATE: &str = "mic://state";

#[derive(Default)]
pub struct MicHub(Subscription<Live>);

impl MicHub {
    /// Called on webview (re)load; see `system::Sampler::reset`.
    pub fn reset(&self) {
        let n = self.0.reset();
        if n > 0 {
            tracing::debug!(subscribers = n, "page load: resetting mic watcher");
        }
    }
}

fn to_level(v: f64) -> platform::Result<f32> {
    platform::unit_level(v).ok_or_else(|| PlatformError::Os("level must be a number".into()))
}

#[tauri::command]
pub async fn mic_state() -> Result<MicState, String> {
    blocking(|| platform::current().mic_state()).await
}

#[tauri::command]
pub async fn mic_set_level(level: f64) -> Result<(), String> {
    blocking(move || platform::current().set_mic_level(to_level(level)?)).await
}

#[tauri::command]
pub async fn mic_set_muted(muted: bool) -> Result<(), String> {
    blocking(move || platform::current().set_mic_muted(muted)).await
}

#[tauri::command]
pub async fn mic_set_default_device(id: String) -> Result<(), String> {
    blocking(move || platform::current().set_default_mic_device(&id)).await
}

fn start(app: AppHandle) -> Option<Live> {
    watch::start(
        "mic",
        |on_change| platform::current().watch_mic(on_change),
        move || match platform::current().mic_state() {
            Ok(s) => {
                let _ = app.emit(EVENT_STATE, s);
            }
            Err(e) => tracing::debug!("mic state after change: {e}"),
        },
    )
}

/// Starting/stopping the watcher registers/unregisters COM callbacks, so it runs on the
/// blocking pool rather than an async worker.
#[tauri::command]
pub async fn mic_subscribe(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let hub = app.state::<MicHub>();
        hub.0.subscribe_as(Owner::Deck, || start(app.clone()));
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn mic_unsubscribe(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<MicHub>().0.unsubscribe_as(Owner::Deck)
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn level_clamps_and_rejects_nan() {
        assert_eq!(to_level(2.0).unwrap(), 1.0);
        assert_eq!(to_level(-1.0).unwrap(), 0.0);
        assert!(to_level(f64::NAN).is_err());
    }

    #[test]
    fn hub_reset_on_empty_is_noop() {
        let hub = MicHub::default();
        hub.reset();
        assert_eq!(hub.0.count(), 0);
    }
}
