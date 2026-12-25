//! Catppuccin Latte.

use rune::Color;

use super::ThemePreset;
use crate::theme::{UsineColors, rgb};

pub(super) fn preset() -> ThemePreset {
    let sunken = rgb(0xdc, 0xe0, 0xe8);
    let canvas = rgb(0xef, 0xf1, 0xf5);
    let text = rgb(0x4c, 0x4f, 0x69);
    let accent = rgb(0x88, 0x39, 0xef);
    let run_active = rgb(0x1e, 0x66, 0xf5);
    let run_waiting = rgb(0xfe, 0x64, 0x0b);
    let run_succeeded = rgb(0x40, 0xa0, 0x2b);
    let teal = rgb(0x17, 0x92, 0x99);
    let flamingo = rgb(0xdd, 0x78, 0x78);
    let colors = UsineColors {
        sunken,
        panel: rgb(0xe6, 0xe9, 0xef),
        canvas,
        surface: rgb(0xcc, 0xd0, 0xda),
        surface_hover: rgb(0xbc, 0xc0, 0xcc),
        surface_active: rgb(0xac, 0xb0, 0xbe),
        text,
        text_secondary: rgb(0x5c, 0x5f, 0x77),
        text_muted: rgb(0x6c, 0x6f, 0x85),
        text_faint: rgb(0x8c, 0x8f, 0xa1),
        ink_on_accent: canvas,
        accent,
        info: rgb(0x20, 0x9f, 0xb5),
        run_active,
        run_waiting,
        needs_you: run_waiting,
        run_failed: rgb(0xd2, 0x0f, 0x39),
        run_succeeded,
        run_canceled: rgb(0x8c, 0x8f, 0xa1),
        warning: rgb(0xdf, 0x8e, 0x1d),
        border_subtle: text.alpha(0.10),
        border_input: text.alpha(0.16),
        border_strong: text.alpha(0.24),
        border_overlay: text.alpha(0.18),
        hover_subtle: text.alpha(0.05),
        hover_strong: text.alpha(0.10),
        overlay_scrim: text.alpha(0.42),
        shadow: text,
        note_fill: rgb(0xdf, 0x8e, 0x1d).alpha(0.14),
        brand_tile_bg: Color::WHITE,
        chart_series: [
            run_active,
            accent,
            teal,
            run_waiting,
            run_succeeded,
            flamingo,
        ],
    };
    ThemePreset::new("catppuccin-latte", "Catppuccin Latte", colors)
}
