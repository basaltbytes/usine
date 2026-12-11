//! Collapsible Run Statistics `Details` disclosure: KPI cards, throughput & needs-attention
//! charts, segmented Loop / Agent / Model breakdown table, attempts histogram, queue wait,
//! worker utilization meters, and machine starts table.

use rune::{Color, Cursor, El, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize};
use usine_rune_core::api::types::{
    AttemptCountView, DurationSummaryView, OutcomeCountsView, RunStatisticsView, UsageSummaryView,
    WorkerUtilizationView,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, StatisticsBreakdownTab, format_cost, format_tokens};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{brand_mark_el, loading_skeleton_panel};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::choice_pills;
use crate::ui::statistics::charts::{needs_attention_chart, throughput_chart};
use crate::ui::statistics::models::harness_display_label;
use crate::ui::statistics::{count_label, format_int, percent_label, span_label, window_phrase};

fn outcome_total(o: &OutcomeCountsView) -> u64 {
    o.succeeded
        .saturating_add(o.failed)
        .saturating_add(o.canceled)
}

fn median_label(summary: Option<&DurationSummaryView>) -> String {
    summary.map_or_else(|| "None".to_owned(), |d| span_label(d.median_millis))
}

fn one_attempt_share(counts: &[AttemptCountView]) -> String {
    let total: u64 = counts.iter().map(|c| c.runs).sum();
    let ones = counts
        .iter()
        .find(|c| c.attempts == 1)
        .map_or(0, |c| c.runs);
    if total == 0 {
        "None".to_owned()
    } else {
        percent_label(ones, total)
    }
}

/// Renders the collapsible `Details` disclosure and its Run Statistics panel.
pub(crate) fn run_details_disclosure(state: &AppState, theme: &UsineTheme) -> El {
    let stats = &state.statistics;
    let open = stats.details_open;
    let chevron = if open {
        &icons::CHEVRON_DOWN
    } else {
        &icons::CHEVRON_RIGHT
    };

    let trigger = row()
        .key("stats-details-toggle")
        .role("button")
        .h(30.0)
        .px(10.0)
        .gap(6.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .fill(if open {
            theme.colors.surface0.alpha(0.65)
        } else {
            Color::TRANSPARENT
        })
        .border(
            1.0,
            if open {
                theme.colors.border_input
            } else {
                theme.colors.border_subtle
            },
        )
        .hover_fill(Color::WHITE.alpha(0.06))
        .cursor(Cursor::Pointer)
        .focusable(true)
        .on_press(|s: &mut AppState| {
            let next_open = !s.statistics.details_open;
            s.statistics.details_open = next_open;
            if !next_open {
                s.statistics.throughput_hover.clear();
                s.statistics.attention_hover.clear();
            }
            if next_open
                && s.statistics.runs_data_for(s.statistics.window).is_none()
                && !s.statistics.runs_loading
            {
                s.statistics.runs_loading = true;
                s.statistics.runs_error = None;
                s.send(AppCommand::LoadRunStatistics {
                    window: s.statistics.window,
                });
            }
        })
        .child(icon(chevron, 13.0).color(theme.colors.subtext0))
        .child(
            text("Details")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text),
        )
        .child(
            text("Run metrics, breakdown & workers")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        );

    let mut wrapper = col()
        .key("stats-details-disclosure")
        .w_full()
        .gap(14.0)
        .child(row().w_full().child(trigger));

    if !open {
        return wrapper;
    }

    if let Some(runs) = stats.runs_data_for(stats.window) {
        let mut body = col().key("stats-details-body").w_full().gap(16.0);
        if let Some(err) = &stats.runs_error {
            body = body.child(
                text(format!("Could not refresh run statistics: {err}"))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.run_failed),
            );
        }
        body = body.child(render_run_details(state, runs, theme));
        if stats.runs_loading {
            body = body.opacity(0.65);
        }
        wrapper = wrapper.child(body);
    } else if let Some(err) = &stats.runs_error {
        wrapper = wrapper.child(
            col()
                .w_full()
                .gap(8.0)
                .child(
                    Callout::danger()
                        .role("alert")
                        .title("Could not load run statistics")
                        .description(err.clone())
                        .build(&theme.kit)
                        .key("stats-details-error"),
                )
                .child(
                    row().child(
                        Button::new("Retry")
                            .icon(&icons::REFRESH)
                            .variant(ButtonVariant::Outline)
                            .control_size(ControlSize::Regular)
                            .on_press(|s: &mut AppState| {
                                s.statistics.runs_loading = true;
                                s.statistics.runs_error = None;
                                s.send(AppCommand::LoadRunStatistics {
                                    window: s.statistics.window,
                                });
                            })
                            .build(&theme.kit)
                            .key("stats-details-retry"),
                    ),
                ),
        );
    } else {
        wrapper = wrapper.child(loading_skeleton_panel(
            "Loading run statistics…",
            "Fetching closed runs, breakdowns, queue wait, and worker utilization.",
            4,
            theme,
        ));
    }

    wrapper
}

fn render_run_details(state: &AppState, runs: &RunStatisticsView, theme: &UsineTheme) -> El {
    let closed = outcome_total(&runs.runs);
    let phrase = window_phrase(runs.window);
    let attention = &runs.needs_attention;
    let period_word = if runs.bucket == "day" { "day" } else { "week" };

    // 4 Run KPI cards row.
    let succeeded_detail =
        (closed > 0).then(|| format!("{} succeeded", percent_label(runs.runs.succeeded, closed)));
    let kpi_row = row()
        .key("stats-runs-kpis")
        .w_full()
        .gap(12.0)
        .flex_wrap()
        .child(kpi_card(
            "Runs closed",
            format_int(closed),
            succeeded_detail.as_deref(),
            theme,
        ))
        .child(kpi_card(
            "Median run time",
            median_label(runs.run_time.as_ref()),
            runs.run_time
                .as_ref()
                .map(|d| count_label(d.count, "run", "runs"))
                .as_deref(),
            theme,
        ))
        .child(kpi_card(
            "Median attempt time",
            median_label(runs.attempt_time.as_ref()),
            runs.attempt_time
                .as_ref()
                .map(|d| count_label(d.count, "attempt", "attempts"))
                .as_deref(),
            theme,
        ))
        .child(kpi_card(
            "Runs in one attempt",
            one_attempt_share(&runs.attempts_per_run),
            None,
            theme,
        ));

    // Charts row: Throughput + Needs attention.
    let data_revision = state.statistics.data_revision;
    let throughput_card = detail_card(
        &format!("Runs closed per {period_word}"),
        None,
        if closed == 0 {
            text(format!("No closed runs {phrase}."))
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
        } else {
            throughput_chart(
                data_revision,
                &runs.bucket,
                &runs.throughput,
                &state.statistics.throughput_hover,
                theme,
            )
        },
        theme,
    );

    let attention_body = if attention.approvals + attention.failures == 0 {
        text(format!("No approvals or failures {phrase}."))
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
    } else {
        col()
            .w_full()
            .gap(12.0)
            .child(needs_attention_chart(
                data_revision,
                &runs.bucket,
                &attention.periods,
                &state.statistics.attention_hover,
                theme,
            ))
            .child(
                row()
                    .w_full()
                    .gap(12.0)
                    .flex_wrap()
                    .child(wait_stat_cell(
                        "Approval wait",
                        median_label(attention.approval_wait.as_ref()),
                        theme,
                    ))
                    .child(wait_stat_cell(
                        "Failure wait",
                        median_label(attention.failure_wait.as_ref()),
                        theme,
                    ))
                    .child(wait_stat_cell(
                        "Retry wait",
                        median_label(attention.retry_wait.as_ref()),
                        theme,
                    ))
                    .child(wait_stat_cell(
                        "Resolution wait",
                        median_label(attention.resolution_wait.as_ref()),
                        theme,
                    )),
            )
    };
    let attention_card = detail_card(
        &format!("Needs attention entries per {period_word}"),
        None,
        attention_body,
        theme,
    );

    let charts_row = row()
        .w_full()
        .gap(12.0)
        .flex_wrap()
        .items_start()
        .child(col().grow(1.0).shrink().min_w(300.0).child(throughput_card))
        .child(col().grow(1.0).shrink().min_w(300.0).child(attention_card));

    // Breakdown table with Loop | Agent | Model tabs.
    let breakdown = render_breakdown_card(state, runs, theme);

    // 3-column operational strip: Attempts per run, Queue wait, Worker utilization.
    let attempts_card = detail_card(
        "Attempts per run",
        None,
        if runs.attempts_per_run.is_empty() {
            text(format!("No closed runs with an attempt {phrase}."))
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
        } else {
            render_attempts_distribution(&runs.attempts_per_run, theme)
        },
        theme,
    );

    let queue_wait_card = detail_card(
        "Queue wait",
        None,
        if runs.queue_wait.is_empty() {
            text(format!("No attempts started {phrase}."))
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
        } else {
            let mut list = col().w_full().gap(8.0);
            for item in &runs.queue_wait {
                list = list.child(
                    row()
                        .w_full()
                        .justify_between()
                        .center_y()
                        .gap(10.0)
                        .child(
                            text(item.worker.clone())
                                .font(theme.mono_sm())
                                .color(theme.colors.text)
                                .truncate(),
                        )
                        .child(
                            text(span_label(item.wait.median_millis))
                                .font(theme.tabular_sm())
                                .color(theme.colors.subtext1)
                                .single_line(),
                        ),
                );
            }
            list
        },
        theme,
    );

    let utilization_card = detail_card(
        "Worker utilization",
        None,
        if runs.utilization.is_empty() {
            text("No configured workers in this window.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
        } else {
            render_utilization_meters(&runs.utilization, theme)
        },
        theme,
    );

    let ops_row = row()
        .w_full()
        .gap(12.0)
        .flex_wrap()
        .items_start()
        .child(col().grow(1.0).shrink().min_w(220.0).child(attempts_card))
        .child(col().grow(1.0).shrink().min_w(220.0).child(queue_wait_card))
        .child(col().grow(1.0).shrink().min_w(240.0).child(utilization_card));

    let mut content = col()
        .w_full()
        .gap(14.0)
        .child(
            text("First time right means no loop succeeded twice on the same item in a task.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        )
        .child(kpi_row)
        .child(charts_row)
        .child(breakdown)
        .child(ops_row);

    if !runs.machine_starts.is_empty() {
        content = content.child(render_machine_starts_card(runs, theme));
    }

    if runs.unmeasured_attempts > 0 {
        let verb = if runs.unmeasured_attempts == 1 {
            "is"
        } else {
            "are"
        };
        content = content.child(
            text(format!(
                "{} without an end time {verb} left out of attempt time.",
                count_label(runs.unmeasured_attempts, "attempt", "attempts")
            ))
            .font(theme.kit.ty.small)
            .color(theme.colors.overlay0),
        );
    }

    content
}

struct BreakdownEntry<'a> {
    name: String,
    harness_id: Option<&'a str>,
    outcomes: &'a OutcomeCountsView,
    time: Option<&'a DurationSummaryView>,
    usage: &'a UsageSummaryView,
}

fn render_breakdown_card(state: &AppState, runs: &RunStatisticsView, theme: &UsineTheme) -> El {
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
        let header = row()
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(10.0)
            .center_y()
            .fill(theme.colors.surface0.alpha(0.32))
            .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
            .child(
                row().grow(1.0).min_w(180.0).child(
                    text("Name")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext0),
                ),
            )
            .child(right_head(count_col_label, 72.0, theme))
            .child(right_head("Succeeded", 82.0, theme))
            .child(right_head("Failed", 68.0, theme))
            .child(right_head("Median time", 92.0, theme))
            .child(right_head("Tokens", 86.0, theme))
            .child(right_head("Est. cost", 84.0, theme));

        let mut table = col()
            .key(format!("stats-breakdown-table-{selected}"))
            .w_full()
            .min_w(720.0)
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.crust.alpha(0.42))
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0)
            .child(header);

        for (idx, entry) in entries.iter().enumerate() {
            let total = outcome_total(entry.outcomes);
            let brand_mark = entry
                .harness_id
                .and_then(|hid| state.capabilities.harness(hid))
                .and_then(|h| h.mark.as_ref())
                .map(brand_mark_el);

            let mut name_cell = row()
                .grow(1.0)
                .shrink()
                .min_w(180.0)
                .gap(6.0)
                .center_y();
            if let Some(mark) = brand_mark {
                name_cell = name_cell.child(mark);
            }
            name_cell = name_cell.child(
                text(entry.name.clone())
                    .font(if tab == StatisticsBreakdownTab::Model {
                        theme.mono_sm()
                    } else {
                        theme.kit.ty.ui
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
            let mut row_el = row()
                .key(format!("stats-breakdown-row-{selected}-{idx}-{safe_name}"))
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(10.0)
                .center_y()
                .child(name_cell)
                .child(right_cell(format_int(total), 72.0, theme.colors.text, theme))
                .child(right_cell(
                    percent_label(entry.outcomes.succeeded, total),
                    82.0,
                    theme.colors.run_succeeded,
                    theme,
                ))
                .child(right_cell(
                    format_int(entry.outcomes.failed),
                    68.0,
                    if entry.outcomes.failed > 0 {
                        theme.colors.run_failed
                    } else {
                        theme.colors.overlay0
                    },
                    theme,
                ))
                .child(right_cell(
                    median_label(entry.time),
                    92.0,
                    theme.colors.subtext1,
                    theme,
                ))
                .child(right_cell(
                    tokens_str,
                    86.0,
                    theme.colors.subtext1,
                    theme,
                ))
                .child(right_cell(
                    cost_str,
                    84.0,
                    if entry.usage.cost.is_some() {
                        theme.colors.text
                    } else {
                        theme.colors.overlay0
                    },
                    theme,
                ));

            if idx + 1 < entries.len() {
                row_el = row_el.border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
            }
            table = table.child(row_el);
        }
        col().w_full().scroll_x().child(table)
    };

    detail_card(title, Some(tabs_el), body, theme)
}

fn render_attempts_distribution(counts: &[AttemptCountView], theme: &UsineTheme) -> El {
    let max_runs = counts.iter().map(|c| c.runs).max().unwrap_or(1).max(1);
    let total_runs: u64 = counts.iter().map(|c| c.runs).sum();
    let mut list = col().key("stats-attempts-dist").w_full().gap(4.0);
    for item in counts {
        let ratio = (item.runs as f32 / max_runs as f32).clamp(0.0, 1.0);
        let tip = format!(
            "{}: {} ({} of runs)",
            count_label(item.attempts, "attempt", "attempts"),
            count_label(item.runs, "run", "runs"),
            percent_label(item.runs, total_runs),
        );
        list = list.child(
            row()
                .key(format!("stats-attempts-row-{}", item.attempts))
                .w_full()
                .px(6.0)
                .py(4.0)
                .gap(8.0)
                .center_y()
                .radius(4.0)
                .hover(theme.colors.surface0.alpha(0.45))
                .help(tip)
                .child(
                    text(count_label(item.attempts, "attempt", "attempts"))
                        .w(78.0)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .single_line(),
                )
                .child(
                    row()
                        .grow(1.0)
                        .min_w(40.0)
                        .h(8.0)
                        .radius(4.0)
                        .fill(theme.colors.surface0)
                        .clip_soft(0.0)
                        .child(
                            el().grow(ratio.max(0.02))
                                .h_full()
                                .radius(4.0)
                                .fill(theme.colors.run_active),
                        )
                        .child(el().grow((1.0 - ratio).max(0.0)).h_full()),
                )
                .child(
                    row().w(36.0).justify_end().child(
                        text(format_int(item.runs))
                            .font(theme.tabular_sm())
                            .color(theme.colors.text),
                    ),
                ),
        );
    }
    list
}

fn render_utilization_meters(workers: &[WorkerUtilizationView], theme: &UsineTheme) -> El {
    let mut list = col().key("stats-worker-utilization").w_full().gap(10.0);
    for w in workers {
        let share = w.share.clamp(0.0, 1.0) as f32;
        let pct = (w.share.clamp(0.0, 1.0) * 100.0).round() as u64;
        list = list.child(
            col()
                .w_full()
                .gap(4.0)
                .child(
                    row()
                        .w_full()
                        .justify_between()
                        .center_y()
                        .gap(8.0)
                        .child(
                            text(w.worker.clone())
                                .font(theme.mono_sm())
                                .color(theme.colors.text)
                                .truncate(),
                        )
                        .child(
                            text(format!("{pct}%"))
                                .font(theme.tabular_sm())
                                .color(theme.colors.text),
                        ),
                )
                .child(
                    row()
                        .w_full()
                        .h(6.0)
                        .radius(3.0)
                        .fill(theme.colors.surface0)
                        .clip_soft(0.0)
                        .child(
                            el().grow(share.max(if share > 0.0 { 0.02 } else { 0.0 }))
                                .h_full()
                                .radius(3.0)
                                .fill(theme.colors.mauve),
                        )
                        .child(el().grow((1.0 - share).max(0.0)).h_full()),
                )
                .child(
                    text(format!(
                        "{}, {} held",
                        count_label(w.slots, "slot", "slots"),
                        span_label(w.occupied_millis)
                    ))
                    .font(theme.tabular_xs())
                    .color(theme.colors.subtext0),
                ),
        );
    }
    list
}

const MAX_VISIBLE_MACHINE_STARTS: usize = 30;

fn render_machine_starts_card(runs: &RunStatisticsView, theme: &UsineTheme) -> El {
    let total = runs.machine_starts.len();
    let omitted = total.saturating_sub(MAX_VISIBLE_MACHINE_STARTS);
    let visible = &runs.machine_starts[omitted..];

    let header = row()
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(10.0)
        .center_y()
        .fill(theme.colors.surface0.alpha(0.32))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            text("Day")
                .w(110.0)
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext0),
        )
        .child(
            row().grow(1.0).min_w(120.0).child(
                text("Worker")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            row().grow(1.0).min_w(100.0).child(
                text("Provider")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(right_head("Starts", 72.0, theme));

    let mut table = col()
        .key("stats-machine-starts-table")
        .w_full()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.crust.alpha(0.42))
        .border(1.0, theme.colors.border_subtle)
        .clip_soft(0.0)
        .child(header);

    for (idx, entry) in visible.iter().enumerate() {
        let mut r = row()
            .w_full()
            .px(12.0)
            .py(7.0)
            .gap(10.0)
            .center_y()
            .child(
                text(entry.day.clone())
                    .w(110.0)
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext1),
            )
            .child(
                row().grow(1.0).min_w(120.0).child(
                    text(entry.worker.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .truncate(),
                ),
            )
            .child(
                row().grow(1.0).min_w(100.0).child(
                    text(entry.provider.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .truncate(),
                ),
            )
            .child(right_cell(
                format_int(entry.count),
                72.0,
                theme.colors.text,
                theme,
            ));
        if idx + 1 < visible.len() {
            r = r.border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
        }
        table = table.child(r);
    }

    let body = if omitted > 0 {
        let note = if omitted == 1 {
            "+1 earlier entry".to_owned()
        } else {
            format!("+{} earlier entries", format_int(omitted as u64))
        };
        col()
            .w_full()
            .gap(6.0)
            .child(table)
            .child(
                text(note)
                    .key("stats-machine-starts-omitted")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.overlay0),
            )
    } else {
        table
    };

    detail_card("Machine starts per day (UTC)", None, body, theme)
}

fn kpi_card(label: &str, value: String, detail: Option<&str>, theme: &UsineTheme) -> El {
    let mut card = col()
        .grow(1.0)
        .shrink()
        .min_w(150.0)
        .padding(14.0)
        .gap(4.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        )
        .child(
            text(value)
                .font(rune::TextStyle::new(19.0, 600.0).lh(24.0).features("'tnum' 1"))
                .color(theme.colors.text),
        );
    if let Some(sub) = detail {
        card = card.child(
            text(sub.to_owned())
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0),
        );
    }
    card
}

fn wait_stat_cell(label: &str, value: String, theme: &UsineTheme) -> El {
    col()
        .grow(1.0)
        .min_w(110.0)
        .padding(8.0)
        .gap(2.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.surface0.alpha(0.35))
        .border(1.0, theme.colors.border_subtle)
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        )
        .child(
            text(value)
                .font(theme.tabular_sm())
                .color(theme.colors.text),
        )
}

fn detail_card(title: &str, trailing: Option<El>, body: El, theme: &UsineTheme) -> El {
    let mut header = row()
        .w_full()
        .justify_between()
        .center_y()
        .flex_wrap()
        .gap(8.0)
        .child(
            text(title.to_owned())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text),
        );
    if let Some(right) = trailing {
        header = header.child(right);
    }
    col()
        .w_full()
        .padding(14.0)
        .gap(12.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(header)
        .child(body)
}

fn right_head(label: &str, width: f32, theme: &UsineTheme) -> El {
    row().w(width).shrink_by(0.0).justify_end().child(
        text(label.to_owned())
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.subtext0)
            .single_line(),
    )
}

fn right_cell(value: String, width: f32, color: Color, theme: &UsineTheme) -> El {
    row().w(width).shrink_by(0.0).justify_end().child(
        text(value)
            .font(theme.tabular_sm())
            .color(color)
            .single_line(),
    )
}
