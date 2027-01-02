//! Supervisor Conversations UI (`Route::Conversations` and the slide-over `ConversationPanel`).
//!
//! Essential-mode invariants:
//! - Permission request cards expose **ONLY** `"Allow once"` and `"Deny"` (never standing grants).
//! - Inline Markdown reference chips link **ONLY** loops for configuration names (never agents/workers).

pub(crate) mod attachments;
pub mod composer;
pub mod inbox;
pub(crate) mod menu;
pub mod panel;
pub mod permission;
pub(crate) mod runs_on;
pub mod thread;

use rune::{El, Key, KeyEvent, Tx, col, icon, row, text};

use crate::state::{AppState, ConversationPanelView, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{page_heading, repository_mark_with_pixels};

mod usage;

pub fn mount_overlay(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    panel::mount_overlay(state, theme, overlays);
    usage::mount_overlay(state, theme, overlays);
}

fn panel_header(
    title: &str,
    leading: Option<El>,
    meta: Option<El>,
    actions: Option<El>,
    theme: &UsineTheme,
) -> El {
    col()
        .w_full()
        .shrink_by(0.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .px(16.0)
        .py(12.0)
        .gap(6.0)
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .children(leading)
                .child(
                    text(title.to_owned())
                        .truncate()
                        .font(theme.heading_lg())
                        .color(theme.colors.text)
                        .grow(1.0)
                        .min_w(0.0),
                )
                .children(actions),
        )
        .children(meta)
}

/// The centered column that the page's title, messages, and composer share.
fn page_column(theme: &UsineTheme) -> El {
    col()
        .w_full()
        .max_w(theme.layout.conversation_max_w)
        .self_center()
        .px(theme.layout.page_pad_x)
}

/// The title scrolls with the messages, so it belongs inside the page's scroll viewport.
fn page_title(title: &str, meta: Option<El>, theme: &UsineTheme) -> El {
    page_column(theme)
        .pt(theme.layout.page_pad_y)
        .pb(14.0)
        .child(page_heading(
            text(title.to_owned()).wrap(),
            None,
            meta,
            None,
            theme,
        ))
}

/// Renders `Route::Conversations`: the selected conversation, or the composer for a new one.
pub fn view(state: &AppState, theme: &UsineTheme) -> El {
    let Some(id) = state.page_conversation() else {
        return composer::new_conversation_view(state, false, None, theme);
    };
    match state
        .active_conversation
        .as_ref()
        .filter(|conv| conv.conversation.id == id && state.conversation_error(id).is_none())
    {
        Some(conv) => thread::thread_view(state, conv, false, None, theme),
        None => thread::pending_thread_view(state, id, false, None, theme),
    }
}

/// Handles Conversations keyboard navigation (`Escape` back-stepping in panel/page, and `j`/`k`/
/// `ArrowUp`/`ArrowDown`/`Enter` row navigation in the panel's inbox).
pub fn handle_key(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if ev.key == Key::Escape {
        if state.conversation_panel.open {
            if state.conversation_ui.confirm_cancel_turn.is_some() {
                state.conversation_ui.confirm_cancel_turn = None;
                return true;
            }
            match &state.conversation_panel.view {
                ConversationPanelView::Thread(_) | ConversationPanelView::New => {
                    state.return_panel_to_inbox();
                    return true;
                }
                ConversationPanelView::Inbox => {
                    state.close_conversation_panel();
                    return true;
                }
            }
        }
        if state.route == Route::Conversations {
            if state.conversation_ui.confirm_cancel_turn.is_some() {
                state.conversation_ui.confirm_cancel_turn = None;
                return true;
            }
            if state.creating_conversation {
                state.creating_conversation = false;
                state.new_conversation_input.focused = false;
                state.resume_conversation();
                return true;
            }
        }
    }

    let inbox_active = state.conversation_panel.open
        && state.conversation_panel.view == ConversationPanelView::Inbox;

    if !inbox_active || ev.mods.cmd || ev.mods.logo || ev.mods.ctrl || ev.mods.alt {
        return false;
    }

    let listed = state.listed_conversations();
    if listed.is_empty() {
        return false;
    }

    let step: i32 = match &ev.key {
        Key::Down => 1,
        Key::Up => -1,
        Key::Text(ch) if ch == "j" => 1,
        Key::Text(ch) if ch == "k" => -1,
        Key::Enter => {
            if let Some(idx) = state.conversation_ui.inbox_focused_index
                && let Some(entry) = listed.get(idx)
            {
                let cid = entry.conversation.id.clone();
                state.open_conversation_thread(cid, true);
                return true;
            }
            return false;
        }
        _ => return false,
    };

    let last = listed.len() - 1;
    let current = state.conversation_ui.inbox_focused_index.or_else(|| {
        let active_id = state
            .active_conversation
            .as_ref()
            .map(|c| c.conversation.id.as_str())?;
        listed
            .iter()
            .position(|entry| entry.conversation.id == active_id)
    });

    let next = match current {
        Some(current) if step > 0 => (current + 1).min(last),
        Some(current) => current.saturating_sub(1).min(last),
        None if step > 0 => 0,
        None => last,
    };
    let key = inbox::inbox_row_key(&listed[next].conversation.id);
    state.conversation_ui.inbox_focused_index = Some(next);
    tx.scroll_into_view_in(inbox::LIST_SCROLL, key);
    true
}

/// Resolves the human-readable scope name for `project_scope` (`"Instance"` when `None`).
pub fn scope_display_name(state: &AppState, project_scope: Option<&str>) -> String {
    match project_scope {
        Some(pid) => state
            .project_by_id(pid)
            .map(|p| p.display_name().to_owned())
            .unwrap_or_else(|| pid.to_owned()),
        None => "Instance".to_owned(),
    }
}

/// Resolves the primary `owner/repo` string for `project_scope`, when scoped to a known project.
pub fn scope_repository<'a>(state: &'a AppState, project_scope: Option<&str>) -> Option<&'a str> {
    let pid = project_scope?;
    state.project_by_id(pid).map(|p| p.repository.as_str())
}

/// Renders the project's GitHub owner avatar / repository mark, or the Instance icon when `None`.
pub fn scope_mark_el(
    state: &AppState,
    project_scope: Option<&str>,
    size: f32,
    theme: &UsineTheme,
) -> El {
    if let Some(repo) = scope_repository(state, project_scope) {
        repository_mark_with_pixels(repo, size, state.owner_avatar_pixels(repo), theme)
    } else if project_scope.is_some() {
        icon(&icons::BOARD, size)
            .color(theme.colors.text_muted)
            .a11y_hidden()
    } else {
        icon(&icons::CONVERSATIONS, size)
            .color(theme.colors.text_muted)
            .a11y_hidden()
    }
}

#[cfg(test)]
mod tests;
