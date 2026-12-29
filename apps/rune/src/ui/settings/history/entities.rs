//! The changed entities of a revision, each a link to its page while the configuration has it.

use rune::{Cursor, El, Tx, text};
use usine_rune_core::api::types::{ConfigurationEntityKey, ConfigurationView, PermissionScope};

use crate::commands::{
    CommandCall, OpensPage, binding_target, history_target, ids, repository_target, rule_target,
};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{MONO_CHIP_MAX_W, Pill};
use crate::ui::markdown::sanitize_key_segment;

/// The command that opens the page of `key`, or `None` when the loaded configuration doesn't have
/// the entity. A label has no page of its own and opens its history in its project.
fn entity_page(state: &AppState, key: &ConfigurationEntityKey) -> Option<CommandCall> {
    let name = key.identifier.as_str();
    if key.kind == "plugin" {
        let mut plugins = state.plugins.iter().flat_map(|view| &view.plugins);
        return plugins
            .any(|plugin| plugin.name == name)
            .then(|| ids::PLUGIN_OPEN.on(name));
    }
    let stored = state.configuration.as_ref()?;
    match key.kind.as_str() {
        "settings" => Some(ids::NAV_SETTINGS.into()),
        "project" => stored
            .projects
            .iter()
            .any(|project| project.id == name)
            .then(|| ids::NAV_PROJECT_SETTINGS.on(name)),
        "loop" => {
            let valid = stored.loops.iter().map(|entry| &entry.name);
            let quarantined = stored.quarantined_loops.iter().map(|entry| &entry.name);
            valid
                .chain(quarantined)
                .any(|entry| entry == name)
                .then(|| ids::LOOP_OPEN.on(name))
        }
        "agent" => {
            let valid = stored.agents.iter().map(|agent| &agent.name);
            let invalid = stored.invalid_agents.iter().map(|agent| &agent.name);
            valid
                .chain(invalid)
                .any(|agent| agent == name)
                .then(|| ids::AGENT_OPEN.on(name))
        }
        "worker" => stored
            .workers
            .iter()
            .any(|worker| worker.name == name)
            .then(|| ids::WORKER_OPEN.on(name)),
        "repository" => stored
            .repositories
            .iter()
            .any(|repository| repository.name.eq_ignore_ascii_case(name))
            .then(|| repository_target(repository_project(stored, name), name)),
        "binding" => {
            let mut bindings = stored.bindings.iter();
            let binding = bindings.find(|binding| binding.name == name)?;
            let project = match &binding.scope {
                PermissionScope::Project { project } => Some(project.as_str()),
                PermissionScope::Instance => None,
            };
            Some(binding_target(project, name))
        }
        "rule" => stored
            .rules
            .iter()
            .any(|rule| rule.name == name)
            .then(|| rule_target(name)),
        "label" => {
            let (project, label) = name.split_once('/')?;
            let mut projects = stored.projects.iter();
            let declared = &projects.find(|entry| entry.id == project)?.labels;
            declared
                .iter()
                .any(|entry| entry.name == label)
                .then(|| history_target(Some(project), "label", name))
        }
        _ => None,
    }
}

fn repository_project<'a>(stored: &'a ConfigurationView, repository: &str) -> Option<&'a str> {
    let mut projects = stored.projects.iter();
    let project = projects.find(|project| {
        let mut names = project.repositories.iter();
        names.any(|name| name.eq_ignore_ascii_case(repository))
    })?;
    Some(&project.id)
}

/// Renders an entity that revision `number` changed: a link to its page, or plain text for an
/// entity that no longer exists.
pub(super) fn entity_link(
    state: &AppState,
    number: u64,
    key: &ConfigurationEntityKey,
    theme: &UsineTheme,
) -> El {
    let label = format!("{}: {}", key.kind, key.identifier);
    let id = sanitize_key_segment(&key.as_key_string());
    let id = format!("history-entity-{number}-{id}");
    let Some(page) = entity_page(state, key) else {
        return text(label.clone())
            .key(id)
            .font(theme.mono_sm())
            .color(theme.colors.text_muted)
            .truncate()
            .max_w(MONO_CHIP_MAX_W)
            .help(label);
    };
    Pill::code(label.clone())
        .ink(theme.colors.accent)
        .max_w(MONO_CHIP_MAX_W)
        .pressable()
        .build(theme)
        .key(id)
        .role("link")
        .label(format!("Open {label}"))
        .help(label)
        .cursor(Cursor::Pointer)
        .focusable(true)
        .opens_page(page.clone())
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.follow_link(page.clone(), tx);
        })
}
