//! Floating dismissible toast stack rendered in the shell overlay layer.

use rune::{Edge, El, Spring, TextStyle, Transition, col, el, icon, row, text};
use rune_kit::headless::Toast;
use rune_kit::toast_stack::VISIBLE as MAX_VISIBLE_TOASTS;
use rune_kit::{Kit, ToastRegion};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};

/// Floating dismissible toast stack rendered in the overlay layer with auto-dismissal and
/// zero-rebuild hover / focus-within timer pause. `bottom` is its distance from the window's edge.
pub fn toast_stack_overlay(state: &AppState, bottom: f32, theme: &UsineTheme) -> Option<El> {
    let entries = state.toast_stack.entries();
    if entries.is_empty() {
        return None;
    }
    let start = entries.len().saturating_sub(MAX_VISIBLE_TOASTS);
    let mut region = ToastRegion::new().pin(None, None, Some(20.0), Some(bottom));
    for entry in &entries[start..] {
        let id = entry.id;
        let toast = &entry.options;
        let glyph = if toast.is_error {
            &icons::ALERT
        } else {
            &icons::CHECK
        };
        let tone = if toast.is_error {
            theme.colors.run_failed
        } else {
            theme.colors.run_succeeded
        };
        let content = toast_surface(
            &toast.title,
            icon(glyph, 16.0).color(tone),
            move |s| s.dismiss_toast(id),
            &theme.kit,
        );
        let item = Toast::new(format!("toast-{id}"))
            .role(if toast.is_error { "alert" } else { "status" })
            .label(toast.title.clone())
            .content(content)
            .on_hover_change(move |s: &mut AppState, inside, tx| {
                s.handle_toast_hover(id, inside, tx);
                tx.live_only();
            })
            .on_focus_within_change(move |s: &mut AppState, focused, tx| {
                s.handle_toast_focus_within(id, focused, tx);
                tx.live_only();
            })
            .build()
            .transition(Transition::move_edge(Edge::Bottom))
            .motion(Spring::new(0.28, 0.0));
        region = region.toast(item);
    }
    Some(region.build(&theme.kit))
}

/// The look of `rune_kit::Toast`, whose title runs out of the toast at a word wider than it.
fn toast_surface(title: &str, mark: El, on_close: impl Fn(&mut AppState) + 'static, k: &Kit) -> El {
    let close = k.interactive(
        k.focus_ring(
            row()
                .key("close")
                .role("button")
                .label(rune::labels::label(rune::Label::Close))
                .size(20.0, 20.0)
                .center()
                .shrink_by(0.0)
                .radius(k.radius.xs)
                .focusable(true)
                .child(icon(k.glyph.close, 16.0).color(k.c.icon_muted)),
            2.0,
            0.0,
        ),
    );
    let title = text(title.to_owned())
        .key("title")
        .font(TextStyle {
            line_height: 20.0,
            ..k.ty.ui_medium
        })
        .color(k.c.text_base)
        .wrap_anywhere()
        .w_full()
        .a11y_hidden();
    let line = row()
        .key("top")
        .w_full()
        .gap(12.0)
        .items_start()
        .child(
            el().key("icon")
                .size(16.0, 20.0)
                .center()
                .shrink_by(0.0)
                .child(mark)
                .a11y_hidden(),
        )
        .child(
            col()
                .key("content")
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(title),
        )
        .child(close.on_press(on_close));
    k.elevate(
        col()
            .w(320.0)
            .padding(12.0)
            .radius(k.radius.md)
            .fill(k.c.layer_01),
        &k.elevation.floating,
    )
    .child(line)
}
