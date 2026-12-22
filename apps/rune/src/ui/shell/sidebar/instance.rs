//! The Instance section: agents and workers as foldable groups, then the instance's pages.

use rune::{Color, El, Icon};
use usine_rune_core::api::types::{OperatorView, PreflightCheckView, WorkerDeskView};

use super::row::{Section, TreeRow, detail};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::tone_dot;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::run::parts::harness_label_for;

const AGENTS: &str = "agents";
const WORKERS: &str = "workers";

pub(super) fn section(state: &AppState, theme: &UsineTheme) -> Option<El> {
    let shows_configuration = state.shows_view(OperatorView::Configuration);
    let configures = shows_configuration && state.is_admin();
    let shows_members = state.shows_view(OperatorView::Members) && state.is_admin();
    if state.in_setup() || !(shows_configuration || shows_members) {
        return None;
    }
    Some(
        Section::new("instance", "Instance").build(state, theme, || {
            let mut rows = Vec::new();
            if configures {
                rows.extend(agents(state, theme));
                rows.extend(workers(state, theme));
                rows.push(page_row(
                    "Plugins",
                    &icons::PLUG,
                    "nav-plugins",
                    matches!(state.route, Route::Plugins | Route::PluginDetail { .. }),
                    Route::Plugins,
                    theme,
                ));
            }
            if shows_members {
                rows.push(page_row(
                    "Members",
                    &icons::USERS,
                    "nav-members",
                    state.route == Route::Members,
                    Route::Members,
                    theme,
                ));
            }
            if shows_configuration {
                rows.push(page_row(
                    "Settings",
                    &icons::GEAR,
                    "nav-instance-settings",
                    matches!(
                        state.route,
                        Route::InstanceSettings
                            | Route::NewInstanceRule
                            | Route::InstanceRule { .. }
                            | Route::InstanceRepository { .. }
                            | Route::InstanceAccess
                            | Route::InstanceBinding { .. }
                            | Route::InstanceHistory
                    ),
                    if state.is_admin() {
                        Route::InstanceSettings
                    } else {
                        Route::InstanceAccess
                    },
                    theme,
                ));
            }
            rows
        }),
    )
}

fn agents(state: &AppState, theme: &UsineTheme) -> Vec<El> {
    let current = match &state.route {
        Route::AgentDetail { agent } => Some(agent.as_str()),
        _ => None,
    };
    let configuration = state.configuration.as_ref();
    let mut entities: Vec<El> = Vec::new();
    for agent in configuration.iter().flat_map(|c| &c.agents) {
        let harness = harness_label_for(state, &agent.harness);
        entities.push(entity_row(
            TreeRow::new(agent.name.clone())
                .trailing(detail(harness, theme))
                .description(harness),
            format!("nav-agent-{}", sanitize_key_segment(&agent.name)),
            current == Some(agent.name.as_str()),
            Route::AgentDetail {
                agent: agent.name.clone(),
            },
            theme,
        ));
    }
    for agent in configuration.iter().flat_map(|c| &c.invalid_agents) {
        let name = agent.name.clone();
        entities.push(
            TreeRow::new(name.clone())
                .nested(1)
                .trailing(detail("Not loaded", theme).color(theme.colors.run_failed))
                .description("Not loaded")
                .selected(current == Some(name.as_str()))
                .build(
                    format!("nav-agent-{}", sanitize_key_segment(&name)),
                    theme,
                    move |s, tx| {
                        let route = Route::AgentDetail {
                            agent: name.clone(),
                        };
                        s.request_navigate_tx(route.clone(), tx);
                        // The form can't show an agent whose file doesn't parse.
                        if s.route == route {
                            s.entity_editor.text_mode = true;
                        }
                    },
                ),
        );
    }
    group(
        state,
        AGENTS,
        "Agents",
        &icons::ROBOT,
        Route::Agents,
        current.is_some(),
        entities,
        theme,
    )
}

fn workers(state: &AppState, theme: &UsineTheme) -> Vec<El> {
    let current = match &state.route {
        Route::WorkerDetail { worker } => Some(worker.as_str()),
        _ => None,
    };
    let row = |name: &str, live: Option<&WorkerDeskView>, slots: Option<u64>| {
        let (tone, status) = worker_status(live, theme);
        let mut row = TreeRow::new(name).mark(tone_dot(tone).help(status));
        if let Some(slots) = slots {
            let noun = if slots == 1 { "slot" } else { "slots" };
            row = row
                .trailing(detail(format!("{slots} {noun}"), theme))
                .description(format!("{status}, {slots} {noun}"));
        } else {
            row = row.description(status);
        }
        entity_row(
            row,
            format!("nav-worker-{}", sanitize_key_segment(name)),
            current == Some(name),
            Route::WorkerDetail {
                worker: name.to_owned(),
            },
            theme,
        )
    };
    let live = &state.desk.workers;
    // The desk also lists workers that lost their configuration and so have no page.
    let entities = match &state.configuration {
        Some(configuration) => configuration
            .workers
            .iter()
            .map(|worker| {
                let live = live.iter().find(|live| live.name == worker.name);
                let slots = live
                    .map(|live| &live.slots)
                    .or(worker.slots.as_ref())
                    .map(|slots| slots.capacity);
                row(&worker.name, live, slots)
            })
            .collect(),
        None => live
            .iter()
            .map(|live| row(&live.name, Some(live), Some(live.slots.capacity)))
            .collect(),
    };
    group(
        state,
        WORKERS,
        "Workers",
        &icons::SERVER,
        Route::Workers,
        current.is_some(),
        entities,
        theme,
    )
}

fn worker_status(live: Option<&WorkerDeskView>, theme: &UsineTheme) -> (Color, &'static str) {
    let unchecked = (theme.colors.text_faint, "Not checked");
    let Some(live) = live else {
        return unchecked;
    };
    if live.paused {
        return (theme.colors.run_canceled, "Paused");
    }
    if live.provisioning.is_some() {
        return (theme.colors.run_failed, "Failed");
    }
    match live.preflight {
        Some(PreflightCheckView::Passed { .. }) => (theme.colors.run_succeeded, "Passed"),
        Some(PreflightCheckView::Degraded { .. }) => (theme.colors.warning, "Degraded"),
        Some(PreflightCheckView::Deferred { .. }) => (theme.colors.info, "Deferred"),
        Some(PreflightCheckView::Failed { .. }) => (theme.colors.run_failed, "Failed"),
        Some(PreflightCheckView::Unknown) | None => unchecked,
    }
}

/// A foldable group row and, while it is open, its entities. The row opens the list page.
#[allow(clippy::too_many_arguments)]
fn group(
    state: &AppState,
    fold_key: &'static str,
    label: &str,
    glyph: &'static Icon,
    list: Route,
    entity_open: bool,
    entities: Vec<El>,
    theme: &UsineTheme,
) -> Vec<El> {
    let open = state.sidebar_open(fold_key);
    let on_list = state.route == list;
    let count = entities.len().to_string();
    let head = TreeRow::new(label)
        .icon(glyph)
        .fold_with_chevron(fold_key, open, theme)
        .selected(on_list || (entity_open && !open))
        .trailing(detail(count.clone(), theme))
        .description(count)
        .build(format!("nav-{fold_key}"), theme, move |s, tx| {
            if s.route == list {
                s.set_sidebar_open(fold_key, !open);
            } else {
                s.set_sidebar_open(fold_key, true);
                s.request_navigate_tx(list.clone(), tx);
            }
        });
    let mut rows = vec![head];
    if open {
        rows.extend(entities);
    }
    rows
}

fn entity_row(row: TreeRow, key: String, selected: bool, target: Route, theme: &UsineTheme) -> El {
    row.nested(1)
        .selected(selected)
        .build(key, theme, move |s, tx| {
            s.request_navigate_tx(target.clone(), tx);
        })
}

fn page_row(
    label: &str,
    glyph: &'static Icon,
    key: &str,
    selected: bool,
    target: Route,
    theme: &UsineTheme,
) -> El {
    TreeRow::new(label)
        .nested(0)
        .icon(glyph)
        .selected(selected)
        .build(key.to_owned(), theme, move |s, tx| {
            s.request_navigate_tx(target.clone(), tx);
        })
}
