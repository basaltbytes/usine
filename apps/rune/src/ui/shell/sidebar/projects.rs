//! The Projects rows, always listed: each project with its runs and its pages.

use rune::{Color, El, TextStyle, Tx, col, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::{OperatorView, ProjectView};

use super::row::{PageRow, TreeRow, fold_command, labelled_section, set_open};
use super::runs::{Runs, waiting_dot};
use crate::commands::{CommandCall, CommandId, OpensPage, ids};
use crate::state::{AppState, PROJECTS, Route, RowItem, project_fold_key};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    HasRowMenu, repository_mark_with_pixels, usine_mark_running_el, with_shortcut_help,
};

/// Between the rows of an open project and the next project.
const PROJECT_GAP: f32 = 6.0;

fn can_create(state: &AppState) -> bool {
    !state.in_setup() && state.shows_view(OperatorView::Configuration) && state.is_admin()
}

pub(super) fn shows(state: &AppState) -> bool {
    can_create(state)
        || !state.ordered_projects().is_empty()
        || Runs::collect(state).any_without_project()
}

pub(super) fn section(state: &AppState) -> El {
    let theme = &state.theme;
    let new_project = can_create(state).then(|| {
        let button = IconButton::new(&icons::PLUS)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("New project")
            .help("New project")
            .on_press(|s: &mut AppState, tx: &mut Tx| {
                s.run_command(ids::PROJECT_NEW, tx);
            })
            .build(&theme.kit)
            .opens_page(ids::PROJECT_NEW)
            .key("nav-new-project");
        with_shortcut_help(button, state.chord(ids::PROJECT_NEW))
    });
    let runs = Runs::collect(state);
    // Runs of no known project come first, where no project's row claims them.
    let mut rows: Vec<El> = runs.rows(None, state).collect();
    let mut apart = !rows.is_empty();
    for project in state.ordered_projects() {
        let open = state.sidebar_open(&project_fold_key(&project.project_id()));
        let group = col()
            .role("group")
            .label(project.display_name().to_owned())
            .w_full()
            .pt(if apart { PROJECT_GAP } else { 0.0 })
            .children(project_rows(state, project, open, &runs, theme));
        rows.push(group);
        apart = open;
    }
    labelled_section(PROJECTS, "Projects", new_project, rows, theme)
}

fn project_rows(
    state: &AppState,
    project: &ProjectView,
    open: bool,
    runs: &Runs,
    theme: &UsineTheme,
) -> Vec<El> {
    let pid = project.project_id().into_owned();
    let fold_key = project_fold_key(&pid);
    let current = state.route.active_project() == Some(pid.as_str());
    // The open run has its own row, unless its project is folded or it has ended.
    let on_run = matches!(state.route, Route::RunDetail { .. });
    let has_row = open && (!on_run || runs.lists_open_run(state));
    let selected = current && !has_row;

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
    let (waiting, running) = runs.count(&pid);
    // An item that needs attention can have no run, and so no row.
    let needs = state.project_needs_count(&pid).max(waiting);
    let counts = Counts {
        needs: if open && needs == waiting { 0 } else { needs },
        running: if open { 0 } else { running },
    };
    if counts.needs > 0 || counts.running > 0 {
        head = head.trailing(counts.build(selected, theme));
    }
    let spoken = [(needs, "need attention"), (running, "running")];
    let spoken = spoken.into_iter().filter(|(count, _)| *count > 0);
    let spoken: Vec<String> = spoken.map(|(n, what)| format!("{n} {what}")).collect();
    if !spoken.is_empty() {
        head = head.description(spoken.join(", "));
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
    if open {
        rows.extend(runs.rows(Some(&pid), state));
        rows.extend(pages(state, &pid).map(|page| page.build(state)));
    }
    rows
}

/// What the row of a project says about the work that has no row under it.
struct Counts {
    needs: usize,
    running: usize,
}

impl Counts {
    fn build(self, selected: bool, theme: &UsineTheme) -> El {
        let count = |mark: El, count: usize, font: TextStyle, ink: Color| {
            let number = text(count.to_string()).font(font).color(ink);
            (count > 0).then(|| row().gap(4.0).center_y().child(mark).child(number))
        };
        let tone = theme.colors.needs_you;
        let detail = theme.row_detail_ink(selected);
        row()
            .gap(8.0)
            .center_y()
            .shrink_by(0.0)
            .a11y_hidden()
            .children(count(
                waiting_dot(tone),
                self.needs,
                theme.tabular_sm(),
                theme.ink(tone),
            ))
            .children(count(
                usine_mark_running_el(12.0, theme),
                self.running,
                theme.tabular_xs(),
                detail,
            ))
    }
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
    let tasks = matches!(
        route,
        Route::Tasks { project } | Route::TaskDetail { project, .. } if owns(project)
    );
    let board = matches!(route, Route::Board { project } if owns(project));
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
        row(
            Route::ALL_TASKS,
            &icons::TASKS,
            "tasks",
            tasks,
            ids::NAV_TASKS,
        ),
        row("Board", &icons::BOARD, "board", board, ids::NAV_BOARD),
        row("Loops", &icons::LOOPS, "loops", loops, ids::NAV_LOOPS),
    ]
    .into_iter()
    .chain(shows_settings.then_some(settings))
}

/// Whether an open project has a row for `page`.
pub(super) fn lists_page(state: &AppState, page: &CommandCall) -> bool {
    state.ordered_projects().into_iter().any(|project| {
        let pid = project.project_id();
        state.sidebar_open(&project_fold_key(&pid))
            && pages(state, &pid).any(|row| row.page == *page)
    })
}
