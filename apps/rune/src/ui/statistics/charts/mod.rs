//! GPU-rendered interactive vector charts (`rune::canvas_with` + `canvas_with_live` + `Shape`)
//! and cross-highlighted share bars for Overview and Run statistics.
//!
//! Every interactive chart uses a 3-layer zero-rebuild structure inside an uncached plot wrapper:
//! 1. Static base `canvas_with(...)` leaf with `.cache()` (stays GPU-cached across scroll & hover).
//! 2. Sibling `canvas_with_live(&hover.rev, ...)` overlay drawing crosshairs & glowing highlights.
//! 3. Sibling `.inert()` floating tooltip card (or inline `LiveText` readout for sparklines)
//!    driven exclusively via `Live` / `LiveText` + `Tx::live_only()` with zero `view()` rebuilds.

mod bars;
mod scatter;
mod sparklines;
mod weekly;

use std::cell::Cell;
use std::rc::Rc;
use std::sync::Arc;

use chrono::DateTime;
use rune::{Color, El, Live, LiveRev, LiveText, Shape, col, el, row, text};
use usine_rune_core::api::types::StatisticsView;

use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::overlay_surface;
use crate::ui::statistics::utc_day_label;

pub(crate) use self::bars::{needs_attention_chart, plain_bars, throughput_chart};
pub(crate) use self::scatter::{
    CachedScatterPlot, ScatterContextFingerprint, ScatterFingerprint, ScatterPlotData,
};
#[allow(unused_imports)]
pub(crate) use self::scatter::{ScatterPoint, scatter_point_px};
#[allow(unused_imports)]
pub(crate) use self::sparklines::{SharePart, SparkBucket};
pub(crate) use self::sparklines::{
    SparkReadoutKind, SparklineSpec, compute_spark_buckets, loop_share_parts, plain_sparkline,
    share_bar, sparkline_canvas, waiting_share_part,
};

pub(crate) const MINUTE_MS: f64 = 60_000.0;
const HOUR_MS: f64 = 60.0 * MINUTE_MS;
const DAY_MS: f64 = 24.0 * HOUR_MS;
const LOG_EDGE: f64 = 1.25;

/// Maximum number of segments supported by [`ShareBarHoverState`] (6 loop palette slots + waiting
/// + headroom).
pub const SHARE_BAR_MAX_SLOTS: usize = 8;

/// Log-scale duration ladder rungs matching `apps/web/src/features/overview/lib/statistics/chart.ts`.
const DURATION_LADDER: &[(f64, &str)] = &[
    (MINUTE_MS, "1 min"),
    (15.0 * MINUTE_MS, "15 min"),
    (HOUR_MS, "1 h"),
    (4.0 * HOUR_MS, "4 h"),
    (DAY_MS, "1 d"),
    (7.0 * DAY_MS, "1 w"),
    (28.0 * DAY_MS, "4 w"),
];

// ---------------------------------------------------------------------------
// Persistent Zero-Rebuild Hover States
// ---------------------------------------------------------------------------

/// Persistent zero-rebuild hover state owned by `StatisticsUiState` for interactive charts.
///
/// `hovered` is read strictly inside pointer handlers and `canvas_with_live` overlays — never by
/// `view()` — so mouse movement stays `Tx::live_only()` with zero view rebuilds and zero
/// `live_only_warnings()`.
#[derive(Clone, Debug)]
pub struct ChartHoverState {
    pub hovered: Rc<Cell<Option<usize>>>,
    pub rev: LiveRev,
    pub tip_pos: Live<[f32; 2]>,
    pub tip_opacity: Live<f32>,
    pub tip_line1: LiveText,
    pub tip_line2: LiveText,
    pub tip_line3: LiveText,
}

impl Default for ChartHoverState {
    fn default() -> Self {
        Self::new()
    }
}

impl ChartHoverState {
    /// Creates an idle hover state with hidden tooltip and empty selection.
    pub fn new() -> Self {
        Self {
            hovered: Rc::new(Cell::new(None)),
            rev: LiveRev::new(),
            tip_pos: Live::new([0.0, 0.0]),
            tip_opacity: Live::new(0.0),
            tip_line1: LiveText::new(""),
            tip_line2: LiveText::new(""),
            tip_line3: LiveText::new(""),
        }
    }

    /// Stable identity token included in `rune::memo` version keys so resetting
    /// `StatisticsUiState` invalidates memoized subtrees and binds the fresh `Live` handles.
    pub(crate) fn identity(&self) -> usize {
        Arc::as_ptr(&self.rev.source) as usize
    }

    /// Clears the active hover selection, hides the floating tooltip/readout, and bumps `rev`
    /// only when an active highlight was visible.
    pub fn clear(&self) {
        let had_hover = self.hovered.replace(None).is_some();
        let was_visible = self.tip_opacity.get() > 0.0;
        self.tip_opacity.snap(0.0);
        if had_hover || was_visible {
            self.rev.bump();
        }
    }
}

/// Persistent zero-rebuild cross-highlight state for [`share_bar`] (`Time per task` &
/// `Tokens per task`).
#[derive(Clone, Debug)]
pub struct ShareBarHoverState {
    pub hovered: Rc<Cell<Option<usize>>>,
    pub seg_opacities: [Live<f32>; SHARE_BAR_MAX_SLOTS],
    pub leg_opacities: [Live<f32>; SHARE_BAR_MAX_SLOTS],
    pub readout: LiveText,
    pub readout_opacity: Live<f32>,
}

impl Default for ShareBarHoverState {
    fn default() -> Self {
        Self::new()
    }
}

impl ShareBarHoverState {
    /// Creates an idle share-bar hover state with all segments at full opacity (`1.0`).
    pub fn new() -> Self {
        Self {
            hovered: Rc::new(Cell::new(None)),
            seg_opacities: std::array::from_fn(|_| Live::new(1.0)),
            leg_opacities: std::array::from_fn(|_| Live::new(1.0)),
            readout: LiveText::new(""),
            readout_opacity: Live::new(0.0),
        }
    }

    /// Stable identity token included in `rune::memo` version keys.
    pub(crate) fn identity(&self) -> usize {
        Arc::as_ptr(&self.readout_opacity.source) as usize
    }

    /// Highlights `active_idx` (`1.0`) while dimming sibling bar segments (`0.28`) and legend
    /// entries (`0.45`), and updates the inline live readout.
    pub fn highlight(&self, active_idx: usize, label: &str) {
        self.hovered.set(Some(active_idx));
        for idx in 0..SHARE_BAR_MAX_SLOTS {
            let (seg_op, leg_op) = if idx == active_idx {
                (1.0, 1.0)
            } else {
                (0.28, 0.45)
            };
            self.seg_opacities[idx].set(seg_op);
            self.leg_opacities[idx].set(leg_op);
        }
        self.readout.set(label);
        self.readout_opacity.set(1.0);
    }

    /// Restores every bar segment and legend item to `1.0` and hides the inline readout.
    pub fn clear(&self) {
        self.hovered.set(None);
        for idx in 0..SHARE_BAR_MAX_SLOTS {
            self.seg_opacities[idx].snap(1.0);
            self.leg_opacities[idx].snap(1.0);
        }
        self.readout_opacity.snap(0.0);
    }

    /// Clears only if `idx` is still the active hovered slot (prevents leave-after-enter flicker
    /// when moving directly between adjacent segments or between bar and legend).
    pub fn clear_if(&self, idx: usize) {
        if self.hovered.get() == Some(idx) {
            self.clear();
        }
    }
}

// ---------------------------------------------------------------------------
// Axis, Geometry & Tooltip Helpers
// ---------------------------------------------------------------------------

/// Domain and tick ladder for a log-scale duration axis.
#[derive(Clone, Debug)]
pub(crate) struct DurationAxis {
    pub(crate) min_ms: f64,
    pub(crate) max_ms: f64,
    pub(crate) ticks: Vec<(f64, &'static str)>,
}

impl DurationAxis {
    pub(crate) fn from_durations(durations: &[f64]) -> Self {
        let low = durations
            .iter()
            .copied()
            .filter(|v| v.is_finite() && *v > 0.0)
            .fold(f64::INFINITY, f64::min);
        let high = durations
            .iter()
            .copied()
            .filter(|v| v.is_finite() && *v > 0.0)
            .fold(0.0_f64, f64::max);

        let (low, high) = if !low.is_finite() || high <= 0.0 {
            (MINUTE_MS, HOUR_MS)
        } else {
            (low.max(MINUTE_MS), high.max(MINUTE_MS))
        };

        let floor = DURATION_LADDER
            .iter()
            .rev()
            .find(|(rung, _)| *rung <= low)
            .map_or(MINUTE_MS, |(rung, _)| *rung);
        let ceiling_rung = DURATION_LADDER
            .iter()
            .find(|(rung, _)| *rung >= high)
            .map_or(28.0 * DAY_MS, |(rung, _)| *rung);
        let ceiling = ceiling_rung.max(high);

        let mut ticks: Vec<(f64, &'static str)> = DURATION_LADDER
            .iter()
            .copied()
            .filter(|(rung, _)| *rung >= floor && *rung <= ceiling)
            .collect();
        if ticks.is_empty() {
            ticks.push((MINUTE_MS, "1 min"));
        }

        Self {
            min_ms: (floor / LOG_EDGE).max(1.0),
            max_ms: (ceiling * LOG_EDGE).max(floor * LOG_EDGE),
            ticks,
        }
    }

    /// Maps `ms` into `[0.0, 1.0]` along the log axis (`0.0` = bottom, `1.0` = top).
    pub(crate) fn y_frac(&self, ms: f64) -> f32 {
        let clamped = ms.clamp(self.min_ms, self.max_ms);
        let lo = self.min_ms.ln();
        let hi = self.max_ms.ln();
        let span = (hi - lo).max(1e-6);
        ((clamped.ln() - lo) / span).clamp(0.0, 1.0) as f32
    }
}

/// The values that label an axis of counts up to `max`, each with its height from 0 to 1.
fn count_ticks(max: u64) -> Vec<(f32, String)> {
    let max = max.max(1);
    let mut values = vec![max, max / 2, 0];
    values.dedup();
    let height = |value: u64| value as f32 / max as f32;
    let ticks = values.into_iter().map(|n| (height(n), n.to_string()));
    ticks.collect()
}

/// Between the labels of an axis and the plot.
const AXIS_GAP: f32 = 8.0;

/// The part of a chart that its axis measures: `height` points high with `top` and `bottom` around.
#[derive(Clone, Copy)]
struct Plot {
    height: f32,
    top: f32,
    bottom: f32,
}

impl Plot {
    /// Labels beside the plot, each centered on the line of its tick.
    fn axis<L: Into<String>>(
        self,
        width: f32,
        ticks: impl IntoIterator<Item = (f32, L)>,
        ink: Color,
        theme: &UsineTheme,
    ) -> El {
        let style = theme.tabular_xs();
        let labels = ticks.into_iter().map(|(tick, label)| {
            let line = self.top + (1.0 - tick) * (self.height - self.top - self.bottom);
            text(label.into()).font(style).color(ink).nowrap().pin(
                None,
                Some(line - style.line_height / 2.0),
                Some(0.0),
                None,
            )
        });
        let axis = el().w(width).h(self.height).shrink_by(0.0);
        axis.children(labels)
    }
}

/// The names of at most `max` of the days that start at `starts`, each with its place among them.
fn sampled_days(starts: &[&str], max: usize) -> Vec<(usize, String)> {
    let sampled = sampled_x_indices(starts.len(), max).into_iter();
    sampled
        .map(|day| (day, utc_day_label(starts[day])))
        .collect()
}

/// The names under a plot of `days` days or bars, each below the middle of its own. `left` and
/// `right` are the widths of what lies beside them.
fn day_axis(
    names: &[(usize, String)],
    days: usize,
    [left, right]: [f32; 2],
    theme: &UsineTheme,
) -> El {
    let space = |days: usize| el().grow(days as f32);
    let mut axis = row().w_full().h(16.0).pl(left).pr(right);
    let mut next = 0;
    for (day, name) in names {
        let name = text(name.clone())
            .font(theme.tabular_xs())
            .color(theme.detail_ink)
            .nowrap()
            .shrink_by(0.0);
        let slot = row().grow(1.0).min_w(0.0).justify_center().child(name);
        axis = axis.child(space(day - next)).child(slot);
        next = day + 1;
    }
    axis.child(space(days - next))
}

/// Draws a round dot of diameter `diameter` centered at `at` using a circular `Op::Rect`.
fn push_dot(shape: Shape, at: [f32; 2], diameter: f32, color: Color) -> Shape {
    let r = diameter * 0.5;
    shape.rounded_rect([at[0] - r, at[1] - r, diameter, diameter], r, color)
}

/// Draws a 1.5px crisp outline around rectangle `[x, y, w, h]` using axis-aligned `Op::Rect`s.
fn push_bar_outline(mut shape: Shape, rect: [f32; 4], stroke: f32, color: Color) -> Shape {
    let [x, y, w, h] = rect;
    if w <= 0.0 || h <= 0.0 {
        return shape;
    }
    let t = stroke.min(w * 0.5).min(h * 0.5).max(0.5);
    shape = shape.rect([x, y, w, t], color);
    shape = shape.rect([x, y + h - t, w, t], color);
    shape = shape.rect([x, y, t, h], color);
    shape = shape.rect([x + w - t, y, t, h], color);
    shape
}

/// Draws a horizontal dashed line across `x_range` at `y` using axis-aligned `Op::Rect` segments.
fn push_dashed_hline(
    mut shape: Shape,
    x_range: [f32; 2],
    y: f32,
    dash_gap: [f32; 2],
    thickness: f32,
    color: Color,
) -> Shape {
    let [mut x, x1] = x_range;
    let [dash, gap] = dash_gap;
    let step = (dash + gap).max(1.0);
    let top = y - thickness * 0.5;
    while x < x1 {
        let seg_w = (x1 - x).min(dash);
        if seg_w > 0.0 {
            shape = shape.rect([x, top, seg_w, thickness], color);
        }
        x += step;
    }
    shape
}

fn parse_rfc3339_millis(iso: &str) -> Option<f64> {
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.timestamp_millis() as f64)
}

/// Computes a clamped top-left `[x, y]` for a floating tooltip inside `[0..plot_w, 0..plot_h]`,
/// preferring to place it to the right of `anchor_x` and flipping left near the right edge.
fn clamp_tooltip_pos(
    anchor_x: f32,
    anchor_y: f32,
    plot_w: f32,
    plot_h: f32,
    tip_w: f32,
    tip_h: f32,
) -> [f32; 2] {
    let margin = 4.0_f32;
    let gap = 14.0_f32;
    let max_x = (plot_w - tip_w - margin).max(margin);
    let right_x = anchor_x + gap;
    let tip_x = if right_x + tip_w <= plot_w - margin {
        right_x
    } else {
        (anchor_x - gap - tip_w).clamp(margin, max_x)
    };
    let max_y = (plot_h - tip_h - margin).max(margin);
    let tip_y = (anchor_y - tip_h * 0.5).clamp(margin, max_y);
    [tip_x.round(), tip_y.round()]
}

/// Builds a floating tooltip card sibling for interactive charts.
///
/// Every `LiveText` line carries an explicit fixed width (`width - 20.0`) + `.truncate()` +
/// single-line placeholder so Taffy reserves full line box dimensions without unexpected clipping.
fn floating_chart_tooltip(
    key: &str,
    width: f32,
    hover: &ChartHoverState,
    theme: &UsineTheme,
) -> El {
    let inner_w = (width - 20.0).max(40.0);
    overlay_surface(
        col()
            .w(width)
            .px(8.0)
            .py(8.0)
            .gap(2.0)
            .child(
                text("#0000 · 00 min")
                    .w(inner_w)
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.text)
                    .truncate()
                    .live_text(&hover.tip_line1),
            )
            .child(
                text("Task summary placeholder")
                    .w(inner_w)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_secondary)
                    .truncate()
                    .live_text(&hover.tip_line2),
            )
            .child(
                text("Merged 10 Dec · Click to open")
                    .w(inner_w)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted)
                    .truncate()
                    .live_text(&hover.tip_line3),
            ),
        theme,
    )
    .key(key.to_owned())
    .absolute(0.0, 0.0)
    .inert()
    .a11y_hidden()
    .live_offset(&hover.tip_pos)
    .live_opacity(&hover.tip_opacity)
}

/// Maps local pointer `x` inside a padded bar chart `[0..w]` into column slot `0..n`.
fn bar_slot_index(x: f32, w: f32, pad_x: f32, n: usize) -> Option<usize> {
    if n == 0 || w <= 0.0 {
        return None;
    }
    let plot_w = (w - 2.0 * pad_x).max(1.0);
    let rel = ((x - pad_x) / plot_w).clamp(0.0, 0.999_999);
    let idx = (rel * n as f32).floor() as usize;
    Some(idx.min(n - 1))
}

fn period_heading(bucket: &str, start: &str) -> String {
    let day = utc_day_label(start);
    if bucket == "week" {
        format!("Week of {day}")
    } else {
        day
    }
}

/// Picks at most `max_labels` evenly spaced indices from `0..len` (always including first & last).
fn sampled_x_indices(len: usize, max_labels: usize) -> Vec<usize> {
    if len == 0 || max_labels == 0 {
        return Vec::new();
    }
    if len <= max_labels {
        return (0..len).collect();
    }
    let slots = max_labels.max(2);
    let mut out = Vec::with_capacity(slots);
    for i in 0..slots {
        let idx = (i * (len - 1)) / (slots - 1);
        if out.last().copied() != Some(idx) {
            out.push(idx);
        }
    }
    out
}

/// Renders the primary Tasks Done chart: interactive log-scale duration scatter plot for daily
/// buckets or interactive weekly bars + median duration curve for weekly buckets.
pub(crate) fn tasks_done_chart(
    state: &AppState,
    statistics: &StatisticsView,
    theme: &UsineTheme,
) -> El {
    if statistics.bucket == "day" {
        scatter::task_scatter_chart(state, statistics, theme)
    } else {
        weekly::weekly_tasks_chart(
            state.statistics.data_revision,
            statistics,
            &state.statistics.weekly_hover,
            theme,
        )
    }
}
