use std::f32::consts::TAU;

use rune::{Color, El, LineCap, Shape, canvas};
use rune_kit::{Progress, ProgressMetrics};

use super::keycap;
use crate::theme::UsineTheme;

/// The least that a bar or a ring draws of a part that isn't empty. A screen reader gets the part itself.
const LEAST: f32 = 0.02;
/// How wide the line of a ring is.
const RING_LINE: f32 = 2.5;
/// The sides of the polygon that draws a whole ring.
const RING_SIDES: f32 = 64.0;

/// The app's bar for how much of a whole is done or used. It is as wide as its parent.
pub struct ProgressBar {
    name: String,
    part: Option<f32>,
    value: Option<String>,
    captioned: bool,
    tone: Option<Color>,
}

impl ProgressBar {
    /// `name` is what a screen reader calls the bar. `part` is from 0 to 1, and `None` while
    /// nobody knows it.
    pub fn new(name: impl Into<String>, part: Option<f32>) -> Self {
        // The kit draws NaN as an empty bar, which would hide a division by zero.
        debug_assert!(part.is_none_or(f32::is_finite), "{part:?} is no part");
        Self {
            name: name.into(),
            part,
            value: None,
            captioned: false,
            tone: None,
        }
    }

    /// Says `value` in place of a percentage.
    pub fn value(mut self, value: impl Into<String>) -> Self {
        self.value = Some(value.into());
        self
    }

    /// Shows the name and the value above the bar.
    pub fn captioned(mut self) -> Self {
        self.captioned = true;
        self
    }

    /// Fills the bar with `tone` instead of the accent.
    pub fn tone(mut self, tone: Color) -> Self {
        self.tone = Some(tone);
        self
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "every other progress bar in the app is this component"
    )]
    pub fn build(self, theme: &UsineTheme) -> El {
        let mut kit = theme.kit.clone();
        kit.c.border_active = self.tone.unwrap_or(theme.colors.accent);
        kit.c.surface_base = theme.colors.surface;
        kit.ty.text_small = theme.kit.ty.small;
        kit.metrics.progress = Some(ProgressMetrics {
            height: 6.0,
            border_width: 0.0,
            ..ProgressMetrics::kit(&kit)
        });
        let part = self.part.map(|part| part.clamp(0.0, 1.0));
        let value = self
            .value
            .or_else(|| part.map(|part| format!("{:.0}%", part * 100.0)));
        let drawn = part.map(drawn);
        let mut bar = Progress::new(drawn);
        if let Some(value) = value {
            bar = bar.value_text(value);
        }
        let bar = if self.captioned {
            bar.label(self.name).show_value().build(&kit)
        } else {
            bar.build(&kit).label(self.name)
        };
        match part {
            Some(part) => bar.range_value(f64::from(part), 0.0, 1.0),
            None => bar,
        }
    }
}

/// [`ProgressBar`] as a ring that fills clockwise from the top. It is as high as a keycap.
pub struct ProgressRing {
    name: String,
    part: f32,
    value: String,
}

impl ProgressRing {
    /// `name` is what a screen reader calls the ring, and `value` what it reads for `part`, which
    /// is from 0 to 1.
    pub fn new(name: impl Into<String>, part: f32, value: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            part: part.clamp(0.0, 1.0),
            value: value.into(),
        }
    }

    pub fn build(self, theme: &UsineTheme) -> El {
        let shape = Shape::new().stroke_with(
            arc(1.0),
            true,
            RING_LINE,
            LineCap::Butt,
            // So thin a line in the color of the bar's track would leave only its used part in sight.
            theme.colors.surface_active,
        );
        let shape = if self.part > 0.0 {
            shape.stroke_with(
                arc(drawn(self.part)),
                false,
                RING_LINE,
                LineCap::Butt,
                theme.colors.accent,
            )
        } else {
            shape
        };
        canvas(shape)
            .size(keycap::HEIGHT, keycap::HEIGHT)
            .shrink_by(0.0)
            .radius(999.0)
            .role("progressbar")
            .label(self.name)
            .range_value(f64::from(self.part), 0.0, 1.0)
            .a11y_value(self.value)
    }
}

fn drawn(part: f32) -> f32 {
    if part > 0.0 { part.max(LEAST) } else { part }
}

/// The middle of a ring's line, from the top clockwise through `part` of the circle.
fn arc(part: f32) -> Vec<[f32; 2]> {
    let center = keycap::HEIGHT / 2.0;
    let radius = center - RING_LINE / 2.0;
    let sides = (part * RING_SIDES).ceil().max(1.0);
    (0..=sides as usize)
        .map(|side| {
            let (sin, cos) = (part * TAU * side as f32 / sides).sin_cos();
            [center + radius * sin, center - radius * cos]
        })
        .collect()
}
