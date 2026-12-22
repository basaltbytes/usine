//! Conversation rows: each project's under the project, the others in their own section.

use std::collections::HashMap;

use rune::{Align, El, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::ConversationListEntry;
use usine_rune_core::commands::AppCommand;

use super::row::{Section, TreeRow, unread_dot};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::markdown::sanitize_key_segment;

const KEY: &str = "conversations";

/// The conversations by the section that lists them, resolved once for the whole sidebar.
#[derive(Default)]
pub(super) struct Conversations<'a> {
    by_project: HashMap<&'a str, Vec<&'a ConversationListEntry>>,
    /// Scoped to the instance, or to a project that the sidebar doesn't list.
    others: Vec<&'a ConversationListEntry>,
    /// The conversation on the page.
    open: Option<&'a str>,
}

impl<'a> Conversations<'a> {
    pub(super) fn collect(state: &'a AppState) -> Self {
        if !state.shows_conversations() {
            return Self::default();
        }
        let projects = state.ordered_projects();
        let mut by_project: HashMap<&str, Vec<_>> = HashMap::new();
        let mut others = Vec::new();
        for entry in &state.conversations {
            let listed = entry
                .conversation
                .project_scope()
                .filter(|id| projects.iter().any(|project| project.project_id() == *id));
            match listed {
                Some(id) => by_project.entry(id).or_default().push(entry),
                None => others.push(entry),
            }
        }
        Self {
            by_project,
            others,
            open: state.page_conversation(),
        }
    }

    fn of_project(&self, project: &str) -> &[&'a ConversationListEntry] {
        self.by_project.get(project).map_or(&[], Vec::as_slice)
    }

    /// Returns whether the page shows a conversation of `project`.
    pub(super) fn opens(&self, project: &str) -> bool {
        self.of_project(project)
            .iter()
            .any(|entry| self.open == Some(entry.conversation.id.as_str()))
    }

    pub(super) fn unread_in(&self, project: &str) -> bool {
        has_unread(self.of_project(project))
    }

    pub(super) fn unread_in_projects(&self) -> bool {
        self.by_project.values().any(|entries| has_unread(entries))
    }

    pub(super) fn section(&self, state: &AppState, theme: &UsineTheme) -> El {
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
        Section::new(KEY, "Conversations")
            .action(start)
            .unread(has_unread(&self.others))
            .build(state, theme, || {
                if state.conversation_ui.inbox_error.is_some() {
                    return vec![retry_row(theme)];
                }
                self.rows(state, KEY, &self.others, theme, |row| row.nested(0))
            })
    }

    /// The rows of `project`, which `fold_key` folds.
    pub(super) fn project_rows(
        &self,
        state: &AppState,
        project: &str,
        fold_key: &str,
        theme: &UsineTheme,
    ) -> Vec<El> {
        // Among a project's pages, the icon tells its conversations apart.
        let place = |row: TreeRow| row.nested(1).icon(&icons::CONVERSATIONS);
        self.rows(state, fold_key, self.of_project(project), theme, place)
    }

    /// The latest conversations, the open one, and a row that lists more.
    fn rows(
        &self,
        state: &AppState,
        section: &str,
        entries: &[&ConversationListEntry],
        theme: &UsineTheme,
        place: impl Fn(TreeRow) -> TreeRow,
    ) -> Vec<El> {
        let shown = state.sidebar_conversations_shown(section);
        let (latest, older) = entries.split_at(shown.min(entries.len()));
        let is_open =
            |entry: &&&ConversationListEntry| self.open == Some(entry.conversation.id.as_str());
        let mut rows: Vec<El> = latest
            .iter()
            .chain(older.iter().find(is_open))
            .map(|entry| self.row(state, entry, theme, &place))
            .collect();
        if older.iter().any(|entry| !is_open(&entry)) {
            let key = section.to_owned();
            let more = place(TreeRow::new("Show more")).quiet();
            let more = if has_unread(older) {
                more.trailing(unread_dot(theme)).description("Unread")
            } else {
                more
            };
            rows.push(more.build(
                format!("nav-more-{}", sanitize_key_segment(section)),
                theme,
                move |s, _| s.show_more_sidebar_conversations(&key),
            ));
        }
        rows
    }

    fn row(
        &self,
        state: &AppState,
        entry: &ConversationListEntry,
        theme: &UsineTheme,
        place: impl Fn(TreeRow) -> TreeRow,
    ) -> El {
        let conversation = &entry.conversation;
        let id = conversation.id.clone();
        let key = format!("nav-conversation-{}", sanitize_key_segment(&id));
        let age = state.live_clocks.bind_age(
            key.clone(),
            &entry.last_activity,
            state.deterministic_now_ms,
        );
        let (trailing, description) = if entry.unread == Some(true) {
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
        place(TreeRow::new(conversation.title.clone()))
            .selected(self.open == Some(id.as_str()))
            .trailing(trailing)
            .description(description)
            .build(key, theme, move |s, tx| s.show_conversation(id.clone(), tx))
    }
}

fn has_unread(entries: &[&ConversationListEntry]) -> bool {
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
