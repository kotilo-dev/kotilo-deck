//! Battery state from `/sys/class/power_supply/*` (the first `type == Battery` supply that
//! is not a peripheral). The parser is a pure function over a key lookup so it is testable
//! anywhere.

use std::fs;
use std::path::Path;

use crate::platform::{BatteryStat, PlatformError, Result};

const POWER_SUPPLY: &str = "/sys/class/power_supply";

/// `Ok(None)` when there is no battery (or no power_supply class at all).
pub fn battery() -> Result<Option<BatteryStat>> {
    battery_in(Path::new(POWER_SUPPLY))
}

fn battery_in(dir: &Path) -> Result<Option<BatteryStat>> {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(PlatformError::Os(format!("read {}: {e}", dir.display()))),
    };
    let mut paths: Vec<_> = entries.flatten().map(|e| e.path()).collect();
    paths.sort(); // BAT0 before BAT1
    let mut mains: Option<bool> = None;
    let mut first: Option<std::path::PathBuf> = None;
    for p in paths {
        let read = |key: &str| fs::read_to_string(p.join(key)).ok();
        let Some(type_) = read("type") else { continue };
        if let Some(on) = mains_online(&type_, read("online").as_deref()) {
            mains = Some(mains.unwrap_or(false) || on);
        } else if first.is_none() && is_battery(&type_, read("scope").as_deref()) {
            // Only a battery that parses counts (an unreadable one falls through to the next).
            if parse_battery(read, None).is_some() {
                first = Some(p.clone());
            }
        }
    }
    // The mains answer is only known after the full scan, so parse the battery last.
    Ok(first.and_then(|p| parse_battery(|k| fs::read_to_string(p.join(k)).ok(), mains)))
}

/// `Some(online)` for a mains-like supply (`Mains`, `USB*`), `None` for anything else.
pub fn mains_online(type_: &str, online: Option<&str>) -> Option<bool> {
    let t = type_.trim().to_ascii_lowercase();
    (t == "mains" || t.starts_with("usb")).then(|| online.is_some_and(|o| o.trim() == "1"))
}

/// A system battery: `type` is "Battery" and `scope` is not "Device" (mice, headsets).
pub fn is_battery(type_: &str, scope: Option<&str>) -> bool {
    type_.trim().eq_ignore_ascii_case("battery")
        && !scope.is_some_and(|s| s.trim().eq_ignore_ascii_case("device"))
}

fn num(read: &impl Fn(&str) -> Option<String>, key: &str) -> Option<f64> {
    let v = read(key)?.trim().parse::<f64>().ok()?;
    v.is_finite().then_some(v)
}

fn positive_secs(v: f64) -> Option<u64> {
    (v.is_finite() && v > 0.0).then_some(v as u64)
}

/// `read(key)` returns the raw content of `<supply>/<key>`.
/// `on_ac` is the status-based guess (charging / Full / Not charging); [`with_mains`]
/// overrides it when a mains supply exists. `_mains` is reserved for callers that already
/// know the answer.
pub fn parse_battery(
    read: impl Fn(&str) -> Option<String>,
    mains: Option<bool>,
) -> Option<BatteryStat> {
    let percent = num(&read, "capacity")?.clamp(0.0, 100.0) as f32;
    let status = read("status").unwrap_or_default();
    let status = status.trim();
    let charging = status.eq_ignore_ascii_case("charging");
    let seconds_left = if status.eq_ignore_ascii_case("discharging") {
        num(&read, "time_to_empty_now")
            .and_then(positive_secs)
            .or_else(|| {
                // energy (uWh) / power (uW), or charge (uAh) / current (uA): hours -> seconds.
                let ratio = |n: &str, d: &str| Some(num(&read, n)? / num(&read, d)?);
                let hours = ratio("energy_now", "power_now")
                    .or_else(|| ratio("charge_now", "current_now"))?;
                positive_secs(hours * 3600.0)
            })
    } else {
        None
    };
    let on_ac = mains.unwrap_or(
        charging
            || status.eq_ignore_ascii_case("full")
            || status.eq_ignore_ascii_case("not charging"),
    );
    Some(BatteryStat {
        percent,
        charging,
        on_ac,
        seconds_left,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn parse(pairs: &[(&str, &str)]) -> Option<BatteryStat> {
        let m: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), format!("{v}\n")))
            .collect();
        parse_battery(|k| m.get(k).cloned(), None)
    }

    #[test]
    fn charging_has_no_estimate() {
        let b = parse(&[
            ("capacity", "80"),
            ("status", "Charging"),
            ("time_to_empty_now", "500"),
        ])
        .unwrap();
        assert_eq!(b.percent, 80.0);
        assert!(b.charging);
        assert_eq!(b.seconds_left, None);
    }

    #[test]
    fn full_is_not_charging() {
        let b = parse(&[("capacity", "100"), ("status", "Full")]).unwrap();
        assert!(!b.charging);
        assert_eq!(b.seconds_left, None);
    }

    #[test]
    fn discharging_prefers_time_to_empty() {
        let b = parse(&[
            ("capacity", "50"),
            ("status", "Discharging"),
            ("time_to_empty_now", "3600"),
            ("energy_now", "1"),
            ("power_now", "1"),
        ])
        .unwrap();
        assert_eq!(b.seconds_left, Some(3600));
    }

    #[test]
    fn discharging_falls_back_to_energy_over_power() {
        let b = parse(&[
            ("capacity", "50"),
            ("status", "Discharging"),
            ("energy_now", "20000000"),
            ("power_now", "10000000"),
        ])
        .unwrap();
        assert_eq!(b.seconds_left, Some(7200));
        let c = parse(&[
            ("capacity", "50"),
            ("status", "Discharging"),
            ("charge_now", "3000000"),
            ("current_now", "1500000"),
        ])
        .unwrap();
        assert_eq!(c.seconds_left, Some(7200));
    }

    #[test]
    fn missing_or_zero_data_is_none() {
        assert_eq!(parse(&[("status", "Discharging")]), None, "no capacity");
        let b = parse(&[
            ("capacity", "5"),
            ("status", "Discharging"),
            ("energy_now", "1000"),
            ("power_now", "0"),
        ])
        .unwrap();
        assert_eq!(b.seconds_left, None, "zero power");
        assert_eq!(parse(&[("capacity", "150")]).unwrap().percent, 100.0);
    }

    #[test]
    fn on_ac_falls_back_to_status() {
        let on = |status| {
            parse(&[("capacity", "50"), ("status", status)])
                .unwrap()
                .on_ac
        };
        assert!(on("Charging"));
        assert!(on("Full"));
        assert!(on("Not charging"));
        assert!(!on("Discharging"));
    }

    #[test]
    fn mains_answer_overrides_status() {
        let m: HashMap<String, String> = [("capacity", "50\n"), ("status", "Discharging\n")]
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let read = |k: &str| m.get(k).cloned();
        assert!(parse_battery(read, Some(true)).unwrap().on_ac);
        assert!(!parse_battery(read, Some(false)).unwrap().on_ac);
    }

    #[test]
    fn mains_supplies() {
        assert_eq!(mains_online("Mains\n", Some("1\n")), Some(true));
        assert_eq!(mains_online("Mains", Some("0")), Some(false));
        assert_eq!(mains_online("USB", Some("1")), Some(true));
        assert_eq!(mains_online("USB_C", None), Some(false));
        assert_eq!(mains_online("Battery", Some("1")), None);
    }

    #[test]
    fn battery_type_and_scope() {
        assert!(is_battery("Battery\n", None));
        assert!(is_battery("Battery", Some("System\n")));
        assert!(!is_battery("Mains", None));
        assert!(!is_battery("Battery", Some("Device\n")));
    }

    #[test]
    fn missing_class_dir_is_no_battery() {
        assert_eq!(battery_in(Path::new("/definitely/not/here")).unwrap(), None);
    }
}
