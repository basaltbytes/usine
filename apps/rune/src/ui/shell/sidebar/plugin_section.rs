//! The rows of a section that a script adds to the sidebar.

use rune::{El, Tx, el, text};

use super::row::{Section, TreeRow};
use crate::commands::{ids, opens_shown_page};
use crate::plugins::SectionItem;
use crate::state::AppState;
use crate::theme::icons;

/// The widest detail, so that the label keeps most of a narrow sidebar.
const MAX_DETAIL: f32 = 96.0;

/// The section with the full ID `id`, which is its fold key too.
pub(crate) fn section(state: &AppState, id: &str, title: &str, items: &[SectionItem]) -> El {
    let theme = &state.theme;
    Section::new(id.to_owned(), title.to_owned()).build(state, theme, || {
        let shown = items.iter().take(state.sidebar_items_shown(id));
        let rows = shown.enumerate();
        let mut rows: Vec<El> = rows
            .map(|(at, item)| item_row(state, format!("nav-{id}-{at}"), item))
            .collect();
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
            row.selected(opens_shown_page(state, command))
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
