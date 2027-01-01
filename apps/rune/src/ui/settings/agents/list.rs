use super::form::agent_form_body;
use super::{build_agent_json, harness_badge_el};
use crate::commands::{OpensPage, ids};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{Callout, Column, data_table, empty_state, surface_card};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::brain::option_pill;
use crate::ui::settings::editor::{
    EditorLayout, create_entity_panel, dispatch_entity_save, settings_page, settings_page_header,
    status_pill,
};
use rune::{Cursor, El, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{
    AgentConfigSummary, EFFORT_OPTION, InvalidAgentView, Message, brain_parts,
};

const EFFORT_W: f32 = 92.0;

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
    let mut list = Callout::danger().title(if invalid.len() == 1 {
        "1 agent file failed to load".to_owned()
    } else {
        format!("{} agent files failed to load", invalid.len())
    });

    for (idx, inv) in invalid.iter().enumerate() {
        let target_name = inv.name.clone();
        let safe_name = sanitize_key_segment(&inv.name);
        let row_el = surface_card(row(), theme)
            .key(format!("invalid-agent-row-{safe_name}-{idx}"))
            .role("button")
            .label(format!("Inspect invalid agent {}", inv.name))
            .w_full()
            .px(8.0)
            .py(8.0)
            .gap(12.0)
            .center_y()
            .flex_wrap()
            .cursor(Cursor::Pointer)
            .focusable(true)
            .hover(theme.colors.hover_subtle)
            .opens_page(ids::AGENT_OPEN.on(target_name.as_str()))
            .on_press(move |s: &mut AppState, tx: &mut Tx| {
                s.follow_link(ids::AGENT_OPEN.on(target_name.as_str()), tx);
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
                    .color(theme.colors.text_muted)
                    .wrap_anywhere()
                    .shrink()
                    .min_w(0.0),
            )
            .child(
                text(inv.error.display_message().to_owned())
                    .font(theme.kit.ty.small)
                    .color(theme.ink(theme.colors.run_failed))
                    .grow(1.0)
                    .shrink()
                    .min_w(160.0)
                    .wrap_anywhere(),
            );
        list = list.child(row_el);
    }

    list.build(&theme.kit).key("agents-invalid-alert")
}

/// The mark of an agent whose model no connected worker offers, with the server's sentences in its
/// tooltip.
fn model_warning_mark(agent: &AgentConfigSummary, theme: &UsineTheme) -> Option<El> {
    if agent.model_warnings.is_empty() {
        return None;
    }
    let sentences: Vec<String> = agent.model_warnings.iter().map(Message::plain).collect();
    let sentences = sentences.join(" ");
    Some(
        icon(&icons::ALERT, 13.0)
            .key(format!(
                "agent-model-warning-{}",
                sanitize_key_segment(&agent.name)
            ))
            .color(theme.colors.warning)
            .shrink_by(0.0)
            .role("img")
            .label(sentences.clone())
            .help(sentences),
    )
}

fn agents_table_card(state: &AppState, agents: &[AgentConfigSummary], theme: &UsineTheme) -> El {
    let table = data_table(
        "agents-list",
        [
            Column::Flex("Agent", 160.0),
            Column::Left("Harness", 150.0),
            Column::Left("Model", 208.0),
            Column::Left("Effort", EFFORT_W),
            Column::Left("Loops", 200.0),
        ],
    );
    let mut rows = Vec::new();
    for agent in agents {
        let safe_name = sanitize_key_segment(&agent.name);
        let target = agent.name.clone();
        let loops_text = if agent.loops.is_empty() {
            "No loops".to_owned()
        } else {
            agent.loops.join(", ")
        };
        let loops_color = if agent.loops.is_empty() {
            theme.detail_ink
        } else {
            theme.colors.text_muted
        };

        let (effort, others): (Vec<_>, Vec<_>) = agent
            .options
            .iter()
            .partition(|option| option.id == EFFORT_OPTION);

        let row_el = table.row(
            row()
                .key(format!("agent-row-{safe_name}"))
                .role("button")
                .label(format!("Open agent {}", agent.name))
                .py(12.0)
                .center_y()
                .cursor(Cursor::Pointer)
                .focusable(true)
                .hover_fill(theme.colors.hover_subtle)
                .opens_page(ids::AGENT_OPEN.on(target.as_str()))
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    s.follow_link(ids::AGENT_OPEN.on(target.as_str()), tx);
                }),
            [
                row().child(
                    text(agent.name.clone())
                        .font(theme.body_sm())
                        .color(theme.colors.text)
                        .truncate()
                        .shrink()
                        .min_w(0.0),
                ),
                row()
                    .center_y()
                    .child(harness_badge_el(state, &agent.harness, theme)),
                row()
                    .gap(6.0)
                    .center_y()
                    .child(
                        text(brain_parts(&agent.model, others).join(" · "))
                            .font(theme.mono_sm())
                            .color(theme.colors.text_secondary)
                            .truncate()
                            .shrink()
                            .min_w(0.0),
                    )
                    .children(model_warning_mark(agent, theme)),
                row().center_y().children(
                    effort
                        .iter()
                        .map(|option| option_pill(&option.value_label, EFFORT_W, theme)),
                ),
                row().child(
                    text(loops_text)
                        .font(theme.body_sm())
                        .color(loops_color)
                        .truncate()
                        .shrink()
                        .min_w(0.0),
                ),
            ],
        );
        rows.push(row_el);
    }
    table.build(rows, state, theme)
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
            EditorLayout::Page(vec![]),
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
                dispatch_entity_save(s, payload);
            },
            |s: &mut AppState, _| s.entity_editor.reset(),
            None,
            theme,
        );
        return settings_page(state, "agents-create-scroll", panel, theme);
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
                s.entity_editor.start_create("agent", None, None);
            })
            .build(&theme.kit)
            .key("agents-new-button")
    });

    let mut content =
        col()
            .key("agents-list-content")
            .w_full()
            .gap(16.0)
            .child(settings_page_header(
                state,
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
                    s.entity_editor.start_create("agent", None, None);
                })
                .build(&theme.kit)
                .key("agents-empty-new-button")
        });
        content = content.child(empty_state(
            &icons::ROBOT,
            "No agents configured",
            "Agents define the harness, model, effort, and instructions for runs.",
            empty_action,
            theme,
        ));
    } else if !valid_agents.is_empty() {
        content = content.child(agents_table_card(state, valid_agents, theme));
    }

    settings_page(state, "agents-list-scroll", content, theme)
}
