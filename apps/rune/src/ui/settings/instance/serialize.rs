//! Strict `SettingsEntity` JSON serialization and nested JSON lookup helpers.

use std::collections::HashMap;

use rune::TextEdit;
use serde_json::{Map, Value, json};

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

fn parse_optional_int_value(raw: &str) -> Option<Value> {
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

/// Builds a strict `SettingsEntity` JSON object matching `packages/config/src/factory.ts`
/// (`onExcessProperty: "error"`): preserves untouched text-only blocks (`auth`, `github`,
/// `supervisor_limits`, `supervisor_image_pull_timeout_minutes`) and omits unset optional keys.
pub(crate) fn serialize_settings_value(base: &Value, inputs: &HashMap<String, TextEdit>) -> Value {
    let mut root = Map::new();

    // Preserve configuration format version (defaults to 2).
    let version = base
        .get("version")
        .and_then(Value::as_u64)
        .filter(|v| *v == 1 || *v == 2)
        .unwrap_or(2);
    root.insert("version".to_owned(), Value::from(version));

    // Build `settings` object strictly from allowed SettingsFromYaml keys.
    let mut settings = Map::new();

    let poll_raw = resolved_field_text(
        base,
        inputs,
        "settings.poll_interval",
        &["settings", "poll_interval"],
    );
    if let Some(v) = parse_optional_int_value(&poll_raw) {
        settings.insert("poll_interval".to_owned(), v);
    }

    let children_raw = resolved_field_text(
        base,
        inputs,
        "settings.max_children",
        &["settings", "max_children"],
    );
    if let Some(v) = parse_optional_int_value(&children_raw) {
        settings.insert("max_children".to_owned(), v);
    }

    for key in [
        "max_attempt_minutes",
        "max_attempt_tokens",
        "max_background_wait_minutes",
        "output_retention_days",
    ] {
        let input_key = format!("settings.{key}");
        let raw = resolved_field_text(base, inputs, &input_key, &["settings", key]);
        if let Some(v) = parse_optional_int_value(&raw) {
            settings.insert(key.to_owned(), v);
        }
    }

    if value_at(base, &["settings", "allow_usage_credits"]).and_then(Value::as_bool) == Some(true) {
        settings.insert("allow_usage_credits".to_owned(), Value::Bool(true));
    }

    let web_pages = value_at(base, &["settings", "web_pages"])
        .and_then(Value::as_str)
        .filter(|v| matches!(*v, "all" | "essential"))
        .unwrap_or("all");
    settings.insert("web_pages".to_owned(), Value::String(web_pages.to_owned()));

    let upgrade_channel = value_at(base, &["settings", "upgrade_channel"])
        .and_then(Value::as_str)
        .filter(|v| matches!(*v, "latest" | "next"))
        .unwrap_or("latest");
    settings.insert(
        "upgrade_channel".to_owned(),
        Value::String(upgrade_channel.to_owned()),
    );

    let upgrade_mode = value_at(base, &["settings", "upgrade_mode"])
        .and_then(Value::as_str)
        .filter(|v| matches!(*v, "off" | "propose" | "automatic"))
        .unwrap_or("propose");
    settings.insert(
        "upgrade_mode".to_owned(),
        Value::String(upgrade_mode.to_owned()),
    );

    if value_at(base, &["settings", "supervisor"]).is_some_and(Value::is_object) {
        let harness = string_field_from_value(base, &["settings", "supervisor", "harness"]);
        let model = resolved_field_text(
            base,
            inputs,
            "settings.supervisor.model",
            &["settings", "supervisor", "model"],
        )
        .trim()
        .to_owned();
        let effort_raw = string_field_from_value(base, &["settings", "supervisor", "effort"]);
        let effort = if effort_raw.trim().is_empty() {
            "medium".to_owned()
        } else {
            effort_raw
        };
        settings.insert(
            "supervisor".to_owned(),
            json!({
                "harness": harness,
                "model": model,
                "effort": effort,
            }),
        );
    }

    // Preserve untouched text-only keys inside `settings`.
    for preserved in ["supervisor_limits", "supervisor_image_pull_timeout_minutes"] {
        if let Some(val) = value_at(base, &["settings", preserved])
            && !val.is_null()
        {
            settings.insert(preserved.to_owned(), val.clone());
        }
    }

    root.insert("settings".to_owned(), Value::Object(settings));

    // Webhooks: omit `public_url` unless mode == "endpoint".
    let webhooks_mode = value_at(base, &["webhooks", "mode"])
        .and_then(Value::as_str)
        .filter(|m| matches!(*m, "off" | "deliveries" | "endpoint"))
        .unwrap_or("off");
    let webhooks = if webhooks_mode == "endpoint" {
        let url = resolved_field_text(
            base,
            inputs,
            "webhooks.public_url",
            &["webhooks", "public_url"],
        )
        .trim()
        .to_owned();
        json!({ "mode": "endpoint", "public_url": url })
    } else {
        json!({ "mode": webhooks_mode })
    };
    root.insert("webhooks".to_owned(), webhooks);

    // Optional operator login: omit when blank.
    let operator = resolved_field_text(base, inputs, "operator", &["operator"])
        .trim()
        .to_owned();
    if !operator.is_empty() {
        root.insert("operator".to_owned(), Value::String(operator));
    }

    // Optional OpenTelemetry tracing block: omit when disabled.
    if base.get("tracing").is_some_and(Value::is_object) {
        let otlp_url =
            resolved_field_text(base, inputs, "tracing.otlp_url", &["tracing", "otlp_url"])
                .trim()
                .to_owned();
        let service_name = resolved_field_text(
            base,
            inputs,
            "tracing.service_name",
            &["tracing", "service_name"],
        )
        .trim()
        .to_owned();
        let mut tracing_obj = Map::new();
        tracing_obj.insert("otlp_url".to_owned(), Value::String(otlp_url));
        if !service_name.is_empty() {
            tracing_obj.insert("service_name".to_owned(), Value::String(service_name));
        }
        root.insert("tracing".to_owned(), Value::Object(tracing_obj));
    }

    // Preserve untouched text-only top-level blocks (`auth`, `github`).
    for preserved in ["github", "auth"] {
        if let Some(val) = base.get(preserved)
            && !val.is_null()
        {
            root.insert(preserved.to_owned(), val.clone());
        }
    }

    Value::Object(root)
}
