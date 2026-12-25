//! The mark of a changed file in a diff and in a walkthrough.

use rune::{El, row, text};
use usine_rune_core::walkthrough::FileStatus;

use crate::theme::{UsineTheme, tone_border, tone_fill};

/// Renders the letter of `status` on a square in its color.
pub(super) fn file_mark(status: FileStatus, theme: &UsineTheme) -> El {
    let c = &theme.colors;
    let tone = match status {
        FileStatus::A => c.run_succeeded,
        FileStatus::M => c.warning,
        FileStatus::D => c.run_failed,
        FileStatus::R => c.accent,
    };
    row()
        .size(18.0, 18.0)
        .shrink_by(0.0)
        .center()
        .radius(theme.kit.radius.xs)
        .fill(tone_fill(tone))
        .border(1.0, tone_border(tone))
        .child(
            text(status.as_str())
                .font(theme.mono_sm())
                .color(theme.ink(tone)),
        )
}
