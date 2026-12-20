//! Interactive details-panel bar charts: closed-run throughput and needs-attention entries.

use std::rc::Rc;
use std::sync::Arc;

use rune::{Color, Cursor, El, Shape, canvas_with, canvas_with_live, col, el, memo, row, text};
use usine_rune_core::api::types::{NeedsAttentionPeriodView, ThroughputPeriodView};

use super::{
    ChartHoverState, bar_slot_index, clamp_tooltip_pos, floating_chart_tooltip, period_heading,
    push_bar_outline, sampled_x_indices,
};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::statistics::{
    count_label, format_int, percent_label, theme_fingerprint, utc_day_label,
};

const THROUGHPUT_PLOT_H: f32 = 144.0;
const ATTENTION_PLOT_H: f32 = 112.0;
const BAR_PAD_X: f32 = 6.0;
const BAR_PAD_TOP: f32 = 8.0;
const BAR_PAD_BOTTOM: f32 = 4.0;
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
            let plot_h = (h - BAR_PAD_TOP - BAR_PAD_BOTTOM).max(1.0);

            for step in 0..=2 {
                let y = BAR_PAD_TOP + (step as f32 / 2.0) * plot_h;
                shape = shape.rect([0.0, y - 0.5, w, 1.0], grid_color);
            }

            let n = base_slots.len().max(1);
            let slot_w = plot_w / n as f32;
            let bar_w = (slot_w * 0.62).clamp(3.0, 22.0);
            let baseline = BAR_PAD_TOP + plot_h;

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
                    let top = (cursor_y - sh).max(BAR_PAD_TOP);
                    let actual_h = (cursor_y - top).max(1.0);
                    let radii = if drawn == active_count {
                        [2.5, 2.5, 0.0, 0.0]
                    } else {
                        [0.0; 4]
                    };
                    shape = shape.rounded_rect_corners([x, top, bar_w, actual_h], radii, color);
                    cursor_y = (top - 1.5).max(BAR_PAD_TOP);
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
            let plot_h = (h - BAR_PAD_TOP - BAR_PAD_BOTTOM).max(1.0);
            let slot_w = plot_w / n as f32;
            let slot_x = BAR_PAD_X + idx as f32 * slot_w;
            shape = shape.rounded_rect([slot_x, BAR_PAD_TOP, slot_w, plot_h], 3.0, band_color);

            let total = slot.succeeded + slot.failed + slot.canceled;
            if total > 0 {
                let bar_w = (slot_w * 0.62).clamp(3.0, 22.0);
                let bx = slot_x + (slot_w - bar_w) * 0.5;
                let bh = ((total as f32 / max_total as f32) * plot_h).max(3.0);
                let top = (BAR_PAD_TOP + plot_h - bh).max(BAR_PAD_TOP);
                shape = push_bar_outline(
                    shape,
                    [bx, top, bar_w, (BAR_PAD_TOP + plot_h - top).max(1.0)],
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

        let tooltip = floating_chart_tooltip(
            "stats-throughput-tooltip",
            THROUGHPUT_TIP_W,
            true,
            hover,
            theme,
        );

        let hover_move = hover.clone();
        let hover_leave = hover.clone();

        let plot_wrap = el()
            .key("stats-throughput-plot-wrap")
            .grow(1.0)
            .min_w(0.0)
            .h(THROUGHPUT_PLOT_H)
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

        let y_axis = col()
            .w(30.0)
            .h(THROUGHPUT_PLOT_H)
            .shrink_by(0.0)
            .justify_between()
            .py(2.0)
            .child(
                row().w_full().justify_end().child(
                    text(max_total.to_string())
                        .font(theme.tabular_xs())
                        .color(theme.colors.text_faint),
                ),
            )
            .child(
                row().w_full().justify_end().child(
                    text((max_total / 2).to_string())
                        .font(theme.tabular_xs())
                        .color(theme.colors.text_faint),
                ),
            )
            .child(
                row().w_full().justify_end().child(
                    text("0")
                        .font(theme.tabular_xs())
                        .color(theme.colors.text_faint),
                ),
            );

        let x_indices = sampled_x_indices(periods.len(), 5);
        let mut x_axis = row().w_full().pl(38.0).justify_between().center_y();
        for idx in x_indices {
            if let Some(p) = periods.get(idx) {
                x_axis = x_axis.child(
                    text(utc_day_label(&p.start))
                        .font(theme.tabular_xs())
                        .color(theme.colors.text_faint)
                        .single_line(),
                );
            }
        }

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
            .child(row().w_full().gap(8.0).child(y_axis).child(plot_wrap))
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
            let plot_w = (w - 2.0 * BAR_PAD_X).max(1.0);
            let plot_h = (h - BAR_PAD_TOP - BAR_PAD_BOTTOM).max(1.0);

            for step in 0..=2 {
                let y = BAR_PAD_TOP + (step as f32 / 2.0) * plot_h;
                shape = shape.rect([0.0, y - 0.5, w, 1.0], grid_color);
            }

            let n = base_slots.len().max(1);
            let slot_w = plot_w / n as f32;
            let bar_w = (slot_w * 0.62).clamp(3.0, 22.0);
            let baseline = BAR_PAD_TOP + plot_h;

            for (i, slot) in base_slots.iter().enumerate() {
                let count = slot.approvals + slot.failures;
                if count == 0 {
                    continue;
                }
                let x = BAR_PAD_X + (i as f32 + 0.5) * slot_w - bar_w * 0.5;
                let bh = ((count as f32 / max_val as f32) * plot_h).max(2.5);
                let top = (baseline - bh).max(BAR_PAD_TOP);
                shape = shape.rounded_rect_corners(
                    [x, top, bar_w, (baseline - top).max(1.0)],
                    [3.0, 3.0, 0.0, 0.0],
                    bar_color,
                );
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
            let plot_h = (h - BAR_PAD_TOP - BAR_PAD_BOTTOM).max(1.0);
            let slot_w = plot_w / n as f32;
            let slot_x = BAR_PAD_X + idx as f32 * slot_w;
            shape = shape.rounded_rect([slot_x, BAR_PAD_TOP, slot_w, plot_h], 3.0, band_color);

            let count = slot.approvals + slot.failures;
            if count > 0 {
                let bar_w = (slot_w * 0.62).clamp(3.0, 22.0);
                let bx = slot_x + (slot_w - bar_w) * 0.5;
                let baseline = BAR_PAD_TOP + plot_h;
                let bh = ((count as f32 / max_val as f32) * plot_h).max(2.5);
                let top = (baseline - bh).max(BAR_PAD_TOP);
                shape = push_bar_outline(
                    shape,
                    [bx, top, bar_w, (baseline - top).max(1.0)],
                    1.2,
                    bar_outline,
                );
            }
            shape
        })
        .key("stats-attention-overlay")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .inert()
        .a11y_hidden();

        let tooltip = floating_chart_tooltip(
            "stats-attention-tooltip",
            ATTENTION_TIP_W,
            true,
            hover,
            theme,
        );

        let hover_move = hover.clone();
        let hover_leave = hover.clone();

        let plot_wrap = el()
            .key("stats-attention-plot-wrap")
            .grow(1.0)
            .min_w(0.0)
            .h(ATTENTION_PLOT_H)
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

        let y_axis = col()
            .w(30.0)
            .h(ATTENTION_PLOT_H)
            .shrink_by(0.0)
            .justify_between()
            .py(2.0)
            .child(
                row().w_full().justify_end().child(
                    text(max_val.to_string())
                        .font(theme.tabular_xs())
                        .color(theme.colors.text_faint),
                ),
            )
            .child(
                row().w_full().justify_end().child(
                    text("0")
                        .font(theme.tabular_xs())
                        .color(theme.colors.text_faint),
                ),
            );

        let x_indices = sampled_x_indices(periods.len(), 5);
        let mut x_axis = row().w_full().pl(38.0).justify_between().center_y();
        for idx in x_indices {
            if let Some(p) = periods.get(idx) {
                x_axis = x_axis.child(
                    text(utc_day_label(&p.start))
                        .font(theme.tabular_xs())
                        .color(theme.colors.text_faint)
                        .single_line(),
                );
            }
        }

        col()
            .w_full()
            .gap(6.0)
            .child(row().w_full().gap(8.0).child(y_axis).child(plot_wrap))
            .child(x_axis)
    })
}

fn legend_swatch(label: &str, color: Color, theme: &UsineTheme) -> El {
    row()
        .gap(5.0)
        .center_y()
        .child(
            el().size(8.0, 8.0)
                .radius(2.0)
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
