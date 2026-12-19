use super::window_switch;
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::compact_empty_state;
use crate::ui::components::loading_skeleton_row;
use crate::ui::components::panel_card;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::statistics::models::model_comparison_table;
use rune::{El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize};
use usine_rune_core::commands::AppCommand;

// ---------------------------------------------------------------------------
// Per-Agent Model Outcomes Section (`Route::AgentDetail`)
// ---------------------------------------------------------------------------

/// Renders the per-agent model outcomes section on `Route::AgentDetail`.
pub fn agent_models_section(state: &AppState, agent: &str, theme: &UsineTheme) -> El {
    let safe_agent = sanitize_key_segment(agent);
    let stats = &state.statistics;
    let agent_data = stats.data_for(stats.agent_window);
    let toggle = window_switch(
        stats.agent_window,
        |s, next| {
            if s.statistics.agent_window == next
                && s.statistics.data_for(next).is_some()
                && !s.statistics.agent_loading
            {
                return;
            }
            s.statistics.agent_window = next;
            s.statistics.agent_loading = s.statistics.data_for(next).is_none();
            s.statistics.agent_error = None;
            s.send(AppCommand::LoadStatistics { window: next });
        },
        theme,
    )
    .key(format!("agent-stats-window-{safe_agent}"));

    let configured_pair = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.agents.iter().find(|a| a.name == agent))
        .map(|a| (a.harness.as_str(), a.model.as_str()));

    let header = row()
        .key(format!("agent-models-header-{safe_agent}"))
        .w_full()
        .justify_between()
        .center_y()
        .flex_wrap()
        .gap(12.0)
        .child(
            col()
                .gap(2.0)
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(icon(&icons::CHART, 15.0).color(theme.colors.mauve))
                        .child(
                            text("Model outcomes")
                                .font(theme.heading_lg())
                                .color(theme.colors.text),
                        ),
                )
                .child(
                    text("Merged tasks grouped by the model of this agent's first attempt.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                ),
        )
        .child(toggle);

    let body = if stats.agent_loading && agent_data.is_none() {
        loading_skeleton_row(3, theme).key("loading-skeleton")
    } else if let Some(err) = &stats.agent_error
        && agent_data.is_none()
    {
        col()
            .w_full()
            .gap(8.0)
            .child(
                Callout::danger()
                    .role("alert")
                    .title("Could not load model outcomes")
                    .description(err.clone())
                    .build(&theme.kit)
                    .key(format!("agent-models-error-{safe_agent}")),
            )
            .child(
                row().child(
                    Button::new("Retry")
                        .icon(&icons::REFRESH)
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Regular)
                        .on_press(|s: &mut AppState| {
                            s.statistics.agent_loading = true;
                            s.statistics.agent_error = None;
                            s.send(AppCommand::LoadStatistics {
                                window: s.statistics.agent_window,
                            });
                        })
                        .build(&theme.kit)
                        .key(format!("agent-models-retry-{safe_agent}")),
                ),
            )
    } else if let Some(entry) = agent_data
        .and_then(|d| d.agents.iter().find(|a| a.agent == agent))
        .filter(|a| !a.models.is_empty())
    {
        let mut inner = model_comparison_table(
            state,
            &format!("agent-detail-models-{safe_agent}"),
            &entry.models,
            configured_pair,
            theme,
        );
        if stats.agent_loading {
            inner = inner.opacity(0.65);
        }
        inner
    } else {
        compact_empty_state("No model outcomes recorded in this window.", theme)
    };

    panel_card(col(), theme)
        .key(format!("section-agent-models-{safe_agent}"))
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .child(header)
        .child(body)
}
