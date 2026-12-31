//! Board card face, drag-and-drop gesture + GPU floating overlay, `RunLine`, `CiWaitLine`,
//! `CiHandoffLine`, `FailureNote`, `StallNote`, `StallAction`, and `RetryButton` matching
//! `apps/web/src/features/projects/components/card/`.

use crate::commands::{OpensPage, task_target};
use crate::ui::components::read::DetailPrefetch;
mod status;

use rune::{Cursor, Drag, El, Live, Phase, PointerButton, Tx, col, el, row, text};
use std::collections::{HashMap, HashSet};
use usine_rune_core::api::types::{
    AgentBrain, AttemptOutcomeView, BoardLaneSource, BoardLaneView, BoardTaskView, FailureView,
    LabelView, ProjectView, RunSummaryView, StallReasonView, StalledItemView,
    is_settled_item_state,
};

use crate::state::{AppState, BoardDragState, BoardMovePhase, RowItem, TaskList, full_time_label};
use crate::theme::{UsineTheme, tone_border};
use crate::ui::board::commit_board_move;
use crate::ui::components::{
    HasRowMenu, Pill, item_mark_el, item_subject, menu_button, panel_card, project_label_chip,
    repository_mark_with_pixels, with_raised_shadow,
};
use crate::ui::stall;
use status::{
    card_error, ci_handoff_line, failure_note, progress_message, retry_button, run_line,
    stall_action_button, stall_note,
};

const VISIBLE_LABELS: usize = 3;
const DRAG_ACTIVATION_DISTANCE: f32 = 6.0;
const DEFAULT_CARD_WIDTH: f32 = 272.0;

/// A failed run that needs operator attention, paired with its latest failed attempt's message.
#[derive(Clone, Debug)]
pub(crate) struct RunFailure<'a> {
    pub run: &'a RunSummaryView,
    pub message: String,
}

/// Returns whether a run state is open (active, queued, waiting for approval, or awaiting CI).
pub(crate) fn is_open_run_state(state: &str) -> bool {
    matches!(
        state,
        "Pending" | "Waiting" | "Queued" | "Running" | "AwaitingCi"
    )
}

/// Returns whether the operator must resolve `run`'s failure: unresolved, and on an item of the task
/// that isn't settled.
pub(crate) fn failure_needs_you(item: &BoardTaskView, run: &RunSummaryView) -> bool {
    (run.failure_unresolved || run.can.resolve_failure.allowed)
        && item.is_item_run(run)
        && !item
            .items
            .iter()
            .any(|m| m.item_key == run.item_key && is_settled_item_state(&m.state))
}

/// Returns the card's displayed run: an open run or an unresolved failed run on an open item.
pub(crate) fn current_run(item: &BoardTaskView) -> Option<&RunSummaryView> {
    let run = item.run.as_ref()?;
    (is_open_run_state(run.state.as_str()) || failure_needs_you(item, run)).then_some(run)
}

/// Resolves a harness display label strictly from `state.capabilities` (never hardcoded).
pub(crate) fn resolve_harness_label<'a>(state: &'a AppState, harness_id: &str) -> Option<&'a str> {
    stall::resolve_harness_label(state, harness_id)
}

/// Returns the newest failed run on `item` that needs operator attention, with its formatted message.
pub(crate) fn failed_run<'a>(item: &'a BoardTaskView, state: &AppState) -> Option<RunFailure<'a>> {
    let runs = item.board_task_runs();
    let candidate = runs
        .into_iter()
        .rev()
        .find(|run| failure_needs_you(item, run))?;
    for attempt in candidate.attempts.iter().rev() {
        if let Some(AttemptOutcomeView::Failed { failure, .. }) = &attempt.outcome {
            let harness_id = match failure {
                FailureView::ConfigurationFailure { harness, .. } => harness.as_str(),
                _ => candidate.agent_brain.harness.as_str(),
            };
            let label = resolve_harness_label(state, harness_id);
            return Some(RunFailure {
                run: candidate,
                message: failure.display_message(label),
            });
        }
    }
    None
}

/// Returns the timestamp shown on a card's `RunLine`.
pub(crate) fn run_line_since(run: &RunSummaryView) -> Option<&str> {
    let last = run.attempts.last();
    match run.state.as_str() {
        "Pending" | "Waiting" | "Queued" => Some(run.opened_at.as_str()),
        "Running" => last
            .filter(|att| att.outcome.is_none())
            .map(|att| att.started_at.as_str()),
        "AwaitingCi" | "Failed" => last.and_then(|att| att.ended_at.as_deref()),
        _ => None,
    }
}

/// Returns the hover tooltip explaining what timestamp the `RunLine` displays.
pub(crate) fn run_line_time_title(state: &str, since: &str) -> String {
    let ts = full_time_label(since);
    match state {
        "Running" => format!("Running since {ts}"),
        "Failed" => format!("Failed at {ts}"),
        _ => format!("Opened {ts}"),
    }
}

/// Returns `item`'s labels with the owning lane's own labels subtracted.
pub(crate) fn card_labels<'a>(item: &'a BoardTaskView, lane: &BoardLaneView) -> Vec<&'a str> {
    let mut own: HashSet<&str> = lane.labels().iter().map(String::as_str).collect();
    for source in lane.sources() {
        if let BoardLaneSource::Label { label } = source {
            own.insert(label.as_str());
        }
    }
    item.labels
        .iter()
        .map(String::as_str)
        .filter(|label| !own.contains(label))
        .collect()
}

/// Returns the first desk stall entry matching any linked item of `task`.
pub(crate) fn task_stall<'a>(
    stalled: &'a [StalledItemView],
    task: &BoardTaskView,
) -> Option<&'a StalledItemView> {
    if task.items.is_empty() {
        return stalled.iter().find(|s| s.item.item_key == task.item_key);
    }
    let keys: HashSet<&str> = task.items.iter().map(|m| m.item_key.as_str()).collect();
    stalled
        .iter()
        .find(|s| keys.contains(s.item.item_key.as_str()))
}

/// Returns the originating item number of `task` (earliest issue, else earliest item, else `task.number`).
pub(crate) fn origin_number(item: &BoardTaskView) -> u64 {
    item.origin_item()
        .map(|member| member.number)
        .unwrap_or(item.number)
}

/// Formats the retry hover tooltip using the dynamically resolved harness label.
pub(crate) fn retry_description(brain: &AgentBrain, state: &AppState) -> String {
    stall::retry_description(brain, state)
}

/// Parameters for rendering one interactive [`board_card`] inside a [`BoardColumn`].
pub struct BoardCardParams<'a> {
    pub state: &'a AppState,
    pub project: &'a ProjectView,
    pub lane: &'a BoardLaneView,
    pub item: &'a BoardTaskView,
    pub project_labels: &'a HashMap<&'a str, &'a LabelView>,
    pub draggable: bool,
    pub phase: Option<BoardMovePhase>,
    pub stall: Option<&'a StalledItemView>,
    pub read_only: bool,
    pub theme: &'a UsineTheme,
}

/// Renders an interactive board card with top-right `⋯` menu sibling and pointer drag-and-drop.
pub fn board_card(params: BoardCardParams<'_>) -> El {
    let BoardCardParams {
        state,
        project,
        lane,
        item,
        project_labels,
        draggable,
        phase,
        stall,
        read_only,
        theme,
    } = params;

    let pid = project.project_id().into_owned();
    let is_dragging = state
        .board_ui
        .drag
        .as_ref()
        .is_some_and(|d| d.active && d.project == pid && d.item_key == item.item_key);
    let of = RowItem::Task {
        project: pid.clone(),
        item_key: item.item_key.clone(),
        list: TaskList::Board,
    };

    let face = card_face(CardFaceParams {
        state,
        project,
        item,
        lane,
        project_labels,
        stall,
        read_only,
        phase,
        is_drag_overlay: false,
        theme,
    });

    let mut frame = card_frame(item.needs_you, false, theme)
        .key(format!("board-card-{}", item.item_key))
        .child(face);

    // As under the pointer, which leaves the border of a card that needs attention.
    if state.row_menu_open(&of) && !item.needs_you {
        frame = frame.border(1.0, theme.colors.border_strong);
    }

    if is_dragging {
        frame = frame.opacity(0.40).cursor(Cursor::Grabbing);
    } else {
        frame = frame.cursor(Cursor::Pointer);
    }

    let orig_num = origin_number(item);
    let command = task_target(&pid, &item.repository, orig_num);
    frame = frame
        .prefetch_task(&item.repository, orig_num)
        .opens_page(command.clone())
        .row_menu(of.clone());
    if draggable {
        let project_id = pid;
        let source_lane_id = lane.id().to_owned();
        let item_snapshot = item.clone();
        frame = frame.on_drag(move |s: &mut AppState, d: &mut Drag, tx: &mut Tx| {
            handle_card_drag(
                s,
                d,
                tx,
                &project_id,
                &source_lane_id,
                &item_snapshot,
                orig_num,
            );
        });
    } else {
        frame = frame.on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.follow_link(command.clone(), tx);
        });
    }

    let menu_btn = menu_button(
        state,
        of,
        format!("card-menu-btn-{}", item.item_key),
        format!("Actions for {}", item_subject(&item.kind, item.number)),
        None,
    );
    let menu_btn = el()
        .pin(None, Some(6.0), Some(6.0), None)
        .child(match current_run(item) {
            Some(run) => menu_btn.prefetch_run(&run.id),
            None => menu_btn,
        });

    el().key(format!("board-card-wrap-{}", item.item_key))
        .w_full()
        .child(frame)
        .child(menu_btn)
}

/// Renders the non-interactive GPU-positioned floating `DraggedCard` mounted in `overlays`.
#[allow(clippy::too_many_arguments)]
pub fn dragged_card_overlay(
    state: &AppState,
    project: &ProjectView,
    lane: &BoardLaneView,
    item: &BoardTaskView,
    project_labels: &HashMap<&str, &LabelView>,
    stall: Option<&StalledItemView>,
    drag: &BoardDragState,
    theme: &UsineTheme,
) -> El {
    let face = card_face(CardFaceParams {
        state,
        project,
        item,
        lane,
        project_labels,
        stall,
        read_only: true,
        phase: None,
        is_drag_overlay: true,
        theme,
    });

    let elevated = with_raised_shadow(theme, card_frame(item.needs_you, true, theme).child(face));

    el().key("board-drag-overlay")
        .absolute(0.0, 0.0)
        .live_offset(&drag.live_pos)
        .w(drag.card_width)
        .cursor(Cursor::Grabbing)
        .inert()
        .child(elevated)
}

fn card_frame(needs_you: bool, elevated: bool, theme: &UsineTheme) -> El {
    let border_color = if needs_you {
        tone_border(theme.colors.needs_you)
    } else {
        theme.colors.border_subtle
    };
    let mut frame = panel_card(col(), theme)
        .w_full()
        .py(8.0)
        .border(1.0, border_color);

    if !elevated && !needs_you {
        frame = frame.hover_border(theme.colors.border_strong);
    }
    frame
}

fn hit_test_writable_lane(state: &AppState, project_id: &str, pt: [f32; 2]) -> Option<String> {
    if let Some([vx, vy, vw, vh]) = state.board_ui.viewport_rect
        && vw > 0.0
        && vh > 0.0
        && (pt[0] < vx || pt[0] > vx + vw || pt[1] < vy || pt[1] > vy + vh)
    {
        return None;
    }
    let project = state.project_by_id(project_id)?;
    for lane in &project.board.lanes {
        if !lane.is_writable() {
            continue;
        }
        if let Some(&[x, y, w, h]) = state.board_ui.lane_rects.get(lane.id())
            && w > 0.0
            && h > 0.0
            && pt[0] >= x
            && pt[0] <= x + w
            && pt[1] >= y
            && pt[1] <= y + h
        {
            return Some(lane.id().to_owned());
        }
    }
    None
}

fn handle_card_drag(
    s: &mut AppState,
    d: &mut Drag,
    tx: &mut Tx,
    project_id: &str,
    source_lane_id: &str,
    item: &BoardTaskView,
    orig_num: u64,
) {
    match d.phase {
        Phase::Down => {
            let [wx, wy] = d.window_point();
            let grab_offset = [d.x, d.y];
            let card_width = if d.w > 0.0 { d.w } else { DEFAULT_CARD_WIDTH };
            s.board_ui.drag = Some(BoardDragState {
                project: project_id.to_owned(),
                item_key: item.item_key.clone(),
                source_lane_id: source_lane_id.to_owned(),
                active: false,
                over_lane_id: None,
                grab_offset,
                card_width,
                live_pos: Live::new([wx - grab_offset[0], wy - grab_offset[1]]),
            });
            tx.live_only();
        }
        // Without tabs a middle press opens the card, as a press does. It never moves it.
        Phase::Move if tx.button() == PointerButton::Middle => {
            tx.live_only();
        }
        Phase::Move => {
            let [wx, wy] = d.window_point();
            let is_active = s
                .board_ui
                .drag
                .as_ref()
                .is_some_and(|drag| drag.active && drag.item_key == item.item_key);

            if !is_active {
                if d.dx.hypot(d.dy) < DRAG_ACTIVATION_DISTANCE {
                    tx.live_only();
                    return;
                }
                let over = hit_test_writable_lane(s, project_id, [wx, wy]);
                if let Some(drag) = s.board_ui.drag.as_mut() {
                    drag.active = true;
                    drag.over_lane_id = over;
                    drag.live_pos
                        .set([wx - drag.grab_offset[0], wy - drag.grab_offset[1]]);
                }
                s.row_menu = None;
                // Deliberately rebuild view so DraggedCard mounts and source card dims.
                return;
            }

            let over = hit_test_writable_lane(s, project_id, [wx, wy]);
            let mut lane_changed = false;
            if let Some(drag) = s.board_ui.drag.as_mut() {
                drag.live_pos
                    .set([wx - drag.grab_offset[0], wy - drag.grab_offset[1]]);
                if drag.over_lane_id != over {
                    drag.over_lane_id = over;
                    lane_changed = true;
                }
            }
            if !lane_changed {
                tx.live_only();
            }
        }
        Phase::Up => {
            let Some(drag) = s.board_ui.drag.take() else {
                tx.live_only();
                return;
            };
            if !drag.active {
                let inside_card = d.w <= 0.0
                    || d.h <= 0.0
                    || (d.x >= 0.0 && d.x <= d.w && d.y >= 0.0 && d.y <= d.h);
                if !d.cancelled() && inside_card {
                    s.follow_pressed(task_target(project_id, &item.repository, orig_num), tx);
                } else {
                    tx.live_only();
                }
                return;
            }

            if !d.cancelled() {
                let target =
                    hit_test_writable_lane(s, project_id, d.window_point()).or(drag.over_lane_id);
                if let Some(to_lane) = target
                    && to_lane != drag.source_lane_id
                {
                    commit_board_move(s, project_id, item, &to_lane, TaskList::Board);
                }
            }
            // Deliberately rebuild view to unmount DraggedCard, restore opacity, and apply move.
        }
    }
}

struct CardFaceParams<'a> {
    state: &'a AppState,
    project: &'a ProjectView,
    item: &'a BoardTaskView,
    lane: &'a BoardLaneView,
    project_labels: &'a HashMap<&'a str, &'a LabelView>,
    stall: Option<&'a StalledItemView>,
    read_only: bool,
    phase: Option<BoardMovePhase>,
    is_drag_overlay: bool,
    theme: &'a UsineTheme,
}

fn card_face(params: CardFaceParams<'_>) -> El {
    let CardFaceParams {
        state,
        project,
        item,
        lane,
        project_labels,
        stall,
        read_only,
        phase,
        is_drag_overlay,
        theme,
    } = params;

    let show_repository = project.repositories.len() > 1;
    let failure = failed_run(item, state);
    let run = current_run(item);
    let handoff_source = run.and_then(|current| {
        item.board_task_runs().into_iter().find(|candidate| {
            candidate
                .handoff
                .as_ref()
                .is_some_and(|h| h.fix_run_id == current.id)
        })
    });

    let stall_on_failure = stall.is_some()
        && failure.is_some()
        && stall.and_then(StalledItemView::run_id) == failure.as_ref().map(|f| f.run.id.as_str());

    let on_failure = stall_on_failure
        && matches!(
            stall.map(|s| &s.reason),
            Some(StallReasonView::RunFailed { .. } | StallReasonView::SuppressedForOperator { .. })
        );

    let effective_read_only = read_only || is_drag_overlay;

    let stall_btn =
        stall.and_then(|s| stall_action_button(state, item, s, effective_read_only, theme));
    // The stall note of a held item has the stall's action, so the failure note doesn't repeat it.
    let held = stall_on_failure
        && matches!(
            stall.map(|s| &s.reason),
            Some(StallReasonView::ConfigurationHeld { .. })
        );
    let (failure_action, stall_note_action) = if on_failure {
        (stall_btn, None)
    } else {
        let retry_btn = failure
            .as_ref()
            .filter(|_| !held)
            .and_then(|f| retry_button(state, f, effective_read_only, theme));
        (retry_btn, stall_btn)
    };

    let unexplained = item.needs_you
        && !run.is_some_and(|r| {
            r.can.approve.allowed || r.failure_unresolved || r.can.resolve_failure.allowed
        })
        && stall.is_none();

    // 1. Item Marks row (`pr(24.0)` clears top-right `⋯` button).
    let mut marks_row = row().w_full().pr(24.0).gap(12.0).center_y().flex_wrap();
    if item.items.is_empty() {
        marks_row = marks_row.child(item_mark_el(
            &item.kind,
            &item.state,
            item.number,
            (!is_drag_overlay).then_some(item.url.as_str()),
            theme,
        ));
    } else {
        for member in &item.items {
            marks_row = marks_row.child(item_mark_el(
                &member.kind,
                &member.state,
                member.number,
                (!is_drag_overlay).then_some(member.url.as_str()),
                theme,
            ));
        }
    }

    let mut body = col().w_full().px(12.0).gap(6.0).child(marks_row);

    // 2. Repository line (multi-repo projects only).
    if show_repository {
        body = body.child(
            row()
                .key(format!("card-repo-{}", item.item_key))
                .w_full()
                .gap(6.0)
                .center_y()
                .child(repository_mark_with_pixels(
                    &item.repository,
                    16.0,
                    state.owner_avatar_pixels(&item.repository),
                    theme,
                ))
                .child(
                    text(item.repository.clone())
                        .help(item.repository.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted)
                        .truncate()
                        .shrink(),
                ),
        );
    }

    // 3. Title (13px medium `#cdd6f4`, 2-line clamp).
    body = body.child(
        text(item.title.clone())
            .help(item.title.clone())
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text)
            .max_lines(2)
            .w_full(),
    );

    // 4. Card labels (lane labels subtracted, max 3 + `+N`).
    let labels = card_labels(item, lane);
    if !labels.is_empty() {
        body = body.child(card_labels_row(&labels, project_labels, theme));
    }

    // 5. RunLine (+ CiWaitLine + machine_wait).
    if let Some(current) = run {
        body = body.child(run_line(state, current, is_drag_overlay, theme));
    }

    // 6. CiHandoffLine.
    if let Some(source) = handoff_source
        && let Some(handoff_el) = ci_handoff_line(source, is_drag_overlay, theme)
    {
        body = body.child(handoff_el);
    }

    // 7. Progress status line.
    if !is_drag_overlay && let Some(progress) = progress_message(state, item, run, phase) {
        body = body.child(
            text(progress)
                .key(format!("card-progress-{}", item.item_key))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    }

    // 8. FailureNote.
    if let Some(fail) = &failure {
        body = body.child(failure_note(item, fail, failure_action, theme));
    }

    // 9. StallNote (suppressed when already covered by FailureNote).
    if let Some(stalled) = stall
        && !on_failure
    {
        let named = run.map(|r| r.id.as_str()) != stalled.run_id()
            && !matches!(stalled.reason, StallReasonView::LoopPaused);
        body = body.child(stall_note(
            state,
            item,
            stalled,
            named,
            stall_note_action,
            theme,
        ));
    }

    // 10. Cycle-blocked notice.
    if !is_drag_overlay && state.board_ui.cycle_blocked_items.contains(&item.item_key) {
        body = body.child(
            text("Cycle budget used up. Reset it in Needs attention.")
                .key(format!("card-cycle-blocked-{}", item.item_key))
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.needs_you))
                .wrap()
                .w_full(),
        );
    }

    // 11. Inline card error.
    if !is_drag_overlay && let Some(err) = card_error(state, item, run) {
        body = body.child(
            text(err.to_owned())
                .key(format!("card-error-{}", item.item_key))
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.run_failed))
                .wrap_anywhere()
                .w_full(),
        );
    }

    // 12. Conflict note.
    if item.conflicting {
        body = body.child(
            text("Conflicts with base")
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.run_failed)),
        );
    }

    // 13. Unexplained attention fallback.
    if unexplained {
        body = body.child(
            text("Needs attention")
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.needs_you)),
        );
    }

    body
}

fn card_labels_row(
    labels: &[&str],
    project_labels: &HashMap<&str, &LabelView>,
    theme: &UsineTheme,
) -> El {
    let mut wrap = row().w_full().gap(4.0).flex_wrap();
    for &label in labels.iter().take(VISIBLE_LABELS) {
        let metadata = project_labels.get(label).copied();
        wrap = wrap.child(project_label_chip(label, metadata, theme));
    }
    if labels.len() > VISIBLE_LABELS {
        let hidden = &labels[VISIBLE_LABELS..];
        let hidden_list = hidden.join(", ");
        wrap = wrap.child(
            Pill::new(format!("+{}", hidden.len()))
                .build(theme)
                .help(hidden_list),
        );
    }
    wrap
}
