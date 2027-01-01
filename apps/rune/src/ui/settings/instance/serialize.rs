//! Strict `SettingsEntity` JSON serialization and nested JSON lookup helpers.

use std::collections::HashMap;

use rune::TextEdit;
use serde_json::{Value, json};

use crate::ui::settings::editor::{ensure_nested_object, set_optional};

pub(super) fn value_at<'a>(root: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = root;
    for seg in path {
        current = current.get(*seg)?;
    }
    Some(current)
}

pub(super) fn string_field_from_value(root: &Value, path: &[&str]) -> String {
    match value_at(root, path) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn resolved_field_text(
    base: &Value,
    inputs: &HashMap<String, TextEdit>,
    input_key: &str,
    path: &[&str],
) -> String {
    if let Some(edit) = inputs.get(input_key) {
        edit.text.clone()
    } else {
        string_field_from_value(base, path)
    }
}

pub(super) fn parse_optional_int_value(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(n) = trimmed.parse::<i64>() {
        Some(Value::from(n))
    } else {
        // Pass through invalid text so the server reports a field-level validation error.
        Some(Value::String(trimmed.to_owned()))
    }
}

/// Toggles and selectors edit the loaded JSON directly. Text fields keep separate buffers.
pub(crate) fn serialize_settings_value(base: &Value, inputs: &HashMap<String, TextEdit>) -> Value {
    let mut root = base.as_object().cloned().unwrap_or_default();
    root.entry("version").or_insert(json!(2));
    // The server rejects these two retired keys.
    root.remove("webhooks");
    let settings = ensure_nested_object(&mut root, "settings");
    settings.remove("poll_interval");

    for key in [
        "ci_poll_interval",
        "max_children",
        "max_attempt_minutes",
        "max_attempt_tokens",
        "max_background_wait_minutes",
        "max_reattach_minutes",
        "output_retention_days",
        "supervisor_event_turns_per_day",
    ] {
        if let Some(edit) = inputs.get(&format!("settings.{key}")) {
            set_optional(settings, key, parse_optional_int_value(&edit.text));
        }
    }

    if settings.get("allow_usage_credits") == Some(&Value::Bool(false)) {
        settings.remove("allow_usage_credits");
    }
    settings.entry("web_pages").or_insert(json!("all"));
    settings.entry("upgrade_channel").or_insert(json!("latest"));
    settings.entry("upgrade_mode").or_insert(json!("propose"));

    if let Some(supervisor) = settings
        .get_mut("supervisor")
        .and_then(Value::as_object_mut)
    {
        if let Some(model) = inputs.get("settings.supervisor.model") {
            supervisor.insert("model".into(), Value::from(model.text.trim()));
        }
        if let Some(effort) = inputs.get("settings.supervisor.effort") {
            let effort = effort.text.trim();
            set_optional(
                supervisor,
                "effort",
                (!effort.is_empty()).then(|| Value::from(effort)),
            );
        }
    }
    if let Some(edit) = inputs.get("settings.supervisor_persona") {
        set_optional(
            settings,
            "supervisor_persona",
            (!edit.text.trim().is_empty()).then(|| Value::from(edit.text.clone())),
        );
    }

    let operator = resolved_field_text(base, inputs, "operator", &["operator"]);
    set_optional(
        &mut root,
        "operator",
        (!operator.trim().is_empty()).then(|| Value::from(operator.trim())),
    );

    if let Some(tracing) = root.get_mut("tracing").and_then(Value::as_object_mut) {
        if let Some(edit) = inputs.get("tracing.otlp_url") {
            tracing.insert("otlp_url".into(), Value::from(edit.text.trim()));
        }
        if let Some(edit) = inputs.get("tracing.service_name") {
            set_optional(
                tracing,
                "service_name",
                (!edit.text.trim().is_empty()).then(|| Value::from(edit.text.trim())),
            );
        }
    }

    Value::Object(root)
}
