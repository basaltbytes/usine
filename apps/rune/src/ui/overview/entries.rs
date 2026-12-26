//! The Overview page's own entries: its sections, in the order the page stacks them.

use rune::{El, Tx, col};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::OperatorView;

use super::recent::recent_runs_section;
use super::running::running_section;
use super::stalled::stalled_section;
use super::workers::workers_line;
use crate::commands::{OpensPage, ids};
use crate::slots::Entry;
use crate::state::AppState;
use crate::theme::icons;
use crate::ui::components::empty_state;
use crate::ui::overview_needs::attention_section;
use crate::ui::statistics;

pub(crate) fn entries() -> Vec<Entry<El>> {
    vec![
        Entry::new("statistics", |s| statistics::overview_section(s, &s.theme))
            .at(10)
            .visible(AppState::shows_statistics),
        Entry::new("no-projects", no_projects).at(20).visible(|s| {
            !s.in_setup()
                && s.shows_view(OperatorView::Configuration)
                && s.is_admin()
                && s.ordered_projects().is_empty()
        }),
        Entry::new("needs-attention", needs_attention).at(30),
        Entry::new("running", |s| running_section(s, &s.theme)).at(40),
        Entry::new("stalled", |s| stalled_section(s, &s.theme)).at(50),
        Entry::new("recent-runs", |s| recent_runs_section(s, &s.theme)).at(60),
        Entry::new("workers", |s| workers_line(s, &s.theme))
            .at(70)
            .visible(|s| !s.desk.workers.is_empty()),
    ]
}

fn needs_attention(state: &AppState) -> El {
    let (needs, dismissed) = state
        .overview
        .as_ref()
        .map_or((&[][..], &[][..]), |o| (o.needs_you(), o.dismissed_needs()));
    attention_section(state, needs, dismissed, &state.theme)
}

fn no_projects(state: &AppState) -> El {
    let theme = &state.theme;
    let new_project = Button::new("New project")
        .icon(&icons::PLUS)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
            s.follow_link(ids::PROJECT_NEW, tx);
        })
        .build(&theme.kit)
        .opens_page(ids::PROJECT_NEW)
        .key("overview-new-project-btn");
    col()
        .key("overview-no-projects")
        .w_full()
        .child(empty_state(
            &icons::BOARD,
            "No projects yet",
            "",
            Some(new_project),
            theme,
        ))
}
