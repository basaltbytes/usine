//! Read-only instance settings summary and live runtime status card.

use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use serde_json::Value;
use usine_rune_core::api::types::{GitHubIdentityView, InstanceSettingsView, brain_parts};
use usine_rune_core::commands::AppCommand;

use super::serialize::value_at;
use crate::state::{AppState, full_time_label, relative_time};
use crate::theme::UsineTheme;
use crate::ui::settings::editor::{fact_row, field_divider, settings_card, status_pill};

pub(super) fn readonly_settings_body(state: &AppState, theme: &UsineTheme) -> El {
    let Some(settings) = state
        .configuration
        .as_ref()
        .and_then(|c| c.settings.as_ref())
    else {
        return settings_card(
            "Instance configuration",
            Some("Read-only view for non-admin members."),
            None,
            text("Instance settings are not loaded yet.")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted),
            theme,
        );
    };

    let opt_num = |n: Option<u64>, fallback: &str| {
        n.map(|v| v.to_string())
            .unwrap_or_else(|| fallback.to_owned())
    };
    let mono_val = |v: String| {
        let tip = v.clone();
        text(v)
            .font(theme.mono_sm())
            .color(theme.colors.text)
            .truncate()
            .shrink()
            .min_w(0.0)
            .help(tip)
    };

    let ci_poll = settings
        .ci_poll_interval
        .or(settings.poll_interval)
        .unwrap_or(60);

    let mut body = col()
        .w_full()
        .gap(2.0)
        .child(fact_row(
            "CI poll interval",
            mono_val(format!("{ci_poll}s")),
            theme,
        ))
        .child(field_divider(theme))
        .child(fact_row(
            "Max children",
            mono_val(settings.max_children.to_string()),
            theme,
        ))
        .child(field_divider(theme))
        .child(fact_row(
            "Max attempt minutes",
            mono_val(opt_num(settings.max_attempt_minutes, "No limit")),
            theme,
        ))
        .child(field_divider(theme))
        .child(fact_row(
            "Max attempt tokens",
            mono_val(opt_num(settings.max_attempt_tokens, "No limit")),
            theme,
        ))
        .child(field_divider(theme))
        .child(fact_row(
            "Allow usage credits",
            mono_val(if settings.allow_usage_credits {
                "Enabled".to_owned()
            } else {
                "Disabled".to_owned()
            }),
            theme,
        ))
        .child(field_divider(theme))
        .child(fact_row(
            "Repository trust",
            mono_val(settings.repository_trust.clone()),
            theme,
        ))
        .child(field_divider(theme))
        .child(fact_row(
            "Web pages",
            mono_val(settings.web_pages.clone()),
            theme,
        ));

    if let Some(webhooks) = &settings.webhooks {
        body = body.child(field_divider(theme)).child(fact_row(
            "Webhooks mode",
            mono_val(webhooks.clone()),
            theme,
        ));
    }

    if let Some(sup) = &settings.supervisor {
        let mut brain = vec![sup.harness.as_str()];
        brain.extend(brain_parts(&sup.model, &sup.options));
        body = body.child(field_divider(theme)).child(fact_row(
            "Supervisor",
            mono_val(brain.join(" · ")),
            theme,
        ));
    }

    if let Some(persona) = state
        .entity_editor
        .entity
        .as_ref()
        .and_then(|entity| value_at(&entity.value, &["settings", "supervisor_persona"]))
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
    {
        body = body.child(field_divider(theme)).child(fact_row(
            "Supervisor persona",
            text(persona.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text)
                .wrap()
                .shrink(),
            theme,
        ));
    }

    settings_card(
        "Instance configuration",
        Some("Read-only (admin required to edit)."),
        None,
        body,
        theme,
    )
}

fn supervisor_tools_fact(settings: Option<&InstanceSettingsView>, theme: &UsineTheme) -> El {
    let Some(s) = settings else {
        return text("Unknown")
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted);
    };
    let Some(sup) = &s.supervisor else {
        return status_pill("Disabled", theme.colors.text_muted, theme);
    };
    let placement = s.supervisor_placement.as_deref();
    if placement == Some("host") {
        status_pill("All harness tools (host)", theme.colors.warning, theme)
    } else if sup.own_tools.is_some() {
        status_pill("All harness tools (container)", theme.colors.warning, theme)
    } else {
        status_pill("Read and search only", theme.colors.run_succeeded, theme)
    }
}

pub(super) fn runtime_status_card(state: &AppState, theme: &UsineTheme) -> El {
    let settings = state
        .configuration
        .as_ref()
        .and_then(|c| c.settings.as_ref());

    let placement_el = match settings.and_then(|s| s.supervisor_placement.as_deref()) {
        Some("host") => status_pill("Orchestrator host", theme.colors.warning, theme),
        Some("container") => status_pill("Read-only container", theme.colors.run_succeeded, theme),
        Some(other) => status_pill(other, theme.colors.text_secondary, theme),
        None => text("Not reported")
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted),
    };

    let last_hint_el = match settings.and_then(|s| s.last_hint_at.as_deref()) {
        Some(iso) => row()
            .gap(8.0)
            .center_y()
            .flex_wrap()
            .justify_end()
            .child(
                text(full_time_label(iso))
                    .font(theme.mono_sm())
                    .color(theme.colors.text),
            )
            .child(
                text(relative_time(iso))
                    .font(theme.tabular_xs())
                    .color(theme.colors.text_muted),
            ),
        None => text("None since startup")
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted),
    };

    let github_el = match &state.members_ui.github_identity {
        Some(GitHubIdentityView::App { login, app }) => {
            let identity = format!("@{login} ({app})");
            row()
                .gap(8.0)
                .center_y()
                .shrink()
                .min_w(0.0)
                .child(status_pill("App", theme.colors.run_succeeded, theme))
                .child(
                    text(identity.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .truncate()
                        .shrink()
                        .min_w(0.0)
                        .help(identity),
                )
        }
        Some(GitHubIdentityView::Personal { login, source }) => {
            let identity = format!("@{login} ({source})");
            row()
                .gap(8.0)
                .center_y()
                .shrink()
                .min_w(0.0)
                .child(status_pill("Personal", theme.colors.warning, theme))
                .child(
                    text(identity.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .truncate()
                        .shrink()
                        .min_w(0.0)
                        .help(identity),
                )
        }
        None => {
            let fallback_kind = value_at(&state.entity_editor.form_value, &["github", "identity"])
                .and_then(Value::as_str);
            let mut r = row().gap(8.0).center_y();
            match fallback_kind {
                Some("personal") => {
                    r = r.child(status_pill("Personal", theme.colors.warning, theme));
                }
                Some("app") => {
                    r = r.child(status_pill("App", theme.colors.run_succeeded, theme));
                }
                _ => {
                    r = r.child(
                        text("Not loaded")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.text_muted),
                    );
                }
            }
            r.child(
                Button::new("Check")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut AppState| s.send(AppCommand::LoadGitHubIdentity))
                    .build(&theme.kit)
                    .key("instance-check-github-identity"),
            )
        }
    };

    let mut body = col()
        .key("instance-runtime-status-body")
        .w_full()
        .gap(2.0)
        .child(fact_row("Supervisor placement", placement_el, theme))
        .child(field_divider(theme))
        .child(fact_row(
            "Supervisor tools",
            supervisor_tools_fact(settings, theme),
            theme,
        ))
        .child(field_divider(theme))
        .child(fact_row("Last webhook hint", last_hint_el, theme))
        .child(field_divider(theme))
        .child(fact_row("GitHub identity", github_el, theme));

    if let Some(unavailable) = settings
        .and_then(|s| s.supervisor.as_ref())
        .and_then(|sup| sup.unavailable.as_deref())
        .filter(|m| !m.trim().is_empty())
    {
        body = body.child(field_divider(theme)).child(fact_row(
            "Supervisor status",
            row()
                .gap(8.0)
                .center_y()
                .child(status_pill("Unavailable", theme.colors.run_failed, theme))
                .child(
                    text(unavailable.to_owned())
                        .font(theme.kit.ty.small)
                        .color(theme.ink(theme.colors.run_failed))
                        .wrap_anywhere(),
                ),
            theme,
        ));
    }

    settings_card("Runtime status", None, None, body, theme)
}
