//! Copies of the app's data, in the shapes of the contract. A script reads these and never
//! [`AppState`].

use std::cell::RefCell;
use std::rc::Rc;

use serde_json::{Value, json};
use usine_rune_core::api::types::{BoardItemLink, NeedView, RunSummaryView};

use crate::commands::page_call;
use crate::state::AppState;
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

pub(super) struct Snapshots([RefCell<Snapshot>; View::ALL.len()]);

impl Default for Snapshots {
    fn default() -> Self {
        Self(std::array::from_fn(|_| {
            RefCell::new(Snapshot {
                value: Rc::new(Value::Null),
                revision: 0,
            })
        }))
    }
}

impl Snapshots {
    pub fn get(&self, view: View) -> Snapshot {
        self.0[view as usize].borrow().clone()
    }

    pub fn revision(&self, view: View) -> u64 {
        self.0[view as usize].borrow().revision
    }

    /// Reads the app's data again. A view that is the same keeps its revision.
    pub fn update(&self, state: &AppState) {
        for view in View::ALL {
            let value = view.read(state);
            let mut held = self.0[view as usize].borrow_mut();
            if *held.value != value {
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
            "reason": stalled.reason_label(),
            "item": item(Some(&stalled.item)),
        })
    });
    let workers = desk.workers.iter().map(|worker| {
        json!({
            "name": worker.name,
            "used": worker.slots.leased,
            "capacity": worker.slots.capacity,
            "paused": worker.paused,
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
        "kind": snake_case(need.tag()),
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

/// The contract's word for a run state. The API can rename its own.
fn run_state(tag: &str) -> &'static str {
    match tag {
        "Pending" => "pending",
        "Queued" => "queued",
        "Waiting" => "waiting",
        "Running" => "running",
        "AwaitingCi" => "awaiting_ci",
        "Succeeded" => "succeeded",
        "HandedOff" => "handed_off",
        "Failed" => "failed",
        "Canceled" => "canceled",
        _ => "unknown",
    }
}

fn snake_case(tag: &str) -> String {
    let mut words = String::new();
    for letter in tag.chars() {
        if letter.is_uppercase() && !words.is_empty() {
            words.push('_');
        }
        words.extend(letter.to_lowercase());
    }
    words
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

    /// Catches a script that gets a word of the API which its types don't have.
    #[test]
    fn run_states_are_words_of_the_contract() {
        for state in ["AwaitingCi", "HandedOff", "Failed", "Paused"] {
            let declared = format!("| \"{}\"", run_state(state));
            assert!(contract::TYPES.contains(&declared), "{state}");
        }
        assert_eq!(run_state("Paused"), "unknown");
    }
}
