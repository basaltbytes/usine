use rune::{El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, TextInput};
use serde_json::{Map, Value, json};
use usine_rune_core::api::types::{PluginManifestView, PluginView};
use usine_rune_core::commands::AppCommand;

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};

use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    dispatch_entity_save, fact_row, field_block, field_divider, settings_card, status_pill,
};

use super::{
    mono_sm, muted_small, operation_right_label, plugin_reason_callout, plugin_status_badge,
    preflight_block, run_preflight_button,
};

// ---------------------------------------------------------------------------
// Detail Summary & Generic Configuration Form
// ---------------------------------------------------------------------------

fn manifest_capabilities_card(
    name: &str,
    manifest: &PluginManifestView,
    agent_operations: &str,
    theme: &UsineTheme,
) -> El {
    let mut sections: Vec<El> = Vec::new();
    if !manifest.secrets.is_empty() {
        let mut sc = col().w_full().gap(8.0);
        for s in &manifest.secrets {
            let tone = if s.set {
                theme.colors.run_succeeded
            } else if s.required {
                theme.colors.warning
            } else {
                theme.colors.subtext0
            };
            let mut hrow = row()
                .w_full()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(mono_sm(&s.id, theme.colors.text, theme))
                .child(mono_sm(
                    s.variable.as_deref().unwrap_or("No variable"),
                    theme.colors.subtext0,
                    theme,
                ))
                .child(status_pill(
                    if s.set { "Set" } else { "Not set" },
                    tone,
                    theme,
                ));
            if s.required {
                hrow = hrow.child(status_pill("Required", theme.colors.subtext1, theme));
            }
            let mut item = col().w_full().gap(2.0).child(hrow);
            if !s.description.trim().is_empty() {
                item = item.child(muted_small(&s.description, theme));
            }
            sc = sc.child(item);
        }
        sections.push(field_block(
            "Secrets",
            Some("Environment variables mapped to this plugin. Values are never served."),
            None,
            sc,
            theme,
        ));
    }

    if !manifest.streams.is_empty() {
        let mut sc = col().w_full().gap(6.0);
        for s in &manifest.streams {
            sc = sc.child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .flex_wrap()
                    .child(
                        text(s.label.clone())
                            .font(theme.kit.ty.ui_medium)
                            .color(theme.colors.text),
                    )
                    .child(mono_sm(&s.name, theme.colors.subtext0, theme)),
            );
        }
        sections.push(field_block("Streams", None, None, sc, theme));
    }

    let mut reach = col().w_full().gap(6.0);
    if manifest.egress.is_empty() {
        reach = reach.child(muted_small("No hosts outside this instance.", theme));
    } else {
        let mut hosts = row().w_full().gap(6.0).center_y().flex_wrap();
        for host in &manifest.egress {
            hosts = hosts.child(status_pill(host, theme.colors.subtext1, theme));
        }
        reach = reach.child(hosts);
    }
    if manifest.webhook {
        reach = reach.child(
            text(format!("Receives deliveries at POST /webhooks/{name}."))
                .font(theme.kit.ty.small)
                .color(theme.colors.text)
                .wrap(),
        );
    }
    for (fallback, msg) in manifest
        .uses
        .iter()
        .map(|u| (u.service.as_str(), u.sentence.plain()))
        .chain(
            manifest
                .factory_events
                .iter()
                .map(|e| (e.event.as_str(), e.sentence.plain())),
        )
    {
        let display = if msg.trim().is_empty() {
            fallback.to_owned()
        } else {
            msg
        };
        reach = reach.child(
            text(display)
                .font(theme.kit.ty.small)
                .color(theme.colors.text)
                .wrap(),
        );
    }
    sections.push(field_block("Reach", None, None, reach, theme));

    if !manifest.operations.is_empty() {
        let mut ops = col().w_full().gap(8.0);
        for op in &manifest.operations {
            let mut right = row().gap(6.0).center_y().flex_wrap().child(
                text(operation_right_label(&op.permission, &op.scope))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext1),
            );
            if op.confirm {
                right = right.child(status_pill("Asks first", theme.colors.warning, theme));
            }
            ops = ops.child(
                row()
                    .w_full()
                    .justify_between()
                    .center_y()
                    .flex_wrap()
                    .gap(8.0)
                    .child(
                        col()
                            .gap(2.0)
                            .child(
                                text(op.label.clone())
                                    .font(theme.kit.ty.ui_medium)
                                    .color(theme.colors.text),
                            )
                            .child(mono_sm(&op.name, theme.colors.subtext0, theme)),
                    )
                    .child(right),
            );
        }
        let hint = (!agent_operations.trim().is_empty()).then_some(agent_operations);
        sections.push(field_block("Operations", hint, None, ops, theme));
    }

    let mut body = col().w_full().gap(14.0);
    for (idx, sec) in sections.into_iter().enumerate() {
        if idx > 0 {
            body = body.child(field_divider(theme));
        }
        body = body.child(sec);
    }
    settings_card("Declared capabilities & reach", None, None, body, theme)
}

pub(super) fn plugin_summary_section(
    state: &AppState,
    name: &str,
    plugin: Option<&PluginView>,
    agent_operations: &str,
    theme: &UsineTheme,
) -> El {
    let safe = sanitize_key_segment(name);
    let Some(plugin) = plugin else {
        return settings_card(
            "Runtime status",
            Some("No loaded plugin metadata returned for this name yet."),
            None,
            muted_small(
                format!("This instance currently reports no loaded plugin named {name}."),
                theme,
            ),
            theme,
        );
    };

    let mut facts = col()
        .w_full()
        .gap(2.0)
        .child(fact_row(
            "Status",
            plugin_status_badge(plugin, theme),
            theme,
        ))
        .child(fact_row(
            "Origin",
            text(if plugin.bundled {
                "Ships with usine"
            } else {
                "Declared in usine.yaml"
            })
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text),
            theme,
        ))
        .child(fact_row(
            "Package",
            mono_sm(
                if plugin.package.is_empty() {
                    "—"
                } else {
                    &plugin.package
                },
                theme.colors.subtext1,
                theme,
            ),
            theme,
        ))
        .child(fact_row(
            "Version",
            mono_sm(
                plugin.version.as_deref().unwrap_or("Unknown"),
                theme.colors.subtext1,
                theme,
            ),
            theme,
        ));
    if let Some(level) = &plugin.level {
        facts = facts.child(fact_row(
            "Contract",
            mono_sm(level, theme.colors.subtext1, theme),
            theme,
        ));
    }
    if plugin.load == "Loaded" {
        facts = facts.child(fact_row(
            "Adapter",
            mono_sm(
                plugin.adapter.as_deref().unwrap_or("None"),
                theme.colors.subtext1,
                theme,
            ),
            theme,
        ));
    }
    if let Some(alert) =
        plugin_reason_callout(plugin, format!("plugin-detail-reason-{safe}"), theme)
    {
        facts = facts.child(alert);
    }

    let mut stack = col()
        .key(format!("plugin-summary-{safe}"))
        .w_full()
        .gap(16.0)
        .child(settings_card("Status & package", None, None, facts, theme));
    if let Some(manifest) = &plugin.manifest {
        stack = stack.child(manifest_capabilities_card(
            name,
            manifest,
            agent_operations,
            theme,
        ));
    }

    let mut pf_body = col().w_full().gap(8.0).child(preflight_block(
        plugin.preflight.as_ref(),
        state.deterministic_now_ms.is_some(),
        "No preflight since the server started.",
        theme,
    ));
    if let Some(refusal) = plugin.can.run_preflight.reason_plain() {
        pf_body = pf_body.child(muted_small(refusal, theme));
    }
    stack.child(settings_card(
        "Preflight",
        None,
        Some(run_preflight_button(
            state,
            plugin,
            format!("plugin-detail-preflight-{safe}"),
            theme,
        )),
        pf_body,
        theme,
    ))
}

fn ensure_plugin_object(state: &mut AppState) -> &mut Map<String, Value> {
    if !state.entity_editor.form_value.is_object() {
        state.entity_editor.form_value = Value::Object(Map::new());
    }
    match state.entity_editor.form_value.as_object_mut() {
        Some(obj) => obj,
        None => unreachable!("form_value was just initialized to a JSON object"),
    }
}

pub(super) fn plugin_form_body(
    state: &AppState,
    name: &str,
    plugin: Option<&PluginView>,
    theme: &UsineTheme,
) -> El {
    let ed = &state.entity_editor;
    let safe = sanitize_key_segment(name);
    let busy = ed.saving;
    let mut body = col().w_full().gap(12.0);
    if plugin.is_none_or(|p| !p.bundled)
        || ed.form_value.get("package").is_some_and(Value::is_string)
    {
        let pkg_key = "plugin.package".to_owned();
        let fallback = ed
            .form_value
            .get("package")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let edit = ed
            .form_inputs
            .get(&pkg_key)
            .cloned()
            .unwrap_or_else(|| TextEdit::new(fallback.clone()));
        let (k_edit, k_change) = (pkg_key.clone(), pkg_key);
        body = body.child(field_block(
            "Package",
            Some("npm package specifier for an external plugin. Omit for bundled plugins."),
            None,
            TextInput::new(&edit)
                .placeholder("@scope/usine-plugin-example")
                .width(None)
                .read_only(busy)
                .on_edit(move |s: &mut AppState| {
                    s.entity_editor
                        .form_inputs
                        .entry(k_edit.clone())
                        .or_insert_with(|| TextEdit::new(fallback.clone()))
                })
                .on_change(move |s: &mut AppState, _| {
                    let val = s.entity_editor.form_input(&k_change).text.trim().to_owned();
                    let obj = ensure_plugin_object(s);
                    if val.is_empty() {
                        obj.remove("package");
                    } else {
                        obj.insert("package".to_owned(), Value::String(val));
                    }
                    s.entity_editor.dirty = true;
                })
                .build(&theme.kit)
                .key(format!("plugin-form-package-{safe}")),
            theme,
        ));
    }

    if let Some(props) = plugin
        .and_then(|p| p.manifest.as_ref())
        .and_then(|m| m.settings.get("properties"))
        .and_then(Value::as_object)
        && !props.is_empty()
    {
        let mut keys: Vec<&String> = props.keys().collect();
        keys.sort();
        let mut schema_col = col().w_full().gap(6.0);
        for key in keys {
            let desc = props
                .get(key)
                .and_then(|v| v.get("description"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let mut item = row()
                .w_full()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(mono_sm(key, theme.colors.text, theme));
            if !desc.trim().is_empty() {
                item = item.child(muted_small(desc, theme));
            }
            schema_col = schema_col.child(item);
        }
        body = body.child(field_block(
            "Declared setting keys",
            None,
            None,
            schema_col,
            theme,
        ));
    }

    body = body.child(
        row()
            .w_full()
            .justify_between()
            .center_y()
            .flex_wrap()
            .gap(8.0)
            .child(muted_small(
                "Edit plugin settings, nested blocks, and secret mappings in YAML text mode.",
                theme,
            ))
            .child(
                Button::new("Edit as text")
                    .icon(&icons::CODE)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .disabled(busy)
                    .on_press(|s: &mut AppState| {
                        if s.entity_editor.source_input.text.trim().is_empty()
                            && !s.entity_editor.form_value.is_null()
                            && let Ok(pretty) =
                                serde_json::to_string_pretty(&s.entity_editor.form_value)
                        {
                            s.entity_editor.source_input = TextEdit::new(pretty);
                        }
                        s.entity_editor.text_mode = true;
                    })
                    .build(&theme.kit)
                    .key(format!("plugin-switch-text-{safe}")),
            ),
    );
    settings_card(
        "Plugin configuration",
        Some("Edit YAML directly to configure any plugin schema and secret mappings."),
        None,
        body,
        theme,
    )
}

pub(super) fn save_plugin_form(state: &mut AppState, identifier: &str) {
    let payload = if state.entity_editor.form_value.is_object() {
        state.entity_editor.form_value.clone()
    } else {
        json!({})
    };
    dispatch_entity_save(state, "plugin", identifier, Some(payload), None);
}

pub(super) fn start_add_existing_plugin_entry(state: &mut AppState, name: &str) {
    state.entity_editor.reset();
    state.entity_editor.kind = "plugin".to_owned();
    state.entity_editor.identifier = name.to_owned();
    state.entity_editor.creating = true;
    state.entity_editor.editing = true;
    state.entity_editor.text_mode = true;
    state.entity_editor.form_value = json!({});
    state.entity_editor.source_input = TextEdit::new("# Plugin settings (YAML)\n");
    state.entity_editor.create_probing = true;
    state.send(AppCommand::ProbeConfigurationEntity {
        kind: "plugin".to_owned(),
        identifier: name.to_owned(),
    });
}
