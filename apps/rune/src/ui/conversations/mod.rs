//! Supervisor Conversations UI (`Route::Conversations` split view and slide-over `ConversationPanel`).
//!
//! Essential-mode invariants:
//! - Permission request cards expose **ONLY** `"Allow once"` and `"Deny"` (never standing grants).
//! - Inline Markdown reference chips link **ONLY** loops for configuration names (never agents/workers).

pub(crate) mod attachments;
pub mod composer;
pub mod inbox;
pub mod panel;
pub mod permission;
pub mod thread;

use rune::{El, Key, KeyEvent, Tx, col, icon, row};
use rune_kit::{Button, ButtonVariant, ControlSize};

use crate::state::{AppState, ConversationPanelView, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, repository_mark_with_pixels};

mod usage;

/// Header height of the list pane and of the thread pane. The thread header has a title row and
/// a facts row, so the page's list header uses the same height and their bottom borders meet.
/// The panel shows one pane at a time and keeps the shorter header.
pub(super) const PAGE_HEADER_MIN_H: f32 = 70.0;
pub(super) const PANEL_HEADER_MIN_H: f32 = 52.0;

pub(super) fn header_min_h(in_panel: bool) -> f32 {
    if in_panel {
        PANEL_HEADER_MIN_H
    } else {
        PAGE_HEADER_MIN_H
    }
}

pub fn mount_overlay(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    panel::mount_overlay(state, theme, overlays);
    usage::mount_overlay(state, theme, overlays);
}

/// Full-page split view rendered on `Route::Conversations`.
pub fn view(state: &AppState, theme: &UsineTheme) -> El {
    let left_panel = inbox::inbox_list_pane(state, false, None, theme);
    let right_panel = if state.creating_conversation {
        composer::new_conversation_view(state, false, None, theme)
    } else if let Some(conv) = &state.active_conversation {
        thread::thread_view(state, conv, false, None, theme)
    } else if let Some(loading_id) = state.conversation_ui.thread_loading.as_deref() {
        thread::loading_thread_view(loading_id, false, None, theme)
    } else {
        col()
            .key("conv-empty-main")
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .h_full()
            .padding(24.0)
            .child(empty_state(
                &icons::CONVERSATIONS,
                "No conversation open",
                "Select a conversation from the list, or start a new one with the supervisor.",
                Some(
                    Button::new("New conversation")
                        .icon(&icons::PLUS)
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .on_press(|s: &mut AppState| s.start_new_conversation_view(false))
                        .build(&theme.kit)
                        .key("conv-empty-new-btn"),
                ),
                theme,
            ))
    };

    row()
        .key("conversations-split")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(left_panel)
        .child(right_panel)
}

/// Handles Conversations keyboard navigation (`Escape` back-stepping in panel/page, and `j`/`k`/
/// `ArrowUp`/`ArrowDown`/`Enter` inbox row navigation when no text field holds focus).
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
                state.conversation_ui.selected_conversation_id = state
                    .active_conversation
                    .as_ref()
                    .map(|c| c.conversation.id.clone());
                return true;
            }
        }
    }

    // Inbox list navigation (`j`/`k` and `ArrowUp`/`ArrowDown`) when no composer input is focused.
    let inbox_active = (state.conversation_panel.open
        && state.conversation_panel.view == ConversationPanelView::Inbox)
        || (state.route == Route::Conversations
            && !state.creating_conversation
            && !state.composer_input.focused
            && !state.new_conversation_input.focused);

    if !inbox_active
        || ev.mods.cmd
        || ev.mods.logo
        || ev.mods.ctrl
        || ev.mods.alt
        || state.conversations.is_empty()
    {
        return false;
    }

    let step: i32 = match &ev.key {
        Key::Down => 1,
        Key::Up => -1,
        Key::Text(ch) if ch == "j" => 1,
        Key::Text(ch) if ch == "k" => -1,
        Key::Enter => {
            if let Some(idx) = state.conversation_ui.inbox_focused_index
                && let Some(entry) = state.conversations.get(idx)
            {
                let cid = entry.conversation.id.clone();
                let in_panel = state.conversation_panel.open;
                state.open_conversation_thread(cid, in_panel);
                return true;
            }
            return false;
        }
        _ => return false,
    };

    let len = state.conversations.len();
    let current = state
        .conversation_ui
        .inbox_focused_index
        .or_else(|| {
            let active_id = state
                .active_conversation
                .as_ref()
                .map(|c| c.conversation.id.as_str())?;
            state
                .conversations
                .iter()
                .position(|entry| entry.conversation.id == active_id)
        })
        .unwrap_or(0);

    let next = if step > 0 {
        (current + 1).min(len.saturating_sub(1))
    } else {
        current.saturating_sub(1)
    };
    state.conversation_ui.inbox_focused_index = Some(next);
    if let Some(entry) = state.conversations.get(next) {
        let key = inbox::inbox_row_key(&entry.conversation.id, state.conversation_panel.open);
        tx.keep_on_screen(&key);
    }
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
            .color(theme.colors.subtext0)
            .a11y_hidden()
    } else {
        icon(&icons::OVERVIEW, size)
            .color(theme.colors.subtext0)
            .a11y_hidden()
    }
}
