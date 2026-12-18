//! Full-window screens shown before the application shell opens.

use crate::theme::UsineTheme;
use rune::{El, ScrollSpec, col, el};

pub fn gate_card(key: &str, theme: &UsineTheme) -> El {
    col()
        .key(key)
        .w_full()
        .max_w(520.0)
        .padding(24.0)
        .gap(16.0)
        .radius(theme.kit.radius.lg)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
}

pub fn gate_screen(key: &str, card: El, theme: &UsineTheme) -> El {
    col()
        .key(key)
        .w_full()
        .h_full()
        .fill(theme.colors.crust)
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
