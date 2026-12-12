//! Full-mode Overview task/run statistics and per-agent model outcome breakdowns.

mod charts;
mod details;
mod models;

use chrono::NaiveDate;
use rune::{Align, El, TextStyle, col, el, icon, memo, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, Skeleton};
use usine_rune_core::api::types::{StatisticsView, StatisticsWindow, TaskTimeView, UntimedTasksView};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, format_cost, format_tokens};
use crate::theme::{UsineTheme, icons};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{choice_pills, status_pill};
pub use crate::ui::statistics::charts::{ChartHoverState, ShareBarHoverState};
pub(crate) use crate::ui::statistics::charts::{
    CachedScatterPlot, ScatterContextFingerprint, ScatterFingerprint, ScatterPlotData,
};
use crate::ui::statistics::charts::{
    SparkReadoutKind, SparklineSpec, compute_spark_buckets, loop_share_parts, share_bar,
    sparkline_canvas, tasks_done_chart, waiting_share_part,
};
use crate::ui::statistics::details::run_details_disclosure;
use crate::ui::statistics::models::{model_comparison_table, overview_agent_models_card};

/// Compact hashable fingerprint of the active [`UsineTheme`] for `rune::memo` version keys.
pub(crate) fn theme_fingerprint(theme: &UsineTheme) -> [u32; 8] {
    let bg = theme.colors.mantle;
    let accent = theme.colors.mauve;
    [
        bg.r.to_bits(),
        bg.g.to_bits(),
        bg.b.to_bits(),
        bg.a.to_bits(),
        accent.r.to_bits(),
        accent.g.to_bits(),
        accent.b.to_bits(),
        accent.a.to_bits(),
    ]
}

// ---------------------------------------------------------------------------
// Formatting helpers (UTF-8 safe, matching `apps/web/src/features/overview/strings.ts`)
// ---------------------------------------------------------------------------

/// Formats an integer with ASCII thousands separators (`1234` -> `"1,234"`).
pub(crate) fn format_int(n: u64) -> String {
    let digits = n.to_string();
    let len = digits.len();
    let mut out = String::with_capacity(len + len / 3);
    for (idx, ch) in digits.chars().enumerate() {
        if idx > 0 && (len - idx).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

pub(crate) fn count_label(count: u64, one: &str, many: &str) -> String {
    let unit = if count == 1 { one } else { many };
    format!("{} {unit}", format_int(count))
}

pub(crate) fn percent_label(part: u64, whole: u64) -> String {
    if whole == 0 {
        "0%".to_owned()
    } else {
        format!("{}%", ((part as f64 / whole as f64) * 100.0).round() as u64)
    }
}

pub(crate) fn share_label(share: f64) -> String {
    if !share.is_finite() || share <= 0.0 {
        return "0%".to_owned();
    }
    if share < 0.005 {
        return "under 1%".to_owned();
    }
    format!("{}%", (share * 100.0).round() as u64)
}

pub(crate) fn per_task_label(count: u64, tasks: u64) -> String {
    if tasks == 0 {
        return "0".to_owned();
    }
    let val = count as f64 / tasks as f64;
    if (val - val.round()).abs() < 0.05 {
        format!("{:.0}", val.round())
    } else {
        format!("{val:.1}")
    }
}

/// Formats a UTC date prefix (`"2026-10-22..."`) as `"22 Oct"` (UTF-8 safe).
pub(crate) fn utc_day_label(raw: &str) -> String {
    let date_prefix: String = raw.chars().take(10).collect();
    if let Ok(date) = NaiveDate::parse_from_str(&date_prefix, "%Y-%m-%d") {
        return date.format("%-d %b").to_string();
    }
    date_prefix
}

/// Formats milliseconds as a compact human span (`25s`, `12 min`, `1 h 4 min`, `2 d 3 h`).
pub(crate) fn span_label(ms: u64) -> String {
    let total_secs = ms / 1000;
    if total_secs < 60 {
        return format!("{total_secs}s");
    }
    let total_mins = (ms + 30_000) / 60_000;
    if total_mins < 60 {
        return format!("{total_mins} min");
    }
    let total_hours = total_mins / 60;
    let rem_mins = total_mins % 60;
    if total_hours < 24 {
        return if rem_mins == 0 {
            format!("{total_hours} h")
        } else {
            format!("{total_hours} h {rem_mins} min")
        };
    }
    let days = total_hours / 24;
    let rem_hours = total_hours % 24;
    if rem_hours == 0 {
        format!("{days} d")
    } else {
        format!("{days} d {rem_hours} h")
    }
}

pub(crate) fn window_phrase(window: StatisticsWindow) -> &'static str {
    match window {
        StatisticsWindow::Days7 => "in the last 7 days",
        StatisticsWindow::Days30 => "in the last 30 days",
        StatisticsWindow::All => "overall",
    }
}

fn window_subtitle(data: &StatisticsView) -> Option<String> {
    if data.from.trim().is_empty() && data.to.trim().is_empty() {
        return None;
    }
    let from = utc_day_label(&data.from);
    let to = utc_day_label(&data.to);
    let bucket_suffix = if data.bucket.trim().is_empty() {
        String::new()
    } else {
        format!(" · by UTC {}", data.bucket)
    };
    if !from.is_empty() && !to.is_empty() {
        Some(format!("{from} – {to}{bucket_suffix}"))
    } else if !from.is_empty() {
        Some(format!("From {from}{bucket_suffix}"))
    } else {
        None
    }
}

fn parse_window(value: &str) -> StatisticsWindow {
    match value {
        "7d" => StatisticsWindow::Days7,
        "all" => StatisticsWindow::All,
        _ => StatisticsWindow::Days30,
    }
}

fn window_options() -> Vec<(String, String)> {
    vec![
        ("7d".to_owned(), "7d".to_owned()),
        ("30d".to_owned(), "30d".to_owned()),
        ("all".to_owned(), "all".to_owned()),
    ]
}

fn untimed_line(u: &UntimedTasksView) -> String {
    let day = utc_day_label(&u.before);
    if u.tasks == 1 {
        format!("1 task before {day} lacks timing and is left out")
    } else {
        format!(
            "{} tasks before {day} lack timing and are left out",
            format_int(u.tasks)
        )
    }
}

fn unmetered_line(tasks: u64) -> String {
    if tasks == 1 {
        "1 task lacks token reports and is left out of tokens".to_owned()
    } else {
        format!(
            "{} tasks lack token reports and are left out of tokens",
            format_int(tasks)
        )
    }
}

fn unpriced_line(tasks: u64) -> String {
    if tasks == 1 {
        "1 task lacks a price and is left out of the median price".to_owned()
    } else {
        format!(
            "{} tasks lack a price and are left out of the median price",
            format_int(tasks)
        )
    }
}

fn memory_kills_summary(kills: u64, attempts: u64, repeated: u64) -> String {
    format!(
        "{} across {}; {} with repeated kills",
        count_label(kills, "memory kill", "memory kills"),
        count_label(attempts, "attempt", "attempts"),
        format_int(repeated)
    )
}

// ---------------------------------------------------------------------------
// Overview Statistics Section
// ---------------------------------------------------------------------------

fn loading_skeleton_grid(theme: &UsineTheme) -> El {
    let shimmer = theme.colors.surface0.alpha(0.70);
    let make_card = |key: &str| {
        col()
            .key(key.to_owned())
            .grow(1.0)
            .min_w(220.0)
            .padding(16.0)
            .gap(10.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle)
            .child(
                Skeleton::new()
                    .width(96.0)
                    .height(11.0)
                    .color(shimmer)
                    .build(&theme.kit),
            )
            .child(
                Skeleton::new()
                    .width(140.0)
                    .height(22.0)
                    .color(shimmer)
                    .build(&theme.kit),
            )
            .child(
                Skeleton::new()
                    .lines(2)
                    .height(10.0)
                    .color(shimmer)
                    .build(&theme.kit),
            )
    };

    col()
        .key("stats-loading-skeleton")
        .w_full()
        .gap(14.0)
        .child(
            row()
                .w_full()
                .gap(12.0)
                .flex_wrap()
                .child(make_card("stats-skel-1"))
                .child(make_card("stats-skel-2"))
                .child(make_card("stats-skel-3")),
        )
        .child(
            col()
                .w_full()
                .padding(16.0)
                .gap(10.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.mantle)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    Skeleton::new()
                        .width(120.0)
                        .height(12.0)
                        .color(shimmer)
                        .build(&theme.kit),
                )
                .child(
                    Skeleton::new()
                        .height(160.0)
                        .color(shimmer)
                        .build(&theme.kit),
                ),
        )
}

fn kpi_tasks_done_card(data_revision: u64, data: &StatisticsView, theme: &UsineTheme) -> El {
    let cost = data.tokens.as_ref().and_then(|t| t.cost.as_ref());
    let version = (
        data_revision,
        data.window,
        data.tasks.len(),
        data.median_millis,
        cost.map(|c| (c.tasks, c.median_usd.to_bits(), c.estimate)),
        theme_fingerprint(theme),
    );
    memo("stats-kpi-tasks-done", version, || {
        let task_count = data.tasks.len() as u64;

        let mut sub_row = row().w_full().gap(16.0).flex_wrap().center_y();
        if let Some(median_ms) = data.median_millis {
            sub_row = sub_row.child(
                col()
                    .gap(2.0)
                    .child(
                        text("Median time")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.overlay0),
                    )
                    .child(
                        text(span_label(median_ms))
                            .font(theme.tabular_sm())
                            .color(theme.colors.text),
                    ),
            );
        }
        if let Some(c) = cost {
            sub_row = sub_row.child(
                col()
                    .gap(2.0)
                    .child(
                        text("Median cost")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.overlay0),
                    )
                    .child(
                        text(format_cost(c.median_usd, c.estimate))
                            .font(theme.tabular_sm())
                            .color(theme.colors.text),
                    ),
            );
        }

        col()
            .grow(1.0)
            .shrink()
            .min_w(220.0)
            .padding(16.0)
            .gap(10.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle)
            .child(
                text("Tasks done")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            )
            .child(
                row()
                    .gap(6.0)
                    .items_end()
                    .child(
                        text(format_int(task_count))
                            .font(TextStyle::new(24.0, 600.0).lh(28.0).features("'tnum' 1"))
                            .color(theme.colors.text),
                    )
                    .child(
                        text(if task_count == 1 { "task" } else { "tasks" })
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext0)
                            .pb(3.0),
                    ),
            )
            .child(sub_row)
    })
}

fn kpi_first_time_right_card(
    data_revision: u64,
    data: &StatisticsView,
    ftr_hover: &ChartHoverState,
    actions_hover: &ChartHoverState,
    theme: &UsineTheme,
) -> El {
    let version = (
        (
            data_revision,
            data.window,
            data.tasks.len(),
            data.first_time_right,
            data.operator_actions,
            data.memory_kills,
            data.memory_kill_attempts,
            data.repeated_memory_kill_attempts,
        ),
        (
            data.periods.len(),
            data.periods.first().map(|p| {
                (
                    p.start.as_str(),
                    p.tasks,
                    p.first_time_right,
                    p.operator_actions,
                )
            }),
            data.periods.last().map(|p| {
                (
                    p.start.as_str(),
                    p.tasks,
                    p.first_time_right,
                    p.operator_actions,
                )
            }),
        ),
        (ftr_hover.identity(), actions_hover.identity()),
        theme_fingerprint(theme),
    );
    memo("stats-kpi-first-time-right", version, || {
        let total_tasks = data.tasks.len() as u64;
        let ftr_pct = percent_label(data.first_time_right, total_tasks);
        let actions_rate = per_task_label(data.operator_actions, total_tasks);

        let ftr_buckets = compute_spark_buckets(&data.periods, |p| p.first_time_right);
        let actions_buckets = compute_spark_buckets(&data.periods, |p| p.operator_actions);
        let actions_ceiling = actions_buckets
            .iter()
            .filter_map(|b| b.value)
            .fold(1.0_f64, f64::max);

        let readout_row = el()
            .key("stats-spark-readout")
            .w_full()
            .h(16.0)
            .child(
                text("8 Dec · 100% first-time right (12 of 12)")
                    .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
                    .font(theme.tabular_xs())
                    .color(theme.colors.run_succeeded)
                    .truncate()
                    .inert()
                    .live_text(&ftr_hover.tip_line1)
                    .live_opacity(&ftr_hover.tip_opacity),
            )
            .child(
                text("8 Dec · 0.2 actions/task (3 actions)")
                    .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
                    .font(theme.tabular_xs())
                    .color(theme.colors.sapphire)
                    .truncate()
                    .inert()
                    .live_text(&actions_hover.tip_line1)
                    .live_opacity(&actions_hover.tip_opacity),
            );

        let mut card = col()
            .grow(1.2)
            .shrink()
            .min_w(260.0)
            .padding(16.0)
            .gap(8.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle)
            .child(
                text("First time right")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            )
            .child(
                row()
                    .w_full()
                    .justify_between()
                    .center_y()
                    .gap(12.0)
                    .child(
                        row()
                            .gap(6.0)
                            .items_end()
                            .child(
                                text(ftr_pct)
                                    .font(
                                        TextStyle::new(22.0, 600.0).lh(26.0).features("'tnum' 1"),
                                    )
                                    .color(theme.colors.text),
                            )
                            .child(
                                text("of tasks")
                                    .font(theme.kit.ty.small)
                                    .color(theme.colors.subtext0)
                                    .pb(2.0),
                            ),
                    )
                    .child(sparkline_canvas(
                        SparklineSpec {
                            key: "stats-spark-ftr",
                            buckets: ftr_buckets,
                            ceiling: 1.0,
                            accent: theme.colors.run_succeeded,
                            kind: SparkReadoutKind::FirstTimeRight,
                            hover: ftr_hover,
                            sibling_hover: actions_hover,
                        },
                        theme,
                    )),
            )
            .child(
                row()
                    .w_full()
                    .justify_between()
                    .center_y()
                    .gap(12.0)
                    .child(
                        row()
                            .gap(6.0)
                            .items_end()
                            .child(
                                text(actions_rate)
                                    .font(
                                        TextStyle::new(16.0, 600.0).lh(20.0).features("'tnum' 1"),
                                    )
                                    .color(theme.colors.subtext1),
                            )
                            .child(
                                text("operator actions / task")
                                    .font(theme.kit.ty.small)
                                    .color(theme.colors.subtext0),
                            ),
                    )
                    .child(sparkline_canvas(
                        SparklineSpec {
                            key: "stats-spark-actions",
                            buckets: actions_buckets,
                            ceiling: actions_ceiling,
                            accent: theme.colors.sapphire,
                            kind: SparkReadoutKind::OperatorActions,
                            hover: actions_hover,
                            sibling_hover: ftr_hover,
                        },
                        theme,
                    )),
            )
            .child(readout_row);

        if data.memory_kills > 0 {
            card = card.child(
                row()
                    .key("stats-memory-kills-warning")
                    .w_full()
                    .px(10.0)
                    .py(7.0)
                    .gap(8.0)
                    .center_y()
                    .radius(theme.kit.radius.sm)
                    .fill(theme.colors.warning.alpha(0.11))
                    .border(1.0, theme.colors.warning.alpha(0.36))
                    .child(icon(&icons::ALERT, 14.0).color(theme.colors.warning))
                    .child(
                        text(memory_kills_summary(
                            data.memory_kills,
                            data.memory_kill_attempts,
                            data.repeated_memory_kill_attempts,
                        ))
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.warning)
                        .wrap(),
                    ),
            );
        }

        card
    })
}

fn kpi_tokens_per_task_card(
    data_revision: u64,
    data: &StatisticsView,
    hover: &ShareBarHoverState,
    theme: &UsineTheme,
) -> El {
    let version = (
        data_revision,
        data.window,
        data.loops.len(),
        data.tokens.as_ref().map(|t| {
            (
                t.tasks,
                t.median_tokens,
                t.loops.len(),
                t.loops
                    .first()
                    .map(|l| (l.loop_name.as_str(), l.share.to_bits())),
            )
        }),
        hover.identity(),
        theme_fingerprint(theme),
    );
    memo("stats-kpi-tokens", version, || {
        let mut card = col()
            .grow(1.1)
            .shrink()
            .min_w(240.0)
            .padding(16.0)
            .gap(10.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle)
            .child(
                row()
                    .w_full()
                    .justify_between()
                    .center_y()
                    .gap(8.0)
                    .child(
                        text("Tokens per task")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.subtext0)
                            .single_line(),
                    )
                    .child(
                        text("loop: 100%")
                            .w(124.0)
                            .align(Align::End)
                            .font(theme.tabular_xs())
                            .color(theme.colors.subtext1)
                            .truncate()
                            .inert()
                            .live_text(&hover.readout)
                            .live_opacity(&hover.readout_opacity),
                    ),
            );

        if let Some(tokens) = &data.tokens {
            let median_str = format_tokens(tokens.median_tokens);
            let mut parts = loop_share_parts(&data.loops, &tokens.loops, theme);
            for part in &mut parts {
                part.detail = Some(format!("median {median_str} / task"));
            }
            card = card
                .child(
                    row()
                        .gap(6.0)
                        .items_end()
                        .child(
                            text(median_str)
                                .font(TextStyle::new(22.0, 600.0).lh(26.0).features("'tnum' 1"))
                                .color(theme.colors.text),
                        )
                        .child(
                            text("median")
                                .font(theme.kit.ty.small)
                                .color(theme.colors.subtext0)
                                .pb(2.0),
                        ),
                )
                .child(share_bar("stats-tokens-share", &parts, hover, theme));
        } else {
            card = card.child(
                text("No token reports in this window.")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        }

        card
    })
}

fn time_per_task_card(
    data_revision: u64,
    data: &StatisticsView,
    time: Option<&TaskTimeView>,
    hover: &ShareBarHoverState,
    theme: &UsineTheme,
) -> El {
    let version = (
        data_revision,
        data.window,
        data.loops.len(),
        time.map(|t| {
            (
                t.tasks,
                t.waiting.to_bits(),
                t.loops.len(),
                t.runs.len(),
                t.runs
                    .first()
                    .map(|r| (r.loop_name.as_str(), r.runs, r.median_millis)),
                t.runs
                    .last()
                    .map(|r| (r.loop_name.as_str(), r.runs, r.median_millis)),
            )
        }),
        hover.identity(),
        theme_fingerprint(theme),
    );
    memo("stats-time-per-task", version, || {
        let mut card = col()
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
                    .gap(10.0)
                    .child(
                        text("Time per task")
                            .font(theme.kit.ty.ui_medium)
                            .color(theme.colors.text),
                    )
                    .child(
                        row()
                            .gap(12.0)
                            .center_y()
                            .child(
                                text("core/implement: 60% · median 15 min")
                                    .w(240.0)
                                    .align(Align::End)
                                    .font(theme.tabular_xs())
                                    .color(theme.colors.subtext1)
                                    .truncate()
                                    .inert()
                                    .live_text(&hover.readout)
                                    .live_opacity(&hover.readout_opacity),
                            )
                            .children(time.map(|t| {
                                text(count_label(t.tasks, "measured task", "measured tasks"))
                                    .font(theme.tabular_xs())
                                    .color(theme.colors.subtext0)
                                    .single_line()
                            })),
                    ),
            );

        let Some(t) = time else {
            return card.child(
                text("No task with recorded attempt times.")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        };

        let mut parts = loop_share_parts(&data.loops, &t.loops, theme);
        for part in &mut parts {
            if let Some(run_time) = t.runs.iter().find(|r| r.loop_name == part.name) {
                part.detail = Some(format!(
                    "median {} ({})",
                    span_label(run_time.median_millis),
                    count_label(run_time.runs, "run", "runs"),
                ));
            }
        }
        if let Some(wait) = waiting_share_part(t.waiting, theme) {
            parts.push(wait);
        }
        card = card.child(share_bar("stats-time-share", &parts, hover, theme));

        if !t.runs.is_empty() {
            let mut table = col()
                .key("stats-time-loops-table")
                .w_full()
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.crust.alpha(0.42))
                .border(1.0, theme.colors.border_subtle)
                .clip_soft(0.0)
                .child(
                    row()
                        .w_full()
                        .px(12.0)
                        .py(7.0)
                        .gap(10.0)
                        .fill(theme.colors.surface0.alpha(0.32))
                        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                        .child(
                            row().grow(1.0).min_w(140.0).child(
                                text("Loop")
                                    .font(theme.kit.ty.small_medium)
                                    .color(theme.colors.subtext0),
                            ),
                        )
                        .child(
                            row().w(96.0).justify_end().child(
                                text("Closed runs")
                                    .font(theme.kit.ty.small_medium)
                                    .color(theme.colors.subtext0),
                            ),
                        )
                        .child(
                            row().w(112.0).justify_end().child(
                                text("Median duration")
                                    .font(theme.kit.ty.small_medium)
                                    .color(theme.colors.subtext0),
                            ),
                        ),
                );

            for (idx, run_time) in t.runs.iter().enumerate() {
                let mut r = row()
                    .w_full()
                    .px(12.0)
                    .py(7.0)
                    .gap(10.0)
                    .center_y()
                    .child(
                        row().grow(1.0).shrink().min_w(140.0).child(
                            text(run_time.loop_name.clone())
                                .font(theme.mono_sm())
                                .color(theme.colors.text)
                                .truncate(),
                        ),
                    )
                    .child(
                        row().w(96.0).justify_end().child(
                            text(format_int(run_time.runs))
                                .font(theme.tabular_sm())
                                .color(theme.colors.subtext1),
                        ),
                    )
                    .child(
                        row().w(112.0).justify_end().child(
                            text(span_label(run_time.median_millis))
                                .font(theme.tabular_sm())
                                .color(theme.colors.text),
                        ),
                    );
                if idx + 1 < t.runs.len() {
                    r = r.border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
                }
                table = table.child(r);
            }
            card = card.child(table);
        }

        card
    })
}

/// Renders the Overview Statistics section (mounted only when `state.shows_statistics()`).
pub fn overview_section(state: &AppState, theme: &UsineTheme) -> El {
    let stats = &state.statistics;
    let current_data = stats.data_for(stats.window);
    let subtitle = current_data.and_then(window_subtitle);
    let opts = window_options();
    let toggle = choice_pills(
        "stats-window",
        &opts,
        stats.window.as_query_str(),
        false,
        |s: &mut AppState, val: String| {
            let next = parse_window(&val);
            if s.statistics.window == next
                && s.statistics.data_for(next).is_some()
                && !s.statistics.loading
            {
                return;
            }
            s.statistics.window = next;
            s.statistics.clear_hovers();
            s.statistics.loading = true;
            s.statistics.error = None;
            s.send(AppCommand::LoadStatistics { window: next });
            if s.statistics.details_open {
                s.statistics.runs_loading = true;
                s.statistics.runs_error = None;
                s.send(AppCommand::LoadRunStatistics { window: next });
            }
        },
        theme,
    );

    let mut title_block = col().gap(2.0).child(
        row()
            .gap(8.0)
            .center_y()
            .child(icon(&icons::CHART, 16.0).color(theme.colors.mauve))
            .child(
                text("Statistics")
                    .font(theme.heading_lg())
                    .color(theme.colors.text),
            ),
    );
    if let Some(sub) = subtitle {
        title_block = title_block.child(
            text(sub)
                .key("stats-window-subtitle")
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0),
        );
    }

    let header = row()
        .key("stats-header")
        .w_full()
        .justify_between()
        .center_y()
        .flex_wrap()
        .gap(12.0)
        .child(title_block)
        .child(toggle);

    let mut section = col()
        .key("section-statistics")
        .w_full()
        .gap(14.0)
        .child(header);

    if let Some(data) = current_data {
        let mut body = col().key("stats-body").w_full().gap(14.0);
        if let Some(err) = &stats.error {
            body = body.child(
                text(format!("Could not refresh statistics: {err}"))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.run_failed),
            );
        }

        if data.tasks.is_empty() {
            body = body.child(
                row()
                    .key("stats-empty-note")
                    .w_full()
                    .padding(16.0)
                    .radius(theme.kit.radius.md)
                    .fill(theme.colors.mantle)
                    .border(1.0, theme.colors.border_subtle)
                    .child(
                        text(format!("No tasks done {}.", window_phrase(data.window)))
                            .font(theme.kit.ty.ui)
                            .color(theme.colors.subtext0),
                    ),
            );
        } else {
            // 1. Primary KPI cards row.
            let kpis = row()
                .w_full()
                .gap(12.0)
                .flex_wrap()
                .items_start()
                .child(kpi_tasks_done_card(stats.data_revision, data, theme))
                .child(kpi_first_time_right_card(
                    stats.data_revision,
                    data,
                    &stats.ftr_spark_hover,
                    &stats.actions_spark_hover,
                    theme,
                ))
                .child(kpi_tokens_per_task_card(
                    stats.data_revision,
                    data,
                    &stats.tokens_share_hover,
                    theme,
                ));
            body = body.child(kpis);

            // 2. Tasks Done chart card.
            let chart_card = col()
                .key("stats-tasks-chart-card")
                .w_full()
                .padding(16.0)
                .gap(10.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.mantle)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    row()
                        .w_full()
                        .justify_between()
                        .center_y()
                        .child(
                            text(if data.bucket == "day" {
                                "Task duration over time"
                            } else {
                                "Weekly tasks & median duration"
                            })
                            .font(theme.kit.ty.ui_medium)
                            .color(theme.colors.text),
                        )
                        .child(status_pill(
                            if data.bucket == "day" {
                                "Log scale"
                            } else {
                                "Weekly"
                            },
                            theme.colors.sapphire,
                            theme,
                        )),
                )
                .child(tasks_done_chart(state, data, theme));
            body = body.child(chart_card);

            // 3. Time per task share bar & per-loop breakdown table.
            body = body.child(time_per_task_card(
                stats.data_revision,
                data,
                data.time.as_ref(),
                &stats.time_share_hover,
                theme,
            ));

            // 4. Models comparison cards for each agent in `data.agents`.
            let active_agents: Vec<_> = data
                .agents
                .iter()
                .filter(|a| !a.models.is_empty() || a.tasks > 0)
                .collect();
            if !active_agents.is_empty() {
                let mut models_block = col().key("stats-models-section").w_full().gap(10.0).child(
                    text("Models")
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.subtext1),
                );
                for agent_entry in active_agents {
                    models_block = models_block.child(overview_agent_models_card(
                        state,
                        agent_entry,
                        data.tasks.len() as u64,
                        theme,
                    ));
                }
                body = body.child(models_block);
            }

            // 5. Gaps footnote (`untimed` / `unmetered` / unpriced).
            let unpriced = data.tokens.as_ref().map_or(0, |t| {
                let priced = t.cost.as_ref().map_or(0, |c| c.tasks);
                t.tasks.saturating_sub(priced)
            });
            let mut gaps = Vec::new();
            if let Some(untimed) = &data.untimed {
                gaps.push(untimed_line(untimed));
            }
            if data.unmetered > 0 {
                gaps.push(unmetered_line(data.unmetered));
            }
            if unpriced > 0 {
                gaps.push(unpriced_line(unpriced));
            }
            if !gaps.is_empty() {
                body = body.child(
                    text(gaps.join("; "))
                        .key("stats-gaps-footnote")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0)
                        .wrap(),
                );
            }
        }

        if stats.loading {
            body = body.opacity(0.65);
        }
        section = section.child(body);
    } else if let Some(err) = &stats.error {
        section = section.child(
            col()
                .key("stats-error-block")
                .w_full()
                .gap(8.0)
                .child(
                    Callout::danger()
                        .role("alert")
                        .title("Could not load statistics")
                        .description(err.clone())
                        .build(&theme.kit)
                        .key("stats-load-error"),
                )
                .child(
                    row().child(
                        Button::new("Retry")
                            .icon(&icons::REFRESH)
                            .variant(ButtonVariant::Outline)
                            .control_size(ControlSize::Regular)
                            .on_press(|s: &mut AppState| {
                                s.statistics.loading = true;
                                s.statistics.error = None;
                                s.send(AppCommand::LoadStatistics {
                                    window: s.statistics.window,
                                });
                            })
                            .build(&theme.kit)
                            .key("stats-load-retry"),
                    ),
                ),
        );
    } else if stats.loading {
        section = section.child(loading_skeleton_grid(theme));
    } else {
        section = section.child(
            row()
                .key("stats-idle-note")
                .w_full()
                .px(16.0)
                .py(12.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.mantle)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text(format!(
                        "No statistics loaded yet ({}).",
                        stats.window.as_query_str()
                    ))
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.subtext0),
                ),
        );
    }

    if current_data.is_some()
        || stats.details_open
        || stats.runs_data_for(stats.window).is_some()
    {
        section = section.child(run_details_disclosure(state, theme));
    }
    section
}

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
            s.statistics.agent_loading = true;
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

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, col};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        AgentBrain, AgentModelsView, AgentStatisticsView, AttemptCountView, BrainStatisticsView,
        ConfigurationCapabilitiesView, CostSummaryView, DurationSummaryView,
        HarnessPresentationView, LoopRunTimeView, LoopShareView, LoopStatisticsView,
        MachineStartsView, ModelOutcomeView, NeedsAttentionPeriodView, NeedsAttentionView,
        OutcomeCountsView, RunStatisticsView, StatisticsView, StatisticsWindow, TaskCostView,
        TaskDoneView, TaskPeriodView, TaskTimeView, TaskTokensView, ThroughputPeriodView,
        UntimedTasksView, UsageSummaryView, WorkerQueueWaitView, WorkerUtilizationView,
    };
    use usine_rune_core::commands::AppCommand;

    use super::{agent_models_section, overview_section};
    use crate::state::{AppState, StatisticsBreakdownTab};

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

    fn sample_statistics(bucket: &str) -> StatisticsView {
        StatisticsView {
            window: StatisticsWindow::Days30,
            from: "2026-11-10T00:00:00.000Z".to_owned(),
            to: "2026-12-10T12:00:00.000Z".to_owned(),
            bucket: bucket.to_owned(),
            loops: vec!["core/implement".to_owned(), "core/review".to_owned()],
            tasks: vec![
                TaskDoneView {
                    repository: "acme/core".to_owned(),
                    number: 42,
                    merged_at: "2026-12-08T10:00:00.000Z".to_owned(),
                    duration_millis: 1_800_000,
                },
                TaskDoneView {
                    repository: "acme/core".to_owned(),
                    number: 43,
                    merged_at: "2026-12-09T14:00:00.000Z".to_owned(),
                    duration_millis: 3_600_000,
                },
            ],
            median_millis: Some(2_700_000),
            periods: vec![
                TaskPeriodView {
                    start: "2026-12-08".to_owned(),
                    tasks: 1,
                    median_millis: Some(1_800_000),
                    first_time_right: 1,
                    operator_actions: 1,
                },
                TaskPeriodView {
                    start: "2026-12-09".to_owned(),
                    tasks: 1,
                    median_millis: Some(3_600_000),
                    first_time_right: 0,
                    operator_actions: 2,
                },
            ],
            first_time_right: 1,
            memory_kills: 3,
            memory_kill_attempts: 2,
            repeated_memory_kill_attempts: 1,
            operator_actions: 3,
            time: Some(TaskTimeView {
                tasks: 2,
                loops: vec![
                    LoopShareView {
                        loop_name: "core/implement".to_owned(),
                        share: 0.60,
                    },
                    LoopShareView {
                        loop_name: "core/review".to_owned(),
                        share: 0.25,
                    },
                ],
                waiting: 0.15,
                runs: vec![LoopRunTimeView {
                    loop_name: "core/implement".to_owned(),
                    runs: 3,
                    median_millis: 900_000,
                }],
            }),
            tokens: Some(TaskTokensView {
                tasks: 2,
                median_tokens: 45_000,
                loops: vec![LoopShareView {
                    loop_name: "core/implement".to_owned(),
                    share: 1.0,
                }],
                cost: Some(TaskCostView {
                    tasks: 2,
                    median_usd: 0.42,
                    estimate: true,
                }),
            }),
            untimed: Some(UntimedTasksView {
                tasks: 1,
                before: "2026-11-12".to_owned(),
            }),
            unmetered: 0,
            agents: vec![AgentModelsView {
                agent: "developer".to_owned(),
                tasks: 2,
                opened: 2,
                models: vec![ModelOutcomeView {
                    harness: "harness-a".to_owned(),
                    model: "model-alpha".to_owned(),
                    tasks: 2,
                    mixed: 0,
                    first_time_right: 1,
                    median_rounds: 1.5,
                    median_millis: 2_700_000,
                    metered: 2,
                    median_tokens: Some(45_000),
                    cost: Some(TaskCostView {
                        tasks: 2,
                        median_usd: 0.42,
                        estimate: true,
                    }),
                }],
            }],
        }
    }

    fn sample_run_statistics() -> RunStatisticsView {
        RunStatisticsView {
            window: StatisticsWindow::Days30,
            from: "2026-11-10T00:00:00.000Z".to_owned(),
            to: "2026-12-10T12:00:00.000Z".to_owned(),
            bucket: "day".to_owned(),
            runs: OutcomeCountsView {
                succeeded: 9,
                failed: 1,
                canceled: 0,
            },
            run_time: Some(DurationSummaryView {
                count: 10,
                median_millis: 420_000,
            }),
            attempt_time: Some(DurationSummaryView {
                count: 11,
                median_millis: 360_000,
            }),
            unmeasured_attempts: 0,
            throughput: vec![ThroughputPeriodView {
                start: "2026-12-09".to_owned(),
                succeeded: 9,
                failed: 1,
                canceled: 0,
            }],
            loops: vec![LoopStatisticsView {
                loop_name: "core/implement".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 9,
                    failed: 1,
                    canceled: 0,
                },
                time: Some(DurationSummaryView {
                    count: 10,
                    median_millis: 420_000,
                }),
                usage: UsageSummaryView {
                    measured: 10,
                    tokens: 200_000,
                    mean_tokens: Some(20_000),
                    pools: Vec::new(),
                    cost: Some(CostSummaryView {
                        usd: 2.0,
                        mean_usd: 0.2,
                        estimate: false,
                        priced: 10,
                    }),
                },
            }],
            agents: vec![AgentStatisticsView {
                agent: "developer".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 9,
                    failed: 1,
                    canceled: 0,
                },
                time: Some(DurationSummaryView {
                    count: 10,
                    median_millis: 420_000,
                }),
                usage: UsageSummaryView::default(),
            }],
            brains: vec![BrainStatisticsView {
                brain: AgentBrain {
                    harness: "harness-a".to_owned(),
                    model: "model-alpha".to_owned(),
                    effort: "high".to_owned(),
                },
                outcomes: OutcomeCountsView {
                    succeeded: 9,
                    failed: 1,
                    canceled: 0,
                },
                time: Some(DurationSummaryView {
                    count: 10,
                    median_millis: 360_000,
                }),
                usage: UsageSummaryView::default(),
            }],
            queue_wait: vec![WorkerQueueWaitView {
                worker: "worker-1".to_owned(),
                wait: DurationSummaryView {
                    count: 10,
                    median_millis: 12_000,
                },
            }],
            attempts_per_run: vec![
                AttemptCountView {
                    attempts: 1,
                    runs: 9,
                },
                AttemptCountView {
                    attempts: 2,
                    runs: 1,
                },
            ],
            utilization: vec![WorkerUtilizationView {
                worker: "worker-1".to_owned(),
                slots: 2,
                occupied_millis: 3_600_000,
                share: 0.35,
            }],
            needs_attention: NeedsAttentionView {
                approvals: 2,
                failures: 1,
                periods: vec![NeedsAttentionPeriodView {
                    start: "2026-12-09".to_owned(),
                    approvals: 2,
                    failures: 1,
                }],
                approval_wait: Some(DurationSummaryView {
                    count: 2,
                    median_millis: 60_000,
                }),
                retry_wait: None,
                resolution_wait: Some(DurationSummaryView {
                    count: 1,
                    median_millis: 180_000,
                }),
                failure_wait: Some(DurationSummaryView {
                    count: 1,
                    median_millis: 120_000,
                }),
            },
            machine_starts: vec![MachineStartsView {
                worker: "worker-1".to_owned(),
                provider: "provider-x".to_owned(),
                day: "2026-12-09".to_owned(),
                count: 4,
            }],
        }
    }

    fn make_state() -> (AppState, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-stats-test"), Some(tx));
        state.capabilities = ConfigurationCapabilitiesView {
            harnesses: vec!["harness-a".to_owned()],
            harness_details: vec![HarnessPresentationView {
                id: "harness-a".to_owned(),
                label: "Harness Alpha".to_owned(),
                mark: None,
                handoff: None,
                own_tools: None,
            }],
            supervisor_harnesses: Vec::new(),
            efforts: Vec::new(),
            pools: Vec::new(),
            streams: Vec::new(),
            form_kinds: Vec::new(),
            worker_kinds: Vec::new(),
            keyed_providers: Vec::new(),
        };
        state
            .statistics
            .data_by_window
            .insert(StatisticsWindow::Days30, sample_statistics("day"));
        (state, rx)
    }

    fn stats_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
        col()
            .w(1180.0)
            .h(1400.0)
            .padding(16.0)
            .child(overview_section(state, &state.theme))
    }

    #[test]
    fn overview_statistics_renders_kpis_memory_kills_models_and_dispatches_window_toggle() {
        let (state, mut rx) = make_state();
        let mut rt = Runtime::new(state, stats_view, (1180.0, 1400.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        assert!(rt.find("section-statistics").is_some());
        assert!(rt.find("stats-scatter-canvas").is_some());
        assert!(rt.find("stats-memory-kills-warning").is_some());

        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t == "45 min"));
        assert!(texts.iter().any(|t| t == "~$0.42"));
        assert!(texts.iter().any(|t| t == "50%"));
        assert!(texts.iter().any(|t| t == "45.0k"));
        assert!(texts.iter().any(|t| t == "Harness Alpha"));
        assert!(texts.iter().any(|t| t == "model-alpha"));
        assert!(texts.iter().any(|t| t.contains("3 memory kills")));
        assert!(texts.iter().any(|t| t.contains("1 task before 12 Nov lacks timing")));

        // Switch window to 7d -> updates window & dispatches LoadStatistics { window: Days7 }.
        rt.click("stats-window-7d");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.window, StatisticsWindow::Days7);
        assert!(rt.state.statistics.loading);
        let cmd = rx.try_recv().expect("expected LoadStatistics");
        assert!(matches!(
            cmd,
            AppCommand::LoadStatistics {
                window: StatisticsWindow::Days7
            }
        ));
    }

    #[test]
    fn details_disclosure_lazy_fetches_runs_and_switches_breakdown_tabs() {
        let (state, mut rx) = make_state();
        let mut rt = Runtime::new(state, stats_view, (1180.0, 1800.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        assert!(!rt.state.statistics.details_open);
        rt.click("stats-details-toggle");
        rt.frame(1.0 / 60.0);
        assert!(rt.state.statistics.details_open);
        let cmd = rx.try_recv().expect("expected LoadRunStatistics");
        assert!(matches!(
            cmd,
            AppCommand::LoadRunStatistics {
                window: StatisticsWindow::Days30
            }
        ));

        // While Details is open, switching window dispatches BOTH LoadStatistics and LoadRunStatistics.
        rt.click("stats-window-all");
        rt.frame(1.0 / 60.0);
        let first = rx.try_recv().expect("expected LoadStatistics");
        let second = rx.try_recv().expect("expected LoadRunStatistics");
        assert!(matches!(
            first,
            AppCommand::LoadStatistics {
                window: StatisticsWindow::All
            }
        ));
        assert!(matches!(
            second,
            AppCommand::LoadRunStatistics {
                window: StatisticsWindow::All
            }
        ));

        // Load run statistics data and test Breakdown tab switching (Loop -> Agent -> Model).
        rt.state.statistics.window = StatisticsWindow::Days30;
        rt.state.statistics.loading = false;
        rt.state.statistics.runs_loading = false;
        rt.state
            .statistics
            .runs_data_by_window
            .insert(StatisticsWindow::Days30, sample_run_statistics());
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t == "Runs closed"));
        assert!(texts.iter().any(|t| t == "90% succeeded"));
        assert!(texts.iter().any(|t| t == "35%"));
        assert!(texts.iter().any(|t| t == "provider-x"));

        rt.click("stats-breakdown-tab-model");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.statistics.breakdown_tab,
            StatisticsBreakdownTab::Model
        );
        let texts = collect_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Harness Alpha / model-alpha (high)"))
        );
    }

    #[test]
    fn weekly_bucket_renders_weekly_chart_and_agent_models_section_switches_window() {
        let (mut state, mut rx) = make_state();
        state
            .statistics
            .data_by_window
            .insert(StatisticsWindow::Days30, sample_statistics("week"));

        let mut rt = Runtime::new(state, stats_view, (1180.0, 1200.0), Env::new(true, 1.0));
        rt.frame(0.0);
        assert!(rt.find("stats-weekly-canvas").is_some());

        fn agent_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            col()
                .w(960.0)
                .h(600.0)
                .padding(16.0)
                .child(agent_models_section(state, "developer", &state.theme))
                .child(agent_models_section(state, "ghost-agent", &state.theme))
        }

        let (state2, mut rx2) = make_state();
        let mut rt2 = Runtime::new(state2, agent_view, (960.0, 600.0), Env::new(true, 1.0));
        rt2.frame(0.0);
        rt2.settle_all();

        let texts = collect_texts(&rt2);
        assert!(texts.iter().any(|t| t == "model-alpha"));
        assert!(
            texts
                .iter()
                .any(|t| t == "No model outcomes recorded in this window.")
        );

        rt2.click("agent-stats-window-developer-7d");
        rt2.frame(1.0 / 60.0);
        assert_eq!(rt2.state.statistics.agent_window, StatisticsWindow::Days7);
        let cmd = rx2.try_recv().expect("expected LoadStatistics for agent");
        assert!(matches!(
            cmd,
            AppCommand::LoadStatistics {
                window: StatisticsWindow::Days7
            }
        ));
        assert!(rx.try_recv().is_err());
    }

    fn make_project_with_task(
        project_id: &str,
        repository: &str,
        number: u64,
        title: &str,
    ) -> usine_rune_core::api::types::ProjectView {
        use usine_rune_core::api::types::{
            BoardLaneView, BoardTaskView, BoardView, ProjectView, UsageSummary,
        };
        ProjectView {
            id: Some(project_id.to_owned()),
            name: Some(project_id.to_owned()),
            repository: repository.to_owned(),
            repositories: vec![repository.to_owned()],
            status: "ready".to_owned(),
            runs: None,
            board: BoardView {
                lanes: vec![BoardLaneView::ReadOnlyBoardLane {
                    id: "done".to_owned(),
                    name: "Done".to_owned(),
                    sources: Vec::new(),
                    origin: "state".to_owned(),
                    items: vec![BoardTaskView {
                        item_key: format!("{repository}#{number}"),
                        kind: "issue".to_owned(),
                        number,
                        title: title.to_owned(),
                        url: format!("https://github.com/{repository}/issues/{number}"),
                        state: "issue-closed".to_owned(),
                        repository: repository.to_owned(),
                        labels: Vec::new(),
                        items: Vec::new(),
                        pull_request: None,
                        run_count: 1,
                        attempt_count: 1,
                        run_context: Vec::new(),
                        loop_states: Vec::new(),
                        run: None,
                        needs_you: false,
                        conflicting: false,
                        loops: Vec::new(),
                        usage: UsageSummary::default(),
                        can: None,
                    }],
                    total_items: Some(1),
                }],
                carded_item_keys: None,
                failures: Vec::new(),
            },
            labels: None,
            preflight_findings: Vec::new(),
            can: None,
        }
    }

    #[test]
    fn scatter_hover_updates_live_tooltip_with_zero_rebuilds_and_click_opens_task() {
        use crate::state::Route;
        use crate::ui::statistics::charts::scatter_point_px;

        let (mut state, _rx) = make_state();
        let project = make_project_with_task(
            "core",
            "acme/core",
            42,
            "Plugin contract package and source port",
        );
        state.projects.insert("core".to_owned(), project.clone());
        state.projects_full.insert("core".to_owned(), project);

        let mut rt = Runtime::new(state, stats_view, (1180.0, 1400.0), Env::new(true, 1.0));
        rt.set_paint_keep_strict(true);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        // Old 6-chip strip is removed; legend hint is shown.
        assert!(rt.find("stats-recent-tasks-strip").is_none());
        let texts = collect_texts(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t == "Hover dots to inspect · click to open task"),
            "scatter legend must show hover/click hint"
        );

        let (plot_rect, _) = rt
            .presented("stats-scatter-plot-wrap")
            .expect("scatter plot wrapper presented");
        let stats_view_data = rt
            .state
            .statistics
            .data_for(StatisticsWindow::Days30)
            .expect("stats loaded")
            .clone();
        let scatter = rt.state.scatter_plot_data(&stats_view_data);
        assert_eq!(scatter.points.len(), 2);
        let [cx0, cy0] = scatter_point_px(
            scatter.points[0].x_frac,
            scatter.points[0].y_frac,
            plot_rect[2],
            plot_rect[3],
        );
        let [cx1, cy1] = scatter_point_px(
            scatter.points[1].x_frac,
            scatter.points[1].y_frac,
            plot_rect[2],
            plot_rect[3],
        );
        let dot0 = (plot_rect[0] + cx0, plot_rect[1] + cy0);
        let dot1 = (plot_rect[0] + cx1, plot_rect[1] + cy1);
        // Empty spot inside the plot far from both dots (dots are at Dec 8 & Dec 9 near right edge).
        let empty_in_plot = (plot_rect[0] + 24.0, plot_rect[1] + 24.0);

        // 1. Verify strictly 0 view rebuilds across dot hover, dot switch, empty hover, and leave.
        rt.check_live_only(false);
        let baseline_rebuilds = rt.stats.rebuilds;

        rt.pointer_move(dot0.0, dot0.1);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.scatter_hover.hovered.get(), Some(0));
        assert_eq!(rt.state.statistics.scatter_hover.tip_opacity.get(), 1.0);
        assert_eq!(
            rt.state.statistics.scatter_hover.tip_line1.get().as_ref(),
            "#42 · 30 min"
        );
        assert_eq!(
            rt.state.statistics.scatter_hover.tip_line2.get().as_ref(),
            "Plugin contract package and source port"
        );
        assert_eq!(
            rt.state.statistics.scatter_hover.tip_line3.get().as_ref(),
            "Merged 8 Dec · Click to open"
        );
        assert_eq!(
            rt.stats.rebuilds, baseline_rebuilds,
            "hovering scatter dot must trigger 0 view rebuilds"
        );

        // Switch to dot #43 (no cached title -> falls back to repository name).
        rt.pointer_move(dot1.0, dot1.1);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.scatter_hover.hovered.get(), Some(1));
        assert_eq!(
            rt.state.statistics.scatter_hover.tip_line1.get().as_ref(),
            "#43 · 1 h"
        );
        assert_eq!(
            rt.state.statistics.scatter_hover.tip_line2.get().as_ref(),
            "acme/core"
        );
        assert_eq!(rt.stats.rebuilds, baseline_rebuilds);

        // Move to empty space inside plot -> clears hover & hides tooltip with 0 rebuilds.
        rt.pointer_move(empty_in_plot.0, empty_in_plot.1);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.scatter_hover.hovered.get(), None);
        assert_eq!(rt.state.statistics.scatter_hover.tip_opacity.get(), 0.0);
        assert_eq!(rt.stats.rebuilds, baseline_rebuilds);

        // Hover dot #42 again, then leave the scatter plot completely -> resets cleanly.
        rt.pointer_move(dot0.0, dot0.1);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.scatter_hover.hovered.get(), Some(0));
        rt.pointer_move(2.0, 2.0);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.scatter_hover.hovered.get(), None);
        assert_eq!(rt.state.statistics.scatter_hover.tip_opacity.get(), 0.0);
        assert_eq!(
            rt.stats.rebuilds, baseline_rebuilds,
            "leaving scatter plot must trigger 0 view rebuilds"
        );

        // 2. Verify 0 live_only_warnings() across the >250ms debug self-check window.
        rt.check_live_only(true);
        rt.pointer_move(dot0.0, dot0.1);
        rt.frame(0.35);
        rt.pointer_move(2.0, 2.0);
        rt.frame(0.35);
        assert!(
            rt.live_only_warnings().is_empty(),
            "scatter hover must emit 0 live_only warnings, got: {:?}",
            rt.live_only_warnings()
        );

        // 3. Clicking empty scatter space must NOT navigate (and stays live_only).
        rt.pointer_move(empty_in_plot.0, empty_in_plot.1);
        rt.pointer_down(empty_in_plot.0, empty_in_plot.1);
        rt.pointer_up(empty_in_plot.0, empty_in_plot.1);
        rt.frame(0.35);
        assert_eq!(rt.state.route, Route::Overview);
        assert!(
            rt.live_only_warnings().is_empty(),
            "empty scatter click must emit 0 live_only warnings, got: {:?}",
            rt.live_only_warnings()
        );

        // 4. Clicking dot #42 navigates to Route::TaskDetail.
        rt.pointer_move(dot0.0, dot0.1);
        rt.pointer_down(dot0.0, dot0.1);
        rt.pointer_up(dot0.0, dot0.1);
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "scatter hover/click must maintain 0 PaintKeep mismatches"
        );
        assert_eq!(
            rt.state.route,
            Route::TaskDetail {
                project: "core".to_owned(),
                repository: "acme/core".to_owned(),
                number: 42,
            }
        );
    }

    #[test]
    fn weekly_sparklines_share_bar_throughput_and_attention_hover_with_zero_rebuilds() {
        let (mut state, _rx) = make_state();
        state
            .statistics
            .data_by_window
            .insert(StatisticsWindow::Days30, sample_statistics("week"));
        state.statistics.details_open = true;

        let mut run_stats = sample_run_statistics();
        run_stats.throughput = vec![
            ThroughputPeriodView {
                start: "2026-12-08".to_owned(),
                succeeded: 14,
                failed: 2,
                canceled: 1,
            },
            ThroughputPeriodView {
                start: "2026-12-09".to_owned(),
                succeeded: 9,
                failed: 1,
                canceled: 0,
            },
        ];
        run_stats.needs_attention.periods = vec![
            NeedsAttentionPeriodView {
                start: "2026-12-08".to_owned(),
                approvals: 3,
                failures: 1,
            },
            NeedsAttentionPeriodView {
                start: "2026-12-09".to_owned(),
                approvals: 0,
                failures: 1,
            },
        ];
        state
            .statistics
            .runs_data_by_window
            .insert(StatisticsWindow::Days30, run_stats);

        let mut rt = Runtime::new(state, stats_view, (1180.0, 2600.0), Env::new(true, 1.0));
        rt.set_paint_keep_strict(true);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        // Verify AttemptsChart and ModelComparison rich `.help(...)` tooltips are attached.
        let helps: Vec<String> = rt.elements().into_iter().filter_map(|e| e.help).collect();
        assert!(
            helps
                .iter()
                .any(|h| h.contains("1 attempt: 9 runs (90% of runs)")),
            "AttemptsChart row should carry percentage share tooltip, got: {helps:?}"
        );
        assert!(
            helps.iter().any(|h| {
                h == "model-alpha (Harness Alpha): 50% passed first review (1 of 2)"
            }),
            "ModelComparison row should carry rich pass-rate tooltip, got: {helps:?}"
        );

        rt.check_live_only(false);
        let baseline_rebuilds = rt.stats.rebuilds;

        // 1. WeeklyTasks chart hover (slot 0 & slot 1) + leave.
        let (weekly_rect, _) = rt
            .presented("stats-weekly-plot-wrap")
            .expect("weekly plot presented");
        rt.pointer_move(weekly_rect[0] + weekly_rect[2] * 0.25, weekly_rect[1] + 60.0);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.weekly_hover.hovered.get(), Some(0));
        assert_eq!(rt.state.statistics.weekly_hover.tip_opacity.get(), 1.0);
        assert_eq!(
            rt.state.statistics.weekly_hover.tip_line1.get().as_ref(),
            "Week of 8 Dec"
        );
        assert_eq!(
            rt.state.statistics.weekly_hover.tip_line2.get().as_ref(),
            "1 task · median 30 min"
        );
        assert_eq!(
            rt.state.statistics.weekly_hover.tip_line3.get().as_ref(),
            "Completed in UTC week"
        );
        rt.pointer_move(2.0, 2.0);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.weekly_hover.hovered.get(), None);
        assert_eq!(rt.state.statistics.weekly_hover.tip_opacity.get(), 0.0);

        // 2. First time right & Operator actions sparklines hover + leave.
        let (ftr_rect, _) = rt
            .presented("stats-spark-ftr")
            .expect("ftr sparkline presented");
        rt.pointer_move(ftr_rect[0] + 10.0, ftr_rect[1] + ftr_rect[3] * 0.5);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.ftr_spark_hover.hovered.get(), Some(0));
        assert_eq!(rt.state.statistics.ftr_spark_hover.tip_opacity.get(), 1.0);
        assert_eq!(
            rt.state.statistics.ftr_spark_hover.tip_line1.get().as_ref(),
            "8 Dec · 100% first-time right (1 of 1)"
        );

        let (act_rect, _) = rt
            .presented("stats-spark-actions")
            .expect("actions sparkline presented");
        rt.pointer_move(act_rect[0] + act_rect[2] - 10.0, act_rect[1] + act_rect[3] * 0.5);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.ftr_spark_hover.hovered.get(), None);
        assert_eq!(
            rt.state.statistics.actions_spark_hover.hovered.get(),
            Some(1)
        );
        assert_eq!(
            rt.state.statistics.actions_spark_hover.tip_opacity.get(),
            1.0
        );
        assert_eq!(
            rt.state
                .statistics
                .actions_spark_hover
                .tip_line1
                .get()
                .as_ref(),
            "9 Dec · 2 actions/task (2 actions)"
        );
        rt.pointer_move(2.0, 2.0);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.actions_spark_hover.hovered.get(), None);
        assert_eq!(
            rt.state.statistics.actions_spark_hover.tip_opacity.get(),
            0.0
        );

        // 3. ShareBar cross-highlighting (hover bar segment 0 -> legend item 1 -> leave).
        let (seg0_x, seg0_y) = rt
            .find("stats-time-share-seg-0")
            .expect("time share seg 0 mounted");
        rt.pointer_move(seg0_x, seg0_y);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.time_share_hover.hovered.get(), Some(0));
        assert_eq!(
            rt.state.statistics.time_share_hover.seg_opacities[0].get(),
            1.0
        );
        assert_eq!(
            rt.state.statistics.time_share_hover.seg_opacities[1].get(),
            0.28
        );
        assert_eq!(
            rt.state.statistics.time_share_hover.leg_opacities[0].get(),
            1.0
        );
        assert_eq!(
            rt.state.statistics.time_share_hover.leg_opacities[1].get(),
            0.45
        );
        assert_eq!(
            rt.state.statistics.time_share_hover.readout_opacity.get(),
            1.0
        );
        assert!(
            rt.state
                .statistics
                .time_share_hover
                .readout
                .get()
                .contains("core/implement: 60%")
        );

        let (leg1_x, leg1_y) = rt
            .find("stats-time-share-leg-1")
            .expect("time share legend 1 mounted");
        rt.pointer_move(leg1_x, leg1_y);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.time_share_hover.hovered.get(), Some(1));
        assert_eq!(
            rt.state.statistics.time_share_hover.seg_opacities[1].get(),
            1.0
        );
        assert_eq!(
            rt.state.statistics.time_share_hover.seg_opacities[0].get(),
            0.28
        );
        assert_eq!(
            rt.state.statistics.time_share_hover.leg_opacities[1].get(),
            1.0
        );
        assert_eq!(
            rt.state.statistics.time_share_hover.leg_opacities[0].get(),
            0.45
        );

        rt.pointer_move(2.0, 2.0);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.time_share_hover.hovered.get(), None);
        assert_eq!(
            rt.state.statistics.time_share_hover.seg_opacities[0].get(),
            1.0
        );
        assert_eq!(
            rt.state.statistics.time_share_hover.seg_opacities[1].get(),
            1.0
        );
        assert_eq!(
            rt.state.statistics.time_share_hover.leg_opacities[0].get(),
            1.0
        );
        assert_eq!(
            rt.state.statistics.time_share_hover.readout_opacity.get(),
            0.0
        );

        // 4. ThroughputChart hover (slot 0) + leave.
        let (tp_rect, _) = rt
            .presented("stats-throughput-plot-wrap")
            .expect("throughput plot presented");
        rt.pointer_move(tp_rect[0] + tp_rect[2] * 0.25, tp_rect[1] + 40.0);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.throughput_hover.hovered.get(), Some(0));
        assert_eq!(rt.state.statistics.throughput_hover.tip_opacity.get(), 1.0);
        assert_eq!(
            rt.state.statistics.throughput_hover.tip_line1.get().as_ref(),
            "8 Dec"
        );
        assert_eq!(
            rt.state.statistics.throughput_hover.tip_line2.get().as_ref(),
            "14 succeeded · 2 failed · 1 canceled"
        );
        assert_eq!(
            rt.state.statistics.throughput_hover.tip_line3.get().as_ref(),
            "17 runs · 82% succeeded"
        );
        rt.pointer_move(2.0, 2.0);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.throughput_hover.hovered.get(), None);
        assert_eq!(rt.state.statistics.throughput_hover.tip_opacity.get(), 0.0);

        // 5. NeedsAttentionChart hover (slot 0) + leave.
        let (att_rect, _) = rt
            .presented("stats-attention-plot-wrap")
            .expect("attention plot presented");
        rt.pointer_move(att_rect[0] + att_rect[2] * 0.25, att_rect[1] + 40.0);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.attention_hover.hovered.get(), Some(0));
        assert_eq!(rt.state.statistics.attention_hover.tip_opacity.get(), 1.0);
        assert_eq!(
            rt.state.statistics.attention_hover.tip_line1.get().as_ref(),
            "8 Dec"
        );
        assert_eq!(
            rt.state.statistics.attention_hover.tip_line2.get().as_ref(),
            "3 approvals · 1 failure"
        );
        assert_eq!(
            rt.state.statistics.attention_hover.tip_line3.get().as_ref(),
            "4 total entries"
        );
        rt.pointer_move(2.0, 2.0);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.attention_hover.hovered.get(), None);
        assert_eq!(rt.state.statistics.attention_hover.tip_opacity.get(), 0.0);

        // Strictly 0 view rebuilds across ALL 5 interactive widgets!
        assert_eq!(
            rt.stats.rebuilds, baseline_rebuilds,
            "hovering weekly, sparklines, share bar, throughput, and attention charts must trigger 0 view rebuilds"
        );

        // Re-enable live_only debug checker across >250ms steps and assert 0 warnings!
        rt.check_live_only(true);
        for &(x, y) in &[
            (weekly_rect[0] + weekly_rect[2] * 0.25, weekly_rect[1] + 60.0),
            (ftr_rect[0] + 10.0, ftr_rect[1] + ftr_rect[3] * 0.5),
            (seg0_x, seg0_y),
            (tp_rect[0] + tp_rect[2] * 0.25, tp_rect[1] + 40.0),
            (att_rect[0] + att_rect[2] * 0.25, att_rect[1] + 40.0),
            (2.0, 2.0),
        ] {
            rt.pointer_move(x, y);
            rt.frame(0.35);
        }
        assert!(
            rt.live_only_warnings().is_empty(),
            "interactive chart hovers must emit 0 live_only warnings, got: {:?}",
            rt.live_only_warnings()
        );
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "interactive chart hovers must maintain 0 PaintKeep mismatches"
        );

        // Switching window while hovered clears all active chart hover states cleanly.
        rt.pointer_move(weekly_rect[0] + weekly_rect[2] * 0.25, weekly_rect[1] + 60.0);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.weekly_hover.hovered.get(), Some(0));
        rt.click("stats-window-7d");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.statistics.weekly_hover.hovered.get(), None);
        assert_eq!(rt.state.statistics.weekly_hover.tip_opacity.get(), 0.0);
    }
}
