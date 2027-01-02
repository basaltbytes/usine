//! The inspector of an agent's page: how the agent runs, and what uses it.

use rune::{Cursor, El, Tx, col, icon, row, text};
use usine_rune_core::api::types::{
    AgentConfigSummary, BrainOptionView, ConfigurationView, Message,
};

use super::form::execution_section;
use super::{harness_badge_el, stored_field};
use crate::commands::{OpensPage, ids};
use crate::slots::{Entry, InspectorSection};
use crate::state::{AppState, EditorSlot, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{Callout, INSPECTOR_PILL_MAX_W};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::brain::option_pill;
use crate::ui::settings::editor::{
    EntityEditorConfig, can_replace_open, entity_entries, fact_row, shows_source,
};

pub(crate) fn entries() -> Vec<Entry<Vec<InspectorSection>>> {
    let mut entries = vec![
        Entry::new("model-warning", model_warning)
            .at(5)
            .visible(|s| open_summary(s).is_some_and(|agent| !agent.model_warnings.is_empty())),
        Entry::new("execution", execution)
            .at(10)
            .visible(|s| open_config(s).is_some_and(|config| !shows_source(s, &config))),
        Entry::new("used-by", used_by)
            .at(20)
            .visible(|s| open_agent(s).is_some_and(|agent| !loop_references(s, agent).is_empty())),
    ];
    entries.extend(entity_entries(open_config));
    entries
}

fn open_agent(state: &AppState) -> Option<&str> {
    match &state.route {
        Route::AgentDetail { agent } => Some(agent),
        _ => None,
    }
}

fn open_summary(state: &AppState) -> Option<&AgentConfigSummary> {
    let agent = open_agent(state)?;
    let configuration = state.configuration.as_ref()?;
    configuration.agents.iter().find(|a| a.name == agent)
}

fn open_config(state: &AppState) -> Option<EntityEditorConfig> {
    open_agent(state).map(|agent| config(state, agent))
}

pub(super) fn config(state: &AppState, agent: &str) -> EntityEditorConfig {
    let is_admin = state.is_admin();
    EntityEditorConfig {
        slot: EditorSlot::Settings,
        title: agent.to_owned(),
        subtitle: None,
        file_path: Some(format!("agents/{agent}.md")),
        kind: "agent".to_owned(),
        identifier: agent.to_owned(),
        can_edit: is_admin,
        can_delete: is_admin,
        direct_edit: true,
        history_route: is_admin.then_some(Route::InstanceHistory),
        references: loop_references(state, agent),
        allow_text_toggle: true,
        hidden_draft_paths: Vec::new(),
    }
}

/// The server's sentences about the agent's models that no connected worker offers.
fn model_warning(state: &AppState) -> Vec<InspectorSection> {
    let Some(agent) = open_summary(state) else {
        return Vec::new();
    };
    let sentences: Vec<String> = agent.model_warnings.iter().map(Message::plain).collect();
    let callout = Callout::warning()
        .description(sentences.join("\n"))
        .build(&state.theme.kit)
        .key("agent-model-warning");
    vec![InspectorSection::new(callout)]
}

/// How the agent runs: a form for people who can change it, and facts for the others.
fn execution(state: &AppState) -> Vec<InspectorSection> {
    let Some(agent) = open_agent(state) else {
        return Vec::new();
    };
    let section = if can_replace_open(state, &config(state, agent)) {
        let theme = state.theme.with_small_field_labels();
        execution_section(state, agent, &theme).inspect(&theme)
    } else {
        execution_facts(state, open_summary(state), &state.theme)
    };
    vec![section]
}

fn execution_facts(
    state: &AppState,
    summary: Option<&AgentConfigSummary>,
    theme: &UsineTheme,
) -> InspectorSection {
    let harness = stored_field(state, summary, |a| &a.harness, "harness");
    let model = stored_field(state, summary, |a| &a.model, "model").to_owned();
    let options = summary.map_or_else(
        || {
            let effort = state.entity_editor.form_value.get("effort");
            let effort = effort.and_then(serde_json::Value::as_str);
            let option = effort.map(|effort| BrainOptionView::effort(effort, effort));
            option.into_iter().collect()
        },
        |agent| agent.options.clone(),
    );
    let workers = summary
        .and_then(|agent| agent.workers.as_deref())
        .filter(|list| !list.is_empty())
        .map(|list| list.join(", "))
        .or_else(|| {
            state
                .entity_editor
                .entity
                .as_ref()
                .and_then(|entity| entity.value.get("workers"))
                .and_then(serde_json::Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(serde_json::Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .filter(|joined| !joined.is_empty())
        })
        .unwrap_or_else(|| "Any worker that the loop allows".to_owned());
    let shows_workers = state
        .configuration
        .as_ref()
        .is_some_and(ConfigurationView::shows_worker_targets);
    let facts = col()
        .w_full()
        .gap(4.0)
        .child(fact_row(
            "Harness",
            harness_badge_el(state, harness, theme),
            theme,
        ))
        .child(fact_row(
            "Model",
            text(model.clone())
                .font(theme.mono_sm())
                .color(theme.colors.text)
                .truncate()
                .shrink()
                .min_w(0.0)
                .help(model),
            theme,
        ))
        .children(options.iter().map(|option| {
            let value = option_pill(&option.value_label, INSPECTOR_PILL_MAX_W, theme);
            fact_row(&option.label, value, theme)
        }))
        .children(shows_workers.then(|| {
            fact_row(
                "Workers",
                text(workers.clone())
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text)
                    .truncate()
                    .shrink()
                    .min_w(0.0)
                    .help(workers),
                theme,
            )
        }));
    InspectorSection::new(facts).title("Model & execution")
}

/// The loops that reference the agent, named by project and loop.
fn used_by(state: &AppState) -> Vec<InspectorSection> {
    let Some(agent) = open_agent(state) else {
        return Vec::new();
    };
    let safe_agent = sanitize_key_segment(agent);
    let references = loop_references(state, agent);
    // The rows' hover fill extends past the section's text, so their icons line up with it.
    let rows = col()
        .mx(-8.0)
        .children(references.iter().enumerate().map(|(idx, name)| {
            loop_row(state, name, &state.theme).key(format!("agent-ref-loop-{safe_agent}-{idx}"))
        }));
    vec![InspectorSection::new(rows).title("Used by")]
}

fn loop_row(state: &AppState, name: &str, theme: &UsineTheme) -> El {
    let project = loop_project_target(state, name);
    let label = match name.split_once('/') {
        Some((id, short)) => {
            let project = state
                .configuration
                .as_ref()
                .and_then(|cfg| cfg.projects.iter().find(|p| p.id == id))
                .map_or(id, |p| p.name.as_str());
            format!("{project} / {short}")
        }
        None => name.to_owned(),
    };
    let line = row()
        .w_full()
        .h(28.0)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .radius(theme.kit.radius.md)
        .child(
            icon(&icons::LOOPS, 16.0)
                .color(theme.colors.text_muted)
                .a11y_hidden(),
        )
        .child(
            text(label.clone())
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_secondary)
                .truncate()
                .shrink()
                .min_w(0.0),
        );
    if project.is_none() {
        return line;
    }
    let command = ids::LOOP_OPEN.on(name);
    line.role("link")
        .label(format!("Open loop {label}"))
        .cursor(Cursor::Pointer)
        .focusable(true)
        .hover_fill(theme.colors.hover_subtle)
        .opens_page(command.clone())
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.follow_link(command.clone(), tx);
        })
}

fn loop_references(state: &AppState, agent: &str) -> Vec<String> {
    let Some(cfg) = state.configuration.as_ref() else {
        return Vec::new();
    };
    if let Some(summary) = cfg.agents.iter().find(|a| a.name == agent)
        && !summary.loops.is_empty()
    {
        return summary.loops.clone();
    }
    cfg.loops
        .iter()
        .filter(|lp| lp.agent == agent)
        .map(|lp| lp.name.clone())
        .collect()
}

/// The project whose Loops page shows the loop.
pub(crate) fn loop_project_target(state: &AppState, loop_name: &str) -> Option<String> {
    if let Some((proj, _)) = loop_name.split_once('/')
        && !proj.is_empty()
    {
        return Some(proj.to_owned());
    }
    state
        .configuration
        .as_ref()
        .and_then(|c| c.projects.first().map(|p| p.id.clone()))
        .or_else(|| {
            state
                .ordered_projects()
                .first()
                .map(|p| p.project_id().into_owned())
        })
}
