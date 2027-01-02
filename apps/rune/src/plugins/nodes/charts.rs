//! The nodes that draw numbers: a meter, a line, and bars. None of them answers to the pointer.

use rune::{El, row};
use rune_psychoscript::{NodeArgs, Prop};

use super::{read, text};
use crate::theme::UsineTheme;
use crate::ui::components::{ProgressBar, slot_bars};
use crate::ui::statistics::{plain_bars, plain_sparkline};

/// The width of a meter that is one bar.
const METER_WIDTH: f32 = 96.0;

/// A number of a meter. One below zero counts as zero.
fn amount(args: &NodeArgs, name: &str) -> Result<f64, String> {
    match args.get(name) {
        Some(Prop::Number(number)) if number.is_finite() => Ok(number.max(0.0)),
        _ => Err(format!("{name} must be a finite number")),
    }
}

/// `number`, when it is small enough for a bar of its own for each unit.
fn units(number: f64) -> Option<u64> {
    (number.fract() == 0.0 && number <= f64::from(u32::MAX)).then_some(number as u64)
}

pub(super) fn meter(
    args: &NodeArgs,
    _: Vec<El>,
    _: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let max = amount(args, "max")?;
    let value = amount(args, "value")?.min(max);
    let label = text(args, "label")?.unwrap_or_else(|| format!("{value} of {max}"));
    let bars = units(value).zip(units(max).filter(|max| *max > 0));
    let bars = bars.and_then(|(used, capacity)| slot_bars(used, capacity, theme));
    let meter = row().center_y();
    let meter = match bars {
        Some(bars) => meter.child(bars),
        None => {
            let part = if max > 0.0 { value / max } else { 0.0 };
            let bar = ProgressBar::new("", Some(part as f32)).tone(theme.colors.run_active);
            meter.w(METER_WIDTH).child(bar.build(theme).a11y_hidden())
        }
    };
    Ok(meter
        .role("meter")
        .label(label)
        .range_value(value, 0.0, max))
}

/// What `draw` makes of the values, or a node that takes no room in its container without any.
fn chart(
    args: &NodeArgs,
    theme: &UsineTheme,
    draw: impl FnOnce(Vec<f64>, rune::Color) -> El,
) -> Result<El, String> {
    let values: Vec<f64> = read(args, "values")?;
    let color = args.color("color").unwrap_or(theme.colors.accent);
    let label = text(args, "label")?;
    if values.is_empty() {
        return Ok(rune::el().absolute(0.0, 0.0).size(0.0, 0.0).a11y_hidden());
    }
    let chart = draw(values, color).shrink_by(0.0);
    Ok(match label {
        Some(label) => chart.role("image").label(label),
        None => chart.a11y_hidden(),
    })
}

pub(super) fn sparkline(
    args: &NodeArgs,
    _: Vec<El>,
    _: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    chart(args, theme, |values, color| {
        plain_sparkline(values, color, theme)
    })
}

pub(super) fn bars(args: &NodeArgs, _: Vec<El>, _: &str, theme: &UsineTheme) -> Result<El, String> {
    chart(args, theme, plain_bars)
}
