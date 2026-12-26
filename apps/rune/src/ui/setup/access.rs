use rune::{El, row};
use rune_kit::{Button, ButtonVariant, Spinner};
use usine_rune_core::api::types::{AccessProblemEntry, SetupStateView};

use super::{action_row, callout_box, first_member_card, muted_small, recovery, title_text};
use crate::state::{AppState, SetupRead};
use crate::theme::UsineTheme;
use crate::ui::components::{Callout, nested_standard_card};
use crate::ui::stall::{NoticeContext, render_notice_action_button};

pub(super) fn check_button(state: &AppState, label: &str, theme: &UsineTheme) -> El {
    let checking = matches!(state.setup_read, SetupRead::Checking);
    let mut button = Button::new(if checking { "Checking…" } else { label })
        .variant(ButtonVariant::Outline)
        .disabled(checking)
        .on_press(AppState::check_setup);
    if checking {
        button = button.leading(
            Spinner::new()
                .size(14.0)
                .build(&theme.kit)
                .key("setup-spinner"),
        );
    }
    row().child(button.build(&theme.kit).key("setup-check"))
}

fn problem_row(
    state: &AppState,
    entry: AccessProblemEntry,
    index: usize,
    theme: &UsineTheme,
) -> El {
    let replacement = recovery::replace(state, &entry, theme);
    let notice = entry.notice;
    let mut problem = nested_standard_card(theme)
        .key(format!("setup-problem-{index}"))
        .child(title_text(notice.title_plain(), theme).wrap().w_full());
    if !notice.message.is_empty() {
        problem = problem.child(muted_small(notice.message_plain(), theme));
    }
    let actions = notice
        .actions
        .into_iter()
        .enumerate()
        .filter_map(|(i, action)| {
            render_notice_action_button(
                state,
                action,
                format!("setup-problem-{index}-action-{i}"),
                NoticeContext::Standalone { held: false },
                ButtonVariant::Outline,
                theme,
            )
        })
        .collect::<Vec<_>>();
    if !actions.is_empty() {
        problem = problem.child(action_row().children(actions));
    }
    problem.children(replacement)
}

pub(super) fn append(
    mut card: El,
    state: &AppState,
    setup: &SetupStateView,
    theme: &UsineTheme,
) -> El {
    let problems = setup.problems();
    let installing = setup.tag() == "NeedsInstallation";
    let show_check = installing || !problems.is_empty();
    if installing && problems.is_empty() {
        card = card.child(callout_box(
            Callout::warning(),
            "Install your GitHub App",
            "The GitHub App credentials are saved. Install the App on the account that owns your repositories.",
            "setup-needs-installation",
            theme,
        ));
    } else if !problems.is_empty() {
        card = card.child(title_text("GitHub App access", theme)).children(
            problems
                .into_iter()
                .enumerate()
                .map(|(i, entry)| problem_row(state, entry, i, theme)),
        );
    } else if setup.is_repositories_state() && !setup.needs_sign_in() {
        return card.child(callout_box(
            Callout::success(),
            "Identity configured",
            "GitHub identity is configured. No repositories are listed yet — activate the factory now, then add repositories anytime.",
            "setup-repositories-ready",
            theme,
        ));
    }
    if show_check {
        card = card.child(check_button(state, "Check installation", theme));
    }
    if installing {
        card = card
            .child(
                title_text(
                    "After you install the App on GitHub, return to this window.",
                    theme,
                )
                .wrap()
                .w_full()
                .key("setup-install-return-hint"),
            )
            .child(
                muted_small("Checking installation status automatically…", theme)
                    .key("setup-install-polling-status"),
            );
    }
    card.children(
        setup
            .needs_sign_in()
            .then(|| first_member_card(state, setup, theme)),
    )
}
