//! Solarized Light.

use rune::Color;

use super::ThemePreset;
use crate::theme::{UsineColors, rgb};

pub(super) fn preset() -> ThemePreset {
    let base3 = rgb(0xfd, 0xf6, 0xe3);
    let base2 = rgb(0xee, 0xe8, 0xd5);
    let base00 = rgb(0x65, 0x7b, 0x83);
    let base01 = rgb(0x58, 0x6e, 0x75);
    let base02 = rgb(0x07, 0x36, 0x42);
    let orange = rgb(0xcb, 0x4b, 0x16);
    let magenta = rgb(0xd3, 0x36, 0x82);
    let violet = rgb(0x6c, 0x71, 0xc4);
    // Darker than published, in the same hue: yellow, cyan, and green for 3:1 on base2, blue for
    // 4.5:1 under a base3 label, and red to tell a failed run from a waiting one in orange.
    let yellow = rgb(0xa8, 0x7f, 0x00);
    let cyan = rgb(0x15, 0x95, 0x8c);
    let green = rgb(0x7b, 0x8e, 0x00);
    let blue = rgb(0x01, 0x76, 0xbb);
    let red = rgb(0xc6, 0x13, 0x1a);
    let colors = UsineColors {
        sunken: base2,
        // Solarized has two light grounds: `panel` is halfway between them, and the surfaces go
        // on below base2.
        panel: rgb(0xf6, 0xef, 0xdc),
        canvas: base3,
        surface: rgb(0xe3, 0xdc, 0xc7),
        surface_hover: rgb(0xd7, 0xd0, 0xbb),
        surface_active: rgb(0xc9, 0xc1, 0xad),
        text: base02,
        // base01, darkened to read on `surface`.
        text_secondary: rgb(0x4b, 0x61, 0x68),
        text_muted: base01,
        text_faint: base00,
        ink_on_accent: base3,
        accent: blue,
        info: violet,
        run_active: cyan,
        run_waiting: orange,
        needs_you: orange,
        run_failed: red,
        run_succeeded: green,
        run_canceled: base00,
        warning: yellow,
        border_subtle: base02.alpha(0.10),
        border_input: base02.alpha(0.16),
        border_strong: base02.alpha(0.24),
        border_overlay: base02.alpha(0.18),
        hover_subtle: base02.alpha(0.05),
        hover_strong: base02.alpha(0.10),
        // base02 would turn the cream page green.
        overlay_scrim: Color::BLACK.alpha(0.30),
        shadow: base02,
        note_fill: yellow.alpha(0.14),
        brand_tile_bg: Color::WHITE,
        chart_series: [blue, yellow, magenta, cyan, orange, green],
    };
    ThemePreset::new("solarized-light", "Solarized Light", colors)
}
