use super::form::agent_form_body;
use super::{build_agent_json, effort_tone, harness_badge_el, seed_new_agent_value};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::empty_state;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    create_entity_panel, dispatch_entity_save, settings_page, settings_page_header, status_pill,
};
use rune::{Color, Cursor, El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{AgentConfigSummary, InvalidAgentView};

// ---------------------------------------------------------------------------
// List View Components
// ---------------------------------------------------------------------------

fn agent_counts_subtitle(valid: usize, invalid: usize) -> String {
    let base = if valid == 1 {
        "1 agent".to_owned()
    } else {
        format!("{valid} agents")
    };
    if invalid > 0 {
        format!("{base}, {invalid} not loaded")
    } else {
        base
    }
}

fn invalid_agents_alert_card(invalid: &[InvalidAgentView], theme: &UsineTheme) -> El {
    let mut list = col()
        .key("agents-invalid-card")
        .role("alert")
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.run_failed.alpha(0.08))
        .border(1.0, theme.colors.run_failed.alpha(0.38))
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(icon(&icons::ALERT, 15.0).color(theme.colors.run_failed))
                .child(
                    text(if invalid.len() == 1 {
                        "1 agent file failed to load".to_owned()
                    } else {
                        format!("{} agent files failed to load", invalid.len())
                    })
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.run_failed),
                ),
        );

    for (idx, inv) in invalid.iter().enumerate() {
        let target_name = inv.name.clone();
        let safe_name = sanitize_key_segment(&inv.name);
        let row_el = row()
            .key(format!("invalid-agent-row-{safe_name}-{idx}"))
            .role("button")
            .label(format!("Inspect invalid agent {}", inv.name))
            .w_full()
            .px(10.0)
            .py(8.0)
            .gap(10.0)
            .center_y()
            .flex_wrap()
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.crust.alpha(0.55))
            .border(1.0, theme.colors.run_failed.alpha(0.28))
            .cursor(Cursor::Pointer)
            .focusable(true)
            .hover_fill(theme.colors.run_failed.alpha(0.14))
            .on_press(move |s: &mut AppState| {
                s.request_navigate(Route::AgentDetail {
                    agent: target_name.clone(),
                });
                s.entity_editor.text_mode = true;
            })
            .child(status_pill("Not loaded", theme.colors.run_failed, theme))
            .child(
                text(inv.name.clone())
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.text),
            )
            .child(
                text(inv.file.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext0),
            )
            .child(
                text(inv.error.display_message().to_owned())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.run_failed)
                    .grow(1.0)
                    .shrink()
                    .min_w(160.0)
                    .wrap(),
            );
        list = list.child(row_el);
    }

    list
}

fn agents_table_card(state: &AppState, agents: &[AgentConfigSummary], theme: &UsineTheme) -> El {
    let header = row()
        .w_full()
        .px(16.0)
        .py(9.0)
        .gap(12.0)
        .center_y()
        .fill(theme.colors.surface0.alpha(0.32))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            row().w(160.0).shrink_by(0.0).child(
                text("Agent")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            row().w(150.0).shrink_by(0.0).child(
                text("Harness")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            row().grow(1.2).min_w(160.0).child(
                text("Model")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            row().w(92.0).shrink_by(0.0).child(
                text("Effort")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            row().grow(1.0).min_w(120.0).child(
                text("Loops")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        );

    let mut table_inner = col().w_full().min_w(760.0).child(header);

    for (idx, agent) in agents.iter().enumerate() {
        let safe_name = sanitize_key_segment(&agent.name);
        let target = agent.name.clone();
        let loops_text = if agent.loops.is_empty() {
            "No loops".to_owned()
        } else {
            agent.loops.join(", ")
        };
        let loops_color = if agent.loops.is_empty() {
            theme.colors.overlay0
        } else {
            theme.colors.subtext0
        };

        let mut row_el = row()
            .key(format!("agent-row-{safe_name}"))
            .role("button")
            .label(format!("Open agent {}", agent.name))
            .w_full()
            .px(16.0)
            .py(11.0)
            .gap(12.0)
            .center_y()
            .cursor(Cursor::Pointer)
            .focusable(true)
            .hover_fill(Color::WHITE.alpha(0.04))
            .on_press(move |s: &mut AppState| {
                s.request_navigate(Route::AgentDetail {
                    agent: target.clone(),
                });
            })
            .child(
                row().w(160.0).shrink_by(0.0).child(
                    text(agent.name.clone())
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text)
                        .truncate()
                        .shrink()
                        .min_w(0.0),
                ),
            )
            .child(
                row()
                    .w(150.0)
                    .shrink_by(0.0)
                    .center_y()
                    .child(harness_badge_el(state, &agent.harness, theme)),
            )
            .child(
                row().grow(1.2).shrink().min_w(160.0).child(
                    text(agent.model.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext1)
                        .truncate()
                        .shrink()
                        .min_w(0.0),
                ),
            )
            .child(
                row().w(92.0).shrink_by(0.0).center_y().child(status_pill(
                    &agent.effort,
                    effort_tone(&agent.effort, theme),
                    theme,
                )),
            )
            .child(
                row().grow(1.0).shrink().min_w(120.0).child(
                    text(loops_text)
                        .font(theme.kit.ty.small)
                        .color(loops_color)
                        .truncate()
                        .shrink()
                        .min_w(0.0),
                ),
            );

        if idx + 1 < agents.len() {
            row_el = row_el.border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
        }
        table_inner = table_inner.child(row_el);
    }

    col()
        .key("agents-list-table")
        .w_full()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .clip_soft(0.0)
        .child(col().w_full().scroll_x().child(table_inner))
}

// ---------------------------------------------------------------------------
// Public Entrypoints
// ---------------------------------------------------------------------------

/// Renders `Route::Agents`.
pub fn list_view(state: &AppState, theme: &UsineTheme, _overlays: &mut Vec<El>) -> El {
    if state.entity_editor.create_kind.as_deref() == Some("agent") {
        let id = state.entity_editor.identifier.clone();
        let form_body = agent_form_body(state, &id, theme);
        let panel = create_entity_panel(
            state,
            "agent",
            "New agent",
            "Agent name",
            "developer",
            "Lowercase letters, numbers, and hyphens. Stored at agents/<name>.md.",
            form_body,
            |s: &mut AppState| {
                let agent_id = s.entity_editor.identifier.clone();
                let payload =
                    build_agent_json(&s.entity_editor.form_value, &agent_id, &s.capabilities);
                dispatch_entity_save(s, "agent", &agent_id, Some(payload), None);
            },
            |s: &mut AppState| {
                s.entity_editor.reset();
            },
            theme,
        );
        return settings_page("agents-create-scroll", 920.0, panel, theme);
    }

    let valid_agents: &[AgentConfigSummary] = state
        .configuration
        .as_ref()
        .map_or(&[], |cfg| cfg.agents.as_slice());
    let invalid_agents: &[InvalidAgentView] = state
        .configuration
        .as_ref()
        .map_or(&[], |cfg| cfg.invalid_agents.as_slice());

    let subtitle = agent_counts_subtitle(valid_agents.len(), invalid_agents.len());
    let new_btn = state.is_admin().then(|| {
        Button::new("New agent")
            .icon(&icons::PLUS)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| {
                let seeded = seed_new_agent_value(&s.capabilities);
                s.entity_editor.start_create("agent", None, None);
                s.entity_editor.form_value = seeded;
            })
            .build(&theme.kit)
            .key("agents-new-button")
    });

    let mut content = col()
        .key("agents-list-content")
        .w_full()
        .gap(16.0)
        .child(settings_page_header(
            "Agents",
            Some(&subtitle),
            new_btn,
            theme,
        ));

    if !invalid_agents.is_empty() {
        content = content.child(invalid_agents_alert_card(invalid_agents, theme));
    }

    if valid_agents.is_empty() && invalid_agents.is_empty() {
        let empty_action = state.is_admin().then(|| {
            Button::new("New agent")
                .icon(&icons::PLUS)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| {
                    let seeded = seed_new_agent_value(&s.capabilities);
                    s.entity_editor.start_create("agent", None, None);
                    s.entity_editor.form_value = seeded;
                })
                .build(&theme.kit)
                .key("agents-empty-new-button")
        });
        content = content.child(empty_state(
            &icons::ROBOT,
            "No agents configured",
            "An agent sets the harness, model, effort, and standing instructions used by runs.",
            empty_action,
            theme,
        ));
    } else if !valid_agents.is_empty() {
        content = content.child(agents_table_card(state, valid_agents, theme));
    }

    settings_page("agents-list-scroll", 1120.0, content, theme)
}
