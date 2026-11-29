//! Battery state via `GetSystemPowerStatus`.

use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};

use crate::platform::{BatteryStat, PlatformError, Result};

pub fn battery() -> Result<Option<BatteryStat>> {
    let mut st = SYSTEM_POWER_STATUS::default();
    // SAFETY: `st` is a valid out-pointer for the duration of the call.
    unsafe { GetSystemPowerStatus(&mut st) }
        .map_err(|e| PlatformError::Os(format!("GetSystemPowerStatus: {e}")))?;
    Ok(map_status(
        st.ACLineStatus,
        st.BatteryFlag,
        st.BatteryLifePercent,
        st.BatteryLifeTime,
    ))
}

/// Maps the raw `SYSTEM_POWER_STATUS` fields. `None` = no battery or unknown state.
pub fn map_status(ac_line: u8, flag: u8, percent: u8, life_secs: u32) -> Option<BatteryStat> {
    // 128 = no system battery, 255 = status unknown.
    if flag == 128 || flag == 255 || percent > 100 {
        return None;
    }
    Some(BatteryStat {
        percent: f32::from(percent),
        charging: ac_line == 1 && flag & 8 != 0,
        on_ac: ac_line == 1,
        seconds_left: (life_secs != u32::MAX).then_some(u64::from(life_secs)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_battery_or_unknown_is_none() {
        assert_eq!(map_status(1, 128, 255, u32::MAX), None);
        assert_eq!(map_status(255, 255, 255, u32::MAX), None);
        assert_eq!(map_status(0, 1, 255, u32::MAX), None, "percent unknown");
    }

    #[test]
    fn discharging_has_time_left() {
        let b = map_status(0, 1, 63, 7200).unwrap();
        assert_eq!(b.percent, 63.0);
        assert!(!b.charging);
        assert!(!b.on_ac);
        assert_eq!(b.seconds_left, Some(7200));
    }

    #[test]
    fn charging_needs_ac_and_flag() {
        let b = map_status(1, 8 | 2, 40, u32::MAX).unwrap();
        assert!(b.charging);
        assert!(b.on_ac);
        assert_eq!(b.seconds_left, None);
        assert!(
            !map_status(1, 1, 100, u32::MAX).unwrap().charging,
            "full on AC"
        );
        assert!(map_status(1, 1, 100, u32::MAX).unwrap().on_ac);
        assert!(!map_status(0, 8, 40, 100).unwrap().charging);
    }

    /// Real OS call: must not fail whether or not the machine has a battery.
    #[test]
    #[ignore]
    fn real_battery() {
        eprintln!("{:?}", battery().unwrap());
    }
}
