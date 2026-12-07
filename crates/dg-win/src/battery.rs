//! System battery and AC power status reader via Win32 `GetSystemPowerStatus`.

use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};

/// Normalized system battery and AC power snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BatteryStatus {
    pub percent: Option<u8>,
    pub is_charging: bool,
    pub on_ac_power: bool,
    pub has_battery: bool,
}

/// Parse raw `SYSTEM_POWER_STATUS` byte fields into a typed `BatteryStatus`.
#[must_use]
pub fn parse_power_status(
    ac_line_status: u8,
    battery_flag: u8,
    battery_life_percent: u8,
) -> BatteryStatus {
    let on_ac_power = ac_line_status == 1;
    let has_battery = (battery_flag & 128) == 0 && battery_flag != 255;
    let is_charging =
        has_battery && ((battery_flag & 8) != 0 || (on_ac_power && battery_life_percent < 100));
    let percent = if has_battery && battery_life_percent <= 100 {
        Some(battery_life_percent)
    } else {
        None
    };

    BatteryStatus {
        percent,
        is_charging,
        on_ac_power,
        has_battery,
    }
}

/// Query current Windows battery level and charging state.
#[must_use]
pub fn read_battery_status() -> Option<BatteryStatus> {
    let mut raw = SYSTEM_POWER_STATUS::default();
    // SAFETY: `raw` is a stack-allocated, properly aligned `SYSTEM_POWER_STATUS` struct
    // whose mutable pointer stays valid for the synchronous `GetSystemPowerStatus` call.
    #[allow(unsafe_code)]
    let ok = unsafe { GetSystemPowerStatus(&mut raw) }.is_ok();
    if !ok {
        return None;
    }
    Some(parse_power_status(
        raw.ACLineStatus,
        raw.BatteryFlag,
        raw.BatteryLifePercent,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_charging_laptop_battery() {
        let status = parse_power_status(1, 8, 76);
        assert_eq!(
            status,
            BatteryStatus {
                percent: Some(76),
                is_charging: true,
                on_ac_power: true,
                has_battery: true,
            }
        );
    }

    #[test]
    fn parses_discharging_laptop_battery() {
        let status = parse_power_status(0, 1, 52);
        assert_eq!(
            status,
            BatteryStatus {
                percent: Some(52),
                is_charging: false,
                on_ac_power: false,
                has_battery: true,
            }
        );
    }

    #[test]
    fn parses_desktop_without_battery() {
        let status = parse_power_status(1, 128, 255);
        assert_eq!(
            status,
            BatteryStatus {
                percent: None,
                is_charging: false,
                on_ac_power: true,
                has_battery: false,
            }
        );
    }

    #[test]
    fn read_battery_status_does_not_panic() {
        let _ = read_battery_status();
    }
}
