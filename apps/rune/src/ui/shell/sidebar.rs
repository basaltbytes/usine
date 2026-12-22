//! The sidebar: brand, quick rows, and the foldable tree of runs, conversations, projects, and
//! configuration.

mod account;
mod conversations;
mod instance;
mod projects;
mod row;
mod running;
#[cfg(test)]
mod tests;

use rune::{El, ScrollSpec, Tx, col, row, text};
use rune_kit::ScrollBar;
use rune_kit::shell::Sidebar;

use self::conversations::Conversations;
use self::row::{TreeRow, detail};
use self::running::Running;
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{count_pill, keycap, usine_mark_el};
use crate::ui::connections;

pub(super) fn build_sidebar(state: &AppState, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    let sidebar = Sidebar::new().inset(0.0).header_padding(2.0, 8.0);
    if !state.can_read_overview() {
        return sidebar
            .header(tokens_row(state, theme))
            .footer(connections_row(theme))
            .build(k);
    }

    let mut list = col()
        .key("sidebar-list")
        .role("list")
        .label("Navigation")
        .focus_group()
        .w_full()
        .pb(8.0)
        .children(quick_rows(state, theme));
    let running = Running::collect(state);
    if !state.in_setup() {
        list = list.child(running.section(state, theme));
    }
    let conversations = Conversations::collect(state);
    if state.shows_conversations() {
        list = list.child(conversations.section(state, theme));
    }
    list = list
        .children(projects::section(
            state,
            &conversations,
            running.lists_open_run(state),
            theme,
        ))
        .children(instance::section(state, theme));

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
        .on_press_tx(|s: &mut AppState, tx: &mut Tx| s.request_navigate_tx(Route::Overview, tx))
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

fn quick_rows(state: &AppState, theme: &UsineTheme) -> Vec<El> {
    let mut rows = Vec::new();
    if state.shows_conversations() && state.can_start_conversation() {
        let composing = state.route == Route::Conversations && state.page_conversation().is_none();
        rows.push(
            TreeRow::new("New conversation")
                .icon(&icons::PLUS)
                .trailing(keycap("⌘N", theme).a11y_hidden())
                .selected(composing)
                .build(
                    "nav-new-conversation".to_owned(),
                    theme,
                    AppState::compose_conversation,
                ),
        );
    }
    let needs = state.needs_you_total();
    rows.push(
        TreeRow::new("Overview")
            .icon(&icons::OVERVIEW)
            .selected(state.route == Route::Overview)
            .trailing(if needs > 0 {
                count_pill(needs, theme.colors.needs_you, true, theme).a11y_hidden()
            } else {
                detail("0", theme)
            })
            .description(format!("{needs} need attention"))
            .build("nav-overview".to_owned(), theme, |s, tx| {
                s.request_navigate_tx(Route::Overview, tx);
            }),
    );
    if state.in_setup() || state.route == Route::Setup {
        rows.push(
            TreeRow::new("Setup")
                .icon(&icons::SPARKLES)
                .selected(state.route == Route::Setup)
                .build("nav-setup".to_owned(), theme, |s, tx| {
                    s.request_navigate_tx(Route::Setup, tx);
                }),
        );
    }
    rows
}

fn tokens_row(state: &AppState, theme: &UsineTheme) -> El {
    TreeRow::new("Tokens")
        .icon(&icons::KEY)
        .selected(state.route == Route::Tokens)
        .build("nav-tokens".to_owned(), theme, |s, tx| {
            s.request_navigate_tx(Route::Tokens, tx);
        })
}

fn connections_row(theme: &UsineTheme) -> El {
    TreeRow::new("Connections…").icon(&icons::SERVER).build(
        "sidebar-connections-btn".to_owned(),
        theme,
        |s, _| connections::open_connections_modal(s),
    )
}
