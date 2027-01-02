//! The sidebar's own entries.

use rune::{El, text};

use super::row::TreeRow;
use super::{conversations, instance, projects};
use crate::commands::ids;
use crate::slots::Entry;
use crate::state::{AppState, CONVERSATIONS, INSTANCE, PROJECTS, Route};
use crate::theme::icons;
use crate::ui::components::count_pill;

/// The entries that scroll.
pub(crate) fn entries() -> Vec<Entry<El>> {
    vec![
        Entry::new("new-conversation", new_conversation)
            .at(10)
            .visible(|s| s.shows_conversations() && s.can_start_conversation()),
        Entry::new("overview", overview).at(20),
        Entry::new("setup", setup)
            .at(30)
            .visible(|s| s.in_setup() || s.route == Route::Setup),
        Entry::new(CONVERSATIONS, conversations::section)
            .at(50)
            .visible(AppState::shows_conversations),
        Entry::new(PROJECTS, projects::section)
            .at(60)
            .visible(projects::shows),
    ]
}

/// The entries that stay at the bottom, above the account row.
pub(crate) fn bottom_entries() -> Vec<Entry<El>> {
    vec![
        Entry::new(INSTANCE, instance::section)
            .at(10)
            .visible(instance::shows),
    ]
}

fn new_conversation(state: &AppState) -> El {
    let composing = state.route == Route::Conversations && state.page_conversation().is_none();
    TreeRow::new("New conversation")
        .icon(&icons::PLUS)
        .shortcut(state.chord(ids::CONVERSATION_NEW))
        .selected(composing)
        .build("nav-new-conversation", &state.theme, ids::CONVERSATION_NEW)
}

fn overview(state: &AppState) -> El {
    let theme = &state.theme;
    let needs = state.needs_you_total();
    let row = TreeRow::new("Overview");
    let row = if needs > 0 {
        let count = count_pill(needs, theme.colors.needs_you, true, theme);
        row.trailing(count.a11y_hidden())
    } else {
        row.detail(text("0"))
    };
    row.icon(&icons::OVERVIEW)
        .selected(state.route == Route::Overview)
        .description(format!("{needs} need attention"))
        .build_page("nav-overview", state, ids::NAV_OVERVIEW)
}

fn setup(state: &AppState) -> El {
    TreeRow::new("Setup")
        .icon(&icons::SPARKLES)
        .selected(state.route == Route::Setup)
        .build_page("nav-setup", state, ids::NAV_SETUP)
}
