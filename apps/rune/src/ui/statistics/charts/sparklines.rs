//! Cross-highlighted share bars (`Time per task` & `Tokens per task`) and KPI sparklines
//! (`First-time right` & `Operator actions per task`).

use std::rc::Rc;
use std::sync::Arc;

use rune::{Color, Cursor, El, Shape, canvas_with, canvas_with_live, col, el, row, text};
use usine_rune_core::api::types::{LoopShareView, TaskPeriodView};

use super::{ChartHoverState, ShareBarHoverState, push_dot};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::statistics::{
    count_label, format_int, per_task_label, percent_label, share_label, utc_day_label,
};

const SPARK_MAX_POINTS: usize = 8;
const SPARK_W: f32 = 96.0;
const SPARK_H: f32 = 34.0;
const SPARK_INSET_X: f32 = 5.0;
const SPARK_INSET_Y: f32 = 5.0;

// ---------------------------------------------------------------------------
// ShareBar (per-loop time & token breakdown with zero-rebuild cross-highlight)
// ---------------------------------------------------------------------------

/// One colored segment of a horizontal [`share_bar`].
#[derive(Clone, Debug)]
pub(crate) struct SharePart {
    pub(crate) name: String,
    pub(crate) share: f64,
    pub(crate) color: Color,
    pub(crate) detail: Option<String>,
}

/// Maps loop shares into colored [`SharePart`] entries ordered by `order`, folding excess loops
/// past the palette length into `"other loops"`.
pub(crate) fn loop_share_parts(
    order: &[String],
    shares: &[LoopShareView],
    theme: &UsineTheme,
) -> Vec<SharePart> {
    let palette = theme.colors.chart_series;
    let max_slots = palette.len();
    let folds = order.len() > max_slots;
    let mut parts = Vec::new();
    let mut other = 0.0_f64;

    for entry in shares {
        if entry.share <= 0.0 || !entry.share.is_finite() {
            continue;
        }
        let pos = order
            .iter()
            .position(|l| l == &entry.loop_name)
            .unwrap_or(0);
        if folds && pos >= max_slots - 1 {
            other += entry.share;
        } else {
            parts.push(SharePart {
                name: entry.loop_name.clone(),
                share: entry.share,
                color: palette[pos % max_slots],
                detail: None,
            });
        }
    }
    if other > 0.0 {
        parts.push(SharePart {
            name: "other loops".to_owned(),
            share: other,
            color: palette[max_slots - 1],
            detail: None,
        });
    }
    parts
}

/// Waiting segment in the active surface color.
pub(crate) fn waiting_share_part(share: f64, theme: &UsineTheme) -> Option<SharePart> {
    (share > 0.0 && share.is_finite()).then(|| SharePart {
        name: "waiting".to_owned(),
        share,
        color: theme.colors.surface_active,
        detail: Some("idle time between attempts".to_owned()),
    })
}

fn share_part_tooltip(part: &SharePart) -> String {
    match &part.detail {
        Some(detail) => format!("{}: {} · {detail}", part.name, share_label(part.share)),
        None => format!("{}: {}", part.name, share_label(part.share)),
    }
}

/// Renders an interactive stacked horizontal bar with 2px segment gaps and a cross-highlighted
/// legend underneath. Hovering any bar segment or legend entry dims siblings via `Live<f32>` +
/// `Tx::live_only()` with zero view rebuilds.
pub(crate) fn share_bar(
    key: &str,
    parts: &[SharePart],
    hover: &ShareBarHoverState,
    theme: &UsineTheme,
) -> El {
    let safe_key = sanitize_key_segment(key);
    let mut track = row()
        .key(format!("{safe_key}-track"))
        .w_full()
        .h(10.0)
        .gap(2.0)
        .radius(theme.kit.radius.xs)
        .fill(theme.colors.sunken.alpha(0.50))
        .clip_soft(0.0);

    for (idx, part) in parts.iter().enumerate() {
        let weight = (part.share as f32).max(0.005);
        let tip = share_part_tooltip(part);
        let readout_label = tip.clone();
        let hover_seg = hover.clone();
        let mut seg = el()
            .key(format!("{safe_key}-seg-{idx}"))
            .grow(weight)
            .min_w(3.0)
            .h_full()
            .radius(crate::theme::RADIUS_XXS)
            .fill(part.color)
            .cursor(Cursor::Pointer)
            .help(tip)
            .on_hover_change(move |_: &mut AppState, inside, tx| {
                if inside {
                    hover_seg.highlight(idx, &readout_label);
                } else {
                    hover_seg.clear_if(idx);
                }
                tx.live_only();
            });
        if let Some(op) = hover.seg_opacities.get(idx) {
            seg = seg.live_opacity(op);
        }
        track = track.child(seg);
    }

    let mut legend = row()
        .key(format!("{safe_key}-legend"))
        .w_full()
        .gap(12.0)
        .flex_wrap()
        .center_y();
    for (idx, part) in parts.iter().enumerate() {
        let tip = share_part_tooltip(part);
        let readout_label = tip.clone();
        let hover_leg = hover.clone();
        let mut leg = row()
            .key(format!("{safe_key}-leg-{idx}"))
            .gap(4.0)
            .center_y()
            .cursor(Cursor::Pointer)
            .help(tip)
            .on_hover_change(move |_: &mut AppState, inside, tx| {
                if inside {
                    hover_leg.highlight(idx, &readout_label);
                } else {
                    hover_leg.clear_if(idx);
                }
                tx.live_only();
            })
            .child(
                el().size(8.0, 8.0)
                    .radius(crate::theme::RADIUS_XXS)
                    .shrink_by(0.0)
                    .fill(part.color)
                    .a11y_hidden(),
            )
            .child(
                text(part.name.clone())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text),
            )
            .child(
                text(share_label(part.share))
                    .font(theme.tabular_xs())
                    .color(theme.colors.text_muted),
            );
        if let Some(op) = hover.leg_opacities.get(idx) {
            leg = leg.live_opacity(op);
        }
        legend = legend.child(leg);
    }

    let hover_leave = hover.clone();
    col()
        .key(safe_key)
        .w_full()
        .gap(8.0)
        .on_hover_change(move |_: &mut AppState, inside, tx| {
            if !inside {
                hover_leave.clear();
            }
            tx.live_only();
        })
        .child(track)
        .child(legend)
}

// ---------------------------------------------------------------------------
// Sparkline (First-time right & operator actions per task)
// ---------------------------------------------------------------------------

/// One chunked bucket inside an interactive KPI sparkline.
#[derive(Clone, Debug)]
pub(crate) struct SparkBucket {
    pub(crate) value: Option<f64>,
    pub(crate) period_label: String,
    pub(crate) tasks: u64,
    pub(crate) numerator: u64,
}

/// Which metric copy a sparkline writes to its inline readout on hover.
#[derive(Clone, Copy, Debug)]
pub(crate) enum SparkReadoutKind {
    FirstTimeRight,
    OperatorActions,
}

impl SparkReadoutKind {
    fn format_bucket(self, bucket: &SparkBucket) -> String {
        if bucket.tasks == 0 {
            return match self {
                Self::FirstTimeRight => format!("{} · No tasks", bucket.period_label),
                Self::OperatorActions if bucket.numerator == 0 => {
                    format!("{} · No tasks", bucket.period_label)
                }
                Self::OperatorActions => format!(
                    "{} · {} (0 tasks)",
                    bucket.period_label,
                    count_label(bucket.numerator, "action", "actions")
                ),
            };
        }
        match self {
            Self::FirstTimeRight => format!(
                "{} · {} first-time right ({} of {})",
                bucket.period_label,
                percent_label(bucket.numerator, bucket.tasks),
                format_int(bucket.numerator),
                format_int(bucket.tasks),
            ),
            Self::OperatorActions => format!(
                "{} · {} actions/task ({})",
                bucket.period_label,
                per_task_label(bucket.numerator, bucket.tasks),
                count_label(bucket.numerator, "action", "actions"),
            ),
        }
    }
}

/// Groups `periods` into at most 8 buckets preserving period labels and exact numerator/task counts.
pub(crate) fn compute_spark_buckets(
    periods: &[TaskPeriodView],
    numerator: impl Fn(&TaskPeriodView) -> u64,
) -> Vec<SparkBucket> {
    if periods.is_empty() {
        return Vec::new();
    }
    let chunk_size = periods.len().div_ceil(SPARK_MAX_POINTS).max(1);
    periods
        .chunks(chunk_size)
        .map(|chunk| {
            let tasks: u64 = chunk.iter().map(|p| p.tasks).sum();
            let num: u64 = chunk.iter().map(&numerator).sum();
            let period_label = match (chunk.first(), chunk.last()) {
                (Some(first), Some(last)) if first.start != last.start => {
                    format!(
                        "{} – {}",
                        utc_day_label(&first.start),
                        utc_day_label(&last.start)
                    )
                }
                (Some(first), _) => utc_day_label(&first.start),
                (None, _) => String::new(),
            };
            let value = (tasks > 0).then(|| num as f64 / tasks as f64);
            SparkBucket {
                value,
                period_label,
                tasks,
                numerator: num,
            }
        })
        .collect()
}

fn spark_x(idx: usize, n: usize, w: f32) -> f32 {
    let plot_w = (w - 2.0 * SPARK_INSET_X).max(1.0);
    if n <= 1 {
        SPARK_INSET_X + plot_w * 0.5
    } else {
        SPARK_INSET_X + (idx as f32 / (n - 1) as f32) * plot_w
    }
}

/// The height of `val` between the lowest and the highest value of `range`, and in the middle when
/// they are equal.
fn spark_y(val: f64, [low, high]: [f64; 2], h: f32) -> f32 {
    let plot_h = (h - 2.0 * SPARK_INSET_Y).max(1.0);
    // The whole span of two finite numbers can be infinite, and half of it can't.
    let span = high / 2.0 - low / 2.0;
    let norm = if span > 0.0 {
        ((val / 2.0 - low / 2.0) / span).clamp(0.0, 1.0) as f32
    } else {
        0.5
    };
    SPARK_INSET_Y + (1.0 - norm) * plot_h
}

/// The line of a sparkline through `pts`, and a dot on its end.
fn push_spark_line(shape: Shape, pts: Vec<[f32; 2]>, [line, halo, dot]: [Color; 3]) -> Shape {
    let Some(last) = pts.last().copied() else {
        return shape;
    };
    let shape = if pts.len() >= 2 {
        shape.stroke(pts, 1.5, line)
    } else {
        shape
    };
    let shape = push_dot(shape, last, 7.0, halo);
    push_dot(shape, last, 4.8, dot)
}

/// A line through a plain list of finite numbers, from the lowest to the highest. It doesn't answer
/// to the pointer. A single number draws a flat line.
pub(crate) fn plain_sparkline(mut values: Vec<f64>, color: Color, theme: &UsineTheme) -> El {
    if let [only] = values[..] {
        values.push(only);
    }
    let low = values.iter().copied().fold(f64::INFINITY, f64::min);
    let high = values.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let colors = [color, theme.colors.panel, color];
    canvas_with(move |[w, h], _| {
        let place = |(at, value): (usize, &f64)| {
            let x = spark_x(at, values.len(), w);
            [x, spark_y(*value, [low, high], h)]
        };
        let pts = values.iter().enumerate().map(place).collect();
        let shape = Shape::with_capacity(3).view_box(w.max(1.0), h.max(1.0));
        push_spark_line(shape, pts, colors)
    })
    .size(SPARK_W, SPARK_H)
}

fn spark_bucket_index(x: f32, w: f32, n: usize) -> Option<usize> {
    if n == 0 || w <= 0.0 {
        return None;
    }
    if n == 1 {
        return Some(0);
    }
    let plot_w = (w - 2.0 * SPARK_INSET_X).max(1.0);
    let t = ((x - SPARK_INSET_X) / plot_w).clamp(0.0, 1.0);
    let idx = (t * (n - 1) as f32).round() as usize;
    Some(idx.min(n - 1))
}

/// Configuration for [`sparkline_canvas`].
pub(crate) struct SparklineSpec<'a> {
    pub(crate) key: &'a str,
    pub(crate) buckets: Vec<SparkBucket>,
    pub(crate) ceiling: f64,
    pub(crate) accent: Color,
    pub(crate) kind: SparkReadoutKind,
    pub(crate) hover: &'a ChartHoverState,
    pub(crate) sibling_hover: &'a ChartHoverState,
}

/// Interactive GPU-painted compact sparkline with static cached base canvas and live vertical
/// guide + glowing dot overlay driving `hover`'s inline readout (`tip_line1` + `tip_opacity`).
pub(crate) fn sparkline_canvas(spec: SparklineSpec<'_>, theme: &UsineTheme) -> El {
    let SparklineSpec {
        key,
        buckets,
        ceiling,
        accent,
        kind,
        hover,
        sibling_hover,
    } = spec;
    let safe_key = sanitize_key_segment(key);
    let range = if ceiling.is_finite() && ceiling > 0.0 {
        [0.0, ceiling]
    } else {
        [0.0, 1.0]
    };
    let bar_fill = accent.alpha(0.20);
    let line_color = theme.colors.text_secondary.alpha(0.85);
    let halo_color = theme.colors.panel;
    let guide_color = theme.colors.border_strong.alpha(0.65);

    let buckets_arc: Arc<[SparkBucket]> = Arc::from(buckets);
    let base_buckets = Arc::clone(&buckets_arc);
    let overlay_buckets = Arc::clone(&buckets_arc);
    let move_buckets = Arc::clone(&buckets_arc);

    let base = canvas_with(move |[w, h], _| {
        let mut shape =
            Shape::with_capacity(base_buckets.len() + 3).view_box(w.max(1.0), h.max(1.0));
        if base_buckets.is_empty() {
            return shape;
        }
        let plot_w = (w - 2.0 * SPARK_INSET_X).max(1.0);
        let n = base_buckets.len();
        let bar_w = ((plot_w / n as f32) * 0.56).clamp(3.0, 9.0);

        let mut pts: Vec<[f32; 2]> = Vec::with_capacity(n);
        for (i, bucket) in base_buckets.iter().enumerate() {
            let x = spark_x(i, n, w);
            if let Some(v) = bucket.value {
                let y = spark_y(v, range, h);
                let bh = (h - SPARK_INSET_Y - y).max(2.0);
                shape = shape.rounded_rect([x - bar_w * 0.5, y, bar_w, bh], 1.5, bar_fill);
                pts.push([x, y]);
            }
        }

        push_spark_line(shape, pts, [line_color, halo_color, accent])
    })
    .key(format!("{safe_key}-canvas"))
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
        let Some(bucket) = overlay_buckets.get(idx) else {
            return shape;
        };
        let x = spark_x(idx, overlay_buckets.len(), w);
        shape = shape.rect([x - 0.5, 1.0, 1.0, (h - 2.0).max(1.0)], guide_color);
        if let Some(v) = bucket.value {
            let y = spark_y(v, range, h);
            shape = push_dot(shape, [x, y], 12.0, accent.alpha(0.28));
            shape = push_dot(shape, [x, y], 8.5, halo_color);
            shape = push_dot(shape, [x, y], 5.5, accent);
        }
        shape
    })
    .key(format!("{safe_key}-overlay"))
    .absolute(0.0, 0.0)
    .w_full()
    .h_full()
    .inert()
    .a11y_hidden();

    let hover_move = hover.clone();
    let sibling_clear = sibling_hover.clone();
    let hover_leave = hover.clone();

    el().key(safe_key)
        .size(SPARK_W, SPARK_H)
        .shrink_by(0.0)
        .cursor(Cursor::Pointer)
        .on_pointer_move_local(move |_: &mut AppState, p, tx| {
            let hit = spark_bucket_index(p.x, p.w, move_buckets.len());
            if let Some(idx) = hit
                && let Some(bucket) = move_buckets.get(idx)
            {
                sibling_clear.clear();
                let prev = hover_move.hovered.replace(Some(idx));
                if prev != Some(idx) || hover_move.tip_opacity.get() < 0.5 {
                    hover_move.tip_line1.set(kind.format_bucket(bucket));
                    hover_move.tip_opacity.set(1.0);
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
        .child(base)
        .child(overlay)
}
