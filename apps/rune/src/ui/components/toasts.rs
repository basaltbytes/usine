//! Floating dismissible toast stack rendered in the shell overlay layer.

use rune::{El, icon};
use rune_kit::toast_stack::VISIBLE as MAX_VISIBLE_TOASTS;
use rune_kit::{Toast, ToastRegion};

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
        let item = Toast::new(format!("toast-{id}"), toast.title.clone())
            .wrap_title(true)
            .role(if toast.is_error { "alert" } else { "status" })
            .lead(icon(glyph, 16.0).color(tone))
            .on_hover_change(move |s: &mut AppState, inside, tx| {
                s.handle_toast_hover(id, inside, tx);
                tx.live_only();
            })
            .on_focus_within_change(move |s: &mut AppState, focused, tx| {
                s.handle_toast_focus_within(id, focused, tx);
                tx.live_only();
            })
            .on_close(move |s: &mut AppState| s.dismiss_toast(id))
            .build(&theme.kit);
        region = region.toast(item);
    }
    Some(region.build(&theme.kit))
}
