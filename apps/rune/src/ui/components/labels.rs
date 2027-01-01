use rune::El;
use usine_rune_core::api::types::LabelView;

use super::pill::{Pill, dot_mark};
use crate::theme::UsineTheme;

/// Fits a board lane. GitHub allows label names of 50 characters.
const LABEL_MAX_W: f32 = 240.0;

pub fn project_label_chip(name: &str, label: Option<&LabelView>, theme: &UsineTheme) -> El {
    described_label_chip(
        name,
        label.and_then(|l| l.color.as_deref()),
        label.and_then(|l| l.description.as_deref()),
        theme,
    )
}

pub fn described_label_chip(
    name: &str,
    color: Option<&str>,
    description: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let chip = github_label_chip(name, color, theme);
    match description.filter(|d| !d.trim().is_empty()) {
        Some(description) => chip.help(description.to_owned()),
        None => chip,
    }
}

pub fn github_label_chip(name: &str, color: Option<&str>, theme: &UsineTheme) -> El {
    label_pill(name, color).build(theme)
}

/// A GitHub label in a neutral pill with its color in a dot, for a form that shows many of them.
pub fn quiet_label_pill(name: &str, color: Option<&str>, theme: &UsineTheme) -> Pill {
    Pill::new(name)
        .lead(dot_mark(theme.label_ink(color.unwrap_or_default())))
        .max_w(LABEL_MAX_W)
}

/// A GitHub label in its own color, for callers that add a button to it.
pub fn label_pill(name: &str, color: Option<&str>) -> Pill {
    Pill::new(name).github(color).max_w(LABEL_MAX_W)
}
