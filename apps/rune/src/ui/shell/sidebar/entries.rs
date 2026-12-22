//! The sidebar's own entries.

use rune::El;

use super::row::{TreeRow, detail};
use super::{conversations, instance, projects, running};
use crate::commands::ids;
use crate::slots::Entry;
use crate::state::{AppState, CONVERSATIONS, RUNNING, Route};
use crate::theme::icons;
use crate::ui::components::count_pill;

pub(crate) fn entries() -> Vec<Entry<El>> {
    vec![
        Entry::new("new-conversation", new_conversation)
            .at(10)
            .visible(|s| s.shows_conversations() && s.can_start_conversation()),
        Entry::new("overview", overview).at(20),
        Entry::new("setup", setup)
            .at(30)
            .visible(|s| s.in_setup() || s.route == Route::Setup),
        Entry::new(RUNNING, running::section)
            .at(40)
            .visible(|s| !s.in_setup()),
        Entry::new(CONVERSATIONS, conversations::section)
            .at(50)
            .visible(AppState::shows_conversations),
        Entry::new("projects", projects::section)
            .at(60)
            .visible(projects::shows),
        Entry::new("instance", instance::section)
            .at(70)
            .visible(instance::shows),
    ]
}

fn new_conversation(state: &AppState) -> El {
    let composing = state.route == Route::Conversations && state.page_conversation().is_none();
    TreeRow::new("New conversation")
        .icon(&icons::PLUS)
        .shortcut(state.commands.chord(ids::CONVERSATION_NEW))
        .selected(composing)
        .build("nav-new-conversation", &state.theme, ids::CONVERSATION_NEW)
}

fn overview(state: &AppState) -> El {
    let theme = &state.theme;
    let needs = state.needs_you_total();
    TreeRow::new("Overview")
        .icon(&icons::OVERVIEW)
        .selected(state.route == Route::Overview)
        .trailing(if needs > 0 {
            count_pill(needs, theme.colors.needs_you, true, theme).a11y_hidden()
        } else {
            detail("0", theme)
        })
        .description(format!("{needs} need attention"))
        .build("nav-overview", theme, ids::NAV_OVERVIEW)
}

fn setup(state: &AppState) -> El {
    TreeRow::new("Setup")
        .icon(&icons::SPARKLES)
        .selected(state.route == Route::Setup)
        .build("nav-setup", &state.theme, ids::NAV_SETUP)
}
