//! The Conversations section: every conversation, whatever its scope, latest first.

use rune::{Align, El, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::{ConversationListEntry, ProjectView};
use usine_rune_core::commands::AppCommand;

use super::row::{Section, TreeRow, unread_dot};
use crate::state::{AppState, CONVERSATIONS};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::repository_mark_with_pixels;
use crate::ui::live_clock::LiveClockKind;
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
    Section::new(CONVERSATIONS, "Conversations")
        .action(start)
        .unread(has_unread(&state.conversations))
        .build(state, theme, || {
            if state.conversation_ui.inbox_error.is_some() {
                return vec![retry_row(theme)];
            }
            rows(state, theme)
        })
}

/// The latest conversations, the open one, and a row that lists more.
fn rows(state: &AppState, theme: &UsineTheme) -> Vec<El> {
    let entries = &state.conversations;
    let shown = state.sidebar_conversations_shown();
    let (latest, older) = entries.split_at(shown.min(entries.len()));
    let open = state.page_conversation();
    let is_open = |entry: &&ConversationListEntry| open == Some(entry.conversation.id.as_str());
    let projects = state.ordered_projects();
    let mut rows: Vec<El> = latest
        .iter()
        .chain(older.iter().find(is_open))
        .map(|entry| conversation_row(state, entry, is_open(&entry), &projects, theme))
        .collect();
    if older.iter().any(|entry| !is_open(&entry)) {
        let mut more = TreeRow::new("Show more").nested(0).quiet();
        if tells_projects_apart(&projects) {
            // Leaves the space of the marks above it.
            more = more.icon(&icons::CONVERSATIONS);
        }
        if has_unread(older) {
            more = more.trailing(unread_dot(theme)).description("Unread");
        }
        rows.push(
            more.build("nav-more-conversations".to_owned(), theme, |s, _| {
                s.show_more_sidebar_conversations();
            }),
        );
    }
    rows
}

fn conversation_row(
    state: &AppState,
    entry: &ConversationListEntry,
    selected: bool,
    projects: &[&ProjectView],
    theme: &UsineTheme,
) -> El {
    let conversation = &entry.conversation;
    let id = conversation.id.clone();
    let key = format!("nav-conversation-{}", sanitize_key_segment(&id));
    let age = state.live_clocks.bind_age(
        key.clone(),
        &entry.last_activity,
        state.deterministic_now_ms,
    );
    let (trailing, mut description) = if entry.unread == Some(true) {
        (unread_dot(theme), "Unread".to_owned())
    } else {
        let label = text(LiveClockKind::BoardElapsed.placeholder())
            .align(Align::End)
            .font(theme.tabular_xs())
            .color(theme.colors.text_faint)
            .shrink_by(0.0)
            .live_text(&age)
            .a11y_hidden();
        (label, age.get().to_string())
    };
    let mut row = TreeRow::new(conversation.title.clone()).nested(0);
    if tells_projects_apart(projects) {
        let project = conversation
            .project_scope()
            .and_then(|id| projects.iter().find(|project| project.project_id() == id));
        row = if let Some(project) = project {
            let name = project.display_name();
            description = format!("{name}, {description}");
            row.mark(
                repository_mark_with_pixels(
                    &project.repository,
                    16.0,
                    state.owner_avatar_pixels(&project.repository),
                    theme,
                )
                .help(name),
            )
        } else {
            row.icon(&icons::CONVERSATIONS)
        };
    }
    row.selected(selected)
        .trailing(trailing)
        .description(description)
        .build(key, theme, move |s, tx| s.show_conversation(id.clone(), tx))
}

/// Whether a conversation shows its project: with a single project, every mark is the same.
fn tells_projects_apart(projects: &[&ProjectView]) -> bool {
    projects.len() > 1
}

fn has_unread(entries: &[ConversationListEntry]) -> bool {
    entries.iter().any(|entry| entry.unread == Some(true))
}

fn retry_row(theme: &UsineTheme) -> El {
    TreeRow::new("Retry")
        .nested(0)
        .icon(&icons::REFRESH)
        .not_loaded(theme)
        .build(
            "nav-conversations-retry".to_owned(),
            theme,
            |s: &mut AppState, _| {
                s.conversation_ui.inbox_error = None;
                s.conversation_ui.inbox_loading = true;
                s.send(AppCommand::RefreshConversations);
            },
        )
}
