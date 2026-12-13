//! Per-agent model comparison table and comparative summary shared by Overview Statistics and
//! `Route::AgentDetail`.

use rune::{Cursor, El, col, el, memo, row, text};
use usine_rune_core::api::types::{AgentModelsView, ModelOutcomeView, OperatorView};

use crate::state::{AppState, Route, format_cost, format_tokens};
use crate::theme::UsineTheme;
use crate::ui::components::brand_mark_el;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::status_pill;
use crate::ui::statistics::{count_label, format_int, percent_label, span_label, theme_fingerprint};

const COMPARISON_MINIMUM_TASKS: u64 = 5;

fn first_review_percent(outcome: &ModelOutcomeView) -> u64 {
    if outcome.tasks == 0 {
        return 0;
    }
    ((outcome.first_time_right as f64 / outcome.tasks as f64) * 100.0).round() as u64
}

/// Returns the comparative headline naming the model that passed the first review most often
/// (matching `apps/web/src/lib/statistics/models.ts::comparisonLine`).
pub(crate) fn comparison_line(models: &[ModelOutcomeView]) -> Option<String> {
    if models.len() < 2 {
        return None;
    }
    let mut ranked: Vec<&ModelOutcomeView> = models
        .iter()
        .filter(|m| m.tasks >= COMPARISON_MINIMUM_TASKS)
        .collect();
    ranked.sort_by(|a, b| {
        first_review_percent(b)
            .cmp(&first_review_percent(a))
            .then_with(|| a.median_rounds.total_cmp(&b.median_rounds))
            .then_with(|| b.tasks.cmp(&a.tasks))
    });
    let (Some(first), Some(second)) = (ranked.first(), ranked.get(1)) else {
        return Some(format!(
            "Too few tasks to compare: each model needs at least {COMPARISON_MINIMUM_TASKS} merged tasks."
        ));
    };
    let share = |m: &ModelOutcomeView| {
        format!(
            "{}% of {}",
            first_review_percent(m),
            count_label(m.tasks, "task", "tasks")
        )
    };
    if first_review_percent(first) == first_review_percent(second) {
        Some(format!(
            "{} and {} passed the first review equally often: {} and {}.",
            first.model,
            second.model,
            share(first),
            share(second)
        ))
    } else {
        Some(format!(
            "{} passed the first review most often: {}, against {} for {}.",
            first.model,
            share(first),
            share(second),
            second.model
        ))
    }
}

/// Resolves a harness display label from `state.capabilities` without hardcoding harness names.
pub(crate) fn harness_display_label<'a>(state: &'a AppState, harness_id: &'a str) -> &'a str {
    state
        .capabilities
        .harness(harness_id)
        .map(|h| h.label.as_str())
        .filter(|label| !label.is_empty())
        .unwrap_or(harness_id)
}

fn format_rounds(rounds: f64) -> String {
    if !rounds.is_finite() {
        return "—".to_owned();
    }
    if (rounds - rounds.round()).abs() < 0.05 {
        format!("{:.0}", rounds.round())
    } else {
        format!("{rounds:.1}")
    }
}

/// Renders the structured `ModelComparison` table (`Harness / Model`, `Tasks`, `First-time right`,
/// `Median rounds`, `Median time`, `Median tokens`, `Est. cost`) with right-aligned tabular numerals.
pub(crate) fn model_comparison_table(
    state: &AppState,
    key_prefix: &str,
    models: &[ModelOutcomeView],
    configured: Option<(&str, &str)>,
    theme: &UsineTheme,
) -> El {
    let safe_prefix = sanitize_key_segment(key_prefix);
    let mut container = col()
        .key(format!("{safe_prefix}-comparison"))
        .w_full()
        .gap(10.0);

    if let Some(headline) = comparison_line(models) {
        container = container.child(
            text(headline)
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext1)
                .wrap(),
        );
    }

    if models.is_empty() {
        return container.child(
            text("No model outcomes recorded in this window.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );
    }

    let header = row()
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(10.0)
        .center_y()
        .fill(theme.colors.surface0.alpha(0.32))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            row().grow(1.0).min_w(210.0).child(
                text("Harness / Model")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(right_header_cell("Tasks", 74.0, theme))
        .child(right_header_cell("First-time right", 132.0, theme))
        .child(right_header_cell("Median rounds", 92.0, theme))
        .child(right_header_cell("Median time", 90.0, theme))
        .child(right_header_cell("Median tokens", 94.0, theme))
        .child(right_header_cell("Est. cost", 84.0, theme));

    let mut table = col()
        .key(format!("{safe_prefix}-table"))
        .w_full()
        .min_w(820.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.crust.alpha(0.42))
        .border(1.0, theme.colors.border_subtle)
        .clip_soft(0.0)
        .child(header);

    for (idx, outcome) in models.iter().enumerate() {
        let is_configured = configured
            .is_some_and(|(h, m)| h == outcome.harness && m == outcome.model);
        let harness_label = harness_display_label(state, &outcome.harness);
        let brand_mark = state
            .capabilities
            .harness(&outcome.harness)
            .and_then(|h| h.mark.as_ref())
            .map(brand_mark_el);

        let mut model_cell = row()
            .grow(1.0)
            .shrink()
            .min_w(210.0)
            .gap(8.0)
            .center_y();
        if let Some(mark_el) = brand_mark {
            model_cell = model_cell.child(mark_el);
        }
        model_cell = model_cell
            .child(
                col()
                    .shrink()
                    .min_w(0.0)
                    .gap(2.0)
                    .child(
                        row()
                            .gap(6.0)
                            .center_y()
                            .flex_wrap()
                            .child(
                                text(outcome.model.clone())
                                    .font(theme.mono_sm())
                                    .color(theme.colors.text)
                                    .truncate(),
                            )
                            .children(is_configured.then(|| {
                                status_pill("Configured", theme.colors.mauve, theme)
                            })),
                    )
                    .child(
                        text(harness_label.to_owned())
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext0)
                            .single_line(),
                    ),
            );

        let tasks_text = if outcome.mixed > 0 {
            format!("{} ({} mix)", format_int(outcome.tasks), outcome.mixed)
        } else {
            format_int(outcome.tasks)
        };

        let ftr_ratio = if outcome.tasks == 0 {
            0.0_f32
        } else {
            (outcome.first_time_right as f32 / outcome.tasks as f32).clamp(0.0, 1.0)
        };
        let ftr_pct = percent_label(outcome.first_time_right, outcome.tasks);
        let row_tooltip = format!(
            "{} ({harness_label}): {ftr_pct} passed first review ({} of {})",
            outcome.model,
            format_int(outcome.first_time_right),
            format_int(outcome.tasks),
        );
        let ftr_cell = row()
            .w(132.0)
            .shrink_by(0.0)
            .gap(8.0)
            .justify_end()
            .center_y()
            .child(
                row()
                    .w(48.0)
                    .h(5.0)
                    .shrink_by(0.0)
                    .radius(2.5)
                    .fill(theme.colors.surface0)
                    .clip_soft(0.0)
                    .child(
                        el().w((48.0 * ftr_ratio).max(if ftr_ratio > 0.0 { 2.0 } else { 0.0 }))
                            .h_full()
                            .radius(2.5)
                            .fill(theme.colors.run_succeeded),
                    ),
            )
            .child(
                text(ftr_pct)
                    .font(theme.tabular_sm())
                    .color(theme.colors.text)
                    .single_line(),
            );

        let tokens_str = outcome
            .median_tokens
            .map(format_tokens)
            .unwrap_or_else(|| "—".to_owned());
        let cost_str = outcome
            .cost
            .as_ref()
            .map(|c| format_cost(c.median_usd, c.estimate))
            .unwrap_or_else(|| "—".to_owned());

        let safe_model = sanitize_key_segment(&format!("{}-{}", outcome.harness, outcome.model));
        let mut row_el = row()
            .key(format!("{safe_prefix}-row-{idx}-{safe_model}"))
            .w_full()
            .px(12.0)
            .py(10.0)
            .gap(10.0)
            .center_y()
            .hover(theme.colors.surface0.alpha(0.45))
            .help(row_tooltip)
            .child(model_cell)
            .child(right_value_cell(tasks_text, 74.0, theme.colors.text, theme))
            .child(ftr_cell)
            .child(right_value_cell(
                format_rounds(outcome.median_rounds),
                92.0,
                theme.colors.subtext1,
                theme,
            ))
            .child(right_value_cell(
                span_label(outcome.median_millis),
                90.0,
                theme.colors.subtext1,
                theme,
            ))
            .child(right_value_cell(
                tokens_str,
                94.0,
                theme.colors.subtext1,
                theme,
            ))
            .child(right_value_cell(
                cost_str,
                84.0,
                if outcome.cost.is_some() {
                    theme.colors.text
                } else {
                    theme.colors.overlay0
                },
                theme,
            ));

        if idx + 1 < models.len() {
            row_el = row_el.border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
        }
        table = table.child(row_el);
    }

    container.child(col().w_full().scroll_x().child(table))
}

/// Renders one `AgentModelsView` block for the Overview Statistics Models section, linking the
/// agent header to `Route::AgentDetail` when `state.shows_view(OperatorView::Configuration)`.
pub(crate) fn overview_agent_models_card(
    state: &AppState,
    entry: &AgentModelsView,
    total_tasks: u64,
    theme: &UsineTheme,
) -> El {
    let safe_agent = sanitize_key_segment(&entry.agent);
    let can_open_agent = state.shows_view(OperatorView::Configuration);
    let version = (
        (
            state.statistics.data_revision,
            state.statistics.window,
            can_open_agent,
            total_tasks,
        ),
        (
            state.capabilities_revision,
            state.capabilities.harness_details.len(),
            state
                .capabilities
                .harness_details
                .first()
                .map(|h| (h.id.as_str(), h.label.as_str(), h.mark.is_some())),
            state
                .capabilities
                .harness_details
                .last()
                .map(|h| (h.id.as_str(), h.label.as_str(), h.mark.is_some())),
        ),
        (
            entry.agent.as_str(),
            entry.tasks,
            entry.opened,
            entry.models.len(),
            entry.models.first().map(|m| {
                (
                    m.harness.as_str(),
                    m.model.as_str(),
                    m.tasks,
                    m.first_time_right,
                    m.median_millis,
                )
            }),
            entry.models.last().map(|m| {
                (
                    m.harness.as_str(),
                    m.model.as_str(),
                    m.tasks,
                    m.first_time_right,
                    m.median_millis,
                )
            }),
        ),
        theme_fingerprint(theme),
    );

    memo(format!("stats-agent-models-{safe_agent}"), version, || {
        let agent_name_el = if can_open_agent {
            let target_agent = entry.agent.clone();
            row()
                .key(format!("stats-agent-link-{safe_agent}"))
                .role("link")
                .px(4.0)
                .py(1.0)
                .radius(4.0)
                .cursor(Cursor::Pointer)
                .focusable(true)
                .hover_fill(theme.colors.mauve.alpha(0.12))
                .on_press(move |s: &mut AppState| {
                    s.request_navigate(Route::AgentDetail {
                        agent: target_agent.clone(),
                    });
                })
                .child(
                    text(entry.agent.clone())
                        .font(theme.kit.ty.body_medium)
                        .color(theme.colors.mauve),
                )
        } else {
            text(entry.agent.clone())
                .font(theme.kit.ty.body_medium)
                .color(theme.colors.text)
        };

        let summary_text = if entry.opened > 0 {
            format!(
                "first attempt on {} of {}",
                format_int(entry.opened),
                count_label(total_tasks, "task", "tasks")
            )
        } else {
            count_label(entry.tasks, "completed task", "completed tasks")
        };

        col()
            .w_full()
            .padding(16.0)
            .gap(12.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle)
            .child(
                row()
                    .w_full()
                    .justify_between()
                    .center_y()
                    .flex_wrap()
                    .gap(8.0)
                    .child(
                        row()
                            .gap(8.0)
                            .center_y()
                            .flex_wrap()
                            .child(agent_name_el)
                            .child(
                                text(summary_text)
                                    .font(theme.kit.ty.small)
                                    .color(theme.colors.subtext0),
                            ),
                    ),
            )
            .child(model_comparison_table(
                state,
                &format!("overview-models-{safe_agent}"),
                &entry.models,
                None,
                theme,
            ))
    })
}

fn right_header_cell(label: &str, width: f32, theme: &UsineTheme) -> El {
    row().w(width).shrink_by(0.0).justify_end().child(
        text(label.to_owned())
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.subtext0)
            .single_line(),
    )
}

fn right_value_cell(value: String, width: f32, color: rune::Color, theme: &UsineTheme) -> El {
    row().w(width).shrink_by(0.0).justify_end().child(
        text(value)
            .font(theme.tabular_sm())
            .color(color)
            .single_line(),
    )
}
