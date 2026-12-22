//! The Projects section: each project's pages, then its own conversations.

use rune::{El, Icon, Tx, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::{OperatorView, ProjectView};

use super::conversations::Conversations;
use super::row::{Section, TreeRow, unread_dot};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::repository_mark_with_pixels;

pub(super) fn section(
    state: &AppState,
    conversations: &Conversations,
    run_listed: bool,
    theme: &UsineTheme,
) -> Option<El> {
    let projects = state.ordered_projects();
    let can_create =
        !state.in_setup() && state.shows_view(OperatorView::Configuration) && state.is_admin();
    if projects.is_empty() && !can_create {
        return None;
    }
    let new_project = can_create.then(|| {
        IconButton::new(&icons::PLUS)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("New project")
            .help("New project")
            .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                s.request_navigate_tx(Route::NewProject, tx);
            })
            .build(&theme.kit)
            .key("nav-new-project")
    });
    Some(
        Section::new("projects", "Projects")
            .action(new_project)
            .unread(conversations.unread_in_projects())
            .build(state, theme, || {
                projects
                    .iter()
                    .flat_map(|project| {
                        project_rows(state, project, conversations, run_listed, theme)
                    })
                    .collect()
            }),
    )
}

fn project_rows(
    state: &AppState,
    project: &ProjectView,
    conversations: &Conversations,
    run_listed: bool,
    theme: &UsineTheme,
) -> Vec<El> {
    let pid = project.project_id().into_owned();
    let fold_key = format!("project:{pid}");
    let open = state.sidebar_open(&fold_key);
    let current = state.route.active_project() == Some(pid.as_str()) || conversations.opens(&pid);
    // A run listed in the Running section is highlighted there.
    let on_run = matches!(state.route, Route::RunDetail { .. });
    let selected = current && if on_run { !run_listed } else { !open };

    let mut head = TreeRow::new(project.display_name())
        .fold(fold_key.clone(), open)
        .mark(repository_mark_with_pixels(
            &project.repository,
            16.0,
            state.owner_avatar_pixels(&project.repository),
            theme,
        ))
        .selected(selected);
    let needs = state.project_needs_count(&pid);
    let count = (needs > 0).then(|| {
        text(needs.to_string())
            .font(theme.tabular_sm())
            .color(theme.colors.needs_you)
            .a11y_hidden()
    });
    let unread = (!open && conversations.unread_in(&pid)).then(|| unread_dot(theme));
    let description = [
        count.is_some().then(|| format!("{needs} need attention")),
        unread.is_some().then(|| "Unread".to_owned()),
    ];
    let description: Vec<String> = description.into_iter().flatten().collect();
    if !description.is_empty() {
        let marks = row().gap(6.0).center_y().shrink_by(0.0);
        head = head
            .trailing(marks.children(unread).children(count))
            .description(description.join(", "));
    }
    if project.repositories.len() > 1 {
        head = head.help(format!("{} repositories", project.repositories.len()));
    }
    let toggle = fold_key.clone();
    let mut rows = vec![
        head.build(format!("nav-project-{pid}"), theme, move |s, _| {
            s.set_sidebar_open(&toggle, !open);
        }),
    ];
    if !open {
        return rows;
    }

    let owns = |project: &str| project == pid;
    rows.push(page_row(
        "Board",
        &icons::BOARD,
        format!("nav-board-{pid}"),
        matches!(&state.route, Route::Board { project } if owns(project)),
        Route::Board {
            project: pid.clone(),
        },
        theme,
    ));
    rows.push(page_row(
        "Tasks",
        &icons::TASKS,
        format!("nav-tasks-{pid}"),
        matches!(
            &state.route,
            Route::Tasks { project } | Route::TaskDetail { project, .. } if owns(project)
        ),
        Route::Tasks {
            project: pid.clone(),
        },
        theme,
    ));
    rows.push(page_row(
        "Loops",
        &icons::LOOPS,
        format!("nav-loops-{pid}"),
        matches!(&state.route, Route::Loops { project } if owns(project)),
        Route::Loops {
            project: pid.clone(),
        },
        theme,
    ));
    if state.shows_view(OperatorView::ProjectConfiguration) {
        rows.push(page_row(
            "Settings",
            &icons::GEAR,
            format!("nav-project-settings-{pid}"),
            matches!(
                &state.route,
                Route::ProjectSettings { project }
                    | Route::ProjectRepository { project, .. }
                    | Route::ProjectAccess { project }
                    | Route::ProjectBinding { project, .. }
                    | Route::ProjectHistory { project }
                    if owns(project)
            ),
            Route::ProjectSettings {
                project: pid.clone(),
            },
            theme,
        ));
    }
    rows.extend(conversations.project_rows(state, &pid, &fold_key, theme));
    rows
}

fn page_row(
    label: &str,
    glyph: &'static Icon,
    key: String,
    selected: bool,
    target: Route,
    theme: &UsineTheme,
) -> El {
    TreeRow::new(label)
        .nested(1)
        .icon(glyph)
        .selected(selected)
        .build(key, theme, move |s, tx| {
            s.request_navigate_tx(target.clone(), tx);
        })
}
