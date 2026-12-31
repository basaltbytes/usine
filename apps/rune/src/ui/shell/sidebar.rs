//! The sidebar: the brand row, the tree that the `sidebar` slot holds, and the account row.

mod account;
mod conversations;
mod entries;
mod instance;
pub(crate) mod plugin_section;
mod projects;
mod row;
pub(crate) mod running;
#[cfg(test)]
mod tests;

pub(crate) use self::account::{can_sign_out, lists_tokens};
pub(crate) use self::entries::entries;
pub(crate) use self::projects::fold_key as project_fold_key;

use rune::{El, ScrollSpec, Tx, col, row, text};
use rune_kit::ScrollBar;
use rune_kit::shell::Sidebar;

use self::row::TreeRow;
use crate::commands::{CommandCall, OpensPage, ids};
use crate::state::{AppState, CONVERSATIONS, RUNNING, Route};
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

    let list = col()
        .key("sidebar-list")
        .role("list")
        .label("Navigation")
        .focus_group()
        .w_full()
        .px(LIST_PADDING)
        .pb(8.0)
        .children(state.slots.sidebar.contents(state).map(|(_, entry)| entry));

    let body = col()
        .child(
            col()
                .key("sidebar-scroll")
                // The pane insets its content. The list does instead, so that a row can reach both
                // edges.
                .mx(-LIST_PADDING)
                .grow(1.0)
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
                .child(list)
                .scroll_bar_styled(theme.scroll_bar()),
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

pub(super) fn mount_run_card(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    running::mount_card(state, theme, overlays);
}

/// Whether the sidebar has a row for `page`. The app can still open a page that has none, such as one
/// of a project that is gone.
pub(crate) fn lists_page(state: &AppState, page: &CommandCall) -> bool {
    if page.id == ids::NAV_OVERVIEW {
        shows(state, "overview")
    } else if page.id == ids::NAV_SETUP {
        shows(state, "setup")
    } else {
        shows(state, "projects") && projects::lists_page(state, page)
            || shows(state, "instance") && instance::lists_page(state, page)
    }
}

/// Whether the sidebar has a row for the project `id`.
pub(crate) fn lists_project(state: &AppState, id: &str) -> bool {
    shows(state, "projects") && state.lists_project(id)
}

/// Whether the sidebar has a section or a group that folds under `key`.
pub(crate) fn has_group(state: &AppState, key: &str) -> bool {
    match key {
        RUNNING | CONVERSATIONS => shows(state, key),
        instance::AGENTS | instance::WORKERS => lists_groups(state),
        _ => match projects::folded_by(key) {
            Some(project) => lists_project(state, project),
            None => shows(state, key) && state.has_script_section(key),
        },
    }
}

/// Whether the sidebar has the rows of the agents and the workers.
pub(crate) fn lists_groups(state: &AppState) -> bool {
    shows(state, "instance") && instance::lists_groups(state)
}

/// Whether the sidebar lists the entry `entry` of its slot.
pub(crate) fn shows(state: &AppState, entry: &str) -> bool {
    state.can_read_overview() && state.slots.sidebar.shows(entry, state)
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
