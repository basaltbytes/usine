//! Nord.
//!
//! Not in the published palette: `sunken` and `panel` go below `nord0`, and `text_muted` fills the
//! gap between `nord3` and `nord4`. `text_faint` and `run_canceled` are the brightest comment color
//! of Nord's Vim port, because `nord3` can't be read on `nord0`. `run_failed` is `nord11`, lighter
//! for small text and pinker to stay apart from `nord12`. `note_fill` is a dark tint of `nord13`.

use rune::Color;

use super::ThemePreset;
use crate::theme::{UsineColors, rgb};

pub(super) fn preset() -> ThemePreset {
    let sunken = rgb(0x22, 0x27, 0x30);
    let bright_comment = rgb(0x7b, 0x88, 0xa1);
    let nord0 = rgb(0x2e, 0x34, 0x40);
    let nord6 = rgb(0xec, 0xef, 0xf4);
    let nord8 = rgb(0x88, 0xc0, 0xd0);
    let nord10 = rgb(0x5e, 0x81, 0xac);
    let nord12 = rgb(0xd0, 0x87, 0x70);
    let nord13 = rgb(0xeb, 0xcb, 0x8b);
    let nord14 = rgb(0xa3, 0xbe, 0x8c);
    let nord15 = rgb(0xb4, 0x8e, 0xad);
    let colors = UsineColors {
        sunken,
        panel: rgb(0x29, 0x2e, 0x39),
        canvas: nord0,
        surface: rgb(0x3b, 0x42, 0x52),
        surface_hover: rgb(0x43, 0x4c, 0x5e),
        surface_active: rgb(0x4c, 0x56, 0x6a),
        text: nord6,
        text_secondary: rgb(0xd8, 0xde, 0xe9),
        text_muted: rgb(0xae, 0xb8, 0xc9),
        text_faint: bright_comment,
        ink_on_accent: nord0,
        accent: nord8,
        info: rgb(0x8f, 0xbc, 0xbb),
        run_active: rgb(0x81, 0xa1, 0xc1),
        run_waiting: nord12,
        needs_you: nord12,
        run_failed: rgb(0xce, 0x64, 0x78),
        run_succeeded: nord14,
        run_canceled: bright_comment,
        warning: nord13,
        border_subtle: Color::WHITE.alpha(0.07),
        border_input: Color::WHITE.alpha(0.10),
        border_strong: Color::WHITE.alpha(0.16),
        border_overlay: Color::WHITE.alpha(0.12),
        hover_subtle: Color::WHITE.alpha(0.05),
        hover_strong: Color::WHITE.alpha(0.10),
        overlay_scrim: sunken.alpha(0.72),
        shadow: Color::BLACK,
        note_fill: rgb(0x4a, 0x48, 0x46),
        brand_tile_bg: nord6,
        chart_series: [nord8, nord13, nord15, nord14, nord12, nord10],
    };
    ThemePreset::new("nord", "Nord", colors)
}
