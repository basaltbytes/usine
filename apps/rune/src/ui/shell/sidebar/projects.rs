//! The Projects rows, always listed: each project and its pages.

use rune::{El, Tx, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::{OperatorView, ProjectView};

use super::row::{PageRow, TreeRow, fold_command, labelled_section, set_open};
use super::running;
use crate::commands::{CommandCall, CommandId, OpensPage, ids};
use crate::state::{AppState, Route, RowItem};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{HasRowMenu, repository_mark_with_pixels, with_shortcut_help};

/// Goes before the ID of a project in its fold key.
const FOLD: &str = "project:";

/// The key under which the rows of the project `id` fold.
pub(crate) fn fold_key(id: &str) -> String {
    format!("{FOLD}{id}")
}

/// The project whose rows fold under `key`.
pub(super) fn folded_by(key: &str) -> Option<&str> {
    key.strip_prefix(FOLD)
}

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
    let fold_key = fold_key(&pid);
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

    rows.extend(pages(state, &pid).map(|page| page.build(1, state)));
    rows
}

/// The rows of a project's pages, while it isn't folded.
fn pages(state: &AppState, pid: &str) -> impl Iterator<Item = PageRow> {
    let owns = |project: &str| project == pid;
    let row = |label, glyph, key: &str, selected, page: CommandId| PageRow {
        label,
        glyph,
        key: format!("nav-{key}-{pid}"),
        selected,
        page: page.on(pid),
    };
    let route = &state.route;
    let board = matches!(route, Route::Board { project } if owns(project));
    let tasks = matches!(
        route,
        Route::Tasks { project } | Route::TaskDetail { project, .. } if owns(project)
    );
    let loops = matches!(route, Route::Loops { project } if owns(project));
    let settings = matches!(
        route,
        Route::ProjectSettings { project }
            | Route::ProjectRepository { project, .. }
            | Route::ProjectAccess { project }
            | Route::ProjectBinding { project, .. }
            | Route::ProjectHistory { project }
            if owns(project)
    );
    let settings = row(
        "Settings",
        &icons::GEAR,
        "project-settings",
        settings,
        ids::NAV_PROJECT_SETTINGS,
    );
    let shows_settings = state.shows_view(OperatorView::ProjectConfiguration);
    [
        row("Board", &icons::BOARD, "board", board, ids::NAV_BOARD),
        row("Tasks", &icons::TASKS, "tasks", tasks, ids::NAV_TASKS),
        row("Loops", &icons::LOOPS, "loops", loops, ids::NAV_LOOPS),
    ]
    .into_iter()
    .chain(shows_settings.then_some(settings))
}

/// Whether an open project has a row for `page`.
pub(super) fn lists_page(state: &AppState, page: &CommandCall) -> bool {
    state.ordered_projects().into_iter().any(|project| {
        let pid = project.project_id();
        state.sidebar_open(&fold_key(&pid)) && pages(state, &pid).any(|row| row.page == *page)
    })
}
