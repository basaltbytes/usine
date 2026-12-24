//! Pages the shell shows in place of one the user cannot open.

use rune::{El, Tx, col, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::OperatorView;

use crate::commands::{OpensPage, ids};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, page_header, page_scroll};

pub(super) fn page_not_shown_view(state: &AppState, view: OperatorView, theme: &UsineTheme) -> El {
    let description = if view == OperatorView::Conversations && !state.is_supervisor_ready() {
        "Conversations appear once the supervisor is ready."
    } else {
        "Hidden in essential mode. Show all pages in instance settings to open this view."
    };

    col()
        .key("page-not-shown")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .padding(24.0)
        .center()
        .child(
            col().w_full().max_w(520.0).child(empty_state(
                &icons::SHIELD,
                "Page not shown",
                description,
                Some(
                    Button::new("Back to Overview")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                            s.run_command(ids::NAV_OVERVIEW, tx);
                        })
                        .build(&theme.kit)
                        .opens_page(ids::NAV_OVERVIEW)
                        .key("page-not-shown-overview-btn"),
                ),
                theme,
            )),
        )
}

pub(super) fn no_project_access(state: &AppState, theme: &UsineTheme) -> El {
    let description = text(
        "Ask an instance admin to grant you a role. You can still manage your tokens or sign out.",
    )
    .font(theme.kit.ty.ui)
    .color(theme.colors.text_muted)
    .wrap()
    .w_full();
    let content = col()
        .items_start()
        .child(page_header(
            state,
            text("No project access"),
            None,
            Some(description),
            None,
            theme,
        ))
        .child(
            Button::new("Tokens")
                .variant(ButtonVariant::Contrast)
                .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                    s.run_command(ids::NAV_TOKENS, tx);
                })
                .build(&theme.kit)
                .opens_page(ids::NAV_TOKENS)
                .key("no-access-tokens"),
        );
    page_scroll(state, "no-project-access", content, theme)
}

pub(super) fn access_restricted_view(theme: &UsineTheme) -> El {
    col()
        .key("access-restricted")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .padding(24.0)
        .center()
        .child(
            col().w_full().max_w(520.0).child(empty_state(
                &icons::SHIELD,
                "Access restricted",
                "Your account does not have permission to open this page.",
                Some(
                    Button::new("Back to Overview")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                            s.run_command(ids::NAV_OVERVIEW, tx);
                        })
                        .build(&theme.kit)
                        .opens_page(ids::NAV_OVERVIEW)
                        .key("access-restricted-overview-btn"),
                ),
                theme,
            )),
        )
}
