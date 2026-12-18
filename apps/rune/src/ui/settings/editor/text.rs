//! Save idempotency tokens, agent Markdown frontmatter formatting, and save progress labels.

use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;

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
