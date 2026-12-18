//! Instance Plugins list (`Route::Plugins`) and Plugin detail (`Route::PluginDetail`).

use chrono::{DateTime, Local, Utc};
use rune::{Color, El, TextEdit, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextInput};
use serde_json::{Map, Value, json};
use usine_rune_core::api::types::{
    PluginManifestView, PluginPreflightView, PluginView, plain_text,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, loading_skeleton_panel};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    EntityEditorConfig, create_entity_panel, dispatch_entity_save, entity_editor_shell, fact_row,
    field_block, field_divider, settings_card, settings_page, settings_page_header, status_pill,
};

fn format_timestamp(iso: &str, deterministic: bool) -> String {
    let Ok(parsed) = DateTime::parse_from_rfc3339(iso) else {
        return iso.to_owned();
    };
    if deterministic {
        parsed
            .with_timezone(&Utc)
            .format("%d %b %H:%M UTC")
            .to_string()
    } else {
        parsed
            .with_timezone(&Local)
            .format("%d %b %H:%M")
            .to_string()
    }
}

fn is_not_found_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    err.contains("404") || lower.contains("not found") || lower.contains("configuration.not_found")
}

fn muted_small(msg: impl Into<String>, theme: &UsineTheme) -> El {
    text(msg.into())
        .font(theme.kit.ty.small)
        .color(theme.colors.subtext0)
        .wrap()
}

fn mono_sm(msg: impl Into<String>, color: Color, theme: &UsineTheme) -> El {
    let s = msg.into();
    text(s.clone())
        .font(theme.mono_sm())
        .color(color)
        .truncate()
        .shrink()
        .min_w(0.0)
        .help(s)
}

fn plugin_status_badge(plugin: &PluginView, theme: &UsineTheme) -> El {
    let (label, tone) = match plugin.load.as_str() {
        "Loaded" if plugin.running => ("Running", theme.colors.run_succeeded),
        "Loaded" => ("Stopped", theme.colors.run_canceled),
        "Refused" => ("Refused", theme.colors.run_failed),
        "Failed" => ("Failed", theme.colors.run_failed),
        other if other.eq_ignore_ascii_case("disabled") => ("Disabled", theme.colors.run_canceled),
        other if !other.trim().is_empty() => (other, theme.colors.warning),
        _ => ("Unknown", theme.colors.subtext0),
    };
    status_pill(label, tone, theme)
}

fn preflight_outcome_tone(outcome: &str, theme: &UsineTheme) -> Color {
    match outcome {
        "Passed" => theme.colors.run_succeeded,
        "Degraded" => theme.colors.warning,
        "Failed" => theme.colors.run_failed,
        _ => theme.colors.subtext0,
    }
}

fn operation_right_label(permission: &str, scope: &str) -> String {
    let perm = match permission {
        "read" => "Read",
        "operate" => "Operate",
        "maintain" => "Maintain",
        "admin" => "Instance admin",
        other => other,
    };
    let target = match scope {
        "instance" => "the instance",
        "repository" => "the repository",
        "target" => "the task's target",
        other => other,
    };
    format!("{perm} on {target}")
}

fn package_meta_line(plugin: &PluginView) -> String {
    let mut parts = Vec::new();
    if !plugin.package.trim().is_empty() {
        match plugin.version.as_deref().filter(|v| !v.trim().is_empty()) {
            Some(ver) => parts.push(format!("{}@{ver}", plugin.package)),
            None => parts.push(plugin.package.clone()),
        }
    }
    if let Some(level) = plugin.level.as_deref().filter(|s| !s.trim().is_empty()) {
        parts.push(format!("contract {level}"));
    }
    if let Some(adapter) = plugin.adapter.as_deref().filter(|s| !s.trim().is_empty()) {
        parts.push(format!("adapter {adapter}"));
    }
    parts.join(" · ")
}

fn plugin_reason_callout(plugin: &PluginView, key: String, theme: &UsineTheme) -> Option<El> {
    let reason = plugin.reason.as_deref().filter(|r| !r.trim().is_empty())?;
    let title = if plugin.load == "Refused" {
        "Plugin refused"
    } else {
        "Plugin failed"
    };
    Some(
        Callout::danger()
            .role("alert")
            .title(title)
            .description(plain_text(reason))
            .build(&theme.kit)
            .key(key),
    )
}

fn preflight_block(
    preflight: Option<&PluginPreflightView>,
    deterministic: bool,
    empty_label: &str,
    theme: &UsineTheme,
) -> El {
    let Some(pf) = preflight else {
        return muted_small(empty_label, theme);
    };
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(status_pill(
            &pf.outcome,
            preflight_outcome_tone(&pf.outcome, theme),
            theme,
        ))
        .child(
            text(format_timestamp(&pf.at, deterministic))
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0),
        );
    if pf.findings.is_empty() {
        return col()
            .w_full()
            .gap(8.0)
            .child(head)
            .child(muted_small("No findings.", theme));
    }
    let mut findings = col().w_full().gap(6.0);
    for f in &pf.findings {
        let mut trow = row().w_full().gap(8.0).center_y().flex_wrap();
        if !f.title.trim().is_empty() {
            trow = trow.child(
                text(plain_text(&f.title))
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text),
            );
        }
        if !f.code.trim().is_empty() {
            trow = trow.child(mono_sm(&f.code, theme.colors.subtext0, theme));
        }
        let mut item = col()
            .w_full()
            .px(10.0)
            .py(8.0)
            .gap(3.0)
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.crust.alpha(0.55))
            .border(1.0, theme.colors.border_subtle)
            .child(trow);
        let msg = f.message_plain();
        if !msg.trim().is_empty() {
            item = item.child(muted_small(msg, theme));
        }
        findings = findings.child(item);
    }
    col().w_full().gap(8.0).child(head).child(findings)
}

// ---------------------------------------------------------------------------
// List View Cards
// ---------------------------------------------------------------------------

fn list_capabilities_pills(manifest: &PluginManifestView, theme: &UsineTheme) -> Option<El> {
    let mut pills = row().w_full().gap(6.0).center_y().flex_wrap();
    let mut count = 0usize;
    for s in &manifest.streams {
        let lbl = if s.label.trim().is_empty() {
            format!("Stream: {}", s.name)
        } else {
            format!("Stream: {} ({})", s.label, s.name)
        };
        pills = pills.child(status_pill(&lbl, theme.colors.sapphire, theme));
        count += 1;
    }
    for s in &manifest.secrets {
        let (st, tone) = if s.set {
            ("set", theme.colors.run_succeeded)
        } else if s.required {
            ("unset · required", theme.colors.warning)
        } else {
            ("unset", theme.colors.subtext0)
        };
        pills = pills.child(status_pill(&format!("Secret {}: {st}", s.id), tone, theme));
        count += 1;
    }
    for op in &manifest.operations {
        let lbl = if op.label.trim().is_empty() {
            format!("Op: {}", op.name)
        } else {
            format!("Op: {} ({})", op.label, op.name)
        };
        pills = pills.child(status_pill(&lbl, theme.colors.mauve, theme));
        count += 1;
    }
    for ev in &manifest.factory_events {
        pills = pills.child(status_pill(
            &format!("Event: {}", ev.event),
            theme.colors.run_active,
            theme,
        ));
        count += 1;
    }
    if manifest.webhook {
        pills = pills.child(status_pill("Webhook", theme.colors.subtext1, theme));
        count += 1;
    }
    (count > 0).then_some(pills)
}

fn run_preflight_button(
    state: &AppState,
    plugin: &PluginView,
    key: String,
    theme: &UsineTheme,
) -> El {
    let busy = state.plugin_preflight_busy.contains(&plugin.name);
    let name = plugin.name.clone();
    let mut btn = Button::new(if busy {
        "Running preflight…"
    } else {
        "Run preflight"
    })
    .icon(&icons::REFRESH)
    .variant(ButtonVariant::Outline)
    .control_size(ControlSize::Regular)
    .disabled(busy || !plugin.can.run_preflight.allowed)
    .on_press(move |s: &mut AppState| {
        if s.plugin_preflight_busy.insert(name.clone()) {
            s.send(AppCommand::RunPluginPreflight { name: name.clone() });
        }
    });
    if let Some(reason) = plugin.can.run_preflight.reason_plain() {
        btn = btn.help(reason);
    }
    btn.build(&theme.kit).key(key)
}

fn add_plugin_button(key: &str, theme: &UsineTheme) -> El {
    Button::new("Add plugin")
        .icon(&icons::PLUS)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut AppState| {
            s.entity_editor.start_create("plugin", None, None);
            s.entity_editor.text_mode = true;
            s.entity_editor.form_value = json!({});
            s.entity_editor.source_input = TextEdit::new("package: \"\"\n");
        })
        .build(&theme.kit)
        .key(key.to_owned())
}

fn plugin_list_card(state: &AppState, plugin: &PluginView, theme: &UsineTheme) -> El {
    let safe = sanitize_key_segment(&plugin.name);
    let origin = if plugin.bundled {
        status_pill("Bundled", theme.colors.sapphire, theme)
    } else {
        status_pill("External", theme.colors.mauve, theme)
    };
    let meta = package_meta_line(plugin);
    let cfg_name = plugin.name.clone();
    let configure_btn = Button::new("Configure")
        .icon(&icons::GEAR)
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Regular)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.request_navigate_tx(
                Route::PluginDetail {
                    name: cfg_name.clone(),
                },
                tx,
            )
        })
        .build(&theme.kit)
        .key(format!("plugin-configure-{safe}"));

    let mut title_col = col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(
        row()
            .gap(8.0)
            .center_y()
            .flex_wrap()
            .child(
                text(plugin.name.clone())
                    .font(theme.kit.ty.body_medium)
                    .color(theme.colors.text),
            )
            .child(origin)
            .child(plugin_status_badge(plugin, theme)),
    );
    if !meta.is_empty() {
        title_col = title_col.child(
            text(meta)
                .font(theme.mono_sm())
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        );
    }

    let header = row()
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(12.0)
        .justify_between()
        .center_y()
        .flex_wrap()
        .fill(theme.colors.surface0.alpha(0.28))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(title_col)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .shrink_by(0.0)
                .flex_wrap()
                .child(run_preflight_button(
                    state,
                    plugin,
                    format!("plugin-preflight-{safe}"),
                    theme,
                ))
                .child(configure_btn),
        );

    let mut body = col().w_full().padding(16.0).gap(12.0);
    if let Some(alert) = plugin_reason_callout(plugin, format!("plugin-reason-{safe}"), theme) {
        body = body.child(alert);
    }
    if let Some(manifest) = &plugin.manifest {
        if let Some(caps) = list_capabilities_pills(manifest, theme) {
            body = body.child(caps);
        }
    } else {
        body = body.child(muted_small(
            "Manifest unavailable because the server did not finish importing this plugin.",
            theme,
        ));
    }

    body = body.child(field_divider(theme)).child(
        col()
            .w_full()
            .gap(6.0)
            .child(
                text("Last preflight")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            )
            .child(preflight_block(
                plugin.preflight.as_ref(),
                state.deterministic_now_ms.is_some(),
                "Not checked yet.",
                theme,
            )),
    );
    if let Some(refusal) = plugin.can.run_preflight.reason_plain() {
        body = body.child(
            text(refusal)
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
                .wrap(),
        );
    }

    col()
        .key(format!("plugin-card-{safe}"))
        .w_full()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .clip_soft(0.0)
        .child(header)
        .child(body)
}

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

fn plugin_summary_section(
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

fn plugin_form_body(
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

fn save_plugin_form(state: &mut AppState, identifier: &str) {
    let payload = if state.entity_editor.form_value.is_object() {
        state.entity_editor.form_value.clone()
    } else {
        json!({})
    };
    dispatch_entity_save(state, "plugin", identifier, Some(payload), None);
}

fn start_add_existing_plugin_entry(state: &mut AppState, name: &str) {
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

// ---------------------------------------------------------------------------
// Public Entrypoints
// ---------------------------------------------------------------------------

/// Renders `Route::Plugins`.
pub fn list_view(state: &AppState, theme: &UsineTheme, _overlays: &mut Vec<El>) -> El {
    if state.entity_editor.create_kind.as_deref() == Some("plugin") {
        let id = state.entity_editor.identifier.clone();
        let panel = create_entity_panel(
            state,
            "plugin",
            "Add plugin",
            "Plugin name",
            "tracker",
            "Lowercase letters, numbers, and hyphens. Stored under plugins.<name> in usine.yaml.",
            plugin_form_body(state, &id, None, theme),
            |s: &mut AppState| {
                let plugin_id = s.entity_editor.identifier.clone();
                save_plugin_form(s, &plugin_id);
            },
            |s: &mut AppState| s.entity_editor.reset(),
            theme,
        );
        return settings_page("plugins-create-scroll", 960.0, panel, theme);
    }

    let subtitle = match state.plugins.as_ref().map(|v| v.plugins.len()) {
        Some(1) => "1 plugin".to_owned(),
        Some(n) => format!("{n} plugins"),
        None => "Installed plugins, capabilities, and preflight status".to_owned(),
    };
    let mut actions = row().gap(8.0).center_y().child(
        Button::new("Refresh")
            .icon(&icons::REFRESH)
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Regular)
            .disabled(state.plugins_loading)
            .on_press(|s: &mut AppState| {
                s.plugins_loading = true;
                s.plugins_error = None;
                s.send(AppCommand::LoadPlugins);
                s.send(AppCommand::LoadPluginOperations);
            })
            .build(&theme.kit)
            .key("plugins-refresh"),
    );
    if state.is_admin() {
        actions = actions.child(add_plugin_button("plugins-add-button", theme));
    }

    let mut content =
        col()
            .key("plugins-list-content")
            .w_full()
            .gap(16.0)
            .child(settings_page_header(
                "Plugins",
                Some(&subtitle),
                Some(actions),
                theme,
            ));
    if let Some(view) = &state.plugins {
        let trust = view.trust.plain();
        if !trust.trim().is_empty() {
            content = content.child(
                Callout::warning()
                    .role("note")
                    .title("Plugin trust")
                    .description(trust)
                    .build(&theme.kit)
                    .key("plugins-trust-callout"),
            );
        }
        let agent_ops = view.agent_operations.plain();
        if !agent_ops.trim().is_empty() {
            content = content.child(
                Callout::info()
                    .role("note")
                    .title("Agent operations")
                    .description(agent_ops)
                    .build(&theme.kit)
                    .key("plugins-agent-ops-callout"),
            );
        }
    }
    if let Some(err) = &state.plugins_error {
        content = content.child(
            col()
                .w_full()
                .gap(10.0)
                .child(
                    Callout::danger()
                        .role("alert")
                        .title("Could not load plugins")
                        .description(err.clone())
                        .build(&theme.kit)
                        .key("plugins-load-error"),
                )
                .child(
                    row().child(
                        Button::new("Retry")
                            .icon(&icons::REFRESH)
                            .variant(ButtonVariant::Outline)
                            .control_size(ControlSize::Regular)
                            .on_press(|s: &mut AppState| {
                                s.plugins_loading = true;
                                s.plugins_error = None;
                                s.send(AppCommand::LoadPlugins);
                            })
                            .build(&theme.kit)
                            .key("plugins-load-retry"),
                    ),
                ),
        );
    }
    if state.plugins_loading && state.plugins.is_none() {
        content = content.child(loading_skeleton_panel(
            "Loading plugins…",
            "Fetching installed plugins, manifests, and preflight status.",
            3,
            theme,
        ));
    } else if let Some(view) = &state.plugins {
        if view.plugins.is_empty() {
            let empty_action = state
                .is_admin()
                .then(|| add_plugin_button("plugins-empty-add-button", theme));
            content = content.child(empty_state(
                &icons::PLUG,
                "No plugins loaded",
                "Add a plugin entry in configuration to connect additional streams and operations.",
                empty_action,
                theme,
            ));
        } else {
            let mut list = col().key("plugins-card-list").w_full().gap(14.0);
            for plugin in &view.plugins {
                list = list.child(plugin_list_card(state, plugin, theme));
            }
            content = content.child(list);
        }
    }
    settings_page("plugins-list-scroll", 1040.0, content, theme)
}

/// Renders `Route::PluginDetail`.
pub fn detail_view(
    state: &AppState,
    name: &str,
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    let safe = sanitize_key_segment(name);
    let is_admin = state.is_admin();
    let plugin = state
        .plugins
        .as_ref()
        .and_then(|v| v.plugins.iter().find(|p| p.name == name));
    let agent_ops = state
        .plugins
        .as_ref()
        .map(|v| v.agent_operations.plain())
        .unwrap_or_default();
    let subtitle = plugin
        .map(package_meta_line)
        .filter(|s| !s.is_empty())
        .or_else(|| Some("Plugin configuration and runtime diagnostics".to_owned()));

    let ed = &state.entity_editor;
    if !ed.creating
        && ed.entity.is_none()
        && !ed.loading
        && ed.load_error.as_deref().is_some_and(is_not_found_error)
    {
        let add_name = name.to_owned();
        let mut actions = row().gap(8.0).center_y();
        if is_admin {
            actions = actions
                .child(
                    Button::new("View history")
                        .icon(&icons::HISTORY)
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Regular)
                        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                            s.request_navigate_tx(Route::InstanceHistory, tx)
                        })
                        .build(&theme.kit)
                        .key(format!("plugin-missing-history-{safe}")),
                )
                .child(
                    Button::new("Add configuration entry")
                        .icon(&icons::PLUS)
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .on_press(move |s: &mut AppState| {
                            start_add_existing_plugin_entry(s, &add_name)
                        })
                        .build(&theme.kit)
                        .key(format!("plugin-add-entry-{safe}")),
                );
        }
        let body = col()
            .key(format!("plugin-detail-missing-{safe}"))
            .w_full()
            .gap(16.0)
            .child(settings_page_header(name, subtitle.as_deref(), Some(actions), theme))
            .child(settings_card(
                "Configuration entry",
                Some("No stored override in usine.yaml yet."),
                None,
                muted_small("This plugin currently uses its defaults. Add a configuration entry to customize settings or secret mappings.", theme),
                theme,
            ))
            .child(plugin_summary_section(state, name, plugin, &agent_ops, theme));
        return settings_page(&format!("plugin-detail-scroll-{name}"), 980.0, body, theme);
    }

    let entity_can = ed.entity.as_ref().and_then(|e| e.can.as_ref());
    let cfg = EntityEditorConfig {
        title: name.to_owned(),
        subtitle,
        file_path: Some(format!("plugin:{name}")),
        kind: "plugin".to_owned(),
        identifier: name.to_owned(),
        can_edit: is_admin && entity_can.is_none_or(|c| c.replace_configuration_entity.allowed),
        can_delete: is_admin
            && !ed.creating
            && entity_can.is_none_or(|c| c.delete_configuration_entity.allowed),
        direct_edit: ed.creating,
        history_route: is_admin.then_some(Route::InstanceHistory),
        references: Vec::new(),
        allow_text_toggle: true,
    };

    let mut read_body = col()
        .key(format!("plugin-read-body-{safe}"))
        .w_full()
        .gap(16.0)
        .child(plugin_summary_section(
            state, name, plugin, &agent_ops, theme,
        ));
    if let Some(entity) = &ed.entity
        && !entity.text.trim().is_empty()
    {
        read_body = read_body.child(settings_card(
            "Stored configuration",
            Some("Current YAML entry stored for this plugin."),
            None,
            col()
                .w_full()
                .px(12.0)
                .py(10.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.crust)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text(entity.text.clone())
                        .font(theme.mono_table())
                        .color(theme.colors.text)
                        .wrap(),
                ),
            theme,
        ));
    }

    let plugin_for_save = name.to_owned();
    let shell = entity_editor_shell(
        state,
        &cfg,
        Some(read_body),
        plugin_form_body(state, name, plugin, theme),
        move |s: &mut AppState| save_plugin_form(s, &plugin_for_save),
        theme,
    );

    let mut page_body = col()
        .key(format!("plugin-detail-content-{safe}"))
        .w_full()
        .gap(16.0);
    if ed.creating {
        let cancel_name = name.to_owned();
        page_body = page_body.child(
            row().w_full().child(
                Button::new("Cancel adding entry")
                    .icon(&icons::ARROW_LEFT)
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .disabled(ed.saving)
                    .on_press(move |s: &mut AppState| {
                        s.entity_editor
                            .open_for("plugin", cancel_name.clone(), false);
                        s.entity_editor.text_mode = true;
                        s.send(AppCommand::LoadConfigurationEntity {
                            kind: "plugin".to_owned(),
                            identifier: cancel_name.clone(),
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("plugin-cancel-add-entry-{safe}")),
            ),
        );
    }
    page_body = page_body.child(shell);
    if ed.creating || ed.editing {
        page_body = page_body.child(plugin_summary_section(
            state, name, plugin, &agent_ops, theme,
        ));
    }
    settings_page(
        &format!("plugin-detail-scroll-{name}"),
        980.0,
        page_body,
        theme,
    )
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, TextEdit, col};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        Can, ConfigurationEntityKey, ConfigurationEntityView, Message, PluginCan,
        PluginFactoryEventView, PluginManifestView, PluginOperationView,
        PluginPreflightFindingView, PluginPreflightView, PluginSecretView, PluginStreamView,
        PluginView, PluginsView,
    };
    use usine_rune_core::commands::{AppCommand, BackendEvent, ConfigurationEntityProbe};

    use super::{detail_view, list_view};
    use crate::state::{AppState, CreateEntityStep, Route};

    fn collect_texts(rt: &Runtime<AppState>) -> Vec<String> {
        let mut out = Vec::new();
        for el in rt.elements() {
            if let Some(t) = el.text {
                out.push(t);
            }
            if let Some(l) = el.label {
                out.push(l);
            }
        }
        out
    }

    fn host_list(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let mut overlays = Vec::new();
        col()
            .w(1080.0)
            .h(1200.0)
            .child(list_view(state, &state.theme, &mut overlays))
    }

    fn host_detail(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        let mut overlays = Vec::new();
        let name = match &state.route {
            Route::PluginDetail { name } => name.as_str(),
            _ => "source-sync",
        };
        col()
            .w(1080.0)
            .h(1200.0)
            .child(detail_view(state, name, &state.theme, &mut overlays))
    }

    fn sample_plugins_view() -> PluginsView {
        PluginsView {
            trust: Message {
                code: "plugins.trust".to_owned(),
                data: json!({}),
                message: "Plugins run inside the server process with full access.".to_owned(),
            },
            agent_operations: Message {
                code: "plugins.agent_operations".to_owned(),
                data: json!({}),
                message: "Grant plugin operations explicitly on device tokens.".to_owned(),
            },
            plugins: vec![
                PluginView {
                    name: "source-sync".to_owned(),
                    bundled: true,
                    package: "@usine/plugin-source".to_owned(),
                    version: Some("0.14.0".to_owned()),
                    level: Some("0.4".to_owned()),
                    adapter: None,
                    load: "Loaded".to_owned(),
                    reason: None,
                    running: true,
                    preflight: Some(PluginPreflightView {
                        plugin: "source-sync".to_owned(),
                        outcome: "Passed".to_owned(),
                        findings: Vec::new(),
                        at: "2026-12-10T17:45:00Z".to_owned(),
                    }),
                    manifest: Some(PluginManifestView {
                        settings: json!({
                            "type": "object",
                            "properties": {
                                "poll_interval": {
                                    "type": "integer",
                                    "description": "Seconds between source polls."
                                }
                            }
                        }),
                        secrets: vec![PluginSecretView {
                            id: "webhook_secret".to_owned(),
                            description: "Verifies incoming webhook payloads.".to_owned(),
                            required: false,
                            variable: Some("SOURCE_WEBHOOK_SECRET".to_owned()),
                            set: true,
                        }],
                        egress: vec!["api.example.test".to_owned()],
                        streams: vec![PluginStreamView {
                            name: "source.issue".to_owned(),
                            label: "Issues".to_owned(),
                            settings: json!({}),
                        }],
                        webhook: true,
                        uses: Vec::new(),
                        factory_events: vec![PluginFactoryEventView {
                            event: "run.completed".to_owned(),
                            sentence: Message {
                                code: "event.run".to_owned(),
                                data: json!({}),
                                message: "Receives completed run notifications.".to_owned(),
                            },
                        }],
                        operations: vec![PluginOperationView {
                            name: "source.poll".to_owned(),
                            plugin: "source-sync".to_owned(),
                            label: "Poll now".to_owned(),
                            permission: "operate".to_owned(),
                            scope: "repository".to_owned(),
                            confirm: false,
                            parameters: serde_json::Map::new(),
                        }],
                    }),
                    can: PluginCan {
                        run_preflight: Can::allowed(),
                    },
                },
                PluginView {
                    name: "issue-tracker".to_owned(),
                    bundled: false,
                    package: "@acme/usine-tracker".to_owned(),
                    version: Some("1.2.3".to_owned()),
                    level: Some("0.4".to_owned()),
                    adapter: Some("0.3".to_owned()),
                    load: "Loaded".to_owned(),
                    reason: None,
                    running: true,
                    preflight: Some(PluginPreflightView {
                        plugin: "issue-tracker".to_owned(),
                        outcome: "Degraded".to_owned(),
                        findings: vec![PluginPreflightFindingView {
                            code: "tracker.secret_missing".to_owned(),
                            title: "Webhook secret unset".to_owned(),
                            message: r"Set `TRACKER\_SECRET` to verify signatures.".to_owned(),
                        }],
                        at: "2026-12-10T17:40:00Z".to_owned(),
                    }),
                    manifest: None,
                    can: PluginCan {
                        run_preflight: Can::allowed(),
                    },
                },
                PluginView {
                    name: "broken-ext".to_owned(),
                    bundled: false,
                    package: "@acme/usine-broken".to_owned(),
                    version: Some("0.1.0".to_owned()),
                    level: None,
                    adapter: None,
                    load: "Failed".to_owned(),
                    reason: Some("Contract level 0.1 is no longer supported.".to_owned()),
                    running: false,
                    preflight: None,
                    manifest: None,
                    can: PluginCan {
                        run_preflight: Can::refused(Message {
                            code: "plugin.not_loaded".to_owned(),
                            data: json!({}),
                            message: "Preflight requires a loaded plugin.".to_owned(),
                        }),
                    },
                },
            ],
        }
    }

    #[test]
    fn plugins_list_renders_status_findings_preflight_busy_and_configure_nav() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-plugins-test"), Some(tx));
        state.route = Route::Plugins;
        state.deterministic_now_ms = Some(1_796_925_600_000);
        state.plugins = Some(sample_plugins_view());

        let mut rt = Runtime::new(state, host_list, (1080.0, 1200.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Plugins run inside the server process"))
        );
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Grant plugin operations explicitly"))
        );
        assert!(texts.iter().any(|t| t == "Bundled"));
        assert!(texts.iter().any(|t| t == "External"));
        assert!(texts.iter().any(|t| t == "Running"));
        assert!(texts.iter().any(|t| t == "Failed"));
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Contract level 0.1 is no longer supported."))
        );
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Stream: Issues (source.issue)"))
        );
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Secret webhook_secret: set"))
        );
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Op: Poll now (source.poll)"))
        );
        assert!(texts.iter().any(|t| t.contains("Event: run.completed")));
        assert!(texts.iter().any(|t| t == "Webhook secret unset"));
        assert!(texts.iter().any(|t| t == "tracker.secret_missing"));
        assert!(
            texts
                .iter()
                .any(|t| t == "Set `TRACKER_SECRET` to verify signatures.")
        );

        // Refused preflight button is disabled and dispatches nothing.
        rt.click("plugin-preflight-broken-ext");
        rt.frame(1.0 / 60.0);
        assert!(rx.try_recv().is_err());

        // Allowed preflight button marks busy and dispatches RunPluginPreflight once.
        rt.click("plugin-preflight-source-sync");
        rt.frame(1.0 / 60.0);
        assert!(rt.state.plugin_preflight_busy.contains("source-sync"));
        match rx.try_recv().expect("expected RunPluginPreflight") {
            AppCommand::RunPluginPreflight { name } => assert_eq!(name, "source-sync"),
            other => panic!("expected RunPluginPreflight, got {other:?}"),
        }

        // Clicking again while busy does not double-dispatch.
        rt.click("plugin-preflight-source-sync");
        rt.frame(1.0 / 60.0);
        assert!(rx.try_recv().is_err());

        // Clicking Configure navigates to Route::PluginDetail and loads entity.
        rt.click("plugin-configure-source-sync");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.route,
            Route::PluginDetail {
                name: "source-sync".to_owned()
            }
        );
        let cmds: Vec<AppCommand> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        assert!(cmds.iter().any(|c| matches!(
            c,
            AppCommand::LoadConfigurationEntity { kind, identifier }
                if kind == "plugin" && identifier == "source-sync"
        )));
    }

    #[test]
    fn plugin_detail_renders_summary_yaml_editor_and_missing_entry_add_flow() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-plugin-detail"), Some(tx));
        state.route = Route::PluginDetail {
            name: "source-sync".to_owned(),
        };
        state.deterministic_now_ms = Some(1_796_925_600_000);
        state.plugins = Some(sample_plugins_view());
        state.entity_editor.open_for("plugin", "source-sync", false);
        state.entity_editor.loading = false;
        state.entity_editor.text_mode = true;
        state.entity_editor.entity = Some(ConfigurationEntityView {
            key: ConfigurationEntityKey::new("plugin", "source-sync"),
            value: json!({ "poll_interval": 30 }),
            text: "poll_interval: 30\n".to_owned(),
            number: 7,
            quarantine: None,
            can: None,
        });
        state.entity_editor.form_value = json!({ "poll_interval": 30 });
        state.entity_editor.source_input = TextEdit::new("poll_interval: 30\n");

        let mut rt = Runtime::new(state, host_detail, (1080.0, 1200.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t == "Ships with usine"));
        assert!(texts.iter().any(|t| t == "SOURCE_WEBHOOK_SECRET"));
        assert!(
            texts
                .iter()
                .any(|t| t.contains("POST /webhooks/source-sync"))
        );
        assert!(texts.iter().any(|t| t.contains("poll_interval: 30")));

        // Enter edit mode -> YAML text editor opens and Save dispatches text replacement.
        rt.click("entity-start-edit-plugin-source-sync");
        rt.frame(1.0 / 60.0);
        assert!(rt.state.entity_editor.editing);
        assert!(rt.state.entity_editor.text_mode);
        rt.state.entity_editor.source_input = TextEdit::new("poll_interval: 45\n");
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        rt.click("entity-save-plugin-source-sync");
        rt.frame(1.0 / 60.0);
        let cmds: Vec<AppCommand> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        assert!(cmds.iter().any(|c| matches!(
            c,
            AppCommand::SaveConfigurationEntity { kind, identifier, replacement }
                if kind == "plugin"
                    && identifier == "source-sync"
                    && replacement.expected == 7
                    && replacement.text.as_deref() == Some("poll_interval: 45\n")
                    && replacement.value.is_none()
        )));

        // Missing entry (404 on bundled plugin) renders Add configuration entry button -> probes head.
        rt.state.entity_editor.reset();
        rt.state.entity_editor.kind = "plugin".to_owned();
        rt.state.entity_editor.identifier = "source-sync".to_owned();
        rt.state.entity_editor.load_error = Some("HTTP 404 configuration.not_found".to_owned());
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("plugin-add-entry-source-sync").is_some());

        rt.click("plugin-add-entry-source-sync");
        rt.frame(1.0 / 60.0);
        assert!(rt.state.entity_editor.creating);
        assert!(matches!(
            rx.try_recv().expect("expected ProbeConfigurationEntity"),
            AppCommand::ProbeConfigurationEntity { kind, identifier }
                if kind == "plugin" && identifier == "source-sync"
        ));
    }

    #[test]
    fn plugins_add_plugin_flow_probes_and_saves_yaml_entity() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-plugins-add"), Some(tx));
        state.route = Route::Plugins;
        state.plugins = Some(sample_plugins_view());

        let mut rt = Runtime::new(state, host_list, (1080.0, 1200.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        rt.click("plugins-add-button");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.entity_editor.create_kind.as_deref(),
            Some("plugin")
        );
        assert_eq!(rt.state.entity_editor.create_step, CreateEntityStep::Name);

        rt.state.entity_editor.create_name_input = TextEdit::new("alerts");
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("create-entity-continue-plugin");
        rt.frame(1.0 / 60.0);
        assert!(matches!(
            rx.try_recv().expect("expected ProbeConfigurationEntity"),
            AppCommand::ProbeConfigurationEntity { kind, identifier }
                if kind == "plugin" && identifier == "alerts"
        ));

        rt.update(|s, rtx| {
            s.apply_backend_event(
                BackendEvent::ConfigurationEntityProbed {
                    kind: "plugin".to_owned(),
                    identifier: "alerts".to_owned(),
                    result: Ok(ConfigurationEntityProbe::Available { head: 12 }),
                },
                rtx,
            );
        });
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.entity_editor.create_step, CreateEntityStep::Form);

        rt.state.entity_editor.source_input = TextEdit::new("package: \"@acme/usine-alerts\"\n");
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("entity-save-plugin-alerts");
        rt.frame(1.0 / 60.0);
        let cmds: Vec<AppCommand> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        assert!(cmds.iter().any(|c| matches!(
            c,
            AppCommand::SaveConfigurationEntity { kind, identifier, replacement }
                if kind == "plugin"
                    && identifier == "alerts"
                    && replacement.expected == 12
                    && replacement.text.as_deref() == Some("package: \"@acme/usine-alerts\"\n")
        )));
    }
}
