use rune::{El, Tx, col, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::commands::{DetailKey, ReadError, TaskKey};

use super::{Callout, page_header, page_heading, page_scroll};
use crate::commands::{CommandCall, OpensPage, ids};
use crate::state::AppState;
use crate::theme::UsineTheme;

pub fn loading_page(state: &AppState, key: &str, title: &str, panel: El, theme: &UsineTheme) -> El {
    page_scroll(
        state,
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
        ReadError::NotFound => (
            "Project not found",
            format!(
                "No project has the ID {project}. An instance admin creates a project with New project in the sidebar."
            ),
            back(
                "project-back-to-overview",
                "Back to Overview",
                ids::NAV_OVERVIEW,
                theme,
            ),
        ),
        ReadError::Failed(message) => (
            "Could not load project",
            message.clone(),
            retry("project-load-retry-btn", theme),
        ),
    };
    error_page(
        state,
        "project-load-error-panel",
        title,
        &message,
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
            let name = state
                .project_by_id(project)
                .map_or(project, |project| project.display_name());
            let message = format!("#{number} is not among the newest items on the {name} board");
            let button = back(
                "task-back-to-board",
                "Back to the board",
                ids::NAV_BOARD.on(project),
                theme,
            );
            ("Task not found", message, button)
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
        action,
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

/// A button that opens `page` in place of an error page.
fn back(
    key: &'static str,
    label: &'static str,
    page: impl Into<CommandCall>,
    theme: &UsineTheme,
) -> El {
    let page = page.into();
    Button::new(label)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .on_press({
            let page = page.clone();
            move |state: &mut AppState, tx: &mut Tx| {
                state.follow_link_at_once(page.clone(), tx);
            }
        })
        .build(&theme.kit)
        .opens_page(page)
        .key(key)
}

fn retry(key: &'static str, theme: &UsineTheme) -> El {
    retry_with(key, theme, AppState::reload_page)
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
    action: El,
    theme: &UsineTheme,
) -> El {
    let subtitle = Callout::danger()
        .role("alert")
        .description(message)
        .build(&theme.kit)
        .key(key);
    page_scroll(
        state,
        "read-error-scroll",
        col().child(page_heading(
            text(title.to_owned()),
            None,
            Some(subtitle),
            Some(action),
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
