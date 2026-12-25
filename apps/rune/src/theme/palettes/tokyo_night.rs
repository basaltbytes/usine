//! Tokyo Night, the "Night" variant.

use rune::Color;

use super::ThemePreset;
use crate::theme::{UsineColors, rgb};

/// Every color is a published one, except `note_fill`, which is 15% of the yellow over the canvas.
/// The published comment gray (`#565f89`) is too dark to read on the canvas, so `text_faint` and
/// `run_canceled` take the next lighter gray.
pub(super) fn preset() -> ThemePreset {
    let sunken = rgb(0x0c, 0x0e, 0x14);
    let gray = rgb(0x73, 0x7a, 0xa2);
    let blue = rgb(0x7a, 0xa2, 0xf7);
    let orange = rgb(0xff, 0x9e, 0x64);
    let red = rgb(0xf7, 0x76, 0x8e);
    let text = rgb(0xc0, 0xca, 0xf5);
    let colors = UsineColors {
        sunken,
        panel: rgb(0x16, 0x16, 0x1e),
        canvas: rgb(0x1a, 0x1b, 0x26),
        surface: rgb(0x29, 0x2e, 0x42),
        surface_hover: rgb(0x3b, 0x42, 0x61),
        surface_active: rgb(0x41, 0x48, 0x68),
        text,
        text_secondary: rgb(0xa9, 0xb1, 0xd6),
        text_muted: rgb(0x9a, 0xa5, 0xce),
        text_faint: gray,
        ink_on_accent: sunken,
        accent: blue,
        info: rgb(0x0d, 0xb9, 0xd7),
        run_active: rgb(0x7d, 0xcf, 0xff),
        run_waiting: orange,
        needs_you: orange,
        run_failed: red,
        run_succeeded: rgb(0x9e, 0xce, 0x6a),
        run_canceled: gray,
        warning: rgb(0xe0, 0xaf, 0x68),
        border_subtle: text.alpha(0.09),
        border_input: text.alpha(0.13),
        border_strong: text.alpha(0.20),
        border_overlay: text.alpha(0.15),
        hover_subtle: text.alpha(0.06),
        hover_strong: text.alpha(0.12),
        overlay_scrim: sunken.alpha(0.72),
        shadow: Color::BLACK,
        note_fill: rgb(0x38, 0x31, 0x30),
        brand_tile_bg: rgb(0xe1, 0xe2, 0xe7),
        chart_series: [
            blue,
            orange,
            rgb(0x9d, 0x7c, 0xd8),
            rgb(0x73, 0xda, 0xca),
            red,
            rgb(0x41, 0xa6, 0xb5),
        ],
    };
    ThemePreset::new("tokyo-night", "Tokyo Night", colors)
}
