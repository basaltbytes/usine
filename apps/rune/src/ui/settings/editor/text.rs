//! Save idempotency tokens, agent Markdown frontmatter formatting/parsing, and save progress labels.

use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Map, Value};

static SAVE_TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Generates a 16-character lowercase hexadecimal idempotency/progress token for configuration writes.
pub fn generate_save_token() -> String {
    let seq = SAVE_TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = rune::time::system_now()
        .duration_since(rune::time::UNIX_EPOCH)
        .map_or(0_u64, |d| d.as_nanos() as u64);
    // SplitMix64 avalanche over timestamp + monotonic sequence so tokens never collide in tests.
    let mut z = nanos.wrapping_add(seq.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^= z >> 31;
    format!("{z:016x}")
}

fn yaml_scalar(value: &str) -> String {
    let needs_quotes = value.is_empty()
        || value != value.trim()
        || value.contains(':')
        || value.contains('#')
        || value.contains('\n')
        || value.contains('\r')
        || value.contains('"')
        || value.contains('\'')
        || value.starts_with([
            '-', '?', '[', ']', '{', '}', '&', '*', '!', '|', '>', '%', '@', '`',
        ]);
    if !needs_quotes {
        return value.to_owned();
    }
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r");
    format!("\"{escaped}\"")
}

/// Formats an agent `form_value` JSON object as canonical Markdown with YAML frontmatter.
pub(crate) fn format_agent_markdown(form: &Value) -> String {
    let harness = form
        .get("harness")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let model = form
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let effort = form
        .get("effort")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let persona = form.get("persona").and_then(Value::as_str).unwrap_or("");

    let mut out = String::from("---\n");
    if !harness.is_empty() {
        out.push_str(&format!("harness: {}\n", yaml_scalar(harness)));
    }
    if !model.is_empty() {
        out.push_str(&format!("model: {}\n", yaml_scalar(model)));
    }
    if !effort.is_empty() {
        out.push_str(&format!("effort: {}\n", yaml_scalar(effort)));
    }
    if let Some(decision) = form.get("decision").and_then(Value::as_object)
        && !decision.is_empty()
    {
        out.push_str("decision:\n");
        for (k, v) in decision {
            if let Some(s) = v.as_str() {
                out.push_str(&format!("  {k}: {}\n", yaml_scalar(s)));
            } else {
                out.push_str(&format!("  {k}: {v}\n"));
            }
        }
    }
    out.push_str("---\n\n");
    out.push_str(persona.trim_start_matches('\n'));
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

fn unquote_yaml_scalar(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        return inner
            .replace("\\n", "\n")
            .replace("\\r", "\r")
            .replace("\\\"", "\"")
            .replace("\\\\", "\\");
    }
    if trimmed.len() >= 2 && trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        return trimmed[1..trimmed.len() - 1].replace("''", "'");
    }
    trimmed.to_owned()
}

/// Parses an agent Markdown document with YAML frontmatter back into an agent JSON object,
/// preserving `name` and `decision` from `existing` when omitted from frontmatter.
pub(crate) fn parse_agent_markdown(raw: &str, existing: &Value) -> Option<Value> {
    let normalized = raw.replace("\r\n", "\n");
    let rest = normalized.strip_prefix("---\n")?;
    let (frontmatter, body) = if let Some(idx) = rest.find("\n---\n") {
        (&rest[..idx], &rest[idx + 5..])
    } else {
        let stripped = rest.strip_suffix("\n---")?;
        (stripped, "")
    };

    let mut out = existing.as_object().cloned().unwrap_or_else(Map::new);
    let mut in_decision = false;
    let mut decision_map = Map::new();

    for line in frontmatter.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if in_decision && (line.starts_with("  ") || line.starts_with('\t')) {
            if let Some((k, v)) = trimmed.split_once(':') {
                let key = k.trim();
                if !key.is_empty() {
                    decision_map.insert(key.to_owned(), Value::String(unquote_yaml_scalar(v)));
                }
            }
            continue;
        }
        in_decision = false;
        let Some((key, val)) = line.split_once(':') else {
            continue;
        };
        match key.trim() {
            "harness" => {
                out.insert(
                    "harness".to_owned(),
                    Value::String(unquote_yaml_scalar(val)),
                );
            }
            "model" => {
                out.insert("model".to_owned(), Value::String(unquote_yaml_scalar(val)));
            }
            "effort" => {
                out.insert("effort".to_owned(), Value::String(unquote_yaml_scalar(val)));
            }
            "decision" if val.trim().is_empty() => {
                in_decision = true;
            }
            _ => {}
        }
    }
    if !decision_map.is_empty() {
        out.insert("decision".to_owned(), Value::Object(decision_map));
    }
    let persona = body.strip_prefix('\n').unwrap_or(body);
    out.insert("persona".to_owned(), Value::String(persona.to_owned()));
    Some(Value::Object(out))
}

/// Maps a server `RevisionStep` key to a human-readable save progress label.
pub(super) fn save_step_label(step: &str) -> String {
    let phrase = match step {
        "wait" => "waiting for another configuration change to finish",
        "read" => "reading the stored configuration",
        "parse" => "checking the configuration",
        "restart" => "checking for changes that need a restart",
        "worker-preflight" => "checking the workers",
        "store" => "storing the revision",
        "apply" => "applying the revision",
        other => other,
    };
    format!("Still saving: {phrase} ({step})")
}
