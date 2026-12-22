use rune::{El, col, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize};
use usine_rune_core::commands::{DetailKey, ReadError, TaskKey};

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

/// Explains why a conversation can't be shown.
pub fn conversation_error(id: &str, in_panel: bool, error: &ReadError, theme: &UsineTheme) -> El {
    let notice = Callout::danger().role("alert");
    let notice = match error {
        ReadError::NotFound => notice.title("Conversation not found"),
        ReadError::Failed(message) => {
            let id = id.to_owned();
            notice
                .title("Could not load conversation")
                .description(message.as_str())
                .action(retry_with(
                    "conversation-load-retry-btn",
                    theme,
                    move |state| state.open_conversation_thread(id.clone(), in_panel),
                ))
        }
    };
    notice
        .build(&theme.kit)
        .key("conversation-load-error-panel")
}

fn retry(key: &'static str, theme: &UsineTheme) -> El {
    retry_with(key, theme, |state| state.navigate(state.route.clone()))
}

fn retry_with(
    key: &'static str,
    theme: &UsineTheme,
    on_press: impl Fn(&mut AppState) + 'static,
) -> El {
    Button::new("Retry")
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .on_press(on_press)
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
    let subtitle = Callout::danger()
        .role("alert")
        .description(message)
        .build(&theme.kit)
        .key(key);
    page_scroll(
        "read-error-scroll",
        col().child(page_header(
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

/// Prefetch without rebuilding the element tree on pointer entry or exit.
pub(crate) trait DetailPrefetch: Sized {
    fn prefetch_detail(self, key: DetailKey) -> Self;

    fn prefetch_task(self, repository: &str, number: u64) -> Self {
        self.prefetch_detail(DetailKey::Task(TaskKey {
            repository: repository.to_owned(),
            number,
        }))
    }

    fn prefetch_run(self, id: &str) -> Self {
        self.prefetch_detail(DetailKey::Run(id.to_owned()))
    }
}

impl DetailPrefetch for El {
    fn prefetch_detail(self, key: DetailKey) -> Self {
        self.on_hover_change(move |state: &mut AppState, hovered, tx| {
            tx.live_only();
            state.hover_detail(&key, hovered);
        })
    }
}
