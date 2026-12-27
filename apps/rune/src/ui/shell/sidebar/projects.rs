//! The Projects rows, always listed: each project and its pages.

use rune::{El, Icon, Tx, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::{OperatorView, ProjectView};

use super::row::{TreeRow, fold_command, labelled_section, set_open};
use super::running;
use crate::commands::{CommandId, OpensPage, ids};
use crate::state::{AppState, Route, RowItem};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{HasRowMenu, repository_mark_with_pixels, with_shortcut_help};

fn can_create(state: &AppState) -> bool {
    !state.in_setup() && state.shows_view(OperatorView::Configuration) && state.is_admin()
}

pub(super) fn shows(state: &AppState) -> bool {
    can_create(state) || !state.ordered_projects().is_empty()
}

pub(super) fn section(state: &AppState) -> El {
    let theme = &state.theme;
    let new_project = can_create(state).then(|| {
        let button = IconButton::new(&icons::PLUS)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("New project")
            .help("New project")
            .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                s.run_command(ids::PROJECT_NEW, tx);
            })
            .build(&theme.kit)
            .opens_page(ids::PROJECT_NEW)
            .key("nav-new-project");
        with_shortcut_help(button, state.chord(ids::PROJECT_NEW))
    });
    let run_listed = running::lists_open_run(state);
    let rows = state
        .ordered_projects()
        .into_iter()
        .flat_map(|project| project_rows(state, project, run_listed, theme))
        .collect();
    labelled_section("projects", "Projects", new_project, rows, theme)
}

fn project_rows(
    state: &AppState,
    project: &ProjectView,
    run_listed: bool,
    theme: &UsineTheme,
) -> Vec<El> {
    let pid = project.project_id().into_owned();
    let fold_key = format!("project:{pid}");
    let open = state.sidebar_open(&fold_key);
    let current = state.route.active_project() == Some(pid.as_str());
    // A run listed in the Running section is highlighted there.
    let on_run = matches!(state.route, Route::RunDetail { .. });
    let selected = current && if on_run { !run_listed } else { !open };

    let of = RowItem::Project(pid.clone());
    let mut head = TreeRow::new(project.display_name())
        .fold(fold_key.clone(), open)
        .mark(repository_mark_with_pixels(
            &project.repository,
            16.0,
            state.owner_avatar_pixels(&project.repository),
            theme,
        ))
        .selected(selected)
        .lit(state.row_menu_open(&of));
    let needs = state.project_needs_count(&pid);
    if needs > 0 {
        let count = text(needs.to_string())
            .font(theme.tabular_sm())
            .color(theme.ink(theme.colors.needs_you))
            .shrink_by(0.0)
            .a11y_hidden();
        head = head
            .trailing(count)
            .description(format!("{needs} need attention"));
    }
    if project.repositories.len() > 1 {
        head = head.help(format!("{} repositories", project.repositories.len()));
    }
    let fold = fold_command(&fold_key, !open);
    let head = head.build_with(format!("nav-project-{pid}"), theme, move |s, tx| {
        set_open(s, &fold_key, !open, tx);
    });
    let head = head.row_menu(of);
    let mut rows = vec![with_shortcut_help(head, state.chord(fold))];
    if !open {
        return rows;
    }

    let owns = |project: &str| project == pid;
    rows.push(page_row(
        "Board",
        &icons::BOARD,
        format!("nav-board-{pid}"),
        matches!(&state.route, Route::Board { project } if owns(project)),
        ids::NAV_BOARD,
        &pid,
        state,
    ));
    rows.push(page_row(
        "Tasks",
        &icons::TASKS,
        format!("nav-tasks-{pid}"),
        matches!(
            &state.route,
            Route::Tasks { project } | Route::TaskDetail { project, .. } if owns(project)
        ),
        ids::NAV_TASKS,
        &pid,
        state,
    ));
    rows.push(page_row(
        "Loops",
        &icons::LOOPS,
        format!("nav-loops-{pid}"),
        matches!(&state.route, Route::Loops { project } if owns(project)),
        ids::NAV_LOOPS,
        &pid,
        state,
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
            ids::NAV_PROJECT_SETTINGS,
            &pid,
            state,
        ));
    }
    rows
}

fn page_row(
    label: &str,
    glyph: &'static Icon,
    key: String,
    selected: bool,
    page: CommandId,
    project: &str,
    state: &AppState,
) -> El {
    TreeRow::new(label)
        .nested(1)
        .icon(glyph)
        .selected(selected)
        .build_page(key, state, page.on(project))
}
