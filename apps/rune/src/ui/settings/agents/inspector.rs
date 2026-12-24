//! The inspector of an agent's page: how the agent runs, and what uses it.

use rune::{Color, Cursor, El, Tx, col, icon, row, text};
use usine_rune_core::api::types::{AgentConfigSummary, Message};

use super::form::execution_section;
use super::{harness_badge_el, stored_field};
use crate::commands::ids;
use crate::slots::{Entry, InspectorSection};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::Callout;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{
    EntityEditorConfig, can_replace_open, entity_entries, fact_row, shows_source, status_pill,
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

pub(super) fn effort_tone(effort: &str, theme: &UsineTheme) -> Color {
    match effort {
        "off" | "minimal" => theme.colors.text_muted,
        "low" => theme.colors.info,
        "medium" => theme.colors.run_active,
        "high" => theme.colors.accent,
        "xhigh" | "max" => theme.colors.warning,
        _ => theme.colors.text_secondary,
    }
}

fn execution_facts(
    state: &AppState,
    summary: Option<&AgentConfigSummary>,
    theme: &UsineTheme,
) -> InspectorSection {
    let harness = stored_field(state, summary, |a| &a.harness, "harness");
    let model = stored_field(state, summary, |a| &a.model, "model").to_owned();
    let effort = stored_field(state, summary, |a| &a.effort, "effort");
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
        .child(fact_row(
            "Reasoning effort",
            status_pill(effort, effort_tone(effort, theme), theme),
            theme,
        ));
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
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(command.clone(), tx);
        })
}

/// Opens the project's Loops page on `name`.
pub(crate) fn open_loop(state: &mut AppState, name: &str, _tx: &mut Tx) {
    let Some(project) = loop_project_target(state, name) else {
        return;
    };
    state.selected_loop = Some(name.to_owned());
    state.request_navigate(Route::Loops { project });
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

fn loop_project_target(state: &AppState, loop_name: &str) -> Option<String> {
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
