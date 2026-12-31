//! Issues that a triage of a Sentry issue opened, in **Tasks** and on the board.

use usine_rune_core::api::types::{
    BoardLaneView, ItemRef, ProjectView, RunSummaryView, TaskOpeningView, UncardedRunView,
};

use super::board::opened_task_card;
use super::{reads, sample_run_summary};
use crate::state::AppState;

/// The issue that the first of the two triages opened.
const OPENED: u64 = 162;

pub(super) fn sentry_issue(id: &str, label: &str) -> ItemRef {
    ItemRef {
        key: format!(r#"["sentry","acme","{id}"]"#),
        source: "sentry".to_owned(),
        stream: "sentry.issue".to_owned(),
        label: label.to_owned(),
        url: Some(format!("https://acme.sentry.io/issues/{id}/")),
    }
}

fn triage(id: &str, item: &ItemRef) -> RunSummaryView {
    RunSummaryView {
        item_key: item.key.clone(),
        pull_request_url: None,
        ..sample_run_summary(id, "core/triage", "Succeeded")
    }
}

/// Adds two triages without a card: one opened #162, and the other opened no issue.
fn add_triages(project: &mut ProjectView) {
    let conflict = sentry_issue("7909215722", "CORE-M Error: write conflict");
    let timeout = sentry_issue(
        "7909215723",
        "CORE-N Error: request timed out while the import reads its first page",
    );
    let opened = triage("triage-opened", &conflict);
    let quiet = triage("triage-quiet", &timeout);

    let mut card = opened_task_card(OPENED, "Retry the import on a write conflict", &opened);
    card.openings = vec![TaskOpeningView {
        run_id: opened.id.clone(),
        item: conflict.clone(),
        usage: card.usage.clone(),
    }];
    project.uncarded_runs = Some(vec![
        UncardedRunView {
            run_id: opened.id.clone(),
            item: Some(conflict),
            issues: card.items.clone(),
        },
        UncardedRunView {
            run_id: quiet.id.clone(),
            item: Some(timeout),
            issues: Vec::new(),
        },
    ]);
    project.runs = Some(vec![opened, quiet]);
    let mut lanes = project.board.lanes.iter_mut();
    if let Some(BoardLaneView::WritableBoardLane {
        items, total_items, ..
    }) = lanes.next()
    {
        items.push(card);
        *total_items = Some(items.len() as u64);
    }
}

fn add_to_projects(state: &mut AppState) {
    for projects in [&mut state.projects, &mut state.projects_full] {
        if let Some(project) = projects.get_mut("core") {
            add_triages(project);
        }
    }
}

pub(super) fn tasks(state: &mut AppState) {
    reads::tasks(state);
    add_to_projects(state);
}

pub(super) fn board(state: &mut AppState) {
    reads::board(state);
    add_to_projects(state);
}
