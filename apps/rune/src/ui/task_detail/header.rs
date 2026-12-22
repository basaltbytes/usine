//! `TaskHeader`: task identity & linked PR marks, GitHub labels, current lane badge, `Move to`
//! writable lane popover, and right-aligned auto-checked `Merge`.

use crate::ui::components::read::DetailPrefetch;
use std::collections::{HashMap, HashSet};

use rune::{Cursor, El, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Placement, Popover};
use usine_rune_core::api::types::{
    BoardLaneSource, FactoryOverview, LabelView, ProjectView, TaskItemView, TaskOpenedByView,
    TaskView,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, BoardMovePhase, Route, TaskState};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{
    item_mark_el, item_mark_width, open_external_url, page_header, panel_card, project_label_chip,
    section_heading, status_badge,
};
use crate::ui::palette::page;
use crate::ui::run::parts::short_prefix;
use crate::ui::task_detail::merge;
use crate::ui::tasks::{repository_filter_strip, select_repository};

/// Resolves the task's current item number for lane moves (matching Board move semantics):
/// `task.current` -> matching item in `task.items`, falling back to linked PR or `task.number`.
pub fn current_item_number(task: &TaskView) -> u64 {
    task.items
        .iter()
        .find(|item| item.item_key == task.current)
        .map(|item| item.number)
        .or_else(|| {
            task.items
                .iter()
                .rfind(|item| item.is_pull_request())
                .map(|item| item.number)
        })
        .unwrap_or(task.number)
}

/// Resolves the task's originating item (earliest issue, else earliest linked item).
pub fn origin_item(task: &TaskView) -> Option<&TaskItemView> {
    task.items
        .iter()
        .filter(|i| !i.is_pull_request())
        .min_by_key(|i| i.number)
        .or_else(|| task.items.iter().min_by_key(|i| i.number))
}

/// Renders the `TaskHeader` (title, marks, labels, lane badge, `Move to` popover, and `Merge` controls).
pub fn view(
    state: &AppState,
    task: &TaskView,
    task_state: &TaskState,
    project_id: &str,
    project: Option<&ProjectView>,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let disabled = state
        .overview
        .as_ref()
        .is_some_and(FactoryOverview::is_needs_setup);

    let project_labels: HashMap<&str, &LabelView> = project
        .and_then(|p| p.labels.as_deref())
        .unwrap_or(&[])
        .iter()
        .map(|l| (l.name.as_str(), l))
        .collect();

    // Respect any optimistic pending move for this task's current item.
    let pending_move = project.and_then(|p| {
        state
            .board_ui
            .moves
            .get(p.project_id().as_ref())
            .and_then(|list| list.iter().find(|mv| mv.item_key == task.current))
    });

    let current_lane_id = pending_move
        .map(|mv| mv.to_lane.as_str())
        .unwrap_or(task.lane.id.as_str());
    let current_lane_name = project
        .and_then(|p| {
            p.board
                .lanes
                .iter()
                .find(|l| l.id() == current_lane_id)
                .map(|l| l.name())
        })
        .unwrap_or(task.lane.name.as_str());

    // Subtract current lane's own labels from displayed GitHub label chips.
    let mut own_lane_labels: HashSet<&str> = HashSet::new();
    if let Some(proj) = project
        && let Some(lane) = proj.board.lanes.iter().find(|l| l.id() == current_lane_id)
    {
        for lbl in lane.labels() {
            own_lane_labels.insert(lbl.as_str());
        }
        for src in lane.sources() {
            if let BoardLaneSource::Label { label } = src {
                own_lane_labels.insert(label.as_str());
            }
        }
    }

    let current_item = task
        .items
        .iter()
        .find(|i| i.item_key == task.current)
        .or_else(|| task.items.first());
    let visible_labels: Vec<&str> = current_item
        .map(|item| {
            item.labels
                .iter()
                .map(String::as_str)
                .filter(|l| !own_lane_labels.contains(l))
                .collect()
        })
        .unwrap_or_default();

    let origin = origin_item(task);
    let origin_number = origin.map(|o| o.number).unwrap_or(task.number);
    let mut linked_prs: Vec<&TaskItemView> = task
        .items
        .iter()
        .filter(|i| i.is_pull_request() && i.number != origin_number)
        .collect();
    linked_prs.sort_by_key(|p| p.number);

    let (mark_el, mark_width) = if let Some(orig) = origin {
        (
            item_mark_el(&orig.kind, &orig.state, orig.number, Some(&orig.url), theme),
            item_mark_width(orig.number),
        )
    } else {
        let label = format!("#{}", task.number);
        let font = theme.mono_sm();
        let (width, _) = rune::text::measure(&label, &[], font, None);
        (
            text(label).font(font).color(theme.colors.text_muted),
            width.ceil(),
        )
    };
    let mark = row()
        .key("task-header-mark")
        .h(20.0)
        .center_y()
        .child(mark_el);

    // Actions on the right: per-open-PR auto-checked Merge buttons (for maintainers) + Move to
    // dropdown (when the placed card's `can.move` / operate permission allows it).
    let resolved_project_id = project.map_or(
        std::borrow::Cow::Borrowed(project_id),
        ProjectView::project_id,
    );
    let can_maintain = state.can("maintain", Some(resolved_project_id.as_ref()));
    let mut action_items: Vec<El> = if can_maintain {
        merge::merge_controls(task, task_state, disabled, theme, overlays)
    } else {
        Vec::new()
    };

    let placed_card = project.and_then(|p| {
        p.board
            .lanes
            .iter()
            .flat_map(|l| l.items().iter())
            .find(|card| card.item_key == task.current)
    });
    let card_allows_move = placed_card
        .and_then(|card| card.can.as_ref())
        .map(|can| can.move_lane.allowed)
        .unwrap_or_else(|| state.can("operate", Some(resolved_project_id.as_ref())));

    let writable_targets: Vec<(String, String)> = project
        .map(|p| {
            p.board
                .lanes
                .iter()
                .filter(|l| l.is_writable() && l.id() != current_lane_id)
                .map(|l| (l.id().to_owned(), l.name().to_owned()))
                .collect()
        })
        .unwrap_or_default();

    let saving = state
        .board_ui
        .moves
        .get(project_id)
        .is_some_and(|moves| moves.iter().any(|mv| mv.phase == BoardMovePhase::Saving));
    let can_move = !disabled && !saving && pending_move.is_none() && !writable_targets.is_empty();
    if can_move
        && !card_allows_move
        && page::collecting()
        && let Some(can) = placed_card.and_then(|card| card.can.as_ref())
    {
        for (_, name) in &writable_targets {
            page::denied(format!("Move to {name}"), &can.move_lane);
        }
    }
    if can_move && card_allows_move {
        action_items.push(move_to_dropdown(
            task,
            task_state.move_menu_open,
            project_id,
            &writable_targets,
            theme,
            overlays,
        ));
    }

    // Facts row: linked PR marks, current lane badge, pending move status, labels, needs_you badge.
    let mut facts = row().w_full().gap(8.0).center_y().flex_wrap();
    for pr in linked_prs {
        facts = facts.child(item_mark_el(
            &pr.kind,
            &pr.state,
            pr.number,
            Some(&pr.url),
            theme,
        ));
    }
    facts = facts.child(
        row()
            .key("task-header-lane-badge")
            .h(22.0)
            .px(8.0)
            .gap(4.0)
            .center_y()
            .radius(999.0)
            .fill(theme.colors.surface)
            .border(1.0, theme.colors.border_subtle)
            .child(icon(&icons::BOARD, 12.0).color(theme.colors.text_muted))
            .child(
                text(current_lane_name.to_owned())
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text),
            ),
    );
    if let Some(mv) = pending_move {
        let msg = match mv.phase {
            BoardMovePhase::Saving => "Moving…",
            BoardMovePhase::Syncing => "Saved on GitHub · syncing…",
        };
        facts = facts.child(
            text(msg)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    }
    for label in visible_labels {
        let metadata = project_labels.get(label).copied();
        facts = facts.child(project_label_chip(label, metadata, theme));
    }
    if task.needs_you {
        facts = facts.child(status_badge("needs-you", None, theme));
    }

    let actions = (!action_items.is_empty())
        .then(|| row().gap(8.0).center_y().flex_wrap().children(action_items));
    let mut subtitle = col().w_full().gap(4.0).child(facts);
    if let Some(project) = project.filter(|p| p.repositories.len() > 1) {
        subtitle = subtitle.child(repository_filter_strip(
            state,
            project_id,
            &project.repositories,
            Some(&task.repository),
            theme,
            |state, project, repository| {
                select_repository(state, project, repository);
                state.navigate(Route::Tasks {
                    project: project.to_owned(),
                });
            },
        ));
    }
    if let Some(opened_by) = &task.opened_by {
        subtitle = subtitle.child(opened_by_line(opened_by, theme));
    }

    if let Some(move_err) = state.board_ui.move_errors.get(project_id) {
        subtitle = subtitle.child(
            text(move_err.clone())
                .key("task-header-move-error")
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed)
                .wrap_anywhere()
                .w_full(),
        );
    }

    if let Some(err) = merge::merge_error_banner(task_state, theme) {
        subtitle = subtitle.child(err);
    }

    page_header(
        state,
        text(task.title.clone()).wrap(),
        Some((mark, mark_width)),
        Some(subtitle),
        actions,
        theme,
    )
}

fn move_to_dropdown(
    task: &TaskView,
    open: bool,
    project_id: &str,
    targets: &[(String, String)],
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let trigger_key = "task-move-to-btn";

    if open || page::collecting() {
        let current_num = current_item_number(task);
        let mut list = col().key("task-move-to-menu").w_full().gap(2.0);
        for (lane_id, lane_name) in targets {
            let pid = project_id.to_owned();
            let repo = task.repository.clone();
            let item_key = task.current.clone();
            let to_lane = lane_id.clone();
            list = list.child(
                row()
                    .key(format!("task-move-lane-{lane_id}"))
                    .w_full()
                    .h(28.0)
                    .px(8.0)
                    .center_y()
                    .radius(theme.kit.radius.sm)
                    .hover(theme.colors.surface_hover.alpha(0.75))
                    .cursor(Cursor::Pointer)
                    .on_press(page::action(
                        format!("Move to {lane_name}"),
                        move |s: &mut AppState| {
                            if let Some(active) = s.active_task.as_mut() {
                                active.move_menu_open = false;
                            }
                            let already_busy = s.board_ui.moves.get(&pid).is_some_and(|list| {
                                list.iter().any(|mv| {
                                    mv.item_key == item_key || mv.phase == BoardMovePhase::Saving
                                })
                            });
                            if already_busy {
                                return;
                            }
                            let (source_state, source_lane_labels, all_lane_labels) =
                                if let Some(proj) = s.project_by_id(&pid) {
                                    let all: Vec<String> = proj
                                        .board
                                        .lanes
                                        .iter()
                                        .filter(|l| l.is_writable())
                                        .flat_map(|l| l.labels().iter().cloned())
                                        .collect();
                                    let cur = s
                                        .active_task
                                        .as_ref()
                                        .and_then(|a| a.task.as_ref())
                                        .and_then(|t| {
                                            t.items
                                                .iter()
                                                .find(|i| i.item_key == item_key)
                                                .or_else(|| t.items.first())
                                        });
                                    let src_state = cur
                                        .map(|c| c.state.clone())
                                        .unwrap_or_else(|| "issue-open".to_owned());
                                    let src_labels = cur
                                        .map(|c| {
                                            c.labels
                                                .iter()
                                                .filter(|lbl| all.iter().any(|a| a == *lbl))
                                                .cloned()
                                                .collect()
                                        })
                                        .unwrap_or_default();
                                    (src_state, src_labels, all)
                                } else {
                                    ("issue-open".to_owned(), Vec::new(), Vec::new())
                                };
                            s.board_ui.move_errors.remove(&pid);
                            s.board_ui.moves.entry(pid.clone()).or_default().push(
                                crate::state::TrackedBoardMove {
                                    item_key: item_key.clone(),
                                    to_lane: to_lane.clone(),
                                    phase: BoardMovePhase::Saving,
                                    source_state,
                                    source_lane_labels,
                                    all_lane_labels,
                                },
                            );
                            s.send(AppCommand::MoveItemLane {
                                project: pid.clone(),
                                repository: repo.clone(),
                                number: current_num,
                                item_key: item_key.clone(),
                                to_lane: to_lane.clone(),
                            });
                        },
                    ))
                    .child(
                        text(lane_name.clone())
                            .font(theme.kit.ty.ui)
                            .color(theme.colors.text)
                            .truncate(),
                    ),
            );
        }

        Popover::new("task-move-to-popover")
            .anchor_key(trigger_key)
            .placement(Placement::BottomEnd)
            .gutter(4.0)
            .padding(4.0)
            .min_width(176.0)
            .open(open)
            .on_close(|s: &mut AppState| {
                if let Some(active) = s.active_task.as_mut() {
                    active.move_menu_open = false;
                }
            })
            .child(list)
            .mount(theme, overlays);
    }

    Button::new("Move to")
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Regular)
        .trailing(icon(&icons::CHEVRON_DOWN, 12.0).color(theme.colors.text_muted))
        .on_press(|s: &mut AppState| {
            if let Some(active) = s.active_task.as_mut() {
                active.move_menu_open = !active.move_menu_open;
            }
        })
        .build(&theme.kit)
        .key(trigger_key)
}

fn opened_by_line(opened_by: &TaskOpenedByView, theme: &UsineTheme) -> El {
    let mut line = row()
        .key("task-header-opened-by")
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            text("Opened by")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );

    let item_label = opened_by.item.label.trim();
    if !item_label.is_empty() {
        if let Some(url) = opened_by
            .item
            .url
            .as_deref()
            .filter(|u| !u.trim().is_empty())
        {
            let href = url.to_owned();
            line = line.child(
                row()
                    .key("task-opened-by-item-link")
                    .role("button")
                    .label(item_label.to_owned())
                    .h(20.0)
                    .px(6.0)
                    .gap(4.0)
                    .center_y()
                    .radius(theme.kit.radius.xs)
                    .fill(theme.colors.surface.alpha(0.70))
                    .hover(theme.colors.surface)
                    .cursor(Cursor::Pointer)
                    .help(format!("Open {item_label}"))
                    .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                        open_external_url(s, &href, tx);
                    })
                    .child(
                        text(item_label.to_owned())
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text_secondary),
                    )
                    .child(
                        icon(&icons::EXTERNAL, 10.0)
                            .color(theme.colors.text_faint)
                            .a11y_hidden(),
                    ),
            );
        } else {
            line = line.child(
                text(item_label.to_owned())
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text_secondary),
            );
        }
    }

    let rid = opened_by.run_id.clone();
    let short_run = short_prefix(&opened_by.run_id, 8);
    line.child(
        row()
            .key("task-opened-by-run-link")
            .role("button")
            .label(format!("Run {short_run}"))
            .h(20.0)
            .px(6.0)
            .center_y()
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.surface.alpha(0.70))
            .hover(theme.colors.surface)
            .cursor(Cursor::Pointer)
            .help(format!("Open originating run {}", opened_by.run_id))
            .prefetch_run(&rid)
            .on_press(move |s: &mut AppState| s.open_run_drawer(rid.clone()))
            .child(
                text(format!("Run {short_run}"))
                    .font(theme.mono_sm())
                    .color(theme.colors.accent),
            ),
    )
}

/// Renders the compact "Opened issues" section listing verified issues opened by this task's runs (`#1670`).
pub fn opened_issues_section(task: &TaskView, theme: &UsineTheme) -> Option<El> {
    if task.issues.is_empty() {
        return None;
    }

    let mut card = panel_card(col(), theme).w_full();
    for (idx, link) in task.issues.iter().enumerate() {
        let issue = &link.issue;
        let href = issue.url.clone();
        let rid = link.run_id.clone();
        let short_run = short_prefix(&link.run_id, 8);
        let issue_label = format!("#{} {}", issue.number, issue.title);

        let mut issue_el = row()
            .key(format!("task-opened-issue-{idx}"))
            .gap(6.0)
            .center_y()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .child(
                text(format!("#{}", issue.number))
                    .font(theme.mono_sm())
                    .color(theme.colors.accent),
            )
            .child(
                text(issue.title.clone())
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.text)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            );
        if !href.trim().is_empty() {
            issue_el = issue_el
                .role("button")
                .label(issue_label.clone())
                .px(4.0)
                .py(2.0)
                .radius(theme.kit.radius.xs)
                .hover(theme.colors.surface)
                .cursor(Cursor::Pointer)
                .help(format!("Open {issue_label}"))
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    open_external_url(s, &href, tx);
                })
                .child(
                    icon(&icons::EXTERNAL, 11.0)
                        .color(theme.colors.text_faint)
                        .a11y_hidden(),
                );
        }

        let run_pill = row()
            .key(format!("task-opened-issue-run-{idx}"))
            .role("button")
            .label(format!("Run {short_run}"))
            .h(22.0)
            .px(6.0)
            .center_y()
            .shrink_by(0.0)
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.surface)
            .hover(theme.colors.surface_hover)
            .cursor(Cursor::Pointer)
            .help(format!("Open run {}", link.run_id))
            .prefetch_run(&rid)
            .on_press(move |s: &mut AppState| s.open_run_drawer(rid.clone()))
            .child(
                text(format!("Run {short_run}"))
                    .font(theme.mono_sm())
                    .color(theme.colors.text_secondary),
            );

        let mut entry = row()
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(12.0)
            .center_y()
            .justify_between()
            .child(issue_el)
            .child(run_pill);
        if idx > 0 {
            entry = entry.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
        }
        card = card.child(entry);
    }

    Some(
        col()
            .key("task-opened-issues-section")
            .w_full()
            .gap(12.0)
            .child(section_heading(
                "Opened issues",
                Some(task.issues.len()),
                None,
                theme,
            ))
            .child(card),
    )
}
