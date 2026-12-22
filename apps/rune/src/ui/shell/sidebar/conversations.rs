//! Conversation rows: instance-wide ones in their own section, the others under their project.

use rune::{El, el};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::ConversationListEntry;
use usine_rune_core::commands::AppCommand;

use super::row::{Section, TreeRow, detail};
use crate::state::{AppState, elapsed_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::markdown::sanitize_key_segment;

pub(super) fn section(state: &AppState, theme: &UsineTheme) -> El {
    let start = state.can_start_conversation().then(|| {
        IconButton::new(&icons::PLUS)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("New conversation")
            .help("New conversation")
            .on_press_tx(AppState::compose_instance_conversation)
            .build(&theme.kit)
            .key("nav-start-conversation")
    });
    Section::new("conversations", "Conversations")
        .action(start)
        .build(state, theme, || {
            if state.conversation_ui.inbox_error.is_some() {
                return vec![retry_row(theme)];
            }
            rows(state, None, theme)
        })
}

/// Rows for the conversations scoped to `project`, or to the whole instance for `None`.
pub(super) fn rows(state: &AppState, project: Option<&str>, theme: &UsineTheme) -> Vec<El> {
    state
        .conversations
        .iter()
        .filter(|entry| entry.conversation.project_scope() == project)
        .map(|entry| conversation_row(state, entry, theme))
        .collect()
}

fn conversation_row(state: &AppState, entry: &ConversationListEntry, theme: &UsineTheme) -> El {
    let conversation = &entry.conversation;
    let id = conversation.id.clone();
    let age = elapsed_label(&entry.last_activity);
    let (trailing, description) = if entry.unread == Some(true) {
        let dot = el()
            .size(7.0, 7.0)
            .radius(999.0)
            .shrink_by(0.0)
            .fill(theme.colors.accent)
            .a11y_hidden();
        (dot, "Unread".to_owned())
    } else {
        (detail(age.clone(), theme), age)
    };
    let row = TreeRow::new(conversation.title.clone());
    // Among a project's pages, the icon tells its conversations apart.
    let row = if conversation.is_instance_scope() {
        row.nested(0)
    } else {
        row.nested(1).icon(&icons::CONVERSATIONS)
    };
    row.selected(state.page_conversation() == Some(id.as_str()))
        .trailing(trailing)
        .description(description)
        .build(
            format!("nav-conversation-{}", sanitize_key_segment(&id)),
            theme,
            move |s, tx| s.show_conversation(id.clone(), tx),
        )
}

fn retry_row(theme: &UsineTheme) -> El {
    TreeRow::new("Retry").nested(0).icon(&icons::REFRESH).build(
        "nav-conversations-retry".to_owned(),
        theme,
        |s: &mut AppState, _| {
            s.conversation_ui.inbox_error = None;
            s.conversation_ui.inbox_loading = true;
            s.send(AppCommand::RefreshConversations);
        },
    )
}
