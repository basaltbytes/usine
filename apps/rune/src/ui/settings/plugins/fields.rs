use rune::{El, TextEdit};
use rune_kit::TextInput;
use serde_json::{Value, json};
use usine_rune_core::api::types::PluginManifestView;

use super::detail::ensure_plugin_object;
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{SegmentedControl, Switch};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{field_block, field_problem};

fn resolve<'a>(schema: &'a Value, node: &'a Value) -> &'a Value {
    node["$ref"]
        .as_str()
        .and_then(|r| r.strip_prefix('#'))
        .and_then(|pointer| schema.pointer(pointer))
        .unwrap_or(node)
}

fn field_type<'a>(schema: &'a Value, node: &'a Value) -> &'a Value {
    let Some(branches) = node["anyOf"].as_array() else {
        return node;
    };
    let mut typed = branches
        .iter()
        .map(|b| resolve(schema, b))
        .filter(|b| b["type"] != "null");
    typed
        .clone()
        .find(|b| matches!(b["type"].as_str(), Some("integer" | "number")))
        .or_else(|| typed.next())
        .unwrap_or(node)
}

/// Whether `text` can name a setting: it isn't blank, and isn't only a state of a switch.
fn names_setting(text: &str) -> bool {
    !text.is_empty() && !["on", "off"].iter().any(|s| text.eq_ignore_ascii_case(s))
}

/// The title of a field, or its key when the title doesn't name the setting. When neither does, the
/// name of the plugin and the quoted key.
fn field_title(plugin: &str, key: &str, node: &Value) -> String {
    [node["title"].as_str().unwrap_or_default(), key]
        .into_iter()
        .map(str::trim)
        .find(|text| names_setting(text))
        .map_or_else(|| format!("{plugin} setting \"{key}\""), ToOwned::to_owned)
}

pub(super) fn append(
    mut body: El,
    state: &AppState,
    plugin: &str,
    manifest: &PluginManifestView,
    theme: &UsineTheme,
) -> El {
    let schema = &manifest.settings;
    let root = resolve(schema, schema);
    let ed = &state.entity_editor;
    if let Some(properties) = root["properties"].as_object() {
        for (key, node) in properties {
            if matches!(key.as_str(), "package" | "secrets") {
                continue;
            }
            let node = resolve(schema, node);
            let shape = field_type(schema, node);
            let mut label = field_title(plugin, key, node);
            if root["required"]
                .as_array()
                .is_some_and(|keys| keys.iter().any(|k| k == key))
            {
                label.push_str(" (required)");
            }
            let mut hint = node["description"].as_str().unwrap_or_default().to_owned();
            let value = ed.form_value.get(key);
            if value.is_none()
                && let Some(default) = node.get("default")
            {
                hint.push_str(&format!(" Default: {default}"));
            }
            let id = format!("plugin-setting-{}", sanitize_key_segment(key));
            let name = key.clone();
            let input = if let Some(choices) = shape["enum"].as_array()
                && choices.iter().all(Value::is_string)
            {
                let options: Vec<_> = choices
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|s| (s.to_owned(), s.to_owned()))
                    .collect();
                SegmentedControl::new(
                    id.as_str(),
                    label.as_str(),
                    options,
                    value.and_then(Value::as_str).unwrap_or_default(),
                )
                .disabled(ed.is_writing())
                .on_pick(move |s, selected, _| {
                    ensure_plugin_object(s).insert(name.clone(), selected.into());
                    s.entity_editor.changed();
                })
                .build(theme)
            } else if shape["type"] == "boolean" {
                let checked = value
                    .or_else(|| node.get("default"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                Switch::new(label.as_str(), checked)
                    .disabled(ed.is_writing())
                    .on_toggle(move |s| {
                        ensure_plugin_object(s).insert(name.clone(), (!checked).into());
                        s.entity_editor.changed();
                    })
                    .build(theme)
                    .key(id.clone())
                    // The field is a column, which stretches what it holds.
                    .self_start()
            } else {
                let kind = shape["type"].as_str().unwrap_or("string");
                if matches!(kind, "object" | "array") {
                    hint.push_str(" Enter JSON.");
                }
                text_field(state, key, kind, value, &id, theme)
            };
            body = body.child(field_block(
                &label,
                (!hint.is_empty()).then_some(hint.trim()),
                field_problem(state, key),
                input,
                theme,
            ));
        }
    }
    for secret in &manifest.secrets {
        let path = format!("secrets.{}", secret.id);
        let id = format!("plugin-secret-{}", sanitize_key_segment(&secret.id));
        let hint = format!(
            "{} Enter the environment variable name. Keep the secret value on the server.",
            secret.description
        );
        let label = format!(
            "{} environment variable{}",
            secret.id,
            if secret.required { " (required)" } else { "" }
        );
        body = body.child(field_block(
            &label,
            Some(&hint),
            field_problem(state, &path),
            text_field(
                state,
                &secret.id,
                "secret",
                ed.form_value["secrets"].get(&secret.id),
                &id,
                theme,
            ),
            theme,
        ));
    }
    body
}

fn text_field(
    state: &AppState,
    key: &str,
    kind: &str,
    value: Option<&Value>,
    id: &str,
    theme: &UsineTheme,
) -> El {
    let initial = value
        .map(|v| {
            v.as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| v.to_string())
        })
        .unwrap_or_default();
    let edit = state
        .entity_editor
        .form_inputs
        .get(id)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(initial.clone()));
    let edit_id = id.to_owned();
    let change_id = id.to_owned();
    let name = key.to_owned();
    let secret = kind == "secret";
    let typed = matches!(kind, "integer" | "number" | "object" | "array");
    TextInput::new(&edit)
        .width(None)
        .label(key.to_owned())
        .read_only(state.entity_editor.is_writing())
        .on_edit(move |s: &mut AppState| {
            s.entity_editor
                .form_inputs
                .entry(edit_id.clone())
                .or_insert_with(|| TextEdit::new(initial.clone()))
        })
        .on_change(move |s: &mut AppState, _| {
            let raw = s.entity_editor.form_input(&change_id).text.clone();
            let root = ensure_plugin_object(s);
            if secret {
                if raw.trim().is_empty() {
                    if let Some(secrets) = root.get_mut("secrets").and_then(Value::as_object_mut) {
                        secrets.remove(&name);
                        if secrets.is_empty() {
                            root.remove("secrets");
                        }
                    }
                } else {
                    let secrets = root.entry("secrets").or_insert_with(|| json!({}));
                    if !secrets.is_object() {
                        *secrets = json!({});
                    }
                    secrets[&name] = raw.trim().into();
                }
            } else if raw.is_empty() {
                root.remove(&name);
            } else {
                let value = if typed {
                    serde_json::from_str(&raw).unwrap_or_else(|_| Value::String(raw))
                } else {
                    Value::String(raw)
                };
                root.insert(name.clone(), value);
            }
            s.entity_editor.changed();
        })
        .build(&theme.kit)
        .key(id.to_owned())
}
