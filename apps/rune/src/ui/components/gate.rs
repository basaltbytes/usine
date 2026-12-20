//! Full-window gate screens shown before the application shell opens.

use rune::{El, Icon, ScrollSpec, col, el, icon, row, text};

use crate::theme::UsineTheme;
use crate::ui::components::brand::usine_mark_badge;

pub fn gate_card(key: &str, theme: &UsineTheme) -> El {
    col()
        .key(key)
        .w_full()
        .max_w(theme.layout.gate_card_w)
        .padding(24.0)
        .gap(16.0)
        .radius(theme.kit.radius.lg)
        .fill(theme.colors.panel)
        .border(1.0, theme.colors.border_subtle)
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

/// Standard gate card header pairing the `48px` Usine mark badge with a heading and optional
/// concise subtitle.
pub fn gate_header(
    title: impl Into<String>,
    subtitle: Option<&str>,
    running: bool,
    theme: &UsineTheme,
) -> El {
    let mut copy = col().grow(1.0).shrink().min_w(0.0).gap(3.0).child(
        text(title.into())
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
        .gap(14.0)
        .center_y()
        .child(usine_mark_badge(48.0, running, theme))
        .child(copy)
}

/// Compact target summary row (`icon + label + mono origin/path`) shared across boot, sign-in,
/// and connection gate cards.
pub fn gate_target_row(glyph: &'static Icon, label: &str, value: &str, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .px(12.0)
        .py(10.0)
        .gap(10.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.canvas)
        .border(1.0, theme.colors.border_subtle)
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
