//! Catppuccin Mocha.

use rune::Color;

use super::ThemePreset;
use crate::theme::{UsineColors, rgb};

pub(super) fn preset() -> ThemePreset {
    let sunken = rgb(0x11, 0x11, 0x1b);
    let accent = rgb(0xcb, 0xa6, 0xf7);
    let run_active = rgb(0x89, 0xb4, 0xfa);
    let run_waiting = rgb(0xfa, 0xb3, 0x87);
    let run_succeeded = rgb(0xa6, 0xe3, 0xa1);
    let teal = rgb(0x94, 0xe2, 0xd5);
    let flamingo = rgb(0xf2, 0xcd, 0xcd);
    let colors = UsineColors {
        sunken,
        panel: rgb(0x18, 0x18, 0x25),
        canvas: rgb(0x1e, 0x1e, 0x2e),
        surface: rgb(0x31, 0x32, 0x44),
        surface_hover: rgb(0x45, 0x47, 0x5a),
        surface_active: rgb(0x58, 0x5b, 0x70),
        text: rgb(0xcd, 0xd6, 0xf4),
        text_secondary: rgb(0xba, 0xc2, 0xde),
        text_muted: rgb(0xa6, 0xad, 0xc8),
        text_faint: rgb(0x6c, 0x70, 0x86),
        ink_on_accent: sunken,
        accent,
        info: rgb(0x74, 0xc7, 0xec),
        run_active,
        run_waiting,
        needs_you: run_waiting,
        run_failed: rgb(0xf3, 0x8b, 0xa8),
        run_succeeded,
        run_canceled: rgb(0x6c, 0x70, 0x86),
        warning: rgb(0xf9, 0xe2, 0xaf),
        border_subtle: Color::WHITE.alpha(0.07),
        border_input: Color::WHITE.alpha(0.10),
        border_strong: Color::WHITE.alpha(0.16),
        border_overlay: Color::WHITE.alpha(0.12),
        hover_subtle: Color::WHITE.alpha(0.05),
        hover_strong: Color::WHITE.alpha(0.10),
        overlay_scrim: sunken.alpha(0.72),
        shadow: Color::BLACK,
        note_fill: rgb(0x3a, 0x35, 0x2b),
        brand_tile_bg: rgb(0xef, 0xf1, 0xf5),
        chart_series: [
            run_active,
            accent,
            teal,
            run_waiting,
            run_succeeded,
            flamingo,
        ],
    };
    ThemePreset::new("catppuccin-mocha", "Catppuccin Mocha", colors)
}
