//! The inspector of a worker's page: its settings and the harness logins on it.

use usine_rune_core::api::types::WorkerConfigurationView;

use super::form::worker_form_sections;
use super::helpers::workers_snapshot;
use super::live::logins_section;
use super::summary::worker_facts_section;
use crate::slots::{Entry, InspectorSection};
use crate::state::{AppState, EditorSlot, Route};
use crate::ui::settings::editor::{
    EntityEditorConfig, can_replace_open, entity_entries, shows_source,
};

pub(crate) fn entries() -> Vec<Entry<Vec<InspectorSection>>> {
    let mut entries = vec![
        Entry::new("settings", settings)
            .at(10)
            .visible(|s| open_config(s).is_some_and(|config| !shows_source(s, &config))),
        Entry::new("logins", logins)
            .at(20)
            .visible(|s| live_worker(s).is_some_and(|worker| !worker.harnesses.is_empty())),
    ];
    entries.extend(entity_entries(open_config));
    entries
}

fn open_worker(state: &AppState) -> Option<&str> {
    match &state.route {
        Route::WorkerDetail { worker } => Some(worker),
        _ => None,
    }
}

fn open_config(state: &AppState) -> Option<EntityEditorConfig> {
    open_worker(state).map(|worker| config(state, worker))
}

pub(super) fn config(state: &AppState, worker: &str) -> EntityEditorConfig {
    let is_admin = state.is_admin();
    EntityEditorConfig {
        slot: EditorSlot::Settings,
        title: worker.to_owned(),
        subtitle: None,
        file_path: Some(format!("usine.yaml › workers › {worker}")),
        kind: "worker".to_owned(),
        identifier: worker.to_owned(),
        can_edit: is_admin,
        can_delete: is_admin,
        direct_edit: true,
        history_route: is_admin.then_some(Route::InstanceHistory),
        references: worker_references(state, worker),
        allow_text_toggle: true,
        hidden_draft_paths: Vec::new(),
    }
}

fn worker_references(state: &AppState, worker: &str) -> Vec<String> {
    let Some(cfg) = state.configuration.as_ref() else {
        return Vec::new();
    };
    let mut refs = Vec::new();
    for agent in &cfg.agents {
        if agent
            .workers
            .as_deref()
            .is_some_and(|list| list.iter().any(|name| name == worker))
        {
            refs.push(format!("agent:{}", agent.name));
        }
    }
    for lp in &cfg.loops {
        if lp
            .workers
            .as_deref()
            .is_some_and(|list| list.iter().any(|name| name == worker))
        {
            refs.push(lp.name.clone());
        }
    }
    refs
}

fn live_worker(state: &AppState) -> Option<&WorkerConfigurationView> {
    let open = open_worker(state)?;
    let (workers, _) = workers_snapshot(state);
    workers.iter().find(|worker| worker.name == open)
}

/// The worker's settings: forms for people who can change them, and facts for the others.
fn settings(state: &AppState) -> Vec<InspectorSection> {
    let Some(worker) = open_worker(state) else {
        return Vec::new();
    };
    let live = live_worker(state);
    if !can_replace_open(state, &config(state, worker)) {
        let facts = live.map(|live| worker_facts_section(live, &state.theme));
        return facts.into_iter().collect();
    }
    let theme = state.theme.with_small_field_labels();
    worker_form_sections(state, worker, live, &theme)
        .into_iter()
        .map(|section| section.inspect(&theme))
        .collect()
}

fn logins(state: &AppState) -> Vec<InspectorSection> {
    let live = live_worker(state);
    live.map(|worker| logins_section(state, worker, &state.theme))
        .into_iter()
        .collect()
}
