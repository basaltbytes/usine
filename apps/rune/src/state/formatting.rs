//! Display labels for workers, times, usage, and costs.

use chrono::{DateTime, Utc};
use usine_rune_core::transcript::duration_label as core_duration_label;

pub fn machine_provider_label(tag: &str) -> &str {
    match tag {
        "hetzner" => "Hetzner",
        "boat" => "Boat",
        other => other,
    }
}

/// Formats an ISO-8601 timestamp as a compact human-readable relative label.
pub fn relative_time(iso: &str) -> String {
    let Ok(parsed) = DateTime::parse_from_rfc3339(iso) else {
        return iso.to_owned();
    };
    let delta = Utc::now().signed_duration_since(parsed.with_timezone(&Utc));
    let secs = delta.num_seconds();
    if secs < 0 {
        return "just now".to_owned();
    }
    if secs < 45 {
        return "just now".to_owned();
    }
    let mins = secs / 60;
    if mins < 60 {
        return format!("{mins}m ago");
    }
    let hours = mins / 60;
    if hours < 24 {
        return format!("{hours}h ago");
    }
    let days = hours / 24;
    if days < 30 {
        return format!("{days}d ago");
    }
    parsed.format("%Y-%m-%d").to_string()
}

/// Formats an ISO-8601 timestamp as compact elapsed shorthand (`now`, `12m`, `3h`, `4d`) matching
/// `apps/web/src/lib/strings.ts::elapsedLabel`.
pub fn elapsed_label(iso: &str) -> String {
    let Ok(parsed) = DateTime::parse_from_rfc3339(iso) else {
        return iso.to_owned();
    };
    let secs = Utc::now()
        .signed_duration_since(parsed.with_timezone(&Utc))
        .num_seconds()
        .max(0);
    if secs < 60 {
        return "now".to_owned();
    }
    let mins = secs / 60;
    if mins < 60 {
        return format!("{mins}m");
    }
    let hours = mins / 60;
    if hours < 24 {
        return format!("{hours}h");
    }
    format!("{}d", hours / 24)
}

/// Formats an ISO-8601 timestamp as short day + 24h clock (`09 Dec 21:30`) in local time.
pub fn day_time_label(iso: &str) -> String {
    let Ok(parsed) = DateTime::parse_from_rfc3339(iso) else {
        return iso.to_owned();
    };
    let local = parsed.with_timezone(&chrono::Local);
    local.format("%d %b %H:%M").to_string()
}

/// Formats an ISO-8601 timestamp for hover tooltips (`YYYY-MM-DD HH:MM`) in local time.
pub fn full_time_label(iso: &str) -> String {
    let Ok(parsed) = DateTime::parse_from_rfc3339(iso) else {
        return iso.to_owned();
    };
    let local = parsed.with_timezone(&chrono::Local);
    local.format("%Y-%m-%d %H:%M").to_string()
}

/// Formats an ISO-8601 timestamp as local 24h clock (`HH:MM`).
pub fn clock_label(iso: &str) -> String {
    let Ok(parsed) = DateTime::parse_from_rfc3339(iso) else {
        return iso.to_owned();
    };
    let local = parsed.with_timezone(&chrono::Local);
    local.format("%H:%M").to_string()
}

/// Formats an ISO-8601 timestamp as local 24h clock with seconds (`HH:MM:SS`).
pub fn clock_seconds_label(iso: &str) -> String {
    let Ok(parsed) = DateTime::parse_from_rfc3339(iso) else {
        return iso.to_owned();
    };
    let local = parsed.with_timezone(&chrono::Local);
    local.format("%H:%M:%S").to_string()
}

/// Formats milliseconds matching `apps/web/src/lib/strings.ts::durationLabel`
/// (`25s`, `22 min`, `1 h 4 min`).
pub fn duration_label_web(ms: u64) -> String {
    core_duration_label(ms.min(i64::MAX as u64) as i64)
}

/// Formats milliseconds as a compact tabular duration (e.g. `42s`, `3m 12s`, `1h 04m`).
pub fn format_duration_ms(ms: u64) -> String {
    if ms == 0 {
        return "—".to_owned();
    }
    let total_secs = ms / 1000;
    if total_secs < 60 {
        return format!("{total_secs}s");
    }
    let mins = total_secs / 60;
    let secs = total_secs % 60;
    if mins < 60 {
        return format!("{mins}m {secs:02}s");
    }
    let hours = mins / 60;
    let rem_mins = mins % 60;
    format!("{hours}h {rem_mins:02}m")
}

/// Formats token counts compactly (`840`, `18.4k`, `1.2M`).
pub fn format_tokens(n: u64) -> String {
    if n == 0 {
        return "—".to_owned();
    }
    if n < 1_000 {
        return n.to_string();
    }
    if n < 1_000_000 {
        return format!("{:.1}k", n as f64 / 1_000.0);
    }
    format!("{:.2}M", n as f64 / 1_000_000.0)
}

/// Formats USD cost with optional estimate tilde (`$0.42`, `~$1.28`).
pub fn format_cost(usd: f64, estimate: bool) -> String {
    let prefix = if estimate { "~$" } else { "$" };
    if usd < 0.01 && usd > 0.0 {
        format!("{prefix}{usd:.4}")
    } else {
        format!("{prefix}{usd:.2}")
    }
}

/// Formats an integer with a comma between thousands (`1234` -> `1,234`).
pub fn format_int(n: u64) -> String {
    group_digits(&n.to_string())
}

/// Writes a comma between the thousands of a whole number's `digits`.
pub(crate) fn group_digits(digits: &str) -> String {
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}
