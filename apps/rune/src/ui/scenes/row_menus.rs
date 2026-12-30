//! The menu of each kind of item, as a right click on its row opens it.

use rune::PointerPress;
use usine_rune_core::api::types::{ItemRef, UncardedRunView};

use super::{menus, reads, sample_run_summary, scene_conversations, sidebar, tabs};
use super::{scene_overview_stats, scene_worker_detail};
use crate::commands::{CommandCall, ids};
use crate::state::{AppState, CancelRunConfirm, MenuAnchor, PageList, RowItem, RunList, TaskList};

fn right_click(state: &mut AppState, row: &str, of: RowItem, [x, y]: [f32; 2]) {
    let anchor = MenuAnchor::Row {
        at: PointerPress { x, y },
        row: Some(row.to_owned()),
    };
    state.open_row_menu(of, anchor);
}

fn run(list: RunList) -> RowItem {
    RowItem::Run {
        id: "run-142".to_owned(),
        list,
    }
}

fn task(list: TaskList) -> RowItem {
    RowItem::Task {
        project: "core".to_owned(),
        item_key: "acme/core#142".to_owned(),
        list,
    }
}

fn page(list: PageList, page: impl Into<CommandCall>) -> RowItem {
    RowItem::Page {
        list,
        page: page.into(),
    }
}

/// The sidebar with tabs on, so that a menu has every entry.
fn tree(state: &mut AppState) {
    sidebar::tree(state);
    state.show_tabs();
}

pub(super) fn sidebar_page(state: &mut AppState) {
    tree(state);
    let of = page(PageList::Sidebar, ids::NAV_TASKS.on("core"));
    right_click(state, "nav-tasks-core", of, [120.0, 644.0]);
}

pub(super) fn sidebar_project(state: &mut AppState) {
    tree(state);
    let of = RowItem::Project("core".to_owned());
    right_click(state, "nav-project-core", of, [120.0, 588.0]);
}

/// Every other section is folded, so that the agents are in view.
pub(super) fn sidebar_agents(state: &mut AppState) {
    tree(state);
    for key in [
        "running",
        "conversations",
        "project:core",
        "project:billing",
    ] {
        state.set_sidebar_open(key, false);
    }
    let of = RowItem::Group {
        fold_key: "agents",
        page: ids::NAV_AGENTS.into(),
    };
    right_click(state, "nav-agents", of, [120.0, 370.0]);
}

pub(super) fn sidebar_run(state: &mut AppState) {
    tree(state);
    right_click(
        state,
        "nav-run-run-142",
        run(RunList::Sidebar),
        [120.0, 220.0],
    );
}

pub(super) fn tasks(state: &mut AppState) {
    state.show_tabs();
    reads::tasks(state);
    let row = "tasks-memo-core-acme/core#142";
    right_click(state, row, task(TaskList::Tasks), [700.0, 300.0]);
}

pub(super) fn board_card(state: &mut AppState) {
    state.show_tabs();
    reads::board(state);
    let row = "board-card-acme/core#142";
    right_click(state, row, task(TaskList::Board), [680.0, 330.0]);
}

pub(super) fn board_uncarded(state: &mut AppState) {
    state.show_tabs();
    reads::board(state);
    let mut run_142 = sample_run_summary("run-142", "core/triage", "Running");
    run_142.item_key = "schedule:core/triage".to_owned();
    for projects in [&mut state.projects, &mut state.projects_full] {
        if let Some(project) = projects.get_mut("core") {
            project.runs = Some(vec![run_142.clone()]);
            project.uncarded_runs = Some(vec![UncardedRunView {
                run_id: run_142.id.clone(),
                item: Some(ItemRef {
                    key: run_142.item_key.clone(),
                    label: "core/triage".to_owned(),
                    ..ItemRef::default()
                }),
                issues: Vec::new(),
            }]);
        }
    }
    let row = "uncarded-run-row-run-142";
    right_click(state, row, run(RunList::Uncarded), [680.0, 822.0]);
}

/// Overview with the running and the recent runs on top.
fn overview(state: &mut AppState) {
    scene_overview_stats(state);
    state.show_tabs();
    let sections = ["running", "recent-runs", "needs-attention"];
    state
        .slots
        .set_layout(&serde_json::json!({ "overview": sections }));
}

pub(super) fn overview_running(state: &mut AppState) {
    overview(state);
    right_click(
        state,
        "running-run-142",
        run(RunList::Running),
        [700.0, 262.0],
    );
}

pub(super) fn overview_recent(state: &mut AppState) {
    overview(state);
    let of = RowItem::Run {
        id: "run-129".to_owned(),
        list: RunList::Recent,
    };
    right_click(state, "outcome-run-129", of, [700.0, 402.0]);
}

pub(super) fn worker(state: &mut AppState) {
    scene_worker_detail(state);
    state.show_tabs();
    let of = run(RunList::Attempts("eu-hetzner-1".to_owned()));
    right_click(state, "worker-attempt-run-142", of, [640.0, 326.0]);
}

pub(super) fn task_history(state: &mut AppState) {
    state.show_tabs();
    menus::task_run(state);
    right_click(
        state,
        "task-step-header-run-142",
        run(RunList::History),
        [700.0, 467.0],
    );
}

/// The menu of a task chip in a message of the supervisor.
pub(super) fn chip(state: &mut AppState) {
    scene_conversations(state);
    state.show_tabs();
    let chip = "ref-task-page-reply-turn-1-b0-142-4";
    let of = RowItem::Link {
        chip: Some(chip.to_owned()),
        page: ids::TASK_OPEN.on("core/acme/core#142"),
    };
    right_click(state, chip, of, [900.0, 285.0]);
}

pub(super) fn breadcrumb(state: &mut AppState) {
    tabs::breadcrumbs(state);
    let of = page(PageList::Breadcrumbs, ids::AGENT_OPEN.on("coding-agent"));
    right_click(state, "crumb-agent.open:coding-agent", of, [480.0, 74.0]);
}

/// The question that **Cancel run…** of any menu asks, over Overview.
pub(super) fn cancel_run(state: &mut AppState) {
    overview(state);
    state.cancel_run_confirm = Some(CancelRunConfirm {
        of: run(RunList::Running),
        run_id: "run-142".to_owned(),
        loop_name: "core/implement".to_owned(),
        subject: Some("issue #142".to_owned()),
    });
}
