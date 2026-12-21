//! Full-window screens shown before the application shell opens.

use super::{panel_card, surface_card, usine_mark_badge};
use crate::theme::UsineTheme;
use rune::{El, Icon, ScrollSpec, col, el, icon, row, text};

pub fn gate_card(key: &str, theme: &UsineTheme) -> El {
    panel_card(col(), theme)
        .key(key)
        .w_full()
        .max_w(theme.layout.gate_card_w)
        .padding(24.0)
        .gap(16.0)
}

pub fn gate_screen(key: &str, card: El, theme: &UsineTheme) -> El {
    col()
        .key(key)
        .w_full()
        .h_full()
        .fill(theme.colors.sunken)
        .child(el().w_full().h(36.0).window_drag())
        .child(
            col()
                .w_full()
                .grow(1.0)
                .shrink()
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(
                    col()
                        .w_full()
                        .grow(1.0)
                        .center()
                        .px(24.0)
                        .pb(24.0)
                        .child(card),
                ),
        )
}
pub fn gate_header(
    title: impl Into<String>,
    subtitle: Option<&str>,
    running: bool,
    theme: &UsineTheme,
) -> El {
    let mut copy = col().grow(1.0).shrink().min_w(0.0).gap(3.0).child(
        text(title.into())
            .role("heading")
            .font(theme.heading_xl())
            .color(theme.colors.text)
            .wrap(),
    );
    if let Some(sub) = subtitle
        && !sub.trim().is_empty()
    {
        copy = copy.child(
            text(sub.to_owned())
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap(),
        );
    }
    row()
        .w_full()
        .gap(12.0)
        .center_y()
        .child(usine_mark_badge(48.0, running, theme))
        .child(copy)
}

/// Compact target summary row (`icon + label + mono origin/path`) shared across boot, sign-in,
/// and connection gate cards.
pub fn gate_target_row(glyph: &'static Icon, label: &str, value: &str, theme: &UsineTheme) -> El {
    surface_card(row(), theme)
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(12.0)
        .center_y()
        .child(
            icon(glyph, 15.0)
                .color(theme.colors.text_muted)
                .a11y_hidden(),
        )
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(2.0)
                .child(
                    text(label.to_owned())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_muted),
                )
                .child(
                    text(value.to_owned())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .truncate()
                        .help(value.to_owned()),
                ),
        )
}
