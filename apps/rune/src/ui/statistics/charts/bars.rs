//! Interactive details-panel bar charts: closed-run throughput and needs-attention entries.

use std::rc::Rc;
use std::sync::Arc;

use rune::{Color, Cursor, El, Shape, canvas_with, canvas_with_live, col, el, memo, row, text};
use usine_rune_core::api::types::{NeedsAttentionPeriodView, ThroughputPeriodView};

use super::{
    AXIS_GAP, ChartHoverState, Plot, bar_slot_index, clamp_tooltip_pos, count_ticks, day_axis,
    floating_chart_tooltip, period_heading, push_bar_outline, sampled_days,
};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::statistics::{count_label, format_int, percent_label, theme_fingerprint};

const BAR_PAD_X: f32 = 6.0;
const AXIS_W: f32 = 30.0;
const THROUGHPUT_PLOT: Plot = Plot {
    height: 144.0,
    top: 8.0,
    bottom: 4.0,
};
const ATTENTION_PLOT: Plot = Plot {
    height: 112.0,
    ..THROUGHPUT_PLOT
};
/// A chart without an axis, as high as the sparklines.
const PLAIN_PLOT: Plot = Plot {
    height: 34.0,
    top: 0.0,
    bottom: 0.0,
};
const PLAIN_W: f32 = 96.0;
const THROUGHPUT_TIP_W: f32 = 224.0;
const ATTENTION_TIP_W: f32 = 196.0;
const BAR_TIP_H: f32 = 70.0;

#[derive(Clone, Debug)]
struct ThroughputSlot {
    heading: String,
    succeeded: u64,
    failed: u64,
    canceled: u64,
}

/// Interactive GPU-painted stacked bar chart of closed runs (`succeeded`, `failed`, `canceled`)
/// per period with zero-rebuild vertical highlight band and floating tooltip.
pub(crate) fn throughput_chart(
    data_revision: u64,
    bucket: &str,
    periods: &[ThroughputPeriodView],
    hover: &ChartHoverState,
    theme: &UsineTheme,
) -> El {
    let version = (
        data_revision,
        bucket,
        periods.len(),
        periods
            .first()
            .map(|p| (p.start.as_str(), p.succeeded, p.failed, p.canceled)),
        periods
            .last()
            .map(|p| (p.start.as_str(), p.succeeded, p.failed, p.canceled)),
        hover.identity(),
        theme_fingerprint(theme),
    );
    memo("stats-throughput-chart", version, || {
        let max_total = periods
            .iter()
            .map(|p| p.succeeded + p.failed + p.canceled)
            .max()
            .unwrap_or(1)
            .max(1);

        let slots: Arc<[ThroughputSlot]> = Arc::from(
            periods
                .iter()
                .map(|p| ThroughputSlot {
                    heading: period_heading(bucket, &p.start),
                    succeeded: p.succeeded,
                    failed: p.failed,
                    canceled: p.canceled,
                })
                .collect::<Vec<_>>(),
        );
        let base_slots = Arc::clone(&slots);
        let overlay_slots = Arc::clone(&slots);
        let move_slots = Arc::clone(&slots);

        let grid_color = theme.colors.border_subtle;
        let ok_color = theme.colors.run_succeeded;
        let fail_color = theme.colors.run_failed;
        let cancel_color = theme.colors.run_canceled;
        let band_color = theme.colors.surface.alpha(0.45);
        let cap_highlight = theme.colors.border_strong.alpha(0.85);

        let base_canvas = canvas_with(move |[w, h], _| {
            let mut shape =
                Shape::with_capacity(3 + base_slots.len() * 3).view_box(w.max(1.0), h.max(1.0));
            let plot_w = (w - 2.0 * BAR_PAD_X).max(1.0);
            let plot_h = (h - THROUGHPUT_PLOT.top - THROUGHPUT_PLOT.bottom).max(1.0);

            for (tick, _) in count_ticks(max_total) {
                let y = THROUGHPUT_PLOT.top + (1.0 - tick) * plot_h;
                shape = shape.rect([0.0, y - 0.5, w, 1.0], grid_color);
            }

            let n = base_slots.len().max(1);
            let slot_w = plot_w / n as f32;
            let bar_w = (slot_w * 0.62).clamp(3.0, 22.0);
            let baseline = THROUGHPUT_PLOT.top + plot_h;

            for (i, slot) in base_slots.iter().enumerate() {
                let total = slot.succeeded + slot.failed + slot.canceled;
                if total == 0 {
                    continue;
                }
                let x = BAR_PAD_X + (i as f32 + 0.5) * slot_w - bar_w * 0.5;
                let mut cursor_y = baseline;

                let segments = [
                    (slot.succeeded, ok_color),
                    (slot.failed, fail_color),
                    (slot.canceled, cancel_color),
                ];
                let active_count = segments.iter().filter(|(c, _)| *c > 0).count();
                let mut drawn = 0usize;
                for (count, color) in segments {
                    if count == 0 {
                        continue;
                    }
                    drawn += 1;
                    let sh = ((count as f32 / max_total as f32) * plot_h).max(2.0);
                    let top = (cursor_y - sh).max(THROUGHPUT_PLOT.top);
                    let actual_h = (cursor_y - top).max(1.0);
                    let radii = if drawn == active_count {
                        [2.5, 2.5, 0.0, 0.0]
                    } else {
                        [0.0; 4]
                    };
                    shape = shape.rounded_rect_corners([x, top, bar_w, actual_h], radii, color);
                    cursor_y = (top - 1.5).max(THROUGHPUT_PLOT.top);
                }
            }
            shape
        })
        .key("stats-throughput-canvas")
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
            let plot_w = (w - 2.0 * BAR_PAD_X).max(1.0);
            let plot_h = (h - THROUGHPUT_PLOT.top - THROUGHPUT_PLOT.bottom).max(1.0);
            let slot_w = plot_w / n as f32;
            let slot_x = BAR_PAD_X + idx as f32 * slot_w;
            shape = shape.rounded_rect(
                [slot_x, THROUGHPUT_PLOT.top, slot_w, plot_h],
                3.0,
                band_color,
            );

            let total = slot.succeeded + slot.failed + slot.canceled;
            if total > 0 {
                let bar_w = (slot_w * 0.62).clamp(3.0, 22.0);
                let bx = slot_x + (slot_w - bar_w) * 0.5;
                let bh = ((total as f32 / max_total as f32) * plot_h).max(3.0);
                let top = (THROUGHPUT_PLOT.top + plot_h - bh).max(THROUGHPUT_PLOT.top);
                shape = push_bar_outline(
                    shape,
                    [
                        bx,
                        top,
                        bar_w,
                        (THROUGHPUT_PLOT.top + plot_h - top).max(1.0),
                    ],
                    1.2,
                    cap_highlight,
                );
            }
            shape
        })
        .key("stats-throughput-overlay")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .inert()
        .a11y_hidden();

        let tooltip =
            floating_chart_tooltip("stats-throughput-tooltip", THROUGHPUT_TIP_W, hover, theme);

        let hover_move = hover.clone();
        let hover_leave = hover.clone();

        let plot_wrap = el()
            .key("stats-throughput-plot-wrap")
            .grow(1.0)
            .min_w(0.0)
            .h(THROUGHPUT_PLOT.height)
            .cursor(Cursor::Pointer)
            .on_pointer_move_local(move |_: &mut AppState, p, tx| {
                let hit = bar_slot_index(p.x, p.w, BAR_PAD_X, move_slots.len());
                if let Some(idx) = hit
                    && let Some(slot) = move_slots.get(idx)
                {
                    let n = move_slots.len().max(1);
                    let plot_w = (p.w - 2.0 * BAR_PAD_X).max(1.0);
                    let slot_w = plot_w / n as f32;
                    let cx = BAR_PAD_X + (idx as f32 + 0.5) * slot_w;
                    let pos =
                        clamp_tooltip_pos(cx, p.h * 0.42, p.w, p.h, THROUGHPUT_TIP_W, BAR_TIP_H);
                    let prev = hover_move.hovered.replace(Some(idx));
                    hover_move.tip_pos.set(pos);
                    hover_move.tip_opacity.set(1.0);
                    if prev != Some(idx) {
                        let total = slot.succeeded + slot.failed + slot.canceled;
                        let line2 = format!(
                            "{} succeeded · {} failed · {} canceled",
                            format_int(slot.succeeded),
                            format_int(slot.failed),
                            format_int(slot.canceled),
                        );
                        let line3 = if total > 0 {
                            format!(
                                "{} · {} succeeded",
                                count_label(total, "run", "runs"),
                                percent_label(slot.succeeded, total),
                            )
                        } else {
                            "0 runs".to_owned()
                        };
                        hover_move.tip_line1.set(slot.heading.as_str());
                        hover_move.tip_line2.set(line2);
                        hover_move.tip_line3.set(line3);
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

        let y_axis = THROUGHPUT_PLOT.axis(AXIS_W, count_ticks(max_total), theme.detail_ink, theme);

        let days: Vec<_> = periods.iter().map(|p| p.start.as_str()).collect();
        let beside = [AXIS_W + AXIS_GAP + BAR_PAD_X, BAR_PAD_X];
        let x_axis = day_axis(&sampled_days(&days, 5), days.len(), beside, theme);

        let legend = row()
            .w_full()
            .gap(12.0)
            .center_y()
            .child(legend_swatch(
                "Succeeded",
                theme.colors.run_succeeded,
                theme,
            ))
            .child(legend_swatch("Failed", theme.colors.run_failed, theme))
            .child(legend_swatch("Canceled", theme.colors.run_canceled, theme));

        col()
            .w_full()
            .gap(8.0)
            .child(row().w_full().gap(AXIS_GAP).child(y_axis).child(plot_wrap))
            .child(x_axis)
            .child(legend)
    })
}

#[derive(Clone, Debug)]
struct AttentionSlot {
    heading: String,
    approvals: u64,
    failures: u64,
}

/// Interactive GPU-painted bar chart of needs-attention entries (`approvals + failures`) per
/// period with zero-rebuild vertical highlight band and floating tooltip.
pub(crate) fn needs_attention_chart(
    data_revision: u64,
    bucket: &str,
    periods: &[NeedsAttentionPeriodView],
    hover: &ChartHoverState,
    theme: &UsineTheme,
) -> El {
    let version = (
        data_revision,
        bucket,
        periods.len(),
        periods
            .first()
            .map(|p| (p.start.as_str(), p.approvals, p.failures)),
        periods
            .last()
            .map(|p| (p.start.as_str(), p.approvals, p.failures)),
        hover.identity(),
        theme_fingerprint(theme),
    );
    memo("stats-attention-chart", version, || {
        let slots: Arc<[AttentionSlot]> = Arc::from(
            periods
                .iter()
                .map(|p| AttentionSlot {
                    heading: period_heading(bucket, &p.start),
                    approvals: p.approvals,
                    failures: p.failures,
                })
                .collect::<Vec<_>>(),
        );
        let max_val = slots
            .iter()
            .map(|s| s.approvals + s.failures)
            .max()
            .unwrap_or(1)
            .max(1);

        let base_slots = Arc::clone(&slots);
        let overlay_slots = Arc::clone(&slots);
        let move_slots = Arc::clone(&slots);

        let grid_color = theme.colors.border_subtle;
        let bar_color = theme.colors.needs_you;
        let band_color = theme.colors.surface.alpha(0.45);
        let bar_outline = theme.colors.border_strong.alpha(0.85);

        let base_canvas = canvas_with(move |[w, h], _| {
            let mut shape =
                Shape::with_capacity(3 + base_slots.len()).view_box(w.max(1.0), h.max(1.0));
            let plot_h = (h - ATTENTION_PLOT.top - ATTENTION_PLOT.bottom).max(1.0);

            for (tick, _) in count_ticks(max_val) {
                let y = ATTENTION_PLOT.top + (1.0 - tick) * plot_h;
                shape = shape.rect([0.0, y - 0.5, w, 1.0], grid_color);
            }

            let count = base_slots.len();
            for (at, slot) in base_slots.iter().enumerate() {
                let share = (slot.approvals + slot.failures) as f32 / max_val as f32;
                if let Some(bar) = bar_rect([w, h], ATTENTION_PLOT, BAR_PAD_X, [at, count], share) {
                    shape = push_bar(shape, bar, bar_color);
                }
            }
            shape
        })
        .key("stats-attention-canvas")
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
            let plot_w = (w - 2.0 * BAR_PAD_X).max(1.0);
            let plot_h = (h - ATTENTION_PLOT.top - ATTENTION_PLOT.bottom).max(1.0);
            let slot_w = plot_w / n as f32;
            let slot_x = BAR_PAD_X + idx as f32 * slot_w;
            shape = shape.rounded_rect(
                [slot_x, ATTENTION_PLOT.top, slot_w, plot_h],
                3.0,
                band_color,
            );

            let share = (slot.approvals + slot.failures) as f32 / max_val as f32;
            if let Some(bar) = bar_rect([w, h], ATTENTION_PLOT, BAR_PAD_X, [idx, n], share) {
                shape = push_bar_outline(shape, bar, 1.2, bar_outline);
            }
            shape
        })
        .key("stats-attention-overlay")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .inert()
        .a11y_hidden();

        let tooltip =
            floating_chart_tooltip("stats-attention-tooltip", ATTENTION_TIP_W, hover, theme);

        let hover_move = hover.clone();
        let hover_leave = hover.clone();

        let plot_wrap = el()
            .key("stats-attention-plot-wrap")
            .grow(1.0)
            .min_w(0.0)
            .h(ATTENTION_PLOT.height)
            .cursor(Cursor::Pointer)
            .on_pointer_move_local(move |_: &mut AppState, p, tx| {
                let hit = bar_slot_index(p.x, p.w, BAR_PAD_X, move_slots.len());
                if let Some(idx) = hit
                    && let Some(slot) = move_slots.get(idx)
                {
                    let n = move_slots.len().max(1);
                    let plot_w = (p.w - 2.0 * BAR_PAD_X).max(1.0);
                    let slot_w = plot_w / n as f32;
                    let cx = BAR_PAD_X + (idx as f32 + 0.5) * slot_w;
                    let pos =
                        clamp_tooltip_pos(cx, p.h * 0.45, p.w, p.h, ATTENTION_TIP_W, BAR_TIP_H);
                    let prev = hover_move.hovered.replace(Some(idx));
                    hover_move.tip_pos.set(pos);
                    hover_move.tip_opacity.set(1.0);
                    if prev != Some(idx) {
                        let total = slot.approvals + slot.failures;
                        let line2 = format!(
                            "{} · {}",
                            count_label(slot.approvals, "approval", "approvals"),
                            count_label(slot.failures, "failure", "failures"),
                        );
                        let line3 = if total == 1 {
                            "1 total entry".to_owned()
                        } else {
                            format!("{} total entries", format_int(total))
                        };
                        hover_move.tip_line1.set(slot.heading.as_str());
                        hover_move.tip_line2.set(line2);
                        hover_move.tip_line3.set(line3);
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

        let mut ticks = count_ticks(max_val);
        ticks.retain(|(tick, _)| [0.0, 1.0].contains(tick));
        let y_axis = ATTENTION_PLOT.axis(AXIS_W, ticks, theme.detail_ink, theme);

        let days: Vec<_> = periods.iter().map(|p| p.start.as_str()).collect();
        let beside = [AXIS_W + AXIS_GAP + BAR_PAD_X, BAR_PAD_X];
        let x_axis = day_axis(&sampled_days(&days, 5), days.len(), beside, theme);

        col()
            .w_full()
            .gap(6.0)
            .child(row().w_full().gap(AXIS_GAP).child(y_axis).child(plot_wrap))
            .child(x_axis)
    })
}

/// The bar `at` of `count`, as high as its `share` of the plot, or `None` for an empty one. Bars that
/// have no room beside one another touch.
fn bar_rect(
    [w, h]: [f32; 2],
    plot: Plot,
    pad_x: f32,
    [at, count]: [usize; 2],
    share: f32,
) -> Option<[f32; 4]> {
    if share <= 0.0 {
        return None;
    }
    let plot_w = (w - 2.0 * pad_x).max(1.0);
    let plot_h = (h - plot.top - plot.bottom).max(1.0);
    let slot_w = plot_w / count.max(1) as f32;
    let bar_w = (slot_w * 0.62).clamp(3.0, 22.0).min(slot_w);
    let x = pad_x + (at as f32 + 0.5) * slot_w - bar_w * 0.5;
    let baseline = plot.top + plot_h;
    let top = (baseline - (share * plot_h).max(2.5)).max(plot.top);
    Some([x, top, bar_w, (baseline - top).max(1.0)])
}

fn push_bar(shape: Shape, bar: [f32; 4], color: Color) -> Shape {
    shape.rounded_rect_corners(bar, [3.0, 3.0, 0.0, 0.0], color)
}

/// A bar for each number of a plain list, which has only finite ones. It doesn't answer to the
/// pointer. A number below zero counts as zero.
pub(crate) fn plain_bars(values: Vec<f64>, color: Color) -> El {
    let most = values.iter().copied().fold(0.0, f64::max);
    canvas_with(move |[w, h], _| {
        let count = values.len();
        let mut shape = Shape::with_capacity(count).view_box(w.max(1.0), h.max(1.0));
        for (at, value) in values.iter().enumerate() {
            let share = if most > 0.0 { value / most } else { 0.0 };
            if let Some(bar) = bar_rect([w, h], PLAIN_PLOT, 0.0, [at, count], share as f32) {
                shape = push_bar(shape, bar, color);
            }
        }
        shape
    })
    .size(PLAIN_W, PLAIN_PLOT.height)
}

fn legend_swatch(label: &str, color: Color, theme: &UsineTheme) -> El {
    row()
        .gap(4.0)
        .center_y()
        .child(
            el().size(8.0, 8.0)
                .radius(crate::theme::RADIUS_XXS)
                .shrink_by(0.0)
                .fill(color)
                .a11y_hidden(),
        )
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        )
}
