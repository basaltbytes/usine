use super::{AppState, ConfigurationRevisionSummary, DateTime, Local, NaiveDate, TimeZone, Utc};

pub(super) fn reference_today(state: &AppState) -> NaiveDate {
    if let Some(ms) = state.deterministic_now_ms
        && let Some(utc) = Utc.timestamp_millis_opt(ms).single()
    {
        return utc.date_naive();
    }
    Local::now().date_naive()
}

/// Formats an ISO-8601 revision timestamp into its day-group heading (`Today`, `Yesterday`, or
/// `DD Mon YYYY`).
pub(crate) fn revision_day_label(iso: &str, today: NaiveDate, use_utc: bool) -> String {
    let Ok(parsed) = DateTime::parse_from_rfc3339(iso) else {
        return "Unknown date".to_owned();
    };
    let date = if use_utc {
        parsed.with_timezone(&Utc).date_naive()
    } else {
        parsed.with_timezone(&Local).date_naive()
    };
    if date == today {
        return "Today".to_owned();
    }
    if today.pred_opt() == Some(date) {
        return "Yesterday".to_owned();
    }
    date.format("%d %b %Y").to_string()
}

pub(super) fn group_revisions_by_day<'a>(
    revisions: &'a [ConfigurationRevisionSummary],
    today: NaiveDate,
    use_utc: bool,
) -> Vec<(String, Vec<&'a ConfigurationRevisionSummary>)> {
    let mut groups: Vec<(String, Vec<&'a ConfigurationRevisionSummary>)> = Vec::new();
    for rev in revisions {
        let label = revision_day_label(&rev.time, today, use_utc);
        if let Some(last) = groups.last_mut()
            && last.0 == label
        {
            last.1.push(rev);
        } else {
            groups.push((label, vec![rev]));
        }
    }
    groups
}
