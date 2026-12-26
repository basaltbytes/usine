use rune::{Color, El};
use rune_kit::{Progress, ProgressMetrics};

use crate::theme::UsineTheme;

/// The least that a bar draws of a part that isn't empty. A screen reader gets the part itself.
const LEAST: f32 = 0.02;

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
        let drawn = part.map(|part| if part > 0.0 { part.max(LEAST) } else { part });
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
