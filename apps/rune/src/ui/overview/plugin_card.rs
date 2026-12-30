//! What the app draws around a card of a script, and in place of one that it can't show.

use rune::{El, Tx, col};
use rune_kit::{Button, ButtonVariant, ControlSize};

use crate::commands::ids;
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{Callout, loading_skeleton_row, section_heading, standard_card};

const LOADING_LINES: usize = 2;

pub(crate) fn card(key: &str, title: &str, body: El, theme: &UsineTheme) -> El {
    col()
        .key(key.to_owned())
        .w_full()
        .gap(12.0)
        .child(section_heading(title, None, None, theme))
        .child(standard_card(theme).w_full().child(body))
}

/// The card while its script starts.
pub(crate) fn loading(key: &str, title: &str, theme: &UsineTheme) -> El {
    card(
        key,
        title,
        loading_skeleton_row(LOADING_LINES, theme),
        theme,
    )
}

/// `problem` names the script, and the place in it.
pub(crate) fn error(key: &str, id: &str, title: &str, problem: String, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    let small = |label: &str| {
        Button::new(label)
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
    };
    let id = id.to_owned();
    let reload = small("Reload")
        .icon(&icons::REFRESH)
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::DESKTOP_PLUGINS_RELOAD.on(id.as_str()), tx);
        })
        .build(k)
        .key("reload");
    let copied = problem.clone();
    let copy = small("Copy error")
        .on_press(move |_: &mut AppState, tx: &mut Tx| tx.copy(copied.clone()))
        .build(k)
        .key("copy-error");
    Callout::danger()
        .role("status")
        .title(format!("Couldn't show {title}"))
        .description(problem)
        .action(reload)
        .action(copy)
        .build(k)
        .key(key.to_owned())
}
