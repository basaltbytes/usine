use super::{
    count_label, format_int, memory_kills_summary, per_task_label, percent_label, span_label,
    theme_fingerprint,
};
use crate::state::{format_cost, format_tokens};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::inset_header_corners;
use crate::ui::statistics::charts::{
    ChartHoverState, ShareBarHoverState, SparkReadoutKind, SparklineSpec, compute_spark_buckets,
    loop_share_parts, share_bar, sparkline_canvas, waiting_share_part,
};
use rune::{Align, El, TextStyle, col, el, icon, memo, row, text};
use usine_rune_core::api::types::{StatisticsView, TaskTimeView};

pub(super) fn kpi_tasks_done_card(
    data_revision: u64,
    data: &StatisticsView,
    theme: &UsineTheme,
) -> El {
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

pub(super) fn kpi_first_time_right_card(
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
                                    .font(TextStyle::new(22.0, 600.0).lh(26.0).features("'tnum' 1"))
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
                                    .font(TextStyle::new(16.0, 600.0).lh(20.0).features("'tnum' 1"))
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
                    .border(1.0, tone_border(theme.colors.warning))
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

pub(super) fn kpi_tokens_per_task_card(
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

pub(super) fn time_per_task_card(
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
                .border_layout()
                .border(1.0, theme.colors.border_subtle)
                .clip_soft(0.0)
                .child(
                    row()
                        .w_full()
                        .px(12.0)
                        .py(7.0)
                        .gap(10.0)
                        .corners(inset_header_corners(theme.kit.radius.sm))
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
