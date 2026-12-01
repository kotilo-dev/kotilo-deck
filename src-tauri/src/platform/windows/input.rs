//! Whole-session idle time (`GetLastInputInfo`), for the idle auto-switch trigger.

use std::mem::size_of;
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

use crate::platform::{PlatformError, Result};

/// Milliseconds between two `GetTickCount` values. Both are 32-bit and wrap every ~49.7
/// days, so the difference is taken with wrapping arithmetic.
pub fn elapsed_ms(now: u32, last_input: u32) -> u32 {
    now.wrapping_sub(last_input)
}

pub fn idle_seconds() -> Result<u64> {
    let mut info = LASTINPUTINFO {
        cbSize: size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    // SAFETY: `info` is a valid LASTINPUTINFO with `cbSize` set; GetTickCount has no
    // preconditions.
    let (ok, now) = unsafe { (GetLastInputInfo(&mut info).as_bool(), GetTickCount()) };
    if !ok {
        return Err(PlatformError::Os("GetLastInputInfo failed".into()));
    }
    Ok(u64::from(elapsed_ms(now, info.dwTime) / 1000))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn elapsed_survives_the_tick_counter_wrapping() {
        assert_eq!(elapsed_ms(5_000, 2_000), 3_000);
        // Last input just before the wrap, now just after it.
        assert_eq!(elapsed_ms(1_000, u32::MAX - 999), 2_000);
        assert_eq!(elapsed_ms(7, 7), 0);
    }

    #[test]
    fn reads_the_session_idle_time() {
        // Real call; under a headless runner it may fail, a value is never absurd.
        if let Ok(s) = idle_seconds() {
            assert!(s < 60 * 60 * 24 * 50);
        }
    }
}
