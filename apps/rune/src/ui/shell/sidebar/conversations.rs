//! The Conversations section: every conversation, whatever its scope, latest first.

use rune::{Align, El, Tx, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::{ConversationListEntry, ProjectView};

use super::row::{Section, TreeRow, sub_label, unread_dot};
use crate::commands::ids;
use crate::state::{AppState, CONVERSATIONS, ConversationList};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{repository_mark_with_pixels, state_dot, with_shortcut_help};
use crate::ui::conversations::menu;
use crate::ui::live_clock::LiveClockKind;
use crate::ui::markdown::sanitize_key_segment;

pub(super) fn section(state: &AppState) -> El {
    let theme = &state.theme;
    let start = state.can_start_conversation().then(|| {
        let button = IconButton::new(&icons::PLUS)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("New conversation")
            .help("New conversation")
            .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                s.run_command(ids::CONVERSATION_NEW_INSTANCE, tx);
            })
            .build(&theme.kit)
            .key("nav-start-conversation");
        let chord = state.chord(ids::CONVERSATION_NEW_INSTANCE);
        with_shortcut_help(button, chord)
    });
    let filter = menu::filter_button(state, ConversationList::Sidebar, ControlSize::Small);
    Section::new(CONVERSATIONS, "Conversations")
        .action(start)
        .pinned_action(filter)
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
    let entries = state.listed_conversations();
    if entries.is_empty() && !state.conversations.is_empty() {
        return vec![sub_label("No conversations", theme)];
    }
    let shown = state.sidebar_conversations_shown();
    let (latest, older) = entries.split_at(shown.min(entries.len()));
    let open = state.shown_conversation();
    let is_open = |entry: &ConversationListEntry| open == Some(entry.conversation.id.as_str());
    // A conversation in the panel leaves the selection on the page under it.
    let page = state.page_conversation();
    let on_page = |entry: &ConversationListEntry| page == Some(entry.conversation.id.as_str());
    let projects = state.ordered_projects();
    let mut rows: Vec<El> = latest
        .iter()
        .chain(older.iter().find(|entry| is_open(entry)))
        .map(|entry| conversation_row(state, entry, on_page(entry), &projects, theme))
        .collect();
    if older.iter().any(|entry| !is_open(entry)) {
        let mut more = TreeRow::new("Show more").nested(0).quiet();
        if tells_projects_apart(&projects) {
            // Leaves the space of the marks above it.
            more = more.icon(&icons::CONVERSATIONS);
        }
        if has_unread(older.iter().copied()) {
            more = more.trailing(unread_dot(theme)).description("Unread");
        }
        rows.push(more.build("nav-more-conversations", theme, ids::CONVERSATION_SHOW_MORE));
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
    let (trailing, mut description) = if entry.is_running() {
        (state_dot("Running", theme), "Running".to_owned())
    } else if entry.unread == Some(true) {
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
    let trailing = match menu::archive_button(state, entry, ConversationList::Sidebar) {
        Some(archive) => menu::swap_on_hover(trailing, archive, false),
        None => trailing,
    };
    let row = row
        .selected(selected)
        .lit(menu::row_menu_open(state, &id))
        .trailing(trailing)
        .description(description)
        .build(key, theme, ids::CONVERSATION_OPEN.on(id));
    menu::with_menu(row, entry, theme)
}

/// Whether a conversation shows its project: with a single project, every mark is the same.
fn tells_projects_apart(projects: &[&ProjectView]) -> bool {
    projects.len() > 1
}

fn has_unread<'a>(entries: impl IntoIterator<Item = &'a ConversationListEntry>) -> bool {
    entries.into_iter().any(|entry| entry.unread == Some(true))
}

fn retry_row(theme: &UsineTheme) -> El {
    TreeRow::new("Retry")
        .nested(0)
        .icon(&icons::REFRESH)
        .not_loaded(theme)
        .build("nav-conversations-retry", theme, ids::CONVERSATION_REFRESH)
}
