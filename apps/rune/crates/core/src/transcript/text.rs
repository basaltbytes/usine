//! Pure text, checkpoint, event preview, timestamp, and unified diff helpers for transcript
//! reading and PR diff rendering.

use chrono::{DateTime, Local, TimeZone};
use serde_json::Value;

use crate::api::types::AgentBrain;

const MARKERS: [(&str, Option<AnswerMarker>); 4] = [
    ("[usine:blocked]", Some(AnswerMarker::Blocked)),
    ("[usine:question]", Some(AnswerMarker::Question)),
    ("[usine:failed]", None),
    ("[usine:provider-capacity]", None),
];

const LABEL_LENGTH: usize = 32;
const CLAUSE_LENGTH: usize = 12;

/// Reserved opening answer marker emitted by an agent for operator attention.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnswerMarker {
    Blocked,
    Question,
}

/// Returns the `Blocked` or `Question` marker at the start of an agent message, or `None`.
pub fn answer_marker(text: &str) -> Option<AnswerMarker> {
    let trimmed = text.trim_start();
    for (prefix, marker) in MARKERS {
        if trimmed.starts_with(prefix) {
            return marker;
        }
    }
    None
}

/// Strips any leading reserved `[usine:...]` answer marker and leading whitespace.
pub fn without_marker(text: &str) -> &str {
    let trimmed = text.trim_start();
    for (prefix, _) in MARKERS {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            return rest.trim_start();
        }
    }
    trimmed
}

/// Returns text normalized for duplicate detection, ignoring reserved markers and whitespace runs.
pub fn comparable_text(text: &str) -> String {
    without_marker(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Returns Markdown rendered as single-line plain text without fenced code blocks.
pub fn preview_text(text: &str) -> String {
    strip_fenced_code_blocks(text)
        .split('\n')
        .map(plain_line)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Returns a message's first sentence as plain text without code blocks or Markdown syntax.
///
/// If the first non-empty line has no sentence-ending punctuation, returns the whole line.
pub fn checkpoint_text(text: &str) -> String {
    let stripped = strip_fenced_code_blocks(without_marker(text));
    let Some(first) = stripped
        .split('\n')
        .map(plain_line)
        .find(|line| !line.is_empty())
    else {
        return String::new();
    };
    first_sentence(&first).to_owned()
}

/// Shortens `sentence` to at most 32 characters without cutting a word: returns its first clause
/// when that fits in `12..=32` characters, otherwise its leading words followed by `…`.
pub fn checkpoint_label(sentence: &str) -> String {
    if sentence.chars().count() <= LABEL_LENGTH {
        return sentence.to_owned();
    }
    if let Some(clause) = first_clause(sentence) {
        let len = clause.chars().count();
        if (CLAUSE_LENGTH..=LABEL_LENGTH).contains(&len) {
            return clause.to_owned();
        }
    }
    let prefix_end = byte_index_at_char(sentence, LABEL_LENGTH + 1);
    let prefix = &sentence[..prefix_end];
    let words = match prefix.rfind(' ') {
        Some(boundary) if boundary > 0 => &sentence[..boundary],
        _ => sentence.split(' ').next().unwrap_or(sentence),
    };
    let trimmed = words.trim_end_matches(|c: char| {
        c.is_whitespace() || matches!(c, ',' | ';' | ':' | '.' | '—' | '–' | '-')
    });
    format!("{trimmed}…")
}

/// Returns a concise summary of what opened a run from its loop name and triggering event payload.
pub fn event_preview(loop_name: &str, payload: &Value) -> String {
    let Some(obj) = payload.as_object() else {
        return format!("Opened by {loop_name}");
    };
    let Some(number) = obj.get("number").and_then(Value::as_u64) else {
        return format!("Opened by {loop_name}");
    };
    let Some(_title) = obj.get("title").and_then(Value::as_str) else {
        return format!("Opened by {loop_name}");
    };
    let Some(url) = obj.get("url").and_then(Value::as_str) else {
        return format!("Opened by {loop_name}");
    };
    let Some(state) = obj.get("state").and_then(Value::as_str) else {
        return format!("Opened by {loop_name}");
    };

    let kind = if url.contains("/pull/") {
        "pull request"
    } else {
        "issue"
    };
    let state_lower = state.to_lowercase();
    let labels: Vec<&str> = obj
        .get("labels")
        .and_then(|l| l.get("nodes"))
        .and_then(Value::as_array)
        .map(|nodes| {
            nodes
                .iter()
                .filter_map(|node| node.get("name").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();

    if labels.is_empty() {
        format!("{loop_name} matched {kind} #{number}: {state_lower}")
    } else {
        format!(
            "{loop_name} matched {kind} #{number}: {state_lower}, labeled {}",
            labels.join(", ")
        )
    }
}

/// One parsed line of a unified diff patch for PR and file diff viewers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DiffLine {
    HunkHeader {
        text: String,
    },
    Added {
        new_line: u64,
        text: String,
    },
    Removed {
        old_line: u64,
        text: String,
    },
    Context {
        old_line: u64,
        new_line: u64,
        text: String,
    },
    Meta {
        text: String,
    },
}

/// Parses a unified diff patch string into structured lines with old/new line numbers.
pub fn parse_unified_diff(patch: &str) -> Vec<DiffLine> {
    if patch.is_empty() {
        return Vec::new();
    }
    let mut lines = Vec::new();
    let mut old_line: u64 = 0;
    let mut new_line: u64 = 0;
    let mut in_hunk = false;

    // A standard unified diff ends with a trailing newline; strip that single terminator so we
    // don't emit a phantom blank context line at the bottom of the hunk.
    let trimmed_patch = patch
        .strip_suffix("\r\n")
        .or_else(|| patch.strip_suffix('\n'))
        .unwrap_or(patch);

    for raw_line in trimmed_patch.split('\n') {
        let line = raw_line.trim_end_matches('\r');
        if let Some((old_start, new_start)) = parse_hunk_header(line) {
            old_line = old_start;
            new_line = new_start;
            in_hunk = true;
            lines.push(DiffLine::HunkHeader {
                text: line.to_owned(),
            });
            continue;
        }
        if !in_hunk {
            lines.push(DiffLine::Meta {
                text: line.to_owned(),
            });
            continue;
        }
        if line.starts_with('\\') {
            lines.push(DiffLine::Meta {
                text: line.to_owned(),
            });
        } else if let Some(added) = line.strip_prefix('+') {
            lines.push(DiffLine::Added {
                new_line,
                text: added.to_owned(),
            });
            new_line = new_line.saturating_add(1);
        } else if let Some(removed) = line.strip_prefix('-') {
            lines.push(DiffLine::Removed {
                old_line,
                text: removed.to_owned(),
            });
            old_line = old_line.saturating_add(1);
        } else if let Some(ctx) = line.strip_prefix(' ') {
            lines.push(DiffLine::Context {
                old_line,
                new_line,
                text: ctx.to_owned(),
            });
            old_line = old_line.saturating_add(1);
            new_line = new_line.saturating_add(1);
        } else if line.is_empty() {
            lines.push(DiffLine::Context {
                old_line,
                new_line,
                text: String::new(),
            });
            old_line = old_line.saturating_add(1);
            new_line = new_line.saturating_add(1);
        } else {
            in_hunk = false;
            lines.push(DiffLine::Meta {
                text: line.to_owned(),
            });
        }
    }

    lines
}

/// Parses an RFC 3339 / ISO 8601 timestamp into epoch milliseconds.
pub(crate) fn parse_iso_millis(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/// Formats an ISO instant as local `HH:MM:SS`, falling back to the raw string if unparseable.
pub(crate) fn clock_label(iso: &str) -> String {
    match DateTime::parse_from_rfc3339(iso) {
        Ok(dt) => dt.with_timezone(&Local).format("%H:%M:%S").to_string(),
        Err(_) => iso.to_owned(),
    }
}

/// Formats how long a run or an attempt has been going, rounded down: `40s`, `22m`, or `1h 4m`.
/// Every list, header, and menu that shows this time uses this function.
pub fn elapsed_ms_label(milliseconds: i64) -> String {
    let seconds = milliseconds.max(0) / 1_000;
    let minutes = seconds / 60;
    match minutes {
        0 => format!("{seconds}s"),
        1..60 => format!("{minutes}m"),
        _ => format!("{}h {}m", minutes / 60, minutes % 60),
    }
}

/// Formats how long ago something happened, in the largest whole unit: `now`, `12m`, `3h`, or `2d`.
/// Matches `apps/web/src/lib/strings.ts::elapsedLabel`. For the time of a run, see
/// [`elapsed_ms_label`].
pub fn age_label<Tz: TimeZone>(iso: &str, now: &DateTime<Tz>) -> String {
    let Ok(since) = DateTime::parse_from_rfc3339(iso) else {
        return iso.to_owned();
    };
    age_ms_label(now.clone().signed_duration_since(since).num_milliseconds())
}

/// Formats an age in milliseconds as [`age_label`] does.
pub fn age_ms_label(milliseconds: i64) -> String {
    let minutes = milliseconds / 60_000;
    match minutes {
        ..1 => "now".to_owned(),
        1..60 => format!("{minutes}m"),
        60..1440 => format!("{}h", minutes / 60),
        _ => format!("{}d", minutes / 1440),
    }
}

/// Formats a duration in milliseconds as `25s`, `22 min`, or `1 h 4 min`.
pub fn duration_label(milliseconds: i64) -> String {
    let clamped = milliseconds.max(0) as u64;
    let seconds = (clamped + 500) / 1000;
    if seconds < 60 {
        return format!("{seconds}s");
    }
    let minutes = (seconds + 30) / 60;
    if minutes < 60 {
        return format!("{minutes} min");
    }
    let hours = minutes / 60;
    let rem = minutes % 60;
    if rem == 0 {
        format!("{hours} h")
    } else {
        format!("{hours} h {rem} min")
    }
}

/// Formats a retry count as `1 retry` or `N retries`.
pub fn retries_label(retries: u64) -> String {
    if retries == 1 {
        "1 retry".to_owned()
    } else {
        format!("{retries} retries")
    }
}

/// Formats a brain specification using `harness_label_fn`.
pub(crate) fn brain_line(brain: &AgentBrain, harness_label_fn: &dyn Fn(&str) -> String) -> String {
    let harness = harness_label_fn(&brain.harness);
    let parts = std::iter::once(harness.as_str()).chain(brain.parts());
    parts.collect::<Vec<_>>().join(" · ")
}

fn parse_hunk_header(line: &str) -> Option<(u64, u64)> {
    let rest = line.strip_prefix("@@ ")?;
    let end = rest.find(" @@")?;
    let header_body = &rest[..end];
    let mut parts = header_body.split_whitespace();
    let old_part = parts.next()?.strip_prefix('-')?;
    let new_part = parts.next()?.strip_prefix('+')?;
    let old_start = old_part.split(',').next()?.parse::<u64>().ok()?;
    let new_start = new_part.split(',').next()?.parse::<u64>().ok()?;
    Some((old_start, new_start))
}

fn strip_fenced_code_blocks(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find("```") {
        out.push_str(&rest[..open]);
        out.push('\n');
        let after_open = &rest[open + 3..];
        if let Some(close) = after_open.find("```") {
            rest = &after_open[close + 3..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn plain_line(line: &str) -> String {
    let stripped = strip_markdown_block_prefix(line);
    let no_links = strip_markdown_links(stripped);
    let no_code = strip_inline_backticks(&no_links);
    let no_bold = strip_double_emphasis(&no_code, "**");
    let no_bold = strip_double_emphasis(&no_bold, "__");
    let no_italic = strip_single_asterisk_emphasis(&no_bold);
    no_italic.trim().to_owned()
}

fn strip_markdown_block_prefix(line: &str) -> &str {
    let leading_spaces = line.bytes().take(3).take_while(|b| *b == b' ').count();
    let s = &line[leading_spaces..];

    // Headings: #{1,6}\s+
    let hashes = s.bytes().take_while(|b| *b == b'#').count();
    if (1..=6).contains(&hashes) {
        let after = &s[hashes..];
        let ws = after
            .chars()
            .take_while(|c| c.is_whitespace())
            .map(char::len_utf8)
            .sum::<usize>();
        if ws > 0 {
            return &after[ws..];
        }
    }

    // Bullet lists: [-*+]\s+
    if let Some(first) = s.as_bytes().first()
        && matches!(first, b'-' | b'*' | b'+')
    {
        let after = &s[1..];
        let ws = after
            .chars()
            .take_while(|c| c.is_whitespace())
            .map(char::len_utf8)
            .sum::<usize>();
        if ws > 0 {
            return &after[ws..];
        }
    }

    // Ordered lists: \d+[.)]\s+
    let digits = s.bytes().take_while(u8::is_ascii_digit).count();
    if digits > 0
        && let Some(delim) = s.as_bytes().get(digits)
        && matches!(delim, b'.' | b')')
    {
        let after = &s[digits + 1..];
        let ws = after
            .chars()
            .take_while(|c| c.is_whitespace())
            .map(char::len_utf8)
            .sum::<usize>();
        if ws > 0 {
            return &after[ws..];
        }
    }

    // Blockquote: >\s?
    if let Some(after) = s.strip_prefix('>') {
        if let Some(first_ws) = after.chars().next().filter(|c| c.is_whitespace()) {
            return &after[first_ws.len_utf8()..];
        }
        return after;
    }

    line
}

fn strip_markdown_links(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while !rest.is_empty() {
        let Some(bracket_idx) = rest.find('[') else {
            out.push_str(rest);
            break;
        };
        let is_image = bracket_idx > 0 && rest.as_bytes()[bracket_idx - 1] == b'!';
        let prefix_end = if is_image {
            bracket_idx - 1
        } else {
            bracket_idx
        };
        let after_open = &rest[bracket_idx + 1..];
        if let Some(close_bracket) = after_open.find(']') {
            let label = &after_open[..close_bracket];
            let after_close_bracket = &after_open[close_bracket + 1..];
            if let Some(after_paren) = after_close_bracket.strip_prefix('(')
                && let Some(close_paren) = after_paren.find(')')
            {
                out.push_str(&rest[..prefix_end]);
                out.push_str(label);
                rest = &after_paren[close_paren + 1..];
                continue;
            }
        }
        out.push_str(&rest[..bracket_idx + 1]);
        rest = after_open;
    }
    out
}

fn strip_inline_backticks(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(open) = rest.find('`') {
        let after_open = &rest[open + 1..];
        if let Some(close) = after_open.find('`') {
            out.push_str(&rest[..open]);
            out.push_str(&after_open[..close]);
            rest = &after_open[close + 1..];
        } else {
            out.push_str(rest);
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn strip_double_emphasis(input: &str, delim: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(open) = rest.find(delim) {
        let after_open = &rest[open + delim.len()..];
        if let Some(close) = after_open.find(delim)
            && close > 0
        {
            out.push_str(&rest[..open]);
            out.push_str(&after_open[..close]);
            rest = &after_open[close + delim.len()..];
            continue;
        }
        out.push_str(&rest[..open + delim.len()]);
        rest = after_open;
    }
    out.push_str(rest);
    out
}

fn strip_single_asterisk_emphasis(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut pos = 0usize;
    let bytes = input.as_bytes();
    while pos < bytes.len() {
        let Some(rel) = input[pos..].find('*') else {
            out.push_str(&input[pos..]);
            break;
        };
        let open = pos + rel;
        let prev_ok = open == 0
            || input[..open]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_whitespace() || c == '(');
        let after_open = &input[open + 1..];
        let starts_non_ws = after_open
            .chars()
            .next()
            .is_some_and(|c| !c.is_whitespace());
        if prev_ok && starts_non_ws {
            // Find the earliest closing `*` preceded by non-ws and followed by boundary.
            let mut search_from = 0usize;
            let mut matched = None;
            while let Some(close_rel) = after_open[search_from..].find('*') {
                let close = search_from + close_rel;
                let inner = &after_open[..close];
                let ends_non_ws = inner
                    .chars()
                    .next_back()
                    .is_some_and(|c| !c.is_whitespace());
                let after_close = &after_open[close + 1..];
                let next_ok = after_close.chars().next().is_none_or(|c| {
                    c.is_whitespace() || matches!(c, ')' | '.' | ',' | ';' | ':' | '!' | '?')
                });
                if !inner.is_empty() && ends_non_ws && next_ok {
                    matched = Some(close);
                    break;
                }
                search_from = close + 1;
            }
            if let Some(close) = matched {
                out.push_str(&input[pos..open]);
                out.push_str(&after_open[..close]);
                pos = open + 1 + close + 1;
                continue;
            }
        }
        out.push_str(&input[pos..=open]);
        pos = open + 1;
    }
    out
}

fn first_sentence(line: &str) -> &str {
    let mut iter = line.char_indices().peekable();
    while let Some((idx, ch)) = iter.next() {
        if matches!(ch, '.' | '!' | '?' | '…') {
            let next_is_boundary = iter.peek().is_none_or(|(_, next)| next.is_whitespace());
            if next_is_boundary {
                return &line[..idx + ch.len_utf8()];
            }
        }
    }
    line
}

fn first_clause(sentence: &str) -> Option<&str> {
    let chars: Vec<(usize, char)> = sentence.char_indices().collect();
    for i in 1..chars.len() {
        let (byte_idx, ch) = chars[i];
        // [,;:]\s
        if matches!(ch, ',' | ';' | ':')
            && chars
                .get(i + 1)
                .is_some_and(|(_, next)| next.is_whitespace())
        {
            return Some(&sentence[..byte_idx]);
        }
        // \s[—–-]\s
        if ch.is_whitespace()
            && chars
                .get(i + 1)
                .is_some_and(|(_, dash)| matches!(dash, '—' | '–' | '-'))
            && chars
                .get(i + 2)
                .is_some_and(|(_, after)| after.is_whitespace())
        {
            return Some(&sentence[..byte_idx]);
        }
    }
    None
}

fn byte_index_at_char(s: &str, char_pos: usize) -> usize {
    s.char_indices()
        .nth(char_pos)
        .map_or(s.len(), |(idx, _)| idx)
}
