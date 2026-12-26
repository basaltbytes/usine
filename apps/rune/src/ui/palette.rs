//! Command palette for page actions, navigation, cached task and run search, and global actions.

use crate::ui::components::read::DetailPrefetch;
use std::collections::HashSet;
use std::rc::Rc;

use rune::{Chord, ChordKey, El, Key, KeyEvent, ScrollSpec, Tx, col, el, row, text};
use rune_kit::{ScrollBar, TextInput, scrim};
use usine_rune_core::api::types::{FactoryOverview, repository_project_slug};

use crate::commands::{CommandCall, Entry, OpensPage, Section, ids, task_route, task_target};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    compact_empty_state, key_legend, keycaps, keycaps_on, overlay_surface,
};
use crate::ui::run::parts::{short_loop_name, short_prefix};

const MAX_DYNAMIC_TASK_RESULTS: usize = 12;
const MAX_DYNAMIC_RUN_RESULTS: usize = 12;

/// Opens the palette to choose the page of a new tab, or closes it.
pub(crate) fn toggle_for_new_tab(state: &mut AppState) {
    if state.palette_open && state.workspace.palette_opens_tab {
        state.palette_open = false;
        return;
    }
    if !state.palette_open {
        toggle(state);
    }
    state.workspace.palette_opens_tab = true;
}

/// Opens the palette in place of what floats over the page, or closes it.
pub(crate) fn toggle(state: &mut AppState) {
    state.palette_open = !state.palette_open;
    state.workspace.palette_opens_tab = false;
    if !state.palette_open {
        return;
    }
    state.close_menus();
    state.connections_modal_open = false;
    state.updates_modal_open = false;
    state.app_settings_open = false;
    crate::ui::desktop_plugins::close(state);
    state.sign_out_confirm_open = false;
    state.notification_tray_open = false;
    state.tray_confirm_cancel = None;
    let panel = &state.conversation_panel;
    state.conversation_ui.palette_panel = panel.open.then(|| panel.view.clone());
    state.close_conversation_panel();
    state.tasks_pool_popover = None;
    state.board_ui.open_menu_item = None;
    state.board_ui.open_menu_sub = None;
    if let Some(rs) = state.active_run.as_mut() {
        rs.resume_popover_session = None;
    }
    if let Some(ts) = state.active_task.as_mut() {
        ts.move_menu_open = false;
        ts.step_menu_run = None;
        ts.walkthrough.picker_open = false;
    }
    state.palette_query = rune::TextEdit::default();
    state.palette_query.focused = true;
    state.palette_index = 0;
}

fn handle_key(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx, items: &[Entry]) -> bool {
    match ev.key {
        Key::Escape => {
            state.palette_open = false;
            true
        }
        Key::Down | Key::Up => {
            let last = items.len().saturating_sub(1);
            let current = state.palette_index.min(last);
            state.palette_index = if ev.key == Key::Down {
                (current + 1).min(last)
            } else {
                current.saturating_sub(1)
            };
            tx.scroll_into_view_in(
                "palette-list-scroll",
                format!("palette-row-{}", state.palette_index),
            );
            true
        }
        Key::Enter => {
            submit(state, items, ev.mods.cmd, tx);
            true
        }
        _ => false,
    }
}

fn submit(state: &mut AppState, items: &[Entry], in_tab: bool, tx: &mut Tx) {
    let index = state.palette_index.min(items.len().saturating_sub(1));
    if let Some(item) = items.get(index).filter(|item| item.enabled) {
        run(state, item, in_tab, tx);
    }
}

/// The command of a row that opens a page. A page's own row runs a handler instead.
fn page_call<'a>(state: &AppState, item: &'a Entry) -> Option<&'a CommandCall> {
    let call = item.call.as_ref();
    call.filter(|call| item.enabled && item.page.is_none() && state.commands.opens_page(call))
}

/// Runs a row. With `in_tab`, a page opens in a new tab.
fn run(state: &mut AppState, item: &Entry, in_tab: bool, tx: &mut Tx) {
    if item
        .call
        .as_ref()
        .is_some_and(|call| call.id == ids::TAB_NEW)
    {
        // The page of the new tab is the next choice.
        state.palette_query = rune::TextEdit::default();
        state.palette_query.focused = true;
        state.palette_index = 0;
        state.workspace.palette_opens_tab = true;
        return;
    }
    let in_tab = in_tab || state.workspace.palette_opens_tab;
    let page = page_call(state, item).filter(|_| in_tab && state.can_add_tabs());
    match page {
        Some(call) => {
            state.run_command(ids::TAB_OPEN.on(call.to_string()), tx);
        }
        None => state.run_entry(item, tx),
    }
    state.palette_open = false;
}

/// Loads the task or run of a search result while the pointer rests on it.
fn prefetch(row: El, call: &CommandCall) -> El {
    let Some(target) = &call.target else {
        return row;
    };
    if call.id == ids::RUN_OPEN {
        return row.prefetch_run(target);
    }
    match task_route(target).filter(|_| call.id == ids::TASK_OPEN) {
        Some(Route::TaskDetail {
            repository, number, ..
        }) => row.prefetch_task(&repository, number),
        _ => row,
    }
}

pub(crate) fn overlay(state: &AppState, theme: &UsineTheme) -> El {
    let entries = Rc::new(palette_entries(state));
    let keys = entries.clone();
    let submit_items = entries.clone();
    let selected_idx = state.palette_index.min(entries.len().saturating_sub(1));

    let search_input = TextInput::new(&state.palette_query)
        .label("Search commands")
        .placeholder("Search…")
        .leading_icon(&icons::SEARCH)
        .width(None)
        .plain()
        .autofocus()
        .on_edit(|s: &mut AppState| &mut s.palette_query)
        .on_change(|s: &mut AppState, _| s.palette_index = 0)
        .on_key(move |s: &mut AppState, ev, tx| handle_key(s, ev, tx, &keys))
        .on_submit(move |s: &mut AppState, tx| submit(s, &submit_items, false, tx))
        .build(&theme.kit)
        .key("palette-search");

    let mut list = col().w_full().padding(6.0).gap(2.0);
    if entries.is_empty() {
        list = list.child(compact_empty_state("No matching commands", theme));
    } else {
        let mut previous_group = None;
        for (idx, item) in entries.iter().enumerate() {
            let disabled = !item.enabled;
            let group = item.section.title();
            if previous_group != Some(group) {
                list = list.child(
                    row().px(8.0).py(6.0).child(
                        text(group)
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text_muted),
                    ),
                );
                previous_group = Some(group);
            }
            let is_sel = idx == selected_idx;
            let mut row_el = row()
                .key(row_key(item))
                .w_full()
                .px(8.0)
                .py(8.0)
                .gap(8.0)
                .center_y()
                .justify_between()
                .radius(theme.kit.radius.sm)
                .fill(if is_sel {
                    theme.colors.surface
                } else {
                    rune::Color::TRANSPARENT
                })
                .role("button")
                .label(item.title.clone())
                .disabled(disabled)
                .child(
                    col()
                        .gap(2.0)
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .child(
                            text(item.title.clone())
                                .font(theme.kit.ty.ui_medium)
                                .color(if disabled {
                                    theme.colors.text_faint
                                } else if is_sel {
                                    theme.ink(theme.colors.accent)
                                } else {
                                    theme.colors.text
                                })
                                .truncate(),
                        )
                        .children((!item.subtitle.is_empty()).then(|| {
                            text(item.subtitle.clone())
                                .font(theme.kit.ty.small)
                                .color(if is_sel {
                                    theme.ink(theme.colors.text_muted)
                                } else {
                                    theme.colors.text_muted
                                })
                                .wrap()
                                .w_full()
                        })),
                );
            let chord = item.call.clone().and_then(|call| state.chord(call));
            if let Some(chord) = chord {
                row_el = row_el.shortcut_hint(chord.label()).child(if is_sel {
                    keycaps_on(chord, theme.colors.surface, theme)
                } else {
                    keycaps(chord, theme)
                });
            }
            if !disabled {
                if let Some(call) = &item.call {
                    row_el = prefetch(row_el, call);
                }
                if let Some(call) = page_call(state, item) {
                    let behind = ids::TAB_OPEN_BEHIND.on(call.to_string());
                    row_el = if state.tabs_on() {
                        row_el.on_middle_press(move |s: &mut AppState, tx: &mut Tx| {
                            if s.run_command(behind.clone(), tx) {
                                s.palette_open = false;
                            }
                        })
                    } else {
                        row_el.opens_page(call.clone())
                    };
                }
                let items = entries.clone();
                if !is_sel {
                    row_el = row_el.hover(theme.colors.hover_subtle);
                }
                row_el = row_el.on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    if let Some(item) = items.get(idx) {
                        run(s, item, tx.mods().cmd, tx);
                    }
                });
            }
            list = list.child(
                col()
                    .w_full()
                    .key(format!("palette-row-{idx}"))
                    .child(row_el),
            );
        }
    }

    let modal_panel = overlay_surface(col(), theme)
        .key("command-palette-panel")
        .role("dialog")
        .label("Command palette")
        .hit()
        .on_press(|_: &mut AppState| {})
        .w(theme.layout.modal_md_w)
        .max_h(440.0)
        .child(
            row()
                .w_full()
                .px(12.0)
                .py(8.0)
                .center_y()
                .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                .child(search_input),
        )
        .child(
            col()
                .key("palette-list-scroll")
                .w_full()
                .shrink()
                .min_h(0.0)
                .max_h(340.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(list)
                .scroll_bar_styled(theme.scroll_bar()),
        )
        .child(
            row()
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(12.0)
                .center_y()
                .fill(theme.colors.panel)
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(key_legend(
                    &[Chord::new(ChordKey::Up), Chord::new(ChordKey::Down)],
                    "Navigate",
                    theme,
                ))
                .child(key_legend(&[Chord::new(ChordKey::Enter)], "Select", theme))
                .child(key_legend(&[Chord::new(ChordKey::Escape)], "Close", theme)),
        );

    el().key("command-palette-layer")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .child(
            scrim("command-palette-scrim", |s: &mut AppState| {
                s.palette_open = false;
            })
            .fill(theme.colors.overlay_scrim),
        )
        .child(
            col()
                .w_full()
                .h_full()
                .pt(24.0)
                .items_center()
                .child(modal_panel),
        )
}

fn row_key(item: &Entry) -> String {
    let id = match &item.call {
        Some(call) => call.to_string(),
        None => item.title.clone(),
    };
    if item.section == Section::Page {
        format!("palette-item-page-{id}")
    } else {
        format!("palette-item-{id}")
    }
}

fn palette_entries(state: &AppState) -> Vec<Entry> {
    let mut entries = state.commands.entries(state);
    let q = state.palette_query.text.trim().to_ascii_lowercase();
    if q.is_empty() {
        return entries;
    }
    entries.retain(|e| {
        e.title.to_ascii_lowercase().contains(&q) || e.subtitle.to_ascii_lowercase().contains(&q)
    });
    append_matching_tasks(state, &q, &mut entries);
    append_matching_runs(state, &q, &mut entries);
    entries
}

fn append_matching_tasks(state: &AppState, q: &str, out: &mut Vec<Entry>) {
    let mut seen: HashSet<(String, u64)> = HashSet::new();
    let mut added = 0usize;
    let q_num = q.strip_prefix('#').unwrap_or(q);

    let mut consider = |project_id: &str, repository: &str, number: u64, title: &str| {
        if added >= MAX_DYNAMIC_TASK_RESULTS {
            return;
        }
        let dedup_key = (repository.to_ascii_lowercase(), number);
        if seen.contains(&dedup_key) {
            return;
        }
        let num_str = number.to_string();
        let hash_num = format!("#{number}");
        let matches = title.to_ascii_lowercase().contains(q)
            || repository.to_ascii_lowercase().contains(q)
            || hash_num.contains(q)
            || (!q_num.is_empty() && num_str.contains(q_num));
        if !matches {
            return;
        }
        seen.insert(dedup_key);
        added += 1;
        out.push(Entry {
            call: Some(task_target(project_id, repository, number)),
            page: None,
            title: format!("#{number} {title}"),
            subtitle: format!("Task · {repository}"),
            section: Section::Tasks,
            enabled: true,
        });
    };

    for project in state.projects_full.values().chain(state.projects.values()) {
        let pid = project.project_id();
        for lane in &project.board.lanes {
            let folded = state
                .folded_lanes
                .get(&(pid.as_ref().to_owned(), lane.id().to_owned()))
                .map(|f| f.items.as_slice())
                .unwrap_or(&[]);
            for card in lane.items().iter().chain(folded.iter()) {
                consider(pid.as_ref(), &card.repository, card.number, &card.title);
            }
        }
    }

    if let Some(overview) = &state.overview {
        let (projects, identities) = match overview {
            FactoryOverview::Ready {
                projects,
                identities,
                ..
            }
            | FactoryOverview::NeedsSetup {
                projects,
                identities,
                ..
            } => (projects, identities),
        };
        for project in projects {
            let pid = project.project_id();
            for lane in &project.board.lanes {
                for card in lane.items() {
                    consider(pid.as_ref(), &card.repository, card.number, &card.title);
                }
            }
        }
        for id in identities {
            let pid = state
                .project_for_repository(&id.repository)
                .unwrap_or_else(|| repository_project_slug(&id.repository));
            consider(&pid, &id.repository, id.number, &id.title);
        }
    }
}

fn append_matching_runs(state: &AppState, q: &str, out: &mut Vec<Entry>) {
    let mut seen: HashSet<String> = HashSet::new();
    let mut added = 0usize;

    let mut consider = |run_id: &str, loop_name: &str, repository: &str, item_key: &str| {
        if added >= MAX_DYNAMIC_RUN_RESULTS || seen.contains(run_id) {
            return;
        }
        let matches = run_id.to_ascii_lowercase().contains(q)
            || loop_name.to_ascii_lowercase().contains(q)
            || repository.to_ascii_lowercase().contains(q)
            || item_key.to_ascii_lowercase().contains(q);
        if !matches {
            return;
        }
        seen.insert(run_id.to_owned());
        added += 1;
        out.push(Entry {
            call: Some(ids::RUN_OPEN.on(run_id)),
            page: None,
            title: format!(
                "Run {} · {}",
                short_prefix(run_id, 8),
                short_loop_name(loop_name)
            ),
            subtitle: format!("{repository} · {item_key}"),
            section: Section::Runs,
            enabled: true,
        });
    };

    for entry in &state.desk.running {
        consider(
            &entry.run.id,
            &entry.run.loop_name,
            &entry.run.repository,
            &entry.run.item_key,
        );
    }
    for entry in &state.desk.last_outcomes {
        consider(
            &entry.run.id,
            &entry.run.loop_name,
            &entry.run.repository,
            &entry.run.item_key,
        );
    }
    for project in state.projects_full.values().chain(state.projects.values()) {
        for run in project.runs.as_deref().unwrap_or(&[]) {
            consider(&run.id, &run.loop_name, &run.repository, &run.item_key);
        }
    }
    if let Some(overview) = &state.overview {
        for project in overview.projects() {
            for run in project.runs.as_deref().unwrap_or(&[]) {
                consider(&run.id, &run.loop_name, &run.repository, &run.item_key);
            }
        }
    }
}
