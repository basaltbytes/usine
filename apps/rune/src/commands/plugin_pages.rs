//! The command that opens the pages of desktop plugins and of `init.js`.

use usine_rune_core::plugins::is_script_id;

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

/// Reads the full ID of a page, such as `ci.runs`.
fn route(target: &str) -> Option<Route> {
    let (plugin, page) = target.split_once('.')?;
    (is_script_id(plugin) && is_script_id(page)).then(|| Route::PluginPage {
        plugin: plugin.to_owned(),
        page: page.to_owned(),
    })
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
