//! The Instance rows, always listed: agents and workers as foldable groups, then the instance's pages.

use rune::{El, Icon, text};
use usine_rune_core::api::types::OperatorView;

use super::row::{PageRow, TreeRow, labelled_section, set_open};
use crate::commands::{CommandCall, CommandId, OpensPage, ids};
use crate::state::{AppState, Route, RowItem};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{HasRowMenu, brand_mark_el, tone_dot};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::run::parts::harness_label_for;
use crate::ui::settings::workers::WorkerStatus;

const AGENTS: &str = "agents";
const WORKERS: &str = "workers";

fn shows_configuration(state: &AppState) -> bool {
    state.shows_view(OperatorView::Configuration)
}

fn shows_members(state: &AppState) -> bool {
    state.shows_view(OperatorView::Members) && state.is_admin()
}

pub(super) fn shows(state: &AppState) -> bool {
    !state.in_setup() && (shows_configuration(state) || shows_members(state))
}

pub(super) fn section(state: &AppState) -> El {
    let theme = &state.theme;
    let mut rows = Vec::new();
    if lists_groups(state) {
        rows.extend(agents(state, theme));
        rows.extend(workers(state, theme));
    }
    rows.extend(pages(state).into_iter().map(|page| page.build(0, state)));
    labelled_section("instance", "Instance", None, rows, theme)
}

/// Whether the agents and the workers have their rows.
pub(super) fn lists_groups(state: &AppState) -> bool {
    shows_configuration(state) && state.is_admin()
}

/// The rows after the agents and the workers.
fn pages(state: &AppState) -> Vec<PageRow> {
    let mut rows = Vec::new();
    if lists_groups(state) {
        rows.push(PageRow {
            label: "Plugins",
            glyph: &icons::PLUG,
            key: "nav-plugins".to_owned(),
            selected: matches!(state.route, Route::Plugins | Route::PluginDetail { .. }),
            page: ids::NAV_PLUGINS.into(),
        });
    }
    if shows_members(state) {
        rows.push(PageRow {
            label: "Members",
            glyph: &icons::USERS,
            key: "nav-members".to_owned(),
            selected: state.route == Route::Members,
            page: ids::NAV_MEMBERS.into(),
        });
    }
    if shows_configuration(state) {
        rows.push(PageRow {
            label: "Settings",
            glyph: &icons::GEAR,
            key: "nav-instance-settings".to_owned(),
            selected: matches!(
                state.route,
                Route::InstanceSettings
                    | Route::NewInstanceRule
                    | Route::InstanceRule { .. }
                    | Route::InstanceRepository { .. }
                    | Route::InstanceAccess
                    | Route::InstanceBinding { .. }
                    | Route::InstanceHistory
            ),
            page: match state.is_admin() {
                true => ids::NAV_SETTINGS.into(),
                false => ids::NAV_ACCESS.into(),
            },
        });
    }
    rows
}

pub(super) fn lists_page(state: &AppState, page: &CommandCall) -> bool {
    pages(state).iter().any(|row| row.page == *page)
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
        let row = TreeRow::new(agent.name.clone()).description(harness);
        let mark = state.capabilities.harness(&agent.harness);
        // The mark names the harness, and leaves the width to the agent's name.
        let row = match mark.and_then(|harness| harness.mark.as_ref()) {
            Some(mark) => row.mark(brand_mark_el(mark, theme).help(harness)),
            None => row.icon(&icons::ROBOT).detail(text(harness)),
        };
        entities.push(entity_row(
            row,
            format!("nav-agent-{}", sanitize_key_segment(&agent.name)),
            current == Some(agent.name.as_str()),
            ids::AGENT_OPEN.on(agent.name.as_str()),
            theme,
        ));
    }
    for agent in configuration.iter().flat_map(|c| &c.invalid_agents) {
        entities.push(entity_row(
            TreeRow::new(agent.name.clone())
                .icon(&icons::ROBOT)
                .not_loaded(theme),
            format!("nav-agent-{}", sanitize_key_segment(&agent.name)),
            current == Some(agent.name.as_str()),
            ids::AGENT_OPEN.on(agent.name.as_str()),
            theme,
        ));
    }
    group(
        state,
        AGENTS,
        "Agents",
        &icons::ROBOT,
        Route::Agents,
        ids::NAV_AGENTS,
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
    let row = |name: &str, slots: Option<u64>| {
        let status = WorkerStatus::of(state, name);
        let (tone, status) = (status.tone(theme), status.label());
        let mut row = TreeRow::new(name).mark(tone_dot(tone).help(status.clone()));
        if let Some(slots) = slots {
            let noun = if slots == 1 { "slot" } else { "slots" };
            row = row
                .detail(text(format!("{slots} {noun}")))
                .description(format!("{status}, {slots} {noun}"));
        } else {
            row = row.description(status);
        }
        entity_row(
            row,
            format!("nav-worker-{}", sanitize_key_segment(name)),
            current == Some(name),
            ids::WORKER_OPEN.on(name),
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
                row(&worker.name, slots)
            })
            .collect(),
        None => live
            .iter()
            .map(|live| row(&live.name, Some(live.slots.capacity)))
            .collect(),
    };
    group(
        state,
        WORKERS,
        "Workers",
        &icons::SERVER,
        Route::Workers,
        ids::NAV_WORKERS,
        current.is_some(),
        entities,
        theme,
    )
}

/// A foldable group row and, while it is open, its entities. The row opens the list page.
#[allow(clippy::too_many_arguments)]
fn group(
    state: &AppState,
    fold_key: &'static str,
    label: &str,
    glyph: &'static Icon,
    list: Route,
    open_list: CommandId,
    entity_open: bool,
    entities: Vec<El>,
    theme: &UsineTheme,
) -> Vec<El> {
    let open = state.sidebar_open(fold_key);
    let on_list = state.route == list;
    let count = entities.len().to_string();
    let of = RowItem::Group {
        fold_key,
        page: open_list.clone().into(),
    };
    let head = TreeRow::new(label)
        .lit(state.row_menu_open(&of))
        .icon(glyph)
        .fold_with_chevron(fold_key, open)
        .selected(on_list || (entity_open && !open))
        .detail(text(count.clone()))
        .description(count)
        .build_with(format!("nav-{fold_key}"), theme, {
            let open_list = open_list.clone();
            move |s, tx| {
                if s.asks_for_tab(tx) {
                    s.run_command(open_list.clone(), tx);
                } else if s.route == list {
                    set_open(s, fold_key, !open, tx);
                } else {
                    set_open(s, fold_key, true, tx);
                    s.run_command(open_list.clone(), tx);
                }
            }
        })
        .opens_page(open_list)
        .row_menu(of);
    let mut rows = vec![head];
    if open {
        rows.extend(entities);
    }
    rows
}

fn entity_row(
    row: TreeRow,
    key: String,
    selected: bool,
    open: CommandCall,
    theme: &UsineTheme,
) -> El {
    row.nested(1).selected(selected).build(key, theme, open)
}
