use super::{parse_window, window_options};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::choice_pills;
use crate::ui::statistics::models::model_comparison_table;
use rune::{El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, Skeleton};
use usine_rune_core::commands::AppCommand;

// ---------------------------------------------------------------------------
// Per-Agent Model Outcomes Section (`Route::AgentDetail`)
// ---------------------------------------------------------------------------

/// Renders the per-agent model outcomes section on `Route::AgentDetail`.
pub fn agent_models_section(state: &AppState, agent: &str, theme: &UsineTheme) -> El {
    let safe_agent = sanitize_key_segment(agent);
    let stats = &state.statistics;
    let agent_data = stats.data_for(stats.agent_window);
    let opts = window_options();

    let toggle = choice_pills(
        &format!("agent-stats-window-{safe_agent}"),
        &opts,
        stats.agent_window.as_query_str(),
        false,
        |s: &mut AppState, val: String| {
            let next = parse_window(&val);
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
    );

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
        let shimmer = theme.colors.surface0.alpha(0.70);
        col()
            .w_full()
            .gap(10.0)
            .child(
                Skeleton::new()
                    .width(200.0)
                    .height(14.0)
                    .color(shimmer)
                    .build(&theme.kit),
            )
            .child(
                Skeleton::new()
                    .lines(3)
                    .height(12.0)
                    .color(shimmer)
                    .build(&theme.kit),
            )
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
        text("No model outcomes recorded in this window.")
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0)
    };

    col()
        .key(format!("section-agent-models-{safe_agent}"))
        .w_full()
        .padding(16.0)
        .gap(14.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(header)
        .child(body)
}
