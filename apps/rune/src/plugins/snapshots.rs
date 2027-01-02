//! Copies of the app's data, in the shapes of the contract. A script reads these and never
//! [`AppState`].

use std::cell::RefCell;
use std::rc::Rc;

use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use usine_rune_core::api::types::{BoardItemLink, NeedView, RunSummaryView, StallReasonView};
use usine_rune_core::plugins::PageId;

use crate::commands::page_call;
use crate::state::{AppState, Route};
use crate::ui::settings::workers::check_checked_at;
use crate::ui::shell;

/// What a script can read, each with a revision of its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum View {
    Overview,
    Projects,
    Route,
    Connection,
}

impl View {
    pub const ALL: [Self; 4] = [
        Self::Overview,
        Self::Projects,
        Self::Route,
        Self::Connection,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::Overview => "overview",
            Self::Projects => "projects",
            Self::Route => "route",
            Self::Connection => "connection",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|view| view.name() == name)
    }

    fn read(self, state: &AppState) -> Value {
        match self {
            Self::Overview => overview(state),
            Self::Projects => projects(state),
            Self::Route => json!({
                "page": page(state),
                "project": state.route.active_project(),
            }),
            Self::Connection => json!({
                "name": shell::instance_name(state),
                "url": state.server.url,
            }),
        }
    }
}

#[derive(Clone)]
pub(super) struct Snapshot {
    pub value: Rc<Value>,
    pub revision: u64,
}

pub(super) struct Snapshots {
    views: [RefCell<Snapshot>; View::ALL.len()],
    /// The page of a script that is open. [`View::Route`] has the same value for all of them.
    script_page: RefCell<Option<PageId>>,
    /// Tells the time that the ages in entries count to.
    pub clock: Rc<dyn Fn() -> DateTime<Utc>>,
}

impl Default for Snapshots {
    fn default() -> Self {
        let nothing = || Snapshot {
            value: Rc::new(Value::Null),
            revision: 0,
        };
        Self {
            views: std::array::from_fn(|_| RefCell::new(nothing())),
            script_page: RefCell::default(),
            clock: Rc::new(Utc::now),
        }
    }
}

impl Snapshots {
    pub fn now(&self) -> DateTime<Utc> {
        (self.clock)()
    }

    pub fn get(&self, view: View) -> Snapshot {
        self.views[view as usize].borrow().clone()
    }

    pub fn revision(&self, view: View) -> u64 {
        self.views[view as usize].borrow().revision
    }

    /// Reads the app's data again. A view that is the same keeps its revision.
    pub fn update(&self, state: &AppState) {
        let script_page = match &state.route {
            Route::PluginPage { id } => Some(id.clone()),
            _ => None,
        };
        let other_page = self.script_page.replace(script_page.clone()) != script_page;
        for view in View::ALL {
            let value = view.read(state);
            let mut held = self.views[view as usize].borrow_mut();
            if *held.value != value || (view == View::Route && other_page) {
                held.value = Rc::new(value);
                held.revision += 1;
            }
        }
    }
}

/// The page that is open, in the words of the commands: `overview`, or `run` for one run.
fn page(state: &AppState) -> String {
    let id = page_call(&state.route).id.to_string();
    match id.split_once('.') {
        Some(("nav", page)) => page.to_owned(),
        Some((area, _)) => area.to_owned(),
        None => id,
    }
}

fn overview(state: &AppState) -> Value {
    let Some(overview) = state.overview.as_ref().filter(|_| state.desk_loaded) else {
        return Value::Null;
    };
    let desk = &state.desk;
    let running = desk.running.iter();
    let recent = desk.last_outcomes.iter();
    let stalled = desk.not_moving.iter().map(|stalled| {
        json!({
            "loop": stalled.loop_name,
            "repository": stalled.repository,
            "reason": stall_reason(&stalled.reason),
            "item": item(Some(&stalled.item)),
        })
    });
    let workers = desk.workers.iter().map(|worker| {
        json!({
            "name": worker.name,
            "used": worker.slots.leased,
            "capacity": worker.slots.capacity,
            "paused": worker.paused,
            "preflightAt": worker.preflight.as_ref().and_then(check_checked_at),
        })
    });
    json!({
        "needs": overview.needs_you().iter().map(need).collect::<Vec<_>>(),
        "running": running
            .map(|entry| run(state, &entry.run, entry.item.as_ref()))
            .collect::<Vec<_>>(),
        "recentRuns": recent
            .map(|entry| run(state, &entry.run, entry.item.as_ref()))
            .collect::<Vec<_>>(),
        "stalled": stalled.collect::<Vec<_>>(),
        "workers": workers.collect::<Vec<_>>(),
    })
}

fn need(need: &NeedView) -> Value {
    json!({
        "id": need.id(),
        "kind": need_kind(need.tag()),
        "title": need.title(),
        "summary": need.summary(),
        "projects": need.projects(),
        "runId": need.run_id(),
    })
}

fn run(state: &AppState, run: &RunSummaryView, link: Option<&BoardItemLink>) -> Value {
    json!({
        "id": run.id,
        "loop": run.loop_name,
        "agent": run.agent,
        "repository": run.repository,
        "project": state.project_for_repository(&run.repository),
        "state": run_state(run.state.as_str()),
        "startedAt": run.opened_at,
        "endedAt": run.closed_at,
        "item": item(link),
    })
}

fn item(link: Option<&BoardItemLink>) -> Option<Value> {
    link.map(|link| json!({ "number": link.number, "title": link.title, "url": link.url }))
}

/// The API's name of each run state, and the contract's word for it. The API can rename its own.
const RUN_STATES: [(&str, &str); 9] = [
    ("Pending", "pending"),
    ("Queued", "queued"),
    ("Waiting", "waiting"),
    ("Running", "running"),
    ("AwaitingCi", "awaiting_ci"),
    ("Succeeded", "succeeded"),
    ("HandedOff", "handed_off"),
    ("Failed", "failed"),
    ("Canceled", "canceled"),
];
const UNKNOWN_STATE: &str = "unknown";

fn run_state(tag: &str) -> &'static str {
    let mut states = RUN_STATES.iter();
    let state = states.find(|(of_api, _)| *of_api == tag);
    state.map_or(UNKNOWN_STATE, |(_, word)| word)
}

/// The API's name of the run state that the contract calls `word`.
pub(super) fn state_tag(word: &str) -> Option<&'static str> {
    if word == UNKNOWN_STATE {
        return Some("Unknown");
    }
    let mut states = RUN_STATES.iter();
    let state = states.find(|(_, of_contract)| *of_contract == word);
    state.map(|(tag, _)| *tag)
}

/// The contract's word for what waits for the operator.
fn need_kind(tag: &str) -> &'static str {
    match tag {
        "ApprovalNeed" => "approval",
        "BackgroundWaitNeed" => "background_wait",
        "BoardProjectionNeed" => "board_projection",
        "CheckRunsWithheldNeed" => "check_runs_withheld",
        "ConfigFileNeed" => "config_file",
        "CycleBudgetNeed" => "cycle_budget",
        "EffectExpansionFailureNeed" => "effect_expansion_failure",
        "EffectFailureNeed" => "effect_failure",
        "GitHubAccessNeed" => "github_access",
        "GitHubAccessCheckFailedNeed" => "github_access_check_failed",
        "GitHubTokenNeed" => "github_token",
        "PermissionRequestNeed" => "permission_request",
        "PoolLimitNeed" => "pool_limit",
        "ProviderCapacityNeed" => "provider_capacity",
        "RunFailureNeed" => "run_failure",
        "SourceFailureNeed" => "source_failure",
        "UnconfiguredWorkerNeed" => "unconfigured_worker",
        "UnconfirmedStopNeed" => "unconfirmed_stop",
        "UnresponsiveWorkerNeed" => "unresponsive_worker",
        "UpgradeDrainNeed" => "upgrade_drain",
        "WorkerGatewayNeed" => "worker_gateway",
        "WorkerPausedNeed" => "worker_paused",
        "WorkerPreflightNeed" => "worker_preflight",
        "WorkerQuotaNeed" => "worker_quota",
        _ => "unknown",
    }
}

/// The contract's word for why an item doesn't move.
fn stall_reason(reason: &StallReasonView) -> &'static str {
    match reason {
        StallReasonView::AwaitingApproval { .. } => "awaiting_approval",
        StallReasonView::AwaitingPoll => "awaiting_poll",
        StallReasonView::BehindRun { .. } => "behind_run",
        StallReasonView::ClosedUnchanged { .. } => "closed_unchanged",
        StallReasonView::ConfigurationHeld { .. } => "configuration_held",
        StallReasonView::CycleBudgetUsedUp { .. } => "cycle_budget_used_up",
        StallReasonView::SuppressedForOperator { .. } => "held_for_operator",
        StallReasonView::LoopPaused => "loop_paused",
        StallReasonView::QueuedForWorker { .. } => "queued_for_worker",
        StallReasonView::RunFailed { .. } => "run_failed",
        StallReasonView::WaitingForStop { .. } => "waiting_for_stop",
        StallReasonView::WaitingForUpgrade { .. } => "waiting_for_upgrade",
        StallReasonView::Unknown => "unknown",
    }
}

fn projects(state: &AppState) -> Value {
    let projects = state.ordered_projects().into_iter().map(|project| {
        let repositories = match project.repositories.as_slice() {
            [] => std::slice::from_ref(&project.repository),
            all => all,
        };
        json!({
            "id": project.project_id(),
            "name": project.display_name(),
            "repositories": repositories,
        })
    });
    projects.collect()
}

#[cfg(test)]
mod tests {
    use usine_rune_core::plugins::contract;

    use super::*;
    use crate::ui::tests::build_scene_runtime;

    /// Checks that `value` has the fields of `shape`, and those in its lists and objects too.
    fn check(value: &Value, shape: &str) {
        let declared = contract::shape(shape).expect("a shape of the contract");
        let object = value.as_object().expect("an object");
        let fields: Vec<&str> = declared.fields.iter().map(|field| field.name).collect();
        let mut found: Vec<&str> = object.keys().map(String::as_str).collect();
        for field in &fields {
            assert!(found.contains(field), "{shape}.{field} is missing");
        }
        found.retain(|field| !fields.contains(field));
        assert!(found.is_empty(), "{shape} doesn't declare {found:?}");
        for field in ["kind", "reason", "state"] {
            if let Some(word) = object.get(field).and_then(Value::as_str) {
                let declared = format!("| \"{word}\"");
                assert!(
                    contract::TYPES.contains(&declared),
                    "{shape}.{field}: {word}"
                );
            }
        }
        for (list, shape) in [
            ("needs", "Need"),
            ("running", "Run"),
            ("recentRuns", "Run"),
            ("stalled", "Stalled"),
            ("workers", "Worker"),
        ] {
            for entry in object
                .get(list)
                .into_iter()
                .flat_map(Value::as_array)
                .flatten()
            {
                check(entry, shape);
            }
        }
        if let Some(item) = object.get("item").filter(|item| !item.is_null()) {
            check(item, "Item");
        }
    }

    /// Catches a need that the API adds or renames and that scripts then only see as `unknown`, and
    /// a word that `usine.d.ts` doesn't have.
    #[test]
    fn every_need_has_a_word_of_the_contract() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/api/src/needs/needs.ts"
        );
        let source = std::fs::read_to_string(path).expect("the needs of the API");
        let tags = source.split('"').skip(1).step_by(2);
        let is_tag =
            |tag: &&str| tag.ends_with("Need") && tag.chars().all(|c| c.is_ascii_alphanumeric());
        let tags: Vec<&str> = tags.filter(is_tag).collect();
        assert!(tags.contains(&"RunFailureNeed"), "{tags:?}");
        for tag in tags {
            let kind = need_kind(tag);
            assert_ne!(
                kind, "unknown",
                "add {tag} to `need_kind` and contract.json"
            );
            let declared = format!("| \"{kind}\"");
            assert!(contract::TYPES.contains(&declared), "{kind}");
        }
    }

    /// Catches a field that a script reads by the name in `usine.d.ts` and doesn't find.
    #[test]
    fn every_view_has_the_fields_of_the_contract() {
        for scene in ["overview", "needs-attention", "workers"] {
            let (mut rt, _sent) = build_scene_runtime(scene);
            rt.state.desk_loaded = true;
            let snapshots = Snapshots::default();
            snapshots.update(&rt.state);
            check(&snapshots.get(View::Overview).value, "Overview");
            check(&snapshots.get(View::Route).value, "Route");
            check(&snapshots.get(View::Connection).value, "Connection");
            let projects = snapshots.get(View::Projects).value;
            let projects = projects.as_array().expect("a list");
            assert!(!projects.is_empty(), "{scene}");
            for project in projects {
                check(project, "Project");
            }
        }
    }
}
