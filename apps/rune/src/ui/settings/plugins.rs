//! Instance Plugins list (`Route::Plugins`) and Plugin detail (`Route::PluginDetail`).

mod detail;
mod fields;

use chrono::{DateTime, Local, Utc};
use rune::{Color, El, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{
    PluginManifestView, PluginPreflightView, PluginView, plain_text,
};
use usine_rune_core::commands::AppCommand;

use crate::commands::page::{self, PageButton};
use crate::commands::{OpensPage, ids};
use crate::state::{AppState, EditorSlot, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    Callout, compact_empty_state, empty_state, inset_header_corners, loading_skeleton_panel,
    panel_card, surface_card,
};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    EditorLayout, EntityEditorConfig, create_entity_panel, entity_editor_shell, field_divider,
    settings_card, settings_page, settings_page_header, status_pill,
};

use detail::{
    plugin_form_body, plugin_summary_section, save_plugin_form, start_add_existing_plugin_entry,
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
        .color(theme.colors.text_muted)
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
        _ => ("Unknown", theme.colors.text_muted),
    };
    status_pill(label, tone, theme)
}

fn preflight_outcome_tone(outcome: &str, theme: &UsineTheme) -> Color {
    match outcome {
        "Passed" => theme.colors.run_succeeded,
        "Degraded" => theme.colors.warning,
        "Failed" => theme.colors.run_failed,
        _ => theme.colors.text_muted,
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
                .color(theme.colors.text_muted),
        );
    if pf.findings.is_empty() {
        return col()
            .w_full()
            .gap(8.0)
            .child(head)
            .child(compact_empty_state("No findings.", theme));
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
            trow = trow.child(mono_sm(&f.code, theme.colors.text_muted, theme));
        }
        let mut item = surface_card(col(), theme)
            .w_full()
            .px(8.0)
            .py(8.0)
            .gap(2.0)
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
        pills = pills.child(status_pill(&lbl, theme.colors.info, theme));
        count += 1;
    }
    for s in &manifest.secrets {
        let (st, tone) = if s.set {
            ("set", theme.colors.run_succeeded)
        } else if s.required {
            ("unset · required", theme.colors.warning)
        } else {
            ("unset", theme.colors.text_muted)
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
        pills = pills.child(status_pill(&lbl, theme.colors.accent, theme));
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
        pills = pills.child(status_pill("Webhook", theme.colors.text_secondary, theme));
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
    let title = format!("Run preflight · {}", plugin.name);
    let busy = state.plugin_preflight_busy.contains(&plugin.name);
    let command = ids::PLUGIN_PREFLIGHT.on(&plugin.name);
    let takes = page::takes(
        command.clone(),
        &title,
        busy,
        Some(&plugin.can.run_preflight),
    );
    let name = plugin.name.clone();
    let mut btn = Button::new(if busy {
        "Running preflight…"
    } else {
        "Run preflight"
    })
    .icon(&icons::REFRESH)
    .variant(ButtonVariant::Outline)
    .control_size(ControlSize::Regular)
    .page_action(command, title, takes, move |s: &mut AppState| {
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
        })
        .build(&theme.kit)
        .key(key.to_owned())
}

fn plugin_list_card(state: &AppState, plugin: &PluginView, theme: &UsineTheme) -> El {
    let safe = sanitize_key_segment(&plugin.name);
    let origin = if plugin.bundled {
        status_pill("Bundled", theme.colors.info, theme)
    } else {
        status_pill("External", theme.colors.accent, theme)
    };
    let meta = package_meta_line(plugin);
    let configure = ids::PLUGIN_OPEN.on(plugin.name.as_str());
    let configure_btn = Button::new("Configure")
        .icon(&icons::GEAR)
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Regular)
        .on_press_tx({
            let configure = configure.clone();
            move |s: &mut AppState, tx: &mut Tx| {
                s.follow_link_at_once(configure.clone(), tx);
            }
        })
        .build(&theme.kit)
        .opens_page(configure)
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
                .color(theme.colors.text_muted)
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
        .corners(inset_header_corners(theme.kit.radius.md))
        .fill(theme.colors.surface.alpha(0.28))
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
                    .color(theme.colors.text_muted),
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
                .color(theme.detail_ink)
                .wrap(),
        );
    }

    panel_card(col(), theme)
        .key(format!("plugin-card-{safe}"))
        .w_full()
        .border_layout()
        .clip_soft(0.0)
        .child(header)
        .child(body)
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
            EditorLayout::Page(vec![]),
            "plugin",
            "Add plugin",
            "Plugin name",
            "tracker",
            "Lowercase letters, numbers, and hyphens. Stored under plugins.<name> in usine.yaml.",
            plugin_form_body(state, &id, None, theme),
            save_plugin_form,
            |s: &mut AppState, _| s.entity_editor.reset(),
            None,
            theme,
        );
        return settings_page(state, "plugins-create-scroll", panel, theme);
    }

    let subtitle = state.plugins.as_ref().map(|v| match v.plugins.len() {
        1 => "1 plugin".to_owned(),
        n => format!("{n} plugins"),
    });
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
                state,
                "Plugins",
                subtitle.as_deref(),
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
                .gap(12.0)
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
        content = content.child(loading_skeleton_panel("Loading plugins…", 3, theme));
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
            let mut list = col().key("plugins-card-list").w_full().gap(12.0);
            for plugin in &view.plugins {
                list = list.child(plugin_list_card(state, plugin, theme));
            }
            content = content.child(list);
        }
    }
    settings_page(state, "plugins-list-scroll", content, theme)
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
    let subtitle = plugin.map(package_meta_line).filter(|s| !s.is_empty());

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
                            s.follow_link_at_once(ids::NAV_HISTORY, tx);
                        })
                        .build(&theme.kit)
                        .opens_page(ids::NAV_HISTORY)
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
            .child(settings_page_header(
                state,
                name,
                subtitle.as_deref(),
                Some(actions),
                theme,
            ))
            .child(settings_card(
                "Configuration entry",
                None,
                None,
                muted_small("Using plugin defaults.", theme),
                theme,
            ))
            .child(plugin_summary_section(
                state, name, plugin, &agent_ops, theme,
            ));
        return settings_page(state, &format!("plugin-detail-scroll-{name}"), body, theme);
    }

    let entity_can = ed.entity.as_ref().and_then(|e| e.can.as_ref());
    let cfg = EntityEditorConfig {
        slot: EditorSlot::Settings,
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
        .gap(16.0);
    if !ed.creating && !ed.editing {
        read_body = read_body.child(plugin_summary_section(
            state, name, plugin, &agent_ops, theme,
        ));
    }
    if let Some(entity) = &ed.entity
        && !entity.text.trim().is_empty()
    {
        read_body = read_body.child(settings_card(
            "Stored configuration",
            None,
            None,
            surface_card(col(), theme).w_full().px(12.0).py(8.0).child(
                text(entity.text.clone())
                    .font(theme.mono_table())
                    .color(theme.colors.text)
                    .wrap(),
            ),
            theme,
        ));
    }

    let mut page_body = col()
        .key(format!("plugin-detail-content-{safe}"))
        .w_full()
        .gap(16.0);
    let mut navigation = Vec::new();
    if ed.creating {
        let cancel_name = name.to_owned();
        navigation.push(
            row().w_full().child(
                Button::new("Cancel adding entry")
                    .icon(&icons::ARROW_LEFT)
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .disabled(ed.is_writing())
                    .on_press(move |s: &mut AppState| {
                        s.entity_editor
                            .open_for("plugin", cancel_name.clone(), false);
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
    if ed.creating && ed.create_head.is_none() {
        page_body = page_body
            .child(settings_page_header(
                state,
                name,
                cfg.subtitle.as_deref(),
                None,
                theme,
            ))
            .children(navigation)
            .child(muted_small(
                ed.create_probe_error
                    .as_deref()
                    .unwrap_or("Loading plugin template…"),
                theme,
            ));
    } else {
        page_body = page_body.child(entity_editor_shell(
            state,
            &cfg,
            EditorLayout::Page(navigation),
            Some(read_body),
            plugin_form_body(state, name, plugin, theme),
            save_plugin_form,
            theme,
        ));
    }
    if ed.creating || ed.editing {
        page_body = page_body.child(plugin_summary_section(
            state, name, plugin, &agent_ops, theme,
        ));
    }
    settings_page(
        state,
        &format!("plugin-detail-scroll-{name}"),
        page_body,
        theme,
    )
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, TextEdit, col};
    use serde_json::{Value, json};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        Can, ConfigurationDraft, ConfigurationDraftView, ConfigurationEntityKey,
        ConfigurationEntityView, Message, PluginCan, PluginFactoryEventView, PluginManifestView,
        PluginOperationView, PluginPreflightFindingView, PluginPreflightView, PluginSecretView,
        PluginStreamView, PluginView, PluginsView,
    };
    use usine_rune_core::commands::{AppCommand, BackendEvent, ConfigurationEntityProbe};

    use super::{detail_view, list_view};
    use crate::state::{AppState, CreateEntityStep, Route};
    use crate::ui::markdown::sanitize_key_segment;
    use crate::ui::tests_layout::accessibility_node;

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

    /// The form of `source-sync`, with `value` as its saved settings.
    fn mount_plugin_form(
        plugins: PluginsView,
        value: Value,
    ) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-plugin-settings"), Some(tx));
        state.route = Route::PluginDetail {
            name: "source-sync".into(),
        };
        state.plugins = Some(plugins);
        state.entity_editor.open_for("plugin", "source-sync", true);
        state.entity_editor.loading = false;
        state.entity_editor.form_value = value.clone();
        state.entity_editor.entity = Some(ConfigurationEntityView {
            key: ConfigurationEntityKey::new("plugin", "source-sync"),
            value,
            text: String::new(),
            number: 7,
            quarantine: None,
            can: None,
        });
        let mut rt = Runtime::new(state, host_detail, (1080.0, 1200.0), Env::new(true, 1.0));
        rt.frame(0.0);
        (rt, rx)
    }

    /// Catches a switch without a name, or with a name that a screen reader mistakes for its state.
    #[test]
    fn a_plugin_switch_is_named_after_its_setting() {
        for (key, title, label) in [
            ("sync_drafts", json!("Sync drafts"), "Sync drafts"),
            ("sync_drafts", Value::Null, "sync_drafts"),
            ("sync_drafts", json!(" "), "sync_drafts"),
            ("sync_drafts", json!("On"), "sync_drafts"),
            ("sync_drafts", json!("Off"), "sync_drafts"),
            ("sync_drafts", json!("ON"), "sync_drafts"),
            ("sync_drafts", json!(" oFF "), "sync_drafts"),
            ("On", json!("Sync drafts"), "Sync drafts"),
            ("On", Value::Null, "source-sync setting \"On\""),
            ("oFF", json!("On"), "source-sync setting \"oFF\""),
            (" ", Value::Null, "source-sync setting \" \""),
        ] {
            let mut plugins = sample_plugins_view();
            let manifest = plugins.plugins[0].manifest.as_mut().expect("manifest");
            manifest.settings["properties"] = json!({ key: { "type": "boolean", "title": title } });
            let (rt, _rx) = mount_plugin_form(plugins, json!({}));
            let id = format!("plugin-setting-{}", sanitize_key_segment(key));
            let switch = accessibility_node(&rt, &id);
            assert_eq!(switch["name"], label, "{key:?} {title}");
            let mut texts = rt.elements().into_iter().filter_map(|e| e.text);
            assert!(texts.any(|text| text == label), "{key:?} {title}");
        }
    }

    #[test]
    fn plugin_form_saves_numeric_settings_and_maps_environment_names_without_losing_other_keys() {
        let value = json!({"secrets":{"other":"KEEP"}, "nested":{"enabled":true}});
        let (mut rt, mut rx) = mount_plugin_form(sample_plugins_view(), value);
        rt.click("plugin-setting-poll_interval");
        rt.paste("45");
        rt.click("plugin-secret-webhook_secret");
        rt.paste("SYNC_SECRET");
        rt.click("entity-mode-toggle-plugin-source-sync");
        let AppCommand::CheckConfigurationDraft {
            request,
            draft: ConfigurationDraft::Form { mut value },
            ..
        } = rx.try_recv().unwrap()
        else {
            panic!("expected plugin form draft");
        };
        assert_eq!(
            value,
            json!({
                "poll_interval":45, "nested":{"enabled":true},
                "secrets":{"other":"KEEP","webhook_secret":"SYNC_SECRET"}
            })
        );
        let yaml = "poll_interval: 45\nnested: {enabled: true}\nsecrets: {other: KEEP, webhook_secret: SYNC_SECRET}\n";
        let reply = |request, value, text| BackendEvent::ConfigurationDraftChecked {
            request,
            result: Ok(ConfigurationDraftView {
                key: ConfigurationEntityKey::new("plugin", "source-sync"),
                value,
                text,
                problems: vec![],
            }),
        };
        rt.update(|s, tx| s.apply_backend_event(reply(request, value.clone(), yaml.into()), tx));
        rt.frame(1.0 / 60.0);
        assert!(
            rt.find("entity-source-textarea-plugin-source-sync")
                .is_some()
        );
        assert_eq!(rt.state.entity_editor.source_input.text, yaml);

        rt.update(|s, _| {
            s.entity_editor.source_input = TextEdit::new(yaml.replace("45", "60"));
            s.entity_editor.changed();
        });
        rt.click("entity-mode-toggle-plugin-source-sync");
        let AppCommand::CheckConfigurationDraft {
            request,
            draft: ConfigurationDraft::Source { text },
            ..
        } = rx.try_recv().unwrap()
        else {
            panic!("expected plugin YAML draft");
        };
        assert_eq!(text, yaml.replace("45", "60"));
        value["poll_interval"] = json!(60);
        rt.update(|s, tx| s.apply_backend_event(reply(request, value.clone(), text), tx));
        rt.frame(1.0 / 60.0);
        assert!(rt.find("plugin-setting-poll_interval").is_some());
        rt.click("entity-save-plugin-source-sync");
        let AppCommand::SaveConfigurationEntity { replacement, .. } = rx.try_recv().unwrap() else {
            panic!("expected plugin save");
        };
        assert_eq!(replacement.value.unwrap(), value);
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
        assert!(rt.find("entity-save-plugin-source-sync").is_none());

        rt.update(|s, rtx| {
            s.apply_backend_event(
                BackendEvent::ConfigurationEntityProbed {
                    kind: "plugin".to_owned(),
                    identifier: "source-sync".to_owned(),
                    result: Ok(ConfigurationEntityProbe::Available {
                        head: 12,
                        template: Box::new(ConfigurationDraftView {
                            key: ConfigurationEntityKey::new("plugin", "source-sync"),
                            value: json!({}),
                            text: "{}".into(),
                            problems: vec![],
                        }),
                    }),
                },
                rtx,
            );
        });
        rt.frame(1.0 / 60.0);
        assert!(rt.find("entity-save-plugin-source-sync").is_some());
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
                    result: Ok(ConfigurationEntityProbe::Available {
                        head: 12,
                        template: Box::new(ConfigurationDraftView {
                            key: ConfigurationEntityKey::new("plugin", "alerts"),
                            value: json!({}),
                            text: "{}".into(),
                            problems: vec![],
                        }),
                    }),
                },
                rtx,
            );
        });
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.entity_editor.create_step, CreateEntityStep::Form);

        rt.click("entity-mode-toggle-plugin-alerts");
        rt.frame(1.0 / 60.0);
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
