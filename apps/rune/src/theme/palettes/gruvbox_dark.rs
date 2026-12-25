//! Gruvbox Dark, medium contrast.

use rune::Color;

use super::ThemePreset;
use crate::theme::{UsineColors, rgb};

pub(super) fn preset() -> ThemePreset {
    let dark0_hard = rgb(0x1d, 0x20, 0x21);
    let light0 = rgb(0xfb, 0xf1, 0xc7);
    let gray = rgb(0x92, 0x83, 0x74);
    let red = rgb(0xfb, 0x49, 0x34);
    let green = rgb(0xb8, 0xbb, 0x26);
    let yellow = rgb(0xfa, 0xbd, 0x2f);
    let blue = rgb(0x83, 0xa5, 0x98);
    let purple = rgb(0xd3, 0x86, 0x9b);
    let aqua = rgb(0x8e, 0xc0, 0x7c);
    let orange = rgb(0xfe, 0x80, 0x19);
    let neutral_green = rgb(0x98, 0x97, 0x1a);
    let neutral_blue = rgb(0x45, 0x85, 0x88);
    let colors = UsineColors {
        sunken: dark0_hard,
        // Not published, like `note_fill`: halfway between dark0_hard and dark0.
        panel: rgb(0x22, 0x23, 0x23),
        canvas: rgb(0x28, 0x28, 0x28),
        surface: rgb(0x3c, 0x38, 0x36),
        surface_hover: rgb(0x50, 0x49, 0x45),
        surface_active: rgb(0x66, 0x5c, 0x54),
        text: rgb(0xeb, 0xdb, 0xb2),
        text_secondary: rgb(0xd5, 0xc4, 0xa1),
        text_muted: rgb(0xa8, 0x99, 0x84),
        text_faint: gray,
        ink_on_accent: dark0_hard,
        accent: orange,
        info: aqua,
        run_active: blue,
        // Orange is the accent and yellow the warning.
        run_waiting: purple,
        needs_you: purple,
        run_failed: red,
        run_succeeded: green,
        run_canceled: gray,
        warning: yellow,
        // White turns cold next to the warm surfaces.
        border_subtle: light0.alpha(0.07),
        border_input: light0.alpha(0.10),
        border_strong: light0.alpha(0.16),
        border_overlay: light0.alpha(0.12),
        hover_subtle: light0.alpha(0.05),
        hover_strong: light0.alpha(0.10),
        overlay_scrim: dark0_hard.alpha(0.72),
        shadow: Color::BLACK,
        note_fill: rgb(0x41, 0x3a, 0x29),
        brand_tile_bg: light0,
        chart_series: [blue, orange, neutral_green, purple, yellow, neutral_blue],
    };
    ThemePreset::new("gruvbox-dark", "Gruvbox Dark", colors)
}
