//! Rosé Pine Dawn.

use rune::Color;

use super::ThemePreset;
use crate::theme::{UsineColors, rgb};

// Darker than published, for contrast: iris (`accent`), foam (`info`), gold (`warning`), rose
// (`run_waiting`), subtle (`text_secondary`, `text_muted`), and muted (`text_faint`). Rose is also
// warmer and love (`run_failed`) deeper, to tell them apart, and leaf (`run_succeeded`) is greener,
// to differ from foam. `surface_active` is one step past the published highlights.
pub(super) fn preset() -> ThemePreset {
    let text = rgb(0x46, 0x42, 0x61);
    let text_faint = rgb(0x8a, 0x85, 0x97);
    let ink_on_accent = rgb(0xff, 0xfa, 0xf3);
    let accent = rgb(0x77, 0x5f, 0x91);
    let info = rgb(0x4f, 0x8d, 0x98);
    let run_active = rgb(0x28, 0x69, 0x83);
    let run_waiting = rgb(0xc7, 0x6b, 0x5d);
    let run_succeeded = rgb(0x4d, 0x83, 0x6a);
    let warning = rgb(0xbe, 0x7a, 0x0a);
    let colors = UsineColors {
        sunken: rgb(0xf2, 0xe9, 0xe1),
        panel: rgb(0xf4, 0xed, 0xe8),
        canvas: rgb(0xfa, 0xf4, 0xed),
        surface: rgb(0xdf, 0xda, 0xd9),
        surface_hover: rgb(0xce, 0xca, 0xcd),
        surface_active: rgb(0xbf, 0xba, 0xbf),
        text,
        text_secondary: rgb(0x59, 0x55, 0x74),
        text_muted: rgb(0x6c, 0x68, 0x86),
        text_faint,
        ink_on_accent,
        accent,
        info,
        run_active,
        run_waiting,
        needs_you: run_waiting,
        run_failed: rgb(0xa7, 0x4b, 0x67),
        run_succeeded,
        run_canceled: text_faint,
        warning,
        border_subtle: text.alpha(0.10),
        border_input: text.alpha(0.16),
        border_strong: text.alpha(0.24),
        border_overlay: text.alpha(0.18),
        hover_subtle: text.alpha(0.05),
        hover_strong: text.alpha(0.10),
        overlay_scrim: text.alpha(0.42),
        shadow: text,
        note_fill: rgb(0xea, 0x9d, 0x34).alpha(0.14),
        brand_tile_bg: Color::WHITE,
        chart_series: [
            run_active,
            accent,
            info,
            warning,
            run_succeeded,
            run_waiting,
        ],
    };
    ThemePreset::new("rose-pine-dawn", "Rosé Pine Dawn", colors)
}
