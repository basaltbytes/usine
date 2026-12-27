//! When a scheduled loop runs, in words.

use serde_json::Value;

/// Returns when the loop of a scheduled run starts, from the tick in its event payload. The time
/// zone follows if it isn't `viewer_zone`.
pub(super) fn schedule_words(payload: &Value, viewer_zone: Option<&str>) -> Option<String> {
    let tick = payload.get("tick")?;
    let cron = tick.get("cron")?.as_str()?;
    let words = cron_words(cron).unwrap_or_else(|| cron.to_owned());
    let zone = tick.get("tz").and_then(Value::as_str);
    Some(match zone.filter(|zone| Some(*zone) != viewer_zone) {
        Some(zone) => format!("{words} ({zone})"),
        None => words,
    })
}

fn cron_words(cron: &str) -> Option<String> {
    let fields: Vec<&str> = cron.split_whitespace().collect();
    let &[minute, hour, "*", "*", weekday] = fields.as_slice() else {
        return None;
    };
    if let Some(step) = minute.strip_prefix("*/") {
        let step = number(step, 1..=59)?;
        // Another step starts again at each full hour, so its runs aren't evenly spaced.
        let every_day = hour == "*" && weekday == "*";
        return (every_day && 60 % step == 0).then(|| match step {
            1 => "Every minute".to_owned(),
            _ => format!("Every {step} minutes"),
        });
    }
    let minute = number(minute, 0..=59)?;
    if hour == "*" {
        return (weekday == "*").then(|| format!("Every hour at :{minute:02}"));
    }
    let hour = number(hour, 0..=23)?;
    let days = match weekday {
        "*" => "Every day",
        "1-5" | "MON-FRI" | "mon-fri" => "Weekdays",
        day => weekday_name(day)?,
    };
    Some(format!("{days} at {hour:02}:{minute:02}"))
}

fn number(field: &str, range: std::ops::RangeInclusive<u32>) -> Option<u32> {
    field.parse().ok().filter(|n| range.contains(n))
}

fn weekday_name(field: &str) -> Option<&'static str> {
    Some(match field.to_ascii_uppercase().as_str() {
        "0" | "7" | "SUN" => "Sundays",
        "1" | "MON" => "Mondays",
        "2" | "TUE" => "Tuesdays",
        "3" | "WED" => "Wednesdays",
        "4" | "THU" => "Thursdays",
        "5" | "FRI" => "Fridays",
        "6" | "SAT" => "Saturdays",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::schedule_words;
    use serde_json::json;

    /// Catches a schedule that says another time than the loop's, and an expression that the words
    /// can't say in full but do anyway.
    #[test]
    fn a_schedule_reads_as_words_only_when_they_say_all_of_it() {
        for (cron, words) in [
            ("50 15 * * *", "Every day at 15:50"),
            ("5 9 * * 1-5", "Weekdays at 09:05"),
            ("50 15 * * 1", "Mondays at 15:50"),
            ("0 8 * * 0", "Sundays at 08:00"),
            ("50 * * * *", "Every hour at :50"),
            ("*/15 * * * *", "Every 15 minutes"),
            ("*/25 * * * *", "*/25 * * * *"),
            ("*/15 9 * * *", "*/15 9 * * *"),
            ("50 * * * 1", "50 * * * 1"),
            ("0 8 1 * *", "0 8 1 * *"),
            ("0 8,20 * * *", "0 8,20 * * *"),
        ] {
            let payload = json!({ "tick": { "cron": cron, "tz": "Europe/Paris" } });
            let said = schedule_words(&payload, Some("Europe/Paris"));
            assert_eq!(said.as_deref(), Some(words), "{cron}");
        }
    }

    #[test]
    fn a_schedule_in_another_time_zone_names_it() {
        let payload = json!({ "tick": { "cron": "50 15 * * *", "tz": "Asia/Tokyo" } });
        assert_eq!(
            schedule_words(&payload, Some("Europe/Paris")).as_deref(),
            Some("Every day at 15:50 (Asia/Tokyo)")
        );
    }
}
