//! `TaskHeader`: task identity & linked PR marks, GitHub labels, current lane badge, `Move to`
//! writable lane popover, and right-aligned auto-checked `Merge`.

use std::collections::{HashMap, HashSet};

use rune::{Cursor, El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Placement, Popover};
use usine_rune_core::api::types::{
    BoardLaneSource, FactoryOverview, ProjectView, TaskItemView, TaskView,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, BoardMovePhase, TaskState};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{github_label_chip, item_mark_el, status_badge};
use crate::ui::task_detail::merge;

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

    let label_colors: HashMap<&str, &str> = project
        .and_then(|p| p.labels.as_deref())
        .unwrap_or(&[])
        .iter()
        .filter_map(|l| Some((l.name.as_str(), l.color.as_deref()?)))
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

    let mut title_row = row()
        .gap(10.0)
        .center_y()
        .flex_wrap()
        .grow(1.0)
        .shrink()
        .min_w(0.0);

    if let Some(orig) = origin {
        title_row = title_row.child(item_mark_el(
            &orig.kind,
            &orig.state,
            orig.number,
            Some(&orig.url),
            theme,
        ));
    } else {
        title_row = title_row.child(
            text(format!("#{}", task.number))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );
    }
    title_row = title_row.child(
        text(task.title.clone())
            .font(theme.heading_xl())
            .color(theme.colors.text)
            .wrap()
            .grow(1.0)
            .shrink()
            .min_w(0.0),
    );

    // Actions on the right: per-open-PR auto-checked Merge buttons + Move to dropdown.
    let mut actions = row().gap(8.0).center_y().flex_wrap();
    for ctrl in merge::merge_controls(task, task_state, disabled, theme, overlays) {
        actions = actions.child(ctrl);
    }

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

    if !disabled && pending_move.is_none() && !writable_targets.is_empty() {
        actions = actions.child(move_to_dropdown(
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
            .gap(5.0)
            .center_y()
            .radius(999.0)
            .fill(theme.colors.surface0)
            .border(1.0, theme.colors.border_subtle)
            .child(icon(&icons::BOARD, 12.0).color(theme.colors.subtext0))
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
                .color(theme.colors.subtext0),
        );
    }
    for label in visible_labels {
        let hex = label_colors.get(label).copied();
        facts = facts.child(github_label_chip(label, hex, theme));
    }
    if task.needs_you {
        facts = facts.child(status_badge("needs-you", None, theme));
    }

    let mut header = col()
        .key("task-header")
        .w_full()
        .gap(10.0)
        .child(
            row()
                .w_full()
                .items_start()
                .justify_between()
                .gap(14.0)
                .flex_wrap()
                .child(title_row)
                .child(actions),
        )
        .child(facts);

    if let Some(move_err) = state.board_ui.move_errors.get(project_id) {
        header = header.child(
            text(move_err.clone())
                .key("task-header-move-error")
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed)
                .wrap()
                .w_full(),
        );
    }

    if let Some(err) = merge::merge_error_banner(task_state, theme) {
        header = header.child(err);
    }

    header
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

    if open {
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
                    .px(10.0)
                    .center_y()
                    .radius(theme.kit.radius.sm)
                    .hover(theme.colors.surface1.alpha(0.75))
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        if let Some(active) = s.active_task.as_mut() {
                            active.move_menu_open = false;
                        }
                        let already_busy =
                            s.board_ui.moves.get(&pid).is_some_and(|list| {
                                list.iter().any(|mv| {
                                    mv.item_key == item_key
                                        || mv.phase == BoardMovePhase::Saving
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
                        s.board_ui
                            .moves
                            .entry(pid.clone())
                            .or_default()
                            .push(crate::state::TrackedBoardMove {
                                item_key: item_key.clone(),
                                to_lane: to_lane.clone(),
                                phase: BoardMovePhase::Saving,
                                source_state,
                                source_lane_labels,
                                all_lane_labels,
                            });
                        s.send(AppCommand::MoveItemLane {
                            project: pid.clone(),
                            repository: repo.clone(),
                            number: current_num,
                            item_key: item_key.clone(),
                            to_lane: to_lane.clone(),
                        });
                    })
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
            .open(true)
            .on_close(|s: &mut AppState| {
                if let Some(active) = s.active_task.as_mut() {
                    active.move_menu_open = false;
                }
            })
            .child(list)
            .build_overlay(&theme.kit, overlays);
    }

    Button::new("Move to")
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .trailing(icon(&icons::CHEVRON_DOWN, 12.0).color(theme.colors.subtext0))
        .on_press(|s: &mut AppState| {
            if let Some(active) = s.active_task.as_mut() {
                active.move_menu_open = !active.move_menu_open;
            }
        })
        .build(&theme.kit)
        .key(trigger_key)
}
