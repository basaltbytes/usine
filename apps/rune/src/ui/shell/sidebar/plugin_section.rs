//! The rows of a section that a script adds to the sidebar.

use std::collections::HashMap;

use rune::{El, Tx, el, text};

use super::row::{Section, TreeRow};
use crate::commands::{CommandCall, ids};
use crate::plugins::SectionItem;
use crate::state::AppState;
use crate::theme::icons;
use crate::ui::components::percent_encode;

/// The widest detail, so that the label keeps most of a narrow sidebar.
const MAX_DETAIL: f32 = 96.0;

/// The section with the full ID `id`, which is its fold key too.
pub(crate) fn section(state: &AppState, id: &str, title: &str, items: &[SectionItem]) -> El {
    let theme = &state.theme;
    Section::new(id.to_owned(), title.to_owned()).build(state, theme, || {
        let shown = items.iter().take(state.sidebar_items_shown(id));
        let mut same: HashMap<&CommandCall, usize> = HashMap::new();
        let rows = shown.enumerate().map(|(at, item)| {
            let key = match item.command() {
                Some(command) => {
                    let count = same.entry(command).or_default();
                    *count += 1;
                    command_key(id, command, *count)
                }
                None => format!("nav-{id}-{at}"),
            };
            item_row(state, key, item)
        });
        let mut rows: Vec<El> = rows.collect();
        if rows.len() < items.len() {
            let more = TreeRow::new("Show more").mark(el()).quiet();
            let section = id.to_owned();
            let more = more.build_with(
                format!("nav-more-{id}"),
                theme,
                move |s: &mut AppState, _: &mut Tx| s.show_more_sidebar_items(&section),
            );
            rows.push(more);
        }
        rows
    })
}

/// The key of the row that is the `nth` of its section with `command`. It doesn't depend on the other
/// rows, so that the focus stays on the command when new data moves the row.
fn command_key(section: &str, command: &CommandCall, nth: usize) -> String {
    let command = percent_encode(&command.to_string());
    format!("nav-{section}-{command}-{nth}")
}

fn item_row(state: &AppState, key: String, item: &SectionItem) -> El {
    let theme = &state.theme;
    let row = TreeRow::new(item.label.clone());
    let mut row = match item.icon {
        Some(icon) => row.icon(icon),
        // Its label stays in line with the others.
        None => row.mark(el()),
    };
    if let Some(detail) = &item.detail {
        let shown = text(detail.clone()).truncate().max_w(MAX_DETAIL);
        row = row.detail(shown).description(detail.clone());
    }
    match item.command() {
        Some(command) => {
            row.selected(state.opens_shown_page(command))
                .build(key, theme, command.clone())
        }
        None => row.build_inert(key, theme),
    }
}

/// The section in place of one that its script can't show.
pub(crate) fn failed(state: &AppState, id: &str, title: &str) -> El {
    let theme = &state.theme;
    Section::new(id.to_owned(), title.to_owned()).build(state, theme, || {
        let row = TreeRow::new("Couldn't show").icon(&icons::ALERT);
        vec![row.build(format!("nav-failed-{id}"), theme, ids::DESKTOP_PLUGINS_OPEN)]
    })
}
