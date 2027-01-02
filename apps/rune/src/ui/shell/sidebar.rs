//! The sidebar: the brand row, the list of the `sidebar` slot, which scrolls, the entries of the
//! `sidebar.bottom` slot, which stay under it, and the account row.

mod account;
mod conversations;
mod entries;
mod instance;
pub(crate) mod plugin_section;
mod projects;
mod row;
pub(crate) mod runs;
#[cfg(test)]
mod tests;

pub(crate) use self::account::{can_sign_out, lists_tokens};
pub(crate) use self::entries::{bottom_entries, entries};

use rune::{El, ScrollSpec, Tx, col, row, text};
use rune_kit::ScrollBar;
use rune_kit::shell::Sidebar;

use self::row::TreeRow;
use crate::commands::{CommandCall, OpensPage, ids};
use crate::state::{AppState, CONVERSATIONS, INSTANCE, PROJECTS, Route, folded_project};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::usine_mark_el;
use crate::ui::updates;

/// Between the edges of the sidebar and what it lists.
const LIST_PADDING: f32 = 8.0;

pub(super) fn build_sidebar(state: &AppState, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    let sidebar = Sidebar::new().inset(0.0).header_padding(2.0, 8.0);
    if !state.can_read_overview() {
        return sidebar
            .header(tokens_row(state, theme))
            .footer(
                col()
                    .w_full()
                    .children(
                        updates::held_badge(state, theme)
                            .map(|badge| col().mx(-LIST_PADDING).child(badge)),
                    )
                    .child(connections_row(theme)),
            )
            .build(k);
    }

    let list = scrolling(
        "sidebar-scroll",
        state.slots.sidebar.contents(state).map(|(_, entry)| entry),
    )
    .grow(1.0)
    .on_at_bottom_if(|s: &mut AppState, at_bottom| {
        let changed = s.sidebar_ui.rows_below == at_bottom;
        s.sidebar_ui.rows_below = !at_bottom;
        changed
    })
    .scroll_bar_styled(theme.scroll_bar());
    let bottom = &state.slots.sidebar_bottom;
    let bottom = bottom.shows_any(state).then(|| {
        let pinned = col().key("sidebar-bottom").shrink_by(0.0).max_h_frac(0.5);
        let pinned = if state.sidebar_ui.rows_below {
            let line = theme.colors.border_subtle;
            let top = [1.0, 0.0, 0.0, 0.0];
            pinned.border_sides(top, line).border_layout()
        } else {
            // Keeps the space of the line.
            pinned.pt(1.0)
        };
        pinned.child(
            scrolling(
                "sidebar-bottom-scroll",
                bottom.contents(state).map(|(_, entry)| entry),
            )
            .scroll_bar_styled(theme.scroll_bar()),
        )
    });

    let body = col()
        .child(
            col()
                .key("sidebar-list")
                .role("list")
                .label("Navigation")
                // The arrow keys go from the last row that scrolls to the first one that doesn't.
                .focus_group()
                // The pane insets its content. The lists do instead, so that the line between them
                // reaches both edges.
                .mx(-LIST_PADDING)
                .grow(1.0)
                .shrink()
                .min_h(0.0)
                .child(list)
                .children(bottom),
        )
        .child(
            col()
                .mx(-LIST_PADDING)
                .shrink_by(0.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .border_layout()
                .children(updates::held_badge(state, theme))
                .child(
                    col()
                        .h(39.0)
                        .shrink_by(0.0)
                        .child(account::account_row(state, theme)),
                ),
        );
    sidebar.header(brand_row(state, theme)).body(body).build(k)
}

/// A part of the sidebar that scrolls by itself.
fn scrolling(key: &'static str, entries: impl Iterator<Item = El>) -> El {
    col()
        .key(key)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .on_wheel(|s: &mut AppState, _, tx: &mut Tx| {
            if !s.hover_cards.close() {
                tx.live_only();
            }
            false
        })
        .child(col().w_full().px(LIST_PADDING).pb(8.0).children(entries))
}

pub(super) fn mount_run_card(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    runs::mount_card(state, theme, overlays);
}

/// Whether the sidebar has a row for `page`. The app can still open a page that has none, such as one
/// of a project that is gone.
pub(crate) fn lists_page(state: &AppState, page: &CommandCall) -> bool {
    if page.id == ids::NAV_OVERVIEW {
        shows(state, "overview")
    } else if page.id == ids::NAV_SETUP {
        shows(state, "setup")
    } else {
        shows(state, PROJECTS) && projects::lists_page(state, page)
            || shows_instance_rows(state) && instance::has_page(state, page)
    }
}

/// Whether the sidebar has a row for the project `id`.
pub(crate) fn lists_project(state: &AppState, id: &str) -> bool {
    shows(state, PROJECTS) && state.lists_project(id)
}

/// Whether the sidebar has a section or a group that folds under `key`.
pub(crate) fn has_group(state: &AppState, key: &str) -> bool {
    match key {
        CONVERSATIONS | INSTANCE => shows(state, key),
        instance::AGENTS | instance::WORKERS => {
            shows(state, INSTANCE) && instance::has_groups(state)
        }
        _ => match folded_project(key) {
            Some(project) => lists_project(state, project),
            None => shows(state, key) && state.has_script_section(key),
        },
    }
}

/// Whether the sidebar has the rows of the agents and the workers.
pub(crate) fn lists_groups(state: &AppState) -> bool {
    shows_instance_rows(state) && instance::has_groups(state)
}

fn shows_instance_rows(state: &AppState) -> bool {
    shows(state, INSTANCE) && state.sidebar_open(INSTANCE)
}

/// Whether the sidebar has the entry `entry` of one of its slots.
pub(crate) fn shows(state: &AppState, entry: &str) -> bool {
    let slots = [&state.slots.sidebar, &state.slots.sidebar_bottom];
    state.can_read_overview() && slots.iter().any(|slot| slot.shows(entry, state))
}

pub(super) fn mount_account_menu(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    account::mount_menu(state, theme, overlays);
}

fn brand_row(state: &AppState, theme: &UsineTheme) -> El {
    row()
        .key("sidebar-brand")
        .w_full()
        .h(32.0)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .radius(theme.kit.radius.md)
        .opens_page(ids::NAV_OVERVIEW)
        .on_press(|s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::NAV_OVERVIEW, tx);
        })
        .child(
            row()
                .gap(6.0)
                .center_y()
                .shrink_by(0.0)
                .child(usine_mark_el(18.0, theme))
                .child(
                    text("usine")
                        .font(theme.kit.ty.body_medium)
                        .color(theme.colors.text),
                ),
        )
        .children(state.server.member_login.as_ref().map(|login| {
            text(format!("@{login}"))
                .font(theme.kit.ty.small)
                .color(theme.detail_ink)
                .truncate()
                .shrink()
                .min_w(0.0)
        }))
}

fn tokens_row(state: &AppState, theme: &UsineTheme) -> El {
    TreeRow::new("Tokens")
        .icon(&icons::KEY)
        .selected(state.route == Route::Tokens)
        .build("nav-tokens", theme, ids::NAV_TOKENS)
}

fn connections_row(theme: &UsineTheme) -> El {
    TreeRow::new("Connections…").icon(&icons::SERVER).build(
        "sidebar-connections-btn",
        theme,
        ids::CONNECTIONS_OPEN,
    )
}
