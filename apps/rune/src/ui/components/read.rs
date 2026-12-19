use rune::{El, col, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::commands::ReadError;

use super::{page_header, page_scroll};
use crate::state::{AppState, Route};
use crate::theme::UsineTheme;

pub fn loading_page(state: &AppState, key: &str, title: &str, panel: El, theme: &UsineTheme) -> El {
    page_scroll(
        key,
        col()
            .child(page_header(
                state,
                text(title.to_owned()),
                None,
                None,
                None,
                theme,
            ))
            .child(panel),
        theme,
    )
}

pub fn project_error(state: &AppState, project: &str, error: &ReadError, theme: &UsineTheme) -> El {
    let (title, message, action) = match error {
        ReadError::NotFound => ("Project not found", project, None),
        ReadError::Failed(message) => (
            "Could not load project",
            message.as_str(),
            Some(retry("project-load-retry-btn", theme)),
        ),
    };
    error_page(
        state,
        "project-load-error-panel",
        title,
        message,
        action,
        theme,
    )
}

pub fn task_error(
    state: &AppState,
    project: &str,
    number: u64,
    error: &ReadError,
    theme: &UsineTheme,
) -> El {
    let (title, message, action) = match error {
        ReadError::NotFound => {
            let target = project.to_owned();
            let button = Button::new("Back to the board")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press_tx(move |state: &mut AppState, tx| {
                    state.request_navigate_tx(
                        Route::Board {
                            project: target.clone(),
                        },
                        tx,
                    );
                })
                .build(&theme.kit)
                .key("task-back-to-board");
            ("Task not found", format!("{project} #{number}"), button)
        }
        ReadError::Failed(message) => (
            "Could not load task",
            message.clone(),
            retry("task-load-retry-btn", theme),
        ),
    };
    error_page(
        state,
        "task-load-error-panel",
        title,
        &message,
        Some(action),
        theme,
    )
}

fn retry(key: &'static str, theme: &UsineTheme) -> El {
    Button::new("Retry")
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .on_press(|state: &mut AppState| state.navigate(state.route.clone()))
        .build(&theme.kit)
        .key(key)
}

fn error_page(
    state: &AppState,
    key: &str,
    title: &str,
    message: &str,
    action: Option<El>,
    theme: &UsineTheme,
) -> El {
    let subtitle = text(message.to_owned())
        .font(theme.kit.ty.ui)
        .color(theme.colors.subtext0)
        .wrap();
    page_scroll(
        "read-error-scroll",
        col().key(key).role("alert").child(page_header(
            state,
            text(title.to_owned()),
            None,
            Some(subtitle),
            action,
            theme,
        )),
        theme,
    )
}

pub fn hover_task(
    repository: &str,
    number: u64,
) -> impl Fn(&mut AppState, bool, &mut rune::Tx) + use<> {
    let key = usine_rune_core::commands::DetailKey::Task(usine_rune_core::commands::TaskKey {
        repository: repository.to_owned(),
        number,
    });
    move |state, hovered, tx| state.hover_detail(&key, hovered, tx)
}

pub fn hover_run(id: &str) -> impl Fn(&mut AppState, bool, &mut rune::Tx) + use<> {
    let key = usine_rune_core::commands::DetailKey::Run(id.to_owned());
    move |state, hovered, tx| state.hover_detail(&key, hovered, tx)
}
