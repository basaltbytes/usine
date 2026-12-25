//! Interactive weekly tasks bar + median duration line chart (`bucket == "week"`).

use std::rc::Rc;
use std::sync::Arc;

use rune::{Cursor, El, Shape, canvas_with, canvas_with_live, col, el, memo, row, text};
use usine_rune_core::api::types::StatisticsView;

use super::{
    AXIS_GAP, ChartHoverState, DurationAxis, MINUTE_MS, Plot, bar_slot_index, clamp_tooltip_pos,
    count_ticks, day_axis, floating_chart_tooltip, push_bar_outline, push_dot, sampled_days,
};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::statistics::{count_label, span_label, theme_fingerprint, utc_day_label};

const WEEKLY_PAD_X: f32 = 8.0;
const LEFT_AXIS_W: f32 = 36.0;
const RIGHT_AXIS_W: f32 = 44.0;
const WEEKLY_PLOT: Plot = Plot {
    height: 176.0,
    top: 10.0,
    bottom: 6.0,
};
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
        let line_color = theme.median_color();
        let halo_color = theme.colors.panel;
        let band_color = theme.colors.surface.alpha(0.45);
        let active_dot = line_color;

        let base_canvas = canvas_with(move |[w, h], _| {
            let mut shape =
                Shape::with_capacity(4 + base_slots.len() * 4 + 1).view_box(w.max(1.0), h.max(1.0));
            let plot_w = (w - 2.0 * WEEKLY_PAD_X).max(1.0);
            let plot_h = (h - WEEKLY_PLOT.top - WEEKLY_PLOT.bottom).max(1.0);

            for (tick, _) in count_ticks(max_tasks) {
                let y = WEEKLY_PLOT.top + (1.0 - tick) * plot_h;
                shape = shape.rect([0.0, y - 0.5, w, 1.0], grid_color);
            }

            let n = base_slots.len().max(1);
            let slot_w = plot_w / n as f32;
            let bar_w = (slot_w * 0.58).clamp(4.0, 26.0);
            let baseline = WEEKLY_PLOT.top + plot_h;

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
                    let my = WEEKLY_PLOT.top + (1.0 - mf) * plot_h;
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
            let plot_h = (h - WEEKLY_PLOT.top - WEEKLY_PLOT.bottom).max(1.0);
            let slot_w = plot_w / n as f32;
            let slot_x = WEEKLY_PAD_X + idx as f32 * slot_w;
            let cx = slot_x + slot_w * 0.5;
            let bar_w = (slot_w * 0.58).clamp(4.0, 26.0);
            let baseline = WEEKLY_PLOT.top + plot_h;

            shape = shape.rounded_rect([slot_x, WEEKLY_PLOT.top, slot_w, plot_h], 3.0, band_color);
            if slot.bar_frac > 0.0 {
                let bh = (slot.bar_frac * plot_h).max(3.0);
                let top = baseline - bh;
                let bar_rect = [cx - bar_w * 0.5, top, bar_w, bh];
                shape =
                    shape.rounded_rect_corners(bar_rect, [3.0, 3.0, 0.0, 0.0], bar_cap.alpha(0.24));
                shape = push_bar_outline(shape, bar_rect, 1.5, bar_cap);
            }
            if let Some(mf) = slot.median_frac {
                let my = WEEKLY_PLOT.top + (1.0 - mf) * plot_h;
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
            .h(WEEKLY_PLOT.height)
            .cursor(Cursor::Pointer)
            .on_pointer_move_local(move |_: &mut AppState, p, tx| {
                let hit = bar_slot_index(p.x, p.w, WEEKLY_PAD_X, move_slots.len());
                if let Some(idx) = hit
                    && let Some(slot) = move_slots.get(idx)
                {
                    let n = move_slots.len().max(1);
                    let plot_w = (p.w - 2.0 * WEEKLY_PAD_X).max(1.0);
                    let plot_h = (p.h - WEEKLY_PLOT.top - WEEKLY_PLOT.bottom).max(1.0);
                    let slot_w = plot_w / n as f32;
                    let cx = WEEKLY_PAD_X + (idx as f32 + 0.5) * slot_w;
                    let anchor_y = slot
                        .median_frac
                        .map(|mf| WEEKLY_PLOT.top + (1.0 - mf) * plot_h)
                        .unwrap_or(WEEKLY_PLOT.top + plot_h * 0.35);
                    let pos = clamp_tooltip_pos(cx, anchor_y, p.w, p.h, WEEKLY_TIP_W, WEEKLY_TIP_H);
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

        let y_left = WEEKLY_PLOT.axis(LEFT_AXIS_W, count_ticks(max_tasks), theme.detail_ink, theme);
        let median_ink = theme.ink(theme.median_color());
        let ends = [axis.ticks.last(), axis.ticks.first()]
            .into_iter()
            .flatten();
        let mut ends: Vec<_> = ends.map(|&(ms, label)| (axis.y_frac(ms), label)).collect();
        ends.dedup();
        let y_right = WEEKLY_PLOT.axis(RIGHT_AXIS_W, ends, median_ink, theme);

        let days: Vec<_> = periods.iter().map(|p| p.start.as_str()).collect();
        let beside = [LEFT_AXIS_W, RIGHT_AXIS_W].map(|axis| axis + AXIS_GAP + WEEKLY_PAD_X);
        let x_axis = day_axis(&sampled_days(&days, 6), days.len(), beside, theme);

        let legend = row()
            .w_full()
            .justify_end()
            .gap(12.0)
            .center_y()
            .child(
                row()
                    .gap(4.0)
                    .center_y()
                    .child(
                        el().size(8.0, 8.0)
                            .radius(crate::theme::RADIUS_XXS)
                            .fill(theme.colors.run_active)
                            .a11y_hidden(),
                    )
                    .child(
                        text("Tasks / week")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.text_muted),
                    ),
            )
            .child(
                row()
                    .gap(4.0)
                    .center_y()
                    .child(
                        el().size(8.0, 8.0)
                            .radius(theme.kit.radius.xs)
                            .fill(theme.median_color())
                            .a11y_hidden(),
                    )
                    .child(
                        text("Median time")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.text_muted),
                    ),
            );

        col()
            .w_full()
            .gap(AXIS_GAP)
            .child(legend)
            .child(
                row()
                    .w_full()
                    .gap(AXIS_GAP)
                    .child(y_left)
                    .child(plot_wrap)
                    .child(y_right),
            )
            .child(x_axis)
    })
}
