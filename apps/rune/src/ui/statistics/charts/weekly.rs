//! Interactive weekly tasks bar + median duration line chart (`bucket == "week"`).

use std::rc::Rc;
use std::sync::Arc;

use rune::{Cursor, El, Shape, canvas_with, canvas_with_live, col, el, memo, row, text};
use usine_rune_core::api::types::StatisticsView;

use super::{
    ChartHoverState, DurationAxis, MINUTE_MS, bar_slot_index, clamp_tooltip_pos,
    floating_chart_tooltip, push_bar_outline, push_dot, sampled_x_indices,
};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::statistics::{count_label, span_label, theme_fingerprint, utc_day_label};

const WEEKLY_PLOT_H: f32 = 176.0;
const WEEKLY_PAD_X: f32 = 8.0;
const WEEKLY_PAD_TOP: f32 = 10.0;
const WEEKLY_PAD_BOTTOM: f32 = 6.0;
const WEEKLY_TIP_W: f32 = 212.0;
const WEEKLY_TIP_H: f32 = 72.0;

#[derive(Clone, Debug)]
struct WeeklySlot {
    start_label: String,
    tasks: u64,
    bar_frac: f32,
    median_frac: Option<f32>,
    median_label: Option<String>,
}

pub(super) fn weekly_tasks_chart(
    data_revision: u64,
    statistics: &StatisticsView,
    hover: &ChartHoverState,
    theme: &UsineTheme,
) -> El {
    let periods = &statistics.periods;
    let version = (
        data_revision,
        statistics.window,
        statistics.bucket.as_str(),
        periods.len(),
        periods
            .first()
            .map(|p| (p.start.as_str(), p.tasks, p.median_millis)),
        periods
            .last()
            .map(|p| (p.start.as_str(), p.tasks, p.median_millis)),
        hover.identity(),
        theme_fingerprint(theme),
    );
    memo("stats-tasks-weekly", version, || {
        let max_tasks = periods.iter().map(|p| p.tasks).max().unwrap_or(1).max(1);
        let durations: Vec<f64> = periods
            .iter()
            .filter_map(|p| p.median_millis.map(|m| (m as f64).max(MINUTE_MS)))
            .collect();
        let axis = DurationAxis::from_durations(&durations);

        let slots: Arc<[WeeklySlot]> = Arc::from(
            periods
                .iter()
                .map(|p| WeeklySlot {
                    start_label: utc_day_label(&p.start),
                    tasks: p.tasks,
                    bar_frac: (p.tasks as f32 / max_tasks as f32).clamp(0.0, 1.0),
                    median_frac: p
                        .median_millis
                        .map(|m| axis.y_frac((m as f64).max(MINUTE_MS))),
                    median_label: p.median_millis.map(span_label),
                })
                .collect::<Vec<_>>(),
        );
        let base_slots = Arc::clone(&slots);
        let overlay_slots = Arc::clone(&slots);
        let move_slots = Arc::clone(&slots);

        let grid_color = theme.colors.border_subtle;
        let bar_fill = theme.colors.run_active.alpha(0.45);
        let bar_cap = theme.colors.run_active;
        let line_color = theme.colors.mauve;
        let halo_color = theme.colors.mantle;
        let band_color = theme.colors.surface0.alpha(0.45);
        let active_dot = theme.colors.sapphire;

        let base_canvas = canvas_with(move |[w, h], _| {
            let mut shape = Shape::with_capacity(4 + base_slots.len() * 4 + 1)
                .view_box(w.max(1.0), h.max(1.0));
            let plot_w = (w - 2.0 * WEEKLY_PAD_X).max(1.0);
            let plot_h = (h - WEEKLY_PAD_TOP - WEEKLY_PAD_BOTTOM).max(1.0);

            for step in 0..=3 {
                let y = WEEKLY_PAD_TOP + (step as f32 / 3.0) * plot_h;
                shape = shape.rect([0.0, y - 0.5, w, 1.0], grid_color);
            }

            let n = base_slots.len().max(1);
            let slot_w = plot_w / n as f32;
            let bar_w = (slot_w * 0.58).clamp(4.0, 26.0);
            let baseline = WEEKLY_PAD_TOP + plot_h;

            let mut line_pts: Vec<[f32; 2]> = Vec::with_capacity(base_slots.len());
            for (i, slot) in base_slots.iter().enumerate() {
                let cx = WEEKLY_PAD_X + (i as f32 + 0.5) * slot_w;
                if slot.bar_frac > 0.0 {
                    let bh = (slot.bar_frac * plot_h).max(3.0);
                    let top = baseline - bh;
                    shape = shape.rounded_rect_corners(
                        [cx - bar_w * 0.5, top, bar_w, bh],
                        [3.0, 3.0, 0.0, 0.0],
                        bar_fill,
                    );
                    shape = shape.rounded_rect_corners(
                        [cx - bar_w * 0.5, top, bar_w, 2.0_f32.min(bh)],
                        [2.0, 2.0, 0.0, 0.0],
                        bar_cap,
                    );
                }
                if let Some(mf) = slot.median_frac {
                    let my = WEEKLY_PAD_TOP + (1.0 - mf) * plot_h;
                    line_pts.push([cx, my]);
                }
            }

            if line_pts.len() >= 2 {
                shape = shape.stroke(line_pts.clone(), 2.0, line_color);
            }
            for &pt in &line_pts {
                shape = push_dot(shape, pt, 8.5, halo_color);
                shape = push_dot(shape, pt, 5.5, line_color);
            }
            shape
        })
        .key("stats-weekly-canvas")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .inert()
        .cache();

        let hovered_read = Rc::clone(&hover.hovered);
        let overlay = canvas_with_live(&hover.rev, move |[w, h], _, mut shape| {
            shape = shape.view_box(w.max(1.0), h.max(1.0));
            let Some(idx) = hovered_read.get() else {
                return shape;
            };
            let Some(slot) = overlay_slots.get(idx) else {
                return shape;
            };
            let n = overlay_slots.len().max(1);
            let plot_w = (w - 2.0 * WEEKLY_PAD_X).max(1.0);
            let plot_h = (h - WEEKLY_PAD_TOP - WEEKLY_PAD_BOTTOM).max(1.0);
            let slot_w = plot_w / n as f32;
            let slot_x = WEEKLY_PAD_X + idx as f32 * slot_w;
            let cx = slot_x + slot_w * 0.5;
            let bar_w = (slot_w * 0.58).clamp(4.0, 26.0);
            let baseline = WEEKLY_PAD_TOP + plot_h;

            shape = shape.rounded_rect([slot_x, WEEKLY_PAD_TOP, slot_w, plot_h], 3.0, band_color);
            if slot.bar_frac > 0.0 {
                let bh = (slot.bar_frac * plot_h).max(3.0);
                let top = baseline - bh;
                let bar_rect = [cx - bar_w * 0.5, top, bar_w, bh];
                shape = shape.rounded_rect_corners(
                    bar_rect,
                    [3.0, 3.0, 0.0, 0.0],
                    bar_cap.alpha(0.24),
                );
                shape = push_bar_outline(shape, bar_rect, 1.5, bar_cap);
            }
            if let Some(mf) = slot.median_frac {
                let my = WEEKLY_PAD_TOP + (1.0 - mf) * plot_h;
                shape = push_dot(shape, [cx, my], 16.0, active_dot.alpha(0.28));
                shape = push_dot(shape, [cx, my], 11.0, halo_color);
                shape = push_dot(shape, [cx, my], 7.5, active_dot);
            }
            shape
        })
        .key("stats-weekly-overlay")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .inert()
        .a11y_hidden();

        let tooltip = floating_chart_tooltip("stats-weekly-tooltip", WEEKLY_TIP_W, hover, theme);

        let hover_move = hover.clone();
        let hover_leave = hover.clone();

        let plot_wrap = el()
            .key("stats-weekly-plot-wrap")
            .grow(1.0)
            .min_w(0.0)
            .h(WEEKLY_PLOT_H)
            .cursor(Cursor::Pointer)
            .on_pointer_move_local(move |_: &mut AppState, p, tx| {
                let hit = bar_slot_index(p.x, p.w, WEEKLY_PAD_X, move_slots.len());
                if let Some(idx) = hit
                    && let Some(slot) = move_slots.get(idx)
                {
                    let n = move_slots.len().max(1);
                    let plot_w = (p.w - 2.0 * WEEKLY_PAD_X).max(1.0);
                    let plot_h = (p.h - WEEKLY_PAD_TOP - WEEKLY_PAD_BOTTOM).max(1.0);
                    let slot_w = plot_w / n as f32;
                    let cx = WEEKLY_PAD_X + (idx as f32 + 0.5) * slot_w;
                    let anchor_y = slot
                        .median_frac
                        .map(|mf| WEEKLY_PAD_TOP + (1.0 - mf) * plot_h)
                        .unwrap_or(WEEKLY_PAD_TOP + plot_h * 0.35);
                    let pos =
                        clamp_tooltip_pos(cx, anchor_y, p.w, p.h, WEEKLY_TIP_W, WEEKLY_TIP_H);
                    let prev = hover_move.hovered.replace(Some(idx));
                    hover_move.tip_pos.set(pos);
                    hover_move.tip_opacity.set(1.0);
                    if prev != Some(idx) {
                        let line1 = format!("Week of {}", slot.start_label);
                        let line2 = match &slot.median_label {
                            Some(med) => {
                                format!(
                                    "{} · median {med}",
                                    count_label(slot.tasks, "task", "tasks")
                                )
                            }
                            None => count_label(slot.tasks, "task", "tasks"),
                        };
                        hover_move.tip_line1.set(line1);
                        hover_move.tip_line2.set(line2);
                        hover_move.tip_line3.set("Completed in UTC week");
                        hover_move.rev.bump();
                    }
                } else {
                    hover_move.clear();
                }
                tx.live_only();
            })
            .on_hover_change(move |_: &mut AppState, inside, tx| {
                if !inside {
                    hover_leave.clear();
                }
                tx.live_only();
            })
            .child(base_canvas)
            .child(overlay)
            .child(tooltip);

        let y_left = col()
            .w(36.0)
            .h(WEEKLY_PLOT_H)
            .shrink_by(0.0)
            .justify_between()
            .py(4.0)
            .child(
                row().w_full().justify_end().child(
                    text(max_tasks.to_string())
                        .font(theme.tabular_xs())
                        .color(theme.colors.overlay0),
                ),
            )
            .child(
                row().w_full().justify_end().child(
                    text((max_tasks / 2).to_string())
                        .font(theme.tabular_xs())
                        .color(theme.colors.overlay0),
                ),
            )
            .child(
                row().w_full().justify_end().child(
                    text("0")
                        .font(theme.tabular_xs())
                        .color(theme.colors.overlay0),
                ),
            );

        let top_dur = axis.ticks.last().map_or("1 h", |(_, lbl)| *lbl);
        let bot_dur = axis.ticks.first().map_or("1 min", |(_, lbl)| *lbl);
        let y_right = col()
            .w(44.0)
            .h(WEEKLY_PLOT_H)
            .shrink_by(0.0)
            .justify_between()
            .py(4.0)
            .child(
                text(top_dur)
                    .font(theme.tabular_xs())
                    .color(theme.colors.mauve.alpha(0.85)),
            )
            .child(
                text(bot_dur)
                    .font(theme.tabular_xs())
                    .color(theme.colors.mauve.alpha(0.85)),
            );

        let x_indices = sampled_x_indices(periods.len(), 6);
        let mut x_axis = row()
            .w_full()
            .pl(44.0)
            .pr(52.0)
            .justify_between()
            .center_y();
        for idx in x_indices {
            if let Some(period) = periods.get(idx) {
                x_axis = x_axis.child(
                    text(utc_day_label(&period.start))
                        .font(theme.tabular_xs())
                        .color(theme.colors.overlay0)
                        .single_line(),
                );
            }
        }

        let legend = row()
            .w_full()
            .justify_end()
            .gap(14.0)
            .center_y()
            .child(
                row()
                    .gap(5.0)
                    .center_y()
                    .child(
                        el().size(8.0, 8.0)
                            .radius(2.0)
                            .fill(theme.colors.run_active)
                            .a11y_hidden(),
                    )
                    .child(
                        text("Tasks / week")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext0),
                    ),
            )
            .child(
                row()
                    .gap(5.0)
                    .center_y()
                    .child(
                        el().size(8.0, 8.0)
                            .radius(4.0)
                            .fill(theme.colors.mauve)
                            .a11y_hidden(),
                    )
                    .child(
                        text("Median time")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext0),
                    ),
            );

        col()
            .w_full()
            .gap(8.0)
            .child(legend)
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .child(y_left)
                    .child(plot_wrap)
                    .child(y_right),
            )
            .child(x_axis)
    })
}
