//! The sidebar: the brand row, the tree that the `sidebar` slot holds, and the account row.

mod account;
mod conversations;
mod entries;
mod instance;
mod projects;
mod row;
mod running;
#[cfg(test)]
mod tests;

pub(crate) use self::entries::entries;

use rune::{El, ScrollSpec, Tx, col, row, text};
use rune_kit::ScrollBar;
use rune_kit::shell::Sidebar;

use self::row::TreeRow;
use crate::commands::ids;
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::usine_mark_el;

pub(super) fn build_sidebar(state: &AppState, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    let sidebar = Sidebar::new().inset(0.0).header_padding(2.0, 8.0);
    if !state.can_read_overview() {
        return sidebar
            .header(tokens_row(state, theme))
            .footer(connections_row(theme))
            .build(k);
    }

    let list = col()
        .key("sidebar-list")
        .role("list")
        .label("Navigation")
        .focus_group()
        .w_full()
        .pb(8.0)
        .children(state.slots.sidebar.contents(state).map(|(_, entry)| entry));

    let body = col()
        .child(
            col()
                .key("sidebar-scroll")
                .w_full()
                .grow(1.0)
                .shrink()
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(list)
                .scroll_bar_styled(theme.scroll_bar()),
        )
        .child(
            col()
                // The pane insets its content; the account row reaches both edges.
                .mx(-8.0)
                .h(40.0)
                .shrink_by(0.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .border_layout()
                .child(account::account_row(state, theme)),
        );
    sidebar.header(brand_row(state, theme)).body(body).build(k)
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
        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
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
                .color(theme.colors.text_faint)
                .truncate()
                .shrink()
                .min_w(0.0)
        }))
}

fn tokens_row(state: &AppState, theme: &UsineTheme) -> El {
    TreeRow::new("Tokens")
        .icon(&icons::KEY)
        .selected(state.route == Route::Tokens)
        // `nav.tokens` needs access to Overview, which this user doesn't have.
        .build_with("nav-tokens".to_owned(), theme, |s, tx| {
            s.request_navigate_tx(Route::Tokens, tx);
        })
}

fn connections_row(theme: &UsineTheme) -> El {
    TreeRow::new("Connections…").icon(&icons::SERVER).build(
        "sidebar-connections-btn",
        theme,
        ids::CONNECTIONS_OPEN,
    )
}
