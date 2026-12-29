//! Full 1:1 Kanban Board matching `apps/web/src/features/projects/board.page.tsx`:
//! themed canvas, transparent columns, panel cards, optimistic drag-and-drop
//! with `Live<[f32; 2]>` overlay, inline foldable `LaneRail`, vector `FlowArrow`, `CardMenu`
//! popover + Cancel confirmation dialog, and `UncardedRuns` table.

pub(crate) mod card;
pub(crate) mod column;
pub(crate) mod flow;
mod issue;
pub(crate) mod uncarded;

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};

use crate::ui::components::Callout;
use rune::{El, ScrollSpec, col, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, ScrollBar};
use usine_rune_core::api::types::{
    BoardLaneView, BoardTaskView, FactoryOverview, LabelView, LoopView, ProjectView,
    order_board_lanes,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, BoardMovePhase, CardPlace, Route, TaskList, TrackedBoardMove};
use crate::theme::{UsineTheme, icons};
use crate::ui::board::card::task_stall;
use crate::ui::board::column::{BoardColumnParams, board_column};
use crate::ui::components::{
    empty_state, keep_scroll, loading_skeleton_panel, page_frame, page_header,
    repository_mark_with_pixels, status_badge,
};

/// Renders the project's Kanban Board.
pub fn view(state: &AppState, project_id: &str, theme: &UsineTheme, overlays: &mut Vec<El>) -> El {
    if let Some(error) = &state.project_error {
        return crate::ui::components::read::project_error(state, project_id, error, theme);
    }
    let Some(project) = state.project_by_id(project_id) else {
        return crate::ui::components::read::loading_page(
            state,
            "board-loading",
            "Board",
            loading_skeleton_panel("Loading project board…", 4, theme),
            theme,
        );
    };

    let pid_cow = project.project_id();
    let pid = pid_cow.as_ref();
    let read_only = state.in_setup();

    let active_moves = active_moves(state, pid);
    let lanes = shown_lanes(state, project);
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
        .fill(theme.colors.canvas)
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
                .color(theme.colors.text_muted)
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

    let lanes_area = if lanes.is_empty() {
        page_frame(col(), theme).py(0.0).child(empty_state(
            &icons::BOARD,
            "No board lanes",
            "Configure labels or loops on this project to populate lanes.",
            None,
            theme,
        ))
    } else {
        let columns = lanes.iter().map(|lane| {
            board_column(BoardColumnParams {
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
            })
        });
        let columns_row = row()
            .key("board-columns-row")
            .h_full()
            .pl(24.0)
            .pr(8.0)
            .pb(16.0)
            .gap(10.0)
            .items_stretch()
            .children(columns);
        let lanes_strip = keep_scroll(
            col()
                .key("board-scroll-x")
                .w_full()
                .scroll_x()
                .scroll_edge_fade(20.0)
                .on_layout_tx(|s: &mut AppState, rect, tx| {
                    s.board_ui.viewport_rect = Some(rect);
                    tx.live_only();
                })
                .child(columns_row),
            "board-scroll-x",
            state,
        );
        if uncarded_runs.is_empty() {
            lanes_strip.grow(1.0).shrink().min_h(0.0)
        } else {
            lanes_strip.h(520.0).min_h(320.0)
        }
    };

    if uncarded_runs.is_empty() {
        page = page.child(lanes_area);
    } else {
        let body_scroll = keep_scroll(
            col()
                .key("board-scroll-y")
                .w_full()
                .grow(1.0)
                .shrink()
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(
                    col().w_full().gap(20.0).pb(20.0).child(lanes_area).child(
                        col()
                            .w_full()
                            .px(24.0)
                            .child(uncarded::view(&uncarded_runs, state, theme)),
                    ),
                ),
            "board-scroll-y",
            state,
        )
        .scroll_bar_styled(theme.scroll_bar());
        page = page.child(body_scroll);
    }

    // Board overlays (issue dialog, floating DraggedCard) are mounted via `mount_overlays` from
    // `shell.rs` AFTER `RunDrawer` so they never paint behind it.
    let _ = (active_moves, project_saving, read_only, overlays);
    page
}

/// Returns whether [`mount_overlays`] shows a dialog.
pub fn dialog_open(state: &AppState) -> bool {
    let Route::Board { project } = &state.route else {
        return false;
    };
    let project = state.project_by_id(project);
    project.is_some_and(|project| issue::open_draft(state, project).is_some())
}

/// The moves of `project` that GitHub hasn't shown yet.
fn active_moves<'a>(state: &'a AppState, project: &str) -> &'a [TrackedBoardMove] {
    let moves = state.board_ui.moves.get(project);
    moves.map_or(&[], Vec::as_slice)
}

/// The lanes of `project` with the cards that the board shows in them.
fn shown_lanes(state: &AppState, project: &ProjectView) -> Vec<BoardLaneView> {
    let lanes = merge_loaded_lanes(state, project);
    apply_moves(
        order_board_lanes(&lanes),
        active_moves(state, &project.project_id()),
    )
}

/// The card of an item: its own, or the one of a task that the item belongs to.
pub(crate) fn card_of(state: &AppState, project: &str, item_key: &str) -> Option<BoardTaskView> {
    let lanes = shown_lanes(state, state.project_by_id(project)?);
    let cards = || lanes.iter().flat_map(BoardLaneView::items);
    let member = |card: &&BoardTaskView| card.items.iter().any(|item| item.item_key == item_key);
    cards()
        .find(|card| card.item_key == item_key)
        .or_else(|| cards().find(member))
        .cloned()
}

/// The lanes of `project` from the read that `list` shows, which has the card of `item_key`.
fn lanes_with(
    state: &AppState,
    project: &str,
    item_key: &str,
    list: TaskList,
) -> Option<Vec<BoardLaneView>> {
    let project = match list {
        TaskList::Board | TaskList::Sidebar => state.project_by_id(project)?,
        TaskList::Tasks => state.project_tasks_by_id(project)?,
    };
    // Tasks shows the cards of its own read before those of the lanes that the board loaded.
    let own = &project.board.lanes;
    if list == TaskList::Tasks && find_item_in_lanes(own, item_key).is_some() {
        return Some(own.clone());
    }
    Some(merge_loaded_lanes(state, project))
}

/// The lanes that the operator can move `item` to now, from its row in `list`.
pub(crate) fn move_targets(
    state: &AppState,
    project: &str,
    item: &BoardTaskView,
    list: TaskList,
) -> Vec<BoardLaneView> {
    let moves = active_moves(state, project);
    let busy = moves
        .iter()
        .any(|mv| mv.phase == BoardMovePhase::Saving || mv.item_key == item.item_key);
    let denied = item.can.as_ref().is_some_and(|can| !can.move_lane.allowed);
    if state.in_setup() || busy || denied {
        return Vec::new();
    }
    let Some(lanes) = lanes_with(state, project, &item.item_key, list) else {
        return Vec::new();
    };
    let Some((lane, _)) = find_item_in_lanes(&lanes, &item.item_key) else {
        return Vec::new();
    };
    let current = lane.id().to_owned();
    let mut others = order_board_lanes(&lanes);
    others.retain(|other| other.is_writable() && other.id() != current);
    others
}

/// Mounts active Board overlays (the issue dialog, the floating `DraggedCard`) above the non-modal
/// `RunDrawer` so interactive board dialogs and drags stay on top.
pub fn mount_overlays(
    state: &AppState,
    project_id: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(project) = state.project_by_id(project_id) else {
        return;
    };
    issue::mount_dialog(state, project, theme, overlays);

    let pid = project.project_id();
    let drag = state.board_ui.drag.as_ref();
    let Some(drag) = drag.filter(|drag| drag.active && drag.project == *pid) else {
        return;
    };
    let lanes = shown_lanes(state, project);
    let project_labels: HashMap<&str, &LabelView> = project
        .labels
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|l| (l.name.as_str(), l))
        .collect();
    if let Some((lane, item)) = find_item_in_lanes(&lanes, &drag.item_key)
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
            .color(theme.colors.text_muted),
    );

    if project.status == "needs-you" {
        meta =
            meta.child(status_badge("needs-you", None, theme).key("board-needs-attention-badge"));
    }

    let actions = (!state.in_setup() && issue::allowed(project))
        .then(|| issue::new_issue_button(project, theme));
    page_frame(col(), theme)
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

    let mut callout = Callout::danger().title(title);
    for failure in &project.board.failures {
        callout = callout.child(
            text(failure.message.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.text)
                .wrap()
                .w_full(),
        );
    }
    col().w_full().px(24.0).child(
        callout
            .build(&theme.kit)
            .key("board-projection-failures")
            .max_w(768.0),
    )
}

fn move_error_banner(project_id: &str, message: &str, theme: &UsineTheme) -> El {
    let pid = project_id.to_owned();
    col().w_full().px(24.0).child(
        Callout::danger()
            .role("alert")
            .title(message)
            .trailing(
                IconButton::new(&icons::CLOSE)
                    .variant(IconButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .label("Dismiss move error")
                    .on_press(move |s: &mut AppState| {
                        s.board_ui.move_errors.remove(&pid);
                    })
                    .build(&theme.kit)
                    .key("board-move-error-dismiss"),
            )
            .build(&theme.kit)
            .key("board-move-error")
            .max_w(768.0),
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
            if loaded.items.is_empty() {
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

/// Records an optimistic [`TrackedBoardMove`] (`Saving`) and dispatches `AppCommand::MoveItemLane`,
/// for the card of `item` in `list`.
pub(crate) fn commit_board_move(
    state: &mut AppState,
    project_id: &str,
    item: &BoardTaskView,
    to_lane_id: &str,
    list: TaskList,
) {
    let Some(lanes) = lanes_with(state, project_id, &item.item_key, list) else {
        return;
    };
    let writable = || lanes.iter().filter(|lane| lane.is_writable());
    if !writable().any(|lane| lane.id() == to_lane_id) {
        return;
    }

    let already_busy = state.board_ui.moves.get(project_id).is_some_and(|list| {
        list.iter()
            .any(|mv| mv.item_key == item.item_key || mv.phase == BoardMovePhase::Saving)
    });
    if already_busy {
        return;
    }

    let Some((source_lane, source_item)) = find_item_in_lanes(&lanes, &item.item_key) else {
        return;
    };
    if source_lane.id() == to_lane_id {
        return;
    }

    let all_lane_labels: Vec<String> = writable()
        .flat_map(|lane| lane.labels().iter().cloned())
        .collect();

    // Move the task's current item (the linked PR when one exists, matching `apps/web/src/hooks/projects/moves.ts`).
    let item_number = source_item.number;
    let repository = source_item.repository.clone();
    let item_key = source_item.item_key.clone();
    let from = CardPlace::new(&source_item.state, &source_item.labels, &all_lane_labels);
    let seen = state.card_places(project_id, &item_key, &all_lane_labels);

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
            from,
            seen,
            on_task_page: None,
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
