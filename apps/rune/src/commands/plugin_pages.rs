//! The command that opens the pages of desktop plugins and of `init.js`.

use super::pages::opens_destination;
use super::{Command, Row, Section, Target, ids};
use crate::state::{AppState, Route};

pub(super) fn commands() -> Vec<Command> {
    // A page that isn't there opens too, and says so.
    let open = opens_destination(ids::PAGE_OPEN, |_, target| Some(route(target)?.into()))
        .target_form(|target| route(target).is_some())
        .rows(rows)
        .section(Section::Destinations)
        .open_to_plugins();
    vec![open]
}

fn route(target: &str) -> Option<Route> {
    let id = target.parse().ok()?;
    Some(Route::PluginPage { id })
}

fn rows(state: &AppState) -> Vec<Row> {
    let pages = state.desktop_plugins.pages().into_iter();
    pages
        .map(|page| Row {
            target: Target {
                id: page.id,
                title: page.title,
            },
            subtitle: Some(page.script),
            icon: Some(page.icon),
        })
        .collect()
}
