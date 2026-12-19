//! Full 1:1 Kanban Board matching `apps/web/src/features/projects/board.page.tsx`:
//! Catppuccin Mocha Base canvas, transparent 272px columns, Mantle cards, optimistic drag-and-drop
//! with `Live<[f32; 2]>` overlay, inline foldable `LaneRail`, vector `FlowArrow`, `CardMenu`
//! popover + Cancel confirmation dialog, and `UncardedRuns` table.

pub(crate) mod card;
pub(crate) mod column;
pub(crate) mod flow;
mod issue;
pub(crate) mod menu;
pub(crate) mod uncarded;

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};

use rune::{El, ScrollSpec, col, el, icon, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, ScrollBar};
use usine_rune_core::api::types::{
    BoardLaneView, BoardTaskView, FactoryOverview, LabelView, LoopView, ProjectView,
    order_board_lanes,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, BoardMovePhase, TrackedBoardMove};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::board::card::task_stall;
use crate::ui::board::column::{BoardColumnParams, board_column};
use crate::ui::components::{
    empty_state, loading_skeleton_panel, page_frame, page_header, repository_mark_with_pixels,
};

/// Renders the project's Kanban Board and mounts any active board overlays (card menu, cancel
/// confirmation dialog, floating `DraggedCard`).
pub fn view(state: &AppState, project_id: &str, theme: &UsineTheme, overlays: &mut Vec<El>) -> El {
    if let Some(error) = &state.project_error {
        return crate::ui::components::read::project_error(state, project_id, error, theme);
    }
    let Some(project) = state.project_by_id(project_id) else {
        return crate::ui::components::read::loading_page(
            state,
            "board-loading",
            "Board",
            loading_skeleton_panel(
                "Loading project board…",
                "Waiting for lane data from the local server.",
                4,
                theme,
            ),
            theme,
        );
    };

    let pid_cow = project.project_id();
    let pid = pid_cow.as_ref();
    let read_only = state
        .overview
        .as_ref()
        .is_some_and(FactoryOverview::is_needs_setup);

    let merged_lanes = merge_loaded_lanes(state, project);
    let ordered_lanes = order_board_lanes(&merged_lanes);
    let active_moves: &[TrackedBoardMove] = state
        .board_ui
        .moves
        .get(pid)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let lanes = apply_moves(ordered_lanes, active_moves);
    let project_saving = active_moves
        .iter()
        .any(|mv| mv.phase == BoardMovePhase::Saving);

    let project_labels: HashMap<&str, &LabelView> = project
        .labels
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|l| (l.name.as_str(), l))
        .collect();

    let all_loops: &[LoopView] = state
        .overview
        .as_ref()
        .map(FactoryOverview::loops)
        .unwrap_or(&[]);
    let project_loops: Vec<LoopView> = match &project.id {
        Some(id) => {
            let prefix = format!("{id}/");
            all_loops
                .iter()
                .filter(|lp| lp.name.starts_with(&prefix))
                .cloned()
                .collect()
        }
        None => all_loops.to_vec(),
    };
    let flows = flow::lane_flows(&lanes, &project_loops);

    let item_count: u64 = lanes
        .iter()
        .map(|lane| lane.total_items().unwrap_or(lane.items().len() as u64))
        .sum();
    let uncarded_runs = uncarded::runs_without_card(project);

    let header = board_header(state, project, lanes.len(), item_count, theme);

    let mut page = col()
        .key("board-page")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .gap(20.0)
        .fill(theme.colors.base)
        .child(header);

    // Optional banners between heading and lanes strip.
    if project.board.lanes.iter().any(|l| l.origin() == "proposed") {
        page = page.child(
            col().w_full().px(24.0).child(
                text(
                    "Proposed lanes are read-only. Configure lanes with labels in the project configuration to enable moves.",
                )
                .key("board-proposed-hint")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap()
                .max_w(768.0),
            ),
        );
    }

    if !project.board.failures.is_empty() {
        page = page.child(projection_failures_banner(project, theme));
    }

    if let Some(err_msg) = state.board_ui.move_errors.get(pid) {
        page = page.child(move_error_banner(pid, err_msg, theme));
    }

    // Horizontal lanes strip.
    let mut columns_row = row()
        .key("board-columns-row")
        .h_full()
        .px(24.0)
        .pb(16.0)
        .gap(12.0)
        .items_stretch();

    if lanes.is_empty() {
        columns_row = columns_row.child(empty_state(
            &icons::BOARD,
            "No board lanes",
            "Configure labels or loops on this project to populate lanes.",
            None,
            theme,
        ));
    } else {
        for lane in &lanes {
            columns_row = columns_row.child(board_column(BoardColumnParams {
                state,
                project,
                lane,
                all_lanes: &lanes,
                flow: flows.get(lane.id()),
                project_labels: &project_labels,
                active_moves,
                pending: read_only || project_saving,
                read_only,
                theme,
            }));
        }
    }

    let lanes_strip = col()
        .key("board-scroll-x")
        .w_full()
        .scroll_x()
        .scroll_edge_fade(20.0)
        .on_layout_tx(|s: &mut AppState, rect, tx| {
            s.board_ui.viewport_rect = Some(rect);
            tx.live_only();
        })
        .child(columns_row);

    if uncarded_runs.is_empty() {
        page = page.child(lanes_strip.grow(1.0).shrink().min_h(0.0));
    } else {
        let body_scroll = col()
            .key("board-scroll-y")
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(
                col()
                    .w_full()
                    .gap(20.0)
                    .pb(20.0)
                    .child(lanes_strip.h(520.0).min_h(320.0))
                    .child(
                        col()
                            .w_full()
                            .px(24.0)
                            .child(uncarded::view(&uncarded_runs, theme)),
                    ),
            )
            .scroll_bar_styled(theme.scroll_bar());
        page = page.child(body_scroll);
    }

    // Board overlays (card menu, cancel confirmation dialog, floating DraggedCard) are mounted
    // via `mount_overlays` from `shell.rs` AFTER `RunDrawer` so they never paint behind it.
    let _ = (active_moves, project_saving, read_only, overlays);
    page
}

/// Mounts active Board overlays (card `⋯` menu, cancel confirmation dialog, floating `DraggedCard`)
/// above the non-modal `RunDrawer` so interactive board menus, dialogs, and drags stay on top.
pub fn mount_overlays(
    state: &AppState,
    project_id: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(project) = state.project_by_id(project_id) else {
        return;
    };
    let pid_cow = project.project_id();
    let pid = pid_cow.as_ref();
    let read_only = state
        .overview
        .as_ref()
        .is_some_and(FactoryOverview::is_needs_setup);
    let merged_lanes = merge_loaded_lanes(state, project);
    let ordered_lanes = order_board_lanes(&merged_lanes);
    let active_moves: &[TrackedBoardMove] = state
        .board_ui
        .moves
        .get(pid)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let lanes = apply_moves(ordered_lanes, active_moves);
    let project_saving = active_moves
        .iter()
        .any(|mv| mv.phase == BoardMovePhase::Saving);
    let project_labels: HashMap<&str, &LabelView> = project
        .labels
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|l| (l.name.as_str(), l))
        .collect();

    if let Some(open_key) = state.board_ui.open_menu_item.as_deref()
        && let Some((lane, item)) = find_item_in_lanes(&lanes, open_key)
    {
        let writable_targets: Vec<&BoardLaneView> = lanes
            .iter()
            .filter(|other| other.is_writable() && other.id() != lane.id())
            .collect();
        let phase = active_moves
            .iter()
            .find(|mv| mv.item_key == item.item_key)
            .map(|mv| mv.phase);
        let move_disabled = read_only || project_saving || phase.is_some();
        menu::mount_card_menu(
            state,
            project,
            lane,
            item,
            &writable_targets,
            read_only,
            move_disabled,
            theme,
            overlays,
        );
    }

    if !read_only && issue::allowed(project) {
        issue::mount_dialog(state, project, theme, overlays);
    }

    if let Some(confirm) = &state.board_ui.confirm_cancel {
        menu::mount_cancel_dialog(confirm, theme, overlays);
    }

    if let Some(drag) = state
        .board_ui
        .drag
        .as_ref()
        .filter(|d| d.active && d.project == pid)
        && let Some((lane, item)) = find_item_in_lanes(&lanes, &drag.item_key)
            .or_else(|| find_item_in_lanes(&project.board.lanes, &drag.item_key))
    {
        let stall = task_stall(&state.desk.not_moving, item);
        overlays.push(card::dragged_card_overlay(
            state,
            project,
            lane,
            item,
            &project_labels,
            stall,
            drag,
            theme,
        ));
    }
}

fn board_header(
    state: &AppState,
    project: &ProjectView,
    lane_count: usize,
    item_count: u64,
    theme: &UsineTheme,
) -> El {
    let counts = format!(
        "{lane_count} {}, {item_count} {}",
        if lane_count == 1 { "lane" } else { "lanes" },
        if item_count == 1 { "item" } else { "items" }
    );

    let mark = repository_mark_with_pixels(
        &project.repository,
        20.0,
        state.owner_avatar_pixels(&project.repository),
        theme,
    );
    let mut meta = row().gap(12.0).center_y().child(
        text(counts)
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0),
    );

    if project.status == "needs-you" {
        meta = meta.child(
            row()
                .key("board-needs-attention-badge")
                .h(22.0)
                .px(8.0)
                .gap(6.0)
                .center_y()
                .radius(999.0)
                .fill(theme.colors.needs_you.alpha(0.13))
                .border(1.0, tone_border(theme.colors.needs_you))
                .child(
                    el().size(6.0, 6.0)
                        .radius(999.0)
                        .fill(theme.colors.needs_you)
                        .a11y_hidden(),
                )
                .child(
                    text("Needs attention")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.needs_you),
                ),
        );
    }

    let actions = (!state.in_setup() && issue::allowed(project))
        .then(|| issue::new_issue_button(project, theme));
    page_frame(col())
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(page_header(
            state,
            text(project.display_name().to_owned()).truncate(),
            Some((mark, 20.0)),
            Some(meta),
            actions,
            theme,
        ))
}

fn projection_failures_banner(project: &ProjectView, theme: &UsineTheme) -> El {
    let count = project.board.failures.len();
    let title = format!(
        "{count} {} not shown on the board",
        if count == 1 { "item" } else { "items" }
    );

    let mut content = col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(
        text(title)
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.run_failed),
    );
    for failure in &project.board.failures {
        content = content.child(
            text(failure.message.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed.alpha(0.90))
                .wrap()
                .w_full(),
        );
    }

    col().w_full().px(24.0).child(
        row()
            .key("board-projection-failures")
            .w_full()
            .max_w(768.0)
            .px(12.0)
            .py(8.0)
            .gap(12.0)
            .items_start()
            .radius(theme.kit.radius.md)
            .fill(theme.colors.run_failed.alpha(0.08))
            .border(1.0, tone_border(theme.colors.run_failed))
            .child(icon(&icons::ALERT, 14.0).color(theme.colors.run_failed))
            .child(content),
    )
}

fn move_error_banner(project_id: &str, message: &str, theme: &UsineTheme) -> El {
    let pid = project_id.to_owned();
    col().w_full().px(24.0).child(
        row()
            .key("board-move-error")
            .w_full()
            .max_w(768.0)
            .px(12.0)
            .py(8.0)
            .gap(12.0)
            .center_y()
            .justify_between()
            .radius(theme.kit.radius.md)
            .fill(theme.colors.run_failed.alpha(0.08))
            .border(1.0, tone_border(theme.colors.run_failed))
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .child(icon(&icons::ALERT, 14.0).color(theme.colors.run_failed))
                    .child(
                        text(message.to_owned())
                            .font(theme.kit.ty.small)
                            .color(theme.colors.run_failed)
                            .wrap()
                            .shrink(),
                    ),
            )
            .child(
                IconButton::new(&icons::CLOSE)
                    .variant(IconButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .label("Dismiss move error")
                    .on_press(move |s: &mut AppState| {
                        s.board_ui.move_errors.remove(&pid);
                    })
                    .build(&theme.kit)
                    .key("board-move-error-dismiss"),
            ),
    )
}

fn find_item_in_lanes<'a>(
    lanes: &'a [BoardLaneView],
    item_key: &str,
) -> Option<(&'a BoardLaneView, &'a BoardTaskView)> {
    for lane in lanes {
        if let Some(item) = lane.items().iter().find(|t| t.item_key == item_key) {
            return Some((lane, item));
        }
    }
    None
}

/// Replaces paginated lane items with cached `state.folded_lanes` data whenever loaded.
pub(crate) fn merge_loaded_lanes(state: &AppState, project: &ProjectView) -> Vec<BoardLaneView> {
    let pid_cow = project.project_id();
    let pid = pid_cow.as_ref();
    project
        .board
        .lanes
        .iter()
        .map(|lane| {
            if lane.total_items().is_none() {
                return lane.clone();
            }
            let Some(loaded) = state
                .folded_lanes
                .get(&(pid.to_owned(), lane.id().to_owned()))
            else {
                return lane.clone();
            };
            if loaded.items.is_empty()
                && (loaded.loading || loaded.error.is_some() || !lane.items().is_empty())
            {
                return lane.clone();
            }
            with_lane_items(lane, loaded.items.clone(), lane.total_items())
        })
        .collect()
}

fn with_lane_items(
    lane: &BoardLaneView,
    items: Vec<BoardTaskView>,
    total_items: Option<u64>,
) -> BoardLaneView {
    match lane {
        BoardLaneView::WritableBoardLane {
            id,
            name,
            sources,
            origin,
            labels,
            ..
        } => BoardLaneView::WritableBoardLane {
            id: id.clone(),
            name: name.clone(),
            sources: sources.clone(),
            origin: origin.clone(),
            labels: labels.clone(),
            items,
            total_items,
        },
        BoardLaneView::ReadOnlyBoardLane {
            id,
            name,
            sources,
            origin,
            ..
        } => BoardLaneView::ReadOnlyBoardLane {
            id: id.clone(),
            name: name.clone(),
            sources: sources.clone(),
            origin: origin.clone(),
            items,
            total_items,
        },
    }
}

/// Applies one optimistic [`TrackedBoardMove`] to `lanes`, matching
/// `apps/web/src/features/projects/lib/board.ts::applyMove`.
pub(crate) fn apply_move(lanes: Vec<BoardLaneView>, mv: &TrackedBoardMove) -> Vec<BoardLaneView> {
    let Some(moved) = lanes
        .iter()
        .flat_map(|lane| lane.items().iter())
        .find(|item| item.item_key == mv.item_key)
        .cloned()
    else {
        return lanes;
    };

    let mut lane_labels: HashSet<&str> = mv.all_lane_labels.iter().map(String::as_str).collect();
    for lane in &lanes {
        if lane.is_writable() {
            for label in lane.labels() {
                lane_labels.insert(label.as_str());
            }
        }
    }

    let mut card = moved;
    card.labels
        .retain(|label| !lane_labels.contains(label.as_str()));

    lanes
        .into_iter()
        .map(|lane| {
            let orig_len = lane.items().len();
            let mut placed: Vec<BoardTaskView> = lane
                .items()
                .iter()
                .filter(|item| item.item_key != mv.item_key)
                .cloned()
                .collect();
            if lane.id() == mv.to_lane {
                placed.insert(0, card.clone());
            }
            let next_total = lane.total_items().map(|total| {
                let delta = placed.len() as i64 - orig_len as i64;
                (total as i64 + delta).max(0) as u64
            });
            with_lane_items(&lane, placed, next_total)
        })
        .collect()
}

/// Folds all active optimistic moves over `lanes` in order.
pub(crate) fn apply_moves(
    lanes: Vec<BoardLaneView>,
    moves: &[TrackedBoardMove],
) -> Vec<BoardLaneView> {
    moves.iter().fold(lanes, apply_move)
}

/// Records an optimistic [`TrackedBoardMove`] (`Saving`) and dispatches `AppCommand::MoveItemLane`.
pub(crate) fn commit_board_move(
    state: &mut AppState,
    project_id: &str,
    item: &BoardTaskView,
    to_lane_id: &str,
) {
    let Some(project) = state.project_by_id(project_id).cloned() else {
        return;
    };
    if !project
        .board
        .lanes
        .iter()
        .any(|lane| lane.id() == to_lane_id && lane.is_writable())
    {
        return;
    }

    let already_busy = state.board_ui.moves.get(project_id).is_some_and(|list| {
        list.iter()
            .any(|mv| mv.item_key == item.item_key || mv.phase == BoardMovePhase::Saving)
    });
    if already_busy {
        return;
    }

    let merged = merge_loaded_lanes(state, &project);
    let Some((source_lane, source_item)) = find_item_in_lanes(&merged, &item.item_key) else {
        return;
    };
    if source_lane.id() == to_lane_id {
        return;
    }

    let all_lane_labels: Vec<String> = project
        .board
        .lanes
        .iter()
        .filter(|lane| lane.is_writable())
        .flat_map(|lane| lane.labels().iter().cloned())
        .collect();
    let source_lane_labels: Vec<String> = source_item
        .labels
        .iter()
        .filter(|label| all_lane_labels.iter().any(|l| l == *label))
        .cloned()
        .collect();

    // Move the task's current item (the linked PR when one exists, matching `apps/web/src/hooks/projects/moves.ts`).
    let item_number = source_item.number;
    let repository = source_item.repository.clone();
    let item_key = source_item.item_key.clone();
    let source_state = source_item.state.clone();

    state.board_ui.move_errors.remove(project_id);
    state
        .board_ui
        .moves
        .entry(project_id.to_owned())
        .or_default()
        .push(TrackedBoardMove {
            item_key: item_key.clone(),
            to_lane: to_lane_id.to_owned(),
            phase: BoardMovePhase::Saving,
            source_state,
            source_lane_labels,
            all_lane_labels,
        });

    state.send(AppCommand::MoveItemLane {
        project: project_id.to_owned(),
        repository,
        number: item_number,
        item_key,
        to_lane: to_lane_id.to_owned(),
    });
}
