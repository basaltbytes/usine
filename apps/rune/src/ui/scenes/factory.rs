//! Scenes of the runs of a busy factory: the header of a run in each state, on its page and in the
//! drawer, and the rows of the sidebar. The two harnesses have the marks that the server sends.

mod header;
mod rows;

use serde_json::{Value, json};
use usine_rune_core::api::types::{
    AgentBrain, BoardItemLink, BrainOptionView, BrandMark, FactoryOverview,
    HarnessPresentationView, NeedView, ProjectView, TaskIdentityView,
};

pub(super) use header::{Moment, card, confirm, drawer, long, menu, page};
pub(super) use rows::{approval, attention, budget, failed, hover, no_harness, projects, runs};

use super::seed_ready_base;
use crate::state::AppState;

const REPOSITORY: &str = "acme/usine";
const PROJECT: &str = "usine";
const SPARK: &str = "claude-code";
const BLOSSOM: &str = "codex";
/// `2026-12-27T15:57:00Z`.
const NOW: i64 = 1_798_387_020_000;

fn ago(minutes: i64) -> String {
    let at = chrono::DateTime::from_timestamp_millis(NOW - minutes * 60_000);
    at.unwrap_or_default().to_rfc3339()
}

fn spark() -> AgentBrain {
    brain(SPARK, "claude-opus-5-6", "High")
}

fn blossom() -> AgentBrain {
    brain(BLOSSOM, "gpt-5.6-sol", "High")
}

fn brain(harness: &str, model: &str, effort: &str) -> AgentBrain {
    AgentBrain {
        harness: harness.to_owned(),
        model: model.to_owned(),
        options: vec![BrainOptionView::effort(&effort.to_lowercase(), effort)],
    }
}

fn harness(id: &str, label: &str, mark: &str) -> HarnessPresentationView {
    let marks: Value = serde_json::from_str(include_str!("factory/marks.json")).unwrap_or_default();
    HarnessPresentationView {
        id: id.to_owned(),
        label: label.to_owned(),
        mark: serde_json::from_value::<BrandMark>(marks[mark].clone()).ok(),
        handoff: None,
        own_tools: None,
    }
}

fn issue(repository: &str, number: u64, title: &str) -> Value {
    json!({
        "itemKey": format!("{repository}#{number}"), "kind": "issue", "number": number,
        "title": title, "url": format!("https://github.com/{repository}/issues/{number}"),
        "state": "issue-open"
    })
}

fn pull_request(number: u64, title: &str, state: &str) -> Value {
    json!({
        "itemKey": format!("{REPOSITORY}#{number}"), "kind": "pr", "number": number,
        "title": title, "url": format!("https://github.com/{REPOSITORY}/pull/{number}"),
        "state": state
    })
}

fn link(item: Value) -> Option<BoardItemLink> {
    serde_json::from_value(item).ok()
}

/// A task as the navigation lists it, with the items that belong to it.
fn task(items: Vec<Value>) -> Option<TaskIdentityView> {
    let mut identity = items.first()?.clone();
    identity["repository"] = json!(REPOSITORY);
    identity["items"] = json!(items);
    serde_json::from_value(identity).ok()
}

fn project(id: &str, repository: &str, template: &ProjectView) -> ProjectView {
    let mut project = template.clone();
    project.id = Some(id.to_owned());
    project.name = Some(repository.to_owned());
    project.repository = repository.to_owned();
    project.repositories = vec![repository.to_owned()];
    project.runs = None;
    project.board = Default::default();
    project
}

/// A factory with three projects and nothing to do.
fn factory(state: &mut AppState) {
    seed_ready_base(state);
    state.deterministic_now_ms = Some(NOW);
    state.capabilities.harness_details = vec![
        harness(SPARK, "Claude Code", "claude"),
        harness(BLOSSOM, "Codex", "openai"),
    ];
    state.desk.running.clear();
    state.desk.not_moving.clear();
    let Some(FactoryOverview::Ready {
        projects,
        identities,
        ..
    }) = &mut state.overview
    else {
        return;
    };
    let template = projects[0].clone();
    *projects = [
        (PROJECT, REPOSITORY),
        ("mini-factory", "octo/mini-factory"),
        ("website", "acme/website"),
    ]
    .map(|(id, repository)| project(id, repository, &template))
    .to_vec();
    identities.clear();
    state.projects = projects
        .iter()
        .map(|project| (project.project_id().into_owned(), project.clone()))
        .collect();
    set_needs(state, Vec::new());
}

fn set_needs(state: &mut AppState, needs: Vec<NeedView>) {
    if let Some(overview) = &mut state.overview {
        overview.set_attention(needs, Vec::new());
    }
    state.sync_attention();
}

fn add_task(state: &mut AppState, items: Vec<Value>) {
    if let Some(FactoryOverview::Ready { identities, .. }) = &mut state.overview {
        identities.extend(task(items));
    }
}
