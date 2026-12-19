//! Command palette for page actions, navigation, cached task and run search, and global actions.

pub(crate) mod page;

use crate::ui::components::read::DetailPrefetch;
use page::PageCommands;
use std::collections::HashSet;
use std::rc::Rc;

use rune::{El, Key, KeyEvent, ScrollSpec, Tx, col, el, row, text};
use rune_kit::{ScrollBar, TextInput, scrim};
use usine_rune_core::api::types::{FactoryOverview, OperatorView, repository_project_slug};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::keycap;
use crate::ui::run::parts::{short_loop_name, short_prefix};

const MAX_DYNAMIC_TASK_RESULTS: usize = 12;
const MAX_DYNAMIC_RUN_RESULTS: usize = 12;

#[derive(Clone)]
enum PaletteAction {
    Page(page::Handler),
    Denied,
    Navigate(Route),
    OpenRun(String),
    RefreshAll,
    ToggleSidebar,
}

#[derive(Clone)]
struct PaletteEntry {
    id: String,
    title: String,
    subtitle: String,
    action: PaletteAction,
}

fn handle_key(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx, items: &[PaletteEntry]) -> bool {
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
            submit(state, items, tx);
            true
        }
        _ => false,
    }
}

fn submit(state: &mut AppState, items: &[PaletteEntry], tx: &mut Tx) {
    if let Some(item) = items.get(state.palette_index.min(items.len().saturating_sub(1))) {
        execute_palette_action(state, item.action.clone(), tx);
    }
}

pub(crate) fn overlay(state: &AppState, theme: &UsineTheme, page: PageCommands) -> El {
    let entries = Rc::new(palette_entries(state, page));
    let keys = entries.clone();
    let submit_items = entries.clone();
    let selected_idx = state.palette_index.min(entries.len().saturating_sub(1));

    let search_input = TextInput::new(&state.palette_query)
        .label("Search commands")
        .placeholder("Jump to a project, task, run, page, or action…")
        .leading_icon(&icons::SEARCH)
        .width(None)
        .plain()
        .autofocus()
        .on_edit(|s: &mut AppState| &mut s.palette_query)
        .on_change(|s: &mut AppState, _| s.palette_index = 0)
        .on_key(move |s: &mut AppState, ev, tx| handle_key(s, ev, tx, &keys))
        .on_submit(move |s: &mut AppState, tx| submit(s, &submit_items, tx))
        .build(&theme.kit)
        .key("palette-search");

    let mut list = col().w_full().padding(6.0).gap(2.0);
    if entries.is_empty() {
        list = list.child(
            row().w_full().py(16.0).center().child(
                text("No matching commands")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.subtext0),
            ),
        );
    } else {
        let mut previous_group = None;
        for (idx, item) in entries.iter().enumerate() {
            let disabled = matches!(item.action, PaletteAction::Denied);
            let group = match item.action {
                PaletteAction::Page(_) | PaletteAction::Denied => "On this page",
                PaletteAction::RefreshAll | PaletteAction::ToggleSidebar => "Actions",
                PaletteAction::OpenRun(_) => "Runs",
                PaletteAction::Navigate(Route::TaskDetail { .. }) => "Tasks",
                PaletteAction::Navigate(_) => "Destinations",
            };
            if previous_group != Some(group) {
                list = list.child(
                    row().px(8.0).py(6.0).child(
                        text(group)
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.subtext0),
                    ),
                );
                previous_group = Some(group);
            }
            let is_sel = idx == selected_idx;
            let action = item.action.clone();
            let mut row_el = row()
                .key(format!("palette-item-{}", item.id))
                .w_full()
                .px(8.0)
                .py(8.0)
                .gap(8.0)
                .center_y()
                .justify_between()
                .radius(theme.kit.radius.sm)
                .fill(if is_sel {
                    theme.colors.surface0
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
                                    theme.colors.overlay0
                                } else if is_sel {
                                    theme.colors.mauve
                                } else {
                                    theme.colors.text
                                })
                                .truncate(),
                        )
                        .children((!item.subtitle.is_empty()).then(|| {
                            text(item.subtitle.clone())
                                .font(theme.kit.ty.small)
                                .color(theme.colors.subtext0)
                                .wrap()
                                .w_full()
                        })),
                );
            if !disabled {
                row_el = match &item.action {
                    PaletteAction::OpenRun(id) => row_el.prefetch_run(id),
                    PaletteAction::Navigate(Route::TaskDetail {
                        repository, number, ..
                    }) => row_el.prefetch_task(repository, *number),
                    _ => row_el,
                };
                row_el = row_el.hover(theme.colors.surface0).on_press_tx(
                    move |s: &mut AppState, tx: &mut Tx| {
                        execute_palette_action(s, action.clone(), tx);
                    },
                );
            }
            list = list.child(
                col()
                    .w_full()
                    .key(format!("palette-row-{idx}"))
                    .child(row_el),
            );
        }
    }

    let modal_panel = col()
        .key("command-palette-panel")
        .role("dialog")
        .label("Command palette")
        .hit()
        .on_press(|_: &mut AppState| {})
        .border_layout()
        .w(540.0)
        .max_h(440.0)
        .radius(theme.kit.radius.lg)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_strong)
        .clip_rounded(theme.kit.radius.lg)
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
                .fill(theme.colors.crust)
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(keycap("↑↓", theme))
                .child(
                    text("Navigate")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                )
                .child(keycap("↵", theme))
                .child(
                    text("Select")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                )
                .child(keycap("Esc", theme))
                .child(
                    text("Close")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                ),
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

fn palette_entries(state: &AppState, page: PageCommands) -> Vec<PaletteEntry> {
    let mut all = page.entries();
    all.push(PaletteEntry {
        id: "overview".to_owned(),
        title: "Overview".to_owned(),
        subtitle: "Factory attention, active runs, and workers".to_owned(),
        action: PaletteAction::Navigate(Route::Overview),
    });

    if state.shows_conversations() {
        all.push(PaletteEntry {
            id: "conversations".to_owned(),
            title: "Conversations".to_owned(),
            subtitle: "Ask the supervisor about runs, tasks, or source".to_owned(),
            action: PaletteAction::Navigate(Route::Conversations),
        });
    }

    if state.overview.as_ref().is_some_and(|o| o.is_needs_setup()) {
        all.push(PaletteEntry {
            id: "setup".to_owned(),
            title: "Setup".to_owned(),
            subtitle: "Configure GitHub identity and provider credentials".to_owned(),
            action: PaletteAction::Navigate(Route::Setup),
        });
    }

    for project in state.ordered_projects() {
        let pid = project.project_id().into_owned();
        let name = project.display_name().to_owned();
        all.push(PaletteEntry {
            id: format!("board-{pid}"),
            title: format!("{name} — Board"),
            subtitle: "Kanban board lanes and tasks".to_owned(),
            action: PaletteAction::Navigate(Route::Board {
                project: pid.clone(),
            }),
        });
        all.push(PaletteEntry {
            id: format!("tasks-{pid}"),
            title: format!("{name} — Tasks"),
            subtitle: "Filterable tasks table with runs and usage".to_owned(),
            action: PaletteAction::Navigate(Route::Tasks {
                project: pid.clone(),
            }),
        });
        all.push(PaletteEntry {
            id: format!("loops-{pid}"),
            title: format!("{name} — Loops"),
            subtitle: "Inspect loop triggers and pause/resume".to_owned(),
            action: PaletteAction::Navigate(Route::Loops {
                project: pid.clone(),
            }),
        });
        if state.shows_view(OperatorView::ProjectConfiguration) {
            all.push(PaletteEntry {
                id: format!("project-settings-{pid}"),
                title: format!("{name} · Settings"),
                subtitle: "Project settings, repositories, and labels".to_owned(),
                action: PaletteAction::Navigate(Route::ProjectSettings {
                    project: pid.clone(),
                }),
            });
            all.push(PaletteEntry {
                id: format!("project-access-{pid}"),
                title: format!("{name} · Access"),
                subtitle: "Project role bindings and supervisor standing grants".to_owned(),
                action: PaletteAction::Navigate(Route::ProjectAccess {
                    project: pid.clone(),
                }),
            });
            if state.is_admin() || state.can("maintain", Some(&pid)) {
                all.push(PaletteEntry {
                    id: format!("project-history-{pid}"),
                    title: format!("{name} · History"),
                    subtitle: "Project configuration revision history".to_owned(),
                    action: PaletteAction::Navigate(Route::ProjectHistory { project: pid }),
                });
            }
        }
    }

    if !state.in_setup() {
        if state.shows_view(OperatorView::Configuration) && state.is_admin() {
            all.push(PaletteEntry {
                id: "new-project".to_owned(),
                title: "New project".to_owned(),
                subtitle: "Create a new project in this instance".to_owned(),
                action: PaletteAction::Navigate(Route::NewProject),
            });
            all.push(PaletteEntry {
                id: "instance-agents".to_owned(),
                title: "Instance · Agents".to_owned(),
                subtitle: "Manage coding agents, models, and personas".to_owned(),
                action: PaletteAction::Navigate(Route::Agents),
            });
            all.push(PaletteEntry {
                id: "instance-workers".to_owned(),
                title: "Instance · Workers".to_owned(),
                subtitle: "Inspect worker pools, preflight, and leftovers".to_owned(),
                action: PaletteAction::Navigate(Route::Workers),
            });
            all.push(PaletteEntry {
                id: "instance-plugins".to_owned(),
                title: "Instance · Plugins".to_owned(),
                subtitle: "Inspect installed plugins, preflight checks, and settings".to_owned(),
                action: PaletteAction::Navigate(Route::Plugins),
            });
        }
        if state.shows_view(OperatorView::Members) && state.is_admin() {
            all.push(PaletteEntry {
                id: "instance-members".to_owned(),
                title: "Instance · Members".to_owned(),
                subtitle: "Manage instance members and GitHub logins".to_owned(),
                action: PaletteAction::Navigate(Route::Members),
            });
        }
        if state.shows_view(OperatorView::Configuration) {
            if state.is_admin() {
                all.push(PaletteEntry {
                    id: "instance-settings".to_owned(),
                    title: "Instance · Settings".to_owned(),
                    subtitle: "Instance configuration, providers, repositories, and upgrades"
                        .to_owned(),
                    action: PaletteAction::Navigate(Route::InstanceSettings),
                });
            }
            all.push(PaletteEntry {
                id: "instance-access".to_owned(),
                title: "Instance · Access".to_owned(),
                subtitle: "Instance role bindings, standing grants, and supervisor actions"
                    .to_owned(),
                action: PaletteAction::Navigate(Route::InstanceAccess),
            });
            if state.is_admin() {
                all.push(PaletteEntry {
                    id: "instance-history".to_owned(),
                    title: "Instance · History".to_owned(),
                    subtitle: "Configuration audit log and revision revert".to_owned(),
                    action: PaletteAction::Navigate(Route::InstanceHistory),
                });
            }
        }
        if state.shows_view(OperatorView::Tokens) {
            all.push(PaletteEntry {
                id: "tokens".to_owned(),
                title: "Tokens".to_owned(),
                subtitle: "Create, scope, and revoke API access tokens".to_owned(),
                action: PaletteAction::Navigate(Route::Tokens),
            });
        }
    }

    all.push(PaletteEntry {
        id: "refresh".to_owned(),
        title: "Refresh all".to_owned(),
        subtitle: "Reload overview, projects, and active detail (⌘R)".to_owned(),
        action: PaletteAction::RefreshAll,
    });
    all.push(PaletteEntry {
        id: "toggle-sidebar".to_owned(),
        title: "Toggle sidebar".to_owned(),
        subtitle: "Show or hide the navigation sidebar (⇧⌘B)".to_owned(),
        action: PaletteAction::ToggleSidebar,
    });

    let q = state.palette_query.text.trim().to_ascii_lowercase();
    if q.is_empty() {
        return all;
    }

    let mut matched: Vec<PaletteEntry> = all
        .into_iter()
        .filter(|e| {
            e.title.to_ascii_lowercase().contains(&q)
                || e.subtitle.to_ascii_lowercase().contains(&q)
        })
        .collect();

    append_matching_tasks(state, &q, &mut matched);
    append_matching_runs(state, &q, &mut matched);
    matched
}

fn append_matching_tasks(state: &AppState, q: &str, out: &mut Vec<PaletteEntry>) {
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
        out.push(PaletteEntry {
            id: format!("task-{repository}-{number}"),
            title: format!("#{number} {title}"),
            subtitle: format!("Task · {repository}"),
            action: PaletteAction::Navigate(Route::TaskDetail {
                project: project_id.to_owned(),
                repository: repository.to_owned(),
                number,
            }),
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

fn append_matching_runs(state: &AppState, q: &str, out: &mut Vec<PaletteEntry>) {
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
        out.push(PaletteEntry {
            id: format!("run-{run_id}"),
            title: format!(
                "Run {} · {}",
                short_prefix(run_id, 8),
                short_loop_name(loop_name)
            ),
            subtitle: format!("{repository} · {item_key}"),
            action: PaletteAction::OpenRun(run_id.to_owned()),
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

fn execute_palette_action(state: &mut AppState, action: PaletteAction, tx: &mut Tx) {
    match action {
        PaletteAction::Denied => return,
        PaletteAction::Page(run) => run(state, tx),
        PaletteAction::Navigate(route) => state.request_navigate_tx(route, tx),
        PaletteAction::OpenRun(run_id) => state.open_run_drawer(run_id),
        PaletteAction::RefreshAll => state.send(AppCommand::RefreshAll),
        PaletteAction::ToggleSidebar => state.sidebar.toggle(),
    }
    state.palette_open = false;
}
