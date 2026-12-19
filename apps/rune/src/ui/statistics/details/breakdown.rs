use super::{detail_card, median_label, outcome_total};
use crate::state::{AppState, StatisticsBreakdownTab, format_cost, format_tokens};
use crate::theme::UsineTheme;
use crate::ui::components::{Column, brand_mark_el, data_table};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::choice_pills;
use crate::ui::statistics::models::harness_display_label;
use crate::ui::statistics::right_cell;
use crate::ui::statistics::{format_int, percent_label, window_phrase};
use rune::{El, row, text};
use usine_rune_core::api::types::{
    DurationSummaryView, OutcomeCountsView, RunStatisticsView, UsageSummaryView,
};

struct BreakdownEntry<'a> {
    name: String,
    harness_id: Option<&'a str>,
    outcomes: &'a OutcomeCountsView,
    time: Option<&'a DurationSummaryView>,
    usage: &'a UsageSummaryView,
}

pub(super) fn render_breakdown_card(
    state: &AppState,
    runs: &RunStatisticsView,
    theme: &UsineTheme,
) -> El {
    let tab = state.statistics.breakdown_tab;
    let selected = match tab {
        StatisticsBreakdownTab::Loop => "loop",
        StatisticsBreakdownTab::Agent => "agent",
        StatisticsBreakdownTab::Model => "model",
    };
    let tab_options = vec![
        ("loop".to_owned(), "Loop".to_owned()),
        ("agent".to_owned(), "Agent".to_owned()),
        ("model".to_owned(), "Model".to_owned()),
    ];
    let tabs_el = choice_pills(
        "stats-breakdown-tab",
        &tab_options,
        selected,
        false,
        |s: &mut AppState, val: String| {
            s.statistics.breakdown_tab = match val.as_str() {
                "agent" => StatisticsBreakdownTab::Agent,
                "model" => StatisticsBreakdownTab::Model,
                _ => StatisticsBreakdownTab::Loop,
            };
        },
        theme,
    );

    let (title, count_col_label, entries): (&str, &str, Vec<BreakdownEntry<'_>>) = match tab {
        StatisticsBreakdownTab::Loop => (
            "Runs per loop",
            "Runs",
            runs.loops
                .iter()
                .map(|g| BreakdownEntry {
                    name: g.loop_name.clone(),
                    harness_id: None,
                    outcomes: &g.outcomes,
                    time: g.time.as_ref(),
                    usage: &g.usage,
                })
                .collect(),
        ),
        StatisticsBreakdownTab::Agent => (
            "Runs per agent",
            "Runs",
            runs.agents
                .iter()
                .map(|g| BreakdownEntry {
                    name: g.agent.clone(),
                    harness_id: None,
                    outcomes: &g.outcomes,
                    time: g.time.as_ref(),
                    usage: &g.usage,
                })
                .collect(),
        ),
        StatisticsBreakdownTab::Model => (
            "Attempts per model",
            "Attempts",
            runs.brains
                .iter()
                .map(|g| {
                    let h_label = harness_display_label(state, &g.brain.harness);
                    let display = if g.brain.effort.trim().is_empty() {
                        format!("{h_label} / {}", g.brain.model)
                    } else {
                        format!("{h_label} / {} ({})", g.brain.model, g.brain.effort)
                    };
                    BreakdownEntry {
                        name: display,
                        harness_id: Some(g.brain.harness.as_str()),
                        outcomes: &g.outcomes,
                        time: g.time.as_ref(),
                        usage: &g.usage,
                    }
                })
                .collect(),
        ),
    };

    let body = if entries.is_empty() {
        text(format!("No closed runs {}.", window_phrase(runs.window)))
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
    } else {
        let table = data_table(
            "stats-breakdown",
            [
                Column::Flex("Name", 180.0),
                Column::Right(count_col_label, 72.0),
                Column::Right("Succeeded", 82.0),
                Column::Right("Failed", 68.0),
                Column::Right("Median time", 92.0),
                Column::Right("Tokens", 86.0),
                Column::Right("Est. cost", 84.0),
            ],
        )
        .nested();
        let mut rows = Vec::new();
        for (idx, entry) in entries.iter().enumerate() {
            let total = outcome_total(entry.outcomes);
            let brand_mark = entry
                .harness_id
                .and_then(|hid| state.capabilities.harness(hid))
                .and_then(|h| h.mark.as_ref())
                .map(|mark| brand_mark_el(mark, theme));

            let mut name_cell = row().gap(6.0).center_y();
            if let Some(mark) = brand_mark {
                name_cell = name_cell.child(mark);
            }
            name_cell = name_cell.child(
                text(entry.name.clone())
                    .font(if tab == StatisticsBreakdownTab::Model {
                        theme.mono_sm()
                    } else {
                        theme.body_sm()
                    })
                    .color(theme.colors.text)
                    .truncate(),
            );

            let tokens_str = entry
                .usage
                .mean_tokens
                .map(format_tokens)
                .or_else(|| (entry.usage.tokens > 0).then(|| format_tokens(entry.usage.tokens)))
                .unwrap_or_else(|| "—".to_owned());
            let cost_str = entry
                .usage
                .cost
                .as_ref()
                .map(|c| format_cost(c.mean_usd, c.estimate))
                .unwrap_or_else(|| "—".to_owned());

            let safe_name = sanitize_key_segment(&entry.name);
            let r = table.row(
                row()
                    .key(format!("stats-breakdown-row-{selected}-{idx}-{safe_name}"))
                    .py(8.0)
                    .center_y(),
                [
                    name_cell,
                    right_cell(format_int(total), theme.colors.text, theme),
                    right_cell(
                        percent_label(entry.outcomes.succeeded, total),
                        theme.colors.run_succeeded,
                        theme,
                    ),
                    right_cell(
                        format_int(entry.outcomes.failed),
                        if entry.outcomes.failed > 0 {
                            theme.colors.run_failed
                        } else {
                            theme.colors.overlay0
                        },
                        theme,
                    ),
                    right_cell(median_label(entry.time), theme.colors.subtext1, theme),
                    right_cell(tokens_str, theme.colors.subtext1, theme),
                    right_cell(
                        cost_str,
                        if entry.usage.cost.is_some() {
                            theme.colors.text
                        } else {
                            theme.colors.overlay0
                        },
                        theme,
                    ),
                ],
            );
            rows.push(r);
        }
        table
            .build(rows, theme)
            .fill(theme.colors.crust.alpha(0.42))
    };

    detail_card(title, Some(tabs_el), body, theme)
}
