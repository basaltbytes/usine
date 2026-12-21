use rune::{Color, El, row, text};
use usine_rune_core::api::types::LabelView;
use usine_rune_core::flow::{label_text_color_rgb, parse_hex_rgb};

use crate::theme::{UsineTheme, rgb};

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

/// Renders a GitHub label chip with sRGB-composited fill, border, and luminance-lifted ink.
pub fn github_label_chip(name: &str, hex_color: Option<&str>, theme: &UsineTheme) -> El {
    github_label_chip_with_max_w(name, hex_color, None, theme)
}

/// Renders a GitHub label chip with an optional horizontal text cap (for inline Markdown badges
/// inside narrow containers and table cells).
pub fn github_label_chip_with_max_w(
    name: &str,
    hex_color: Option<&str>,
    max_text_w: Option<f32>,
    theme: &UsineTheme,
) -> El {
    let build_label_text = |color: Color| {
        let mut t = text(name.to_owned())
            .font(theme.kit.ty.small_medium)
            .color(color);
        if let Some(cap) = max_text_w {
            t = t.max_w(cap).truncate().shrink().min_w(0.0);
        }
        t
    };

    if let Some(raw_hex) = hex_color
        && let Some((r, g, b)) = parse_hex_rgb(raw_hex)
    {
        let raw = rgb(r, g, b);
        let (tr, tg, tb) = label_text_color_rgb(raw_hex);
        let ink = rgb(tr, tg, tb);
        return row()
            .h(20.0)
            .px(6.0)
            .center_y()
            .justify_center()
            .radius(999.0)
            .fill(raw.alpha(0.122))
            .border(1.0, theme.colors.border_strong)
            .child(build_label_text(ink));
    }

    row()
        .h(20.0)
        .px(6.0)
        .center_y()
        .justify_center()
        .radius(999.0)
        .fill(theme.colors.surface)
        .border(1.0, theme.colors.border_subtle)
        .child(build_label_text(theme.colors.text_secondary))
}
