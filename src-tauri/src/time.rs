use chrono::{Local, NaiveDate, TimeZone};
use dg_core::UtcMs;

pub fn midnight(date: NaiveDate) -> Result<UtcMs, String> {
    // In some time zones a forward transition skips local midnight.
    let start = date.and_hms_opt(0, 0, 0).ok_or("invalid date")?;
    for minutes in 0..=1440 {
        if let Some(t) = Local
            .from_local_datetime(&(start + chrono::Duration::minutes(minutes)))
            .earliest()
        {
            return Ok(UtcMs(t.timestamp_millis()));
        }
    }
    Err("no local day boundary".into())
}
