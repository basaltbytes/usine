//! Board card face, drag-and-drop gesture + GPU floating overlay, `RunLine`, `CiWaitLine`,
//! `CiHandoffLine`, `FailureNote`, `StallNote`, `StallAction`, and `RetryButton` matching
//! `apps/web/src/features/projects/components/card/`.

use std::collections::{HashMap, HashSet};

use rune::{Cursor, Drag, El, Live, Phase, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{
    AgentBrain, AttemptOutcomeView, BoardLaneSource, BoardLaneView, BoardTaskView, FailureView,
    ProjectView, RunSummaryView, StallReasonView, StalledItemView, is_settled_item_state,
};
use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::state::{
    AppState, BoardDragState, BoardMovePhase, Route, elapsed_label, full_time_label,
};
use crate::theme::UsineTheme;
use crate::ui::board::{commit_board_move, menu::card_menu_trigger};
use crate::ui::components::{
    github_label_chip, item_mark_el, open_external_url, repository_mark_with_pixels,
    usine_mark_running_el,
    with_raised_shadow,
};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::stall::{self, StallActionAppearance};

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
    matches!(state, "Pending" | "Waiting" | "Queued" | "Running" | "AwaitingCi")
}

/// Returns whether the operator must resolve `run`'s failure: unresolved and not on a settled item.
pub(crate) fn failure_needs_you(item: &BoardTaskView, run: &RunSummaryView) -> bool {
    (run.failure_unresolved || run.can.resolve_failure.allowed)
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

fn progress_message(
    state: &AppState,
    item: &BoardTaskView,
    run: Option<&RunSummaryView>,
    phase: Option<BoardMovePhase>,
) -> Option<String> {
    if let Some(r) = run
        && let Some(msg) = state.board_ui.pending_run_actions.get(&r.id)
    {
        return Some(msg.clone());
    }
    if let Some(r) = &item.run
        && let Some(msg) = state.board_ui.pending_run_actions.get(&r.id)
    {
        return Some(msg.clone());
    }
    if let Some(msg) = state.board_ui.pending_run_actions.get(&item.item_key) {
        return Some(msg.clone());
    }
    match phase {
        Some(BoardMovePhase::Saving) => Some("Moving…".to_owned()),
        Some(BoardMovePhase::Syncing) => Some("Saved on GitHub · syncing…".to_owned()),
        None => None,
    }
}

fn card_error<'a>(
    state: &'a AppState,
    item: &BoardTaskView,
    run: Option<&RunSummaryView>,
) -> Option<&'a str> {
    if let Some(r) = run
        && let Some(msg) = state.board_ui.card_errors.get(&r.id)
    {
        return Some(msg.as_str());
    }
    if let Some(r) = &item.run
        && let Some(msg) = state.board_ui.card_errors.get(&r.id)
    {
        return Some(msg.as_str());
    }
    state.board_ui.card_errors.get(&item.item_key).map(String::as_str)
}

/// Parameters for rendering one interactive [`board_card`] inside a [`BoardColumn`].
pub struct BoardCardParams<'a> {
    pub state: &'a AppState,
    pub project: &'a ProjectView,
    pub lane: &'a BoardLaneView,
    pub item: &'a BoardTaskView,
    pub label_colors: &'a HashMap<&'a str, &'a str>,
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
        label_colors,
        draggable,
        phase,
        stall,
        read_only,
        theme,
    } = params;

    let pid = project.project_id().into_owned();
    let show_repository = project.repositories.len() > 1;
    let is_dragging = state
        .board_ui
        .drag
        .as_ref()
        .is_some_and(|d| d.active && d.project == pid && d.item_key == item.item_key);
    let menu_open = state.board_ui.open_menu_item.as_deref() == Some(item.item_key.as_str());

    let face = card_face(CardFaceParams {
        state,
        show_repository,
        item,
        lane,
        label_colors,
        stall,
        read_only,
        phase,
        is_drag_overlay: false,
        theme,
    });

    let mut frame = card_frame(item.needs_you, false, theme)
        .key(format!("board-card-{}", item.item_key))
        .child(face);

    if is_dragging {
        frame = frame.opacity(0.40).cursor(Cursor::Grabbing);
    } else {
        frame = frame.cursor(Cursor::Pointer);
    }

    let orig_num = origin_number(item);
    if draggable {
        let project_id = pid;
        let source_lane_id = lane.id().to_owned();
        let item_snapshot = item.clone();
        frame = frame.on_drag(move |s: &mut AppState, d: &mut Drag, tx: &mut Tx| {
            handle_card_drag(s, d, tx, &project_id, &source_lane_id, &item_snapshot, orig_num);
        });
    } else {
        let repo = item.repository.clone();
        frame = frame.on_press(move |s: &mut AppState| {
            s.navigate(Route::TaskDetail {
                project: pid.clone(),
                repository: repo.clone(),
                number: orig_num,
            });
        });
    }

    let menu_btn = el()
        .pin(None, Some(6.0), Some(6.0), None)
        .child(card_menu_trigger(item, menu_open, theme));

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
    label_colors: &HashMap<&str, &str>,
    stall: Option<&StalledItemView>,
    drag: &BoardDragState,
    theme: &UsineTheme,
) -> El {
    let face = card_face(CardFaceParams {
        state,
        show_repository: project.repositories.len() > 1,
        item,
        lane,
        label_colors,
        stall,
        read_only: true,
        phase: None,
        is_drag_overlay: true,
        theme,
    });

    let elevated = with_raised_shadow(card_frame(item.needs_you, true, theme).child(face));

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
        theme.colors.needs_you.alpha(0.45)
    } else {
        theme.colors.border_subtle
    };
    let hover_border = if needs_you {
        theme.colors.needs_you.alpha(0.65)
    } else {
        theme.colors.text.alpha(0.15)
    };

    let mut frame = col()
        .w_full()
        .py(10.0)
        .radius(8.0)
        .fill(theme.colors.mantle)
        .border(1.0, border_color);

    if !elevated {
        frame = frame.hover_border(hover_border);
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
                s.board_ui.open_menu_item = None;
                s.board_ui.open_menu_sub = None;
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
                    s.navigate(Route::TaskDetail {
                        project: project_id.to_owned(),
                        repository: item.repository.clone(),
                        number: orig_num,
                    });
                } else {
                    tx.live_only();
                }
                return;
            }

            if !d.cancelled() {
                let target = hit_test_writable_lane(s, project_id, d.window_point())
                    .or(drag.over_lane_id);
                if let Some(to_lane) = target
                    && to_lane != drag.source_lane_id
                {
                    commit_board_move(s, project_id, item, &to_lane);
                }
            }
            // Deliberately rebuild view to unmount DraggedCard, restore opacity, and apply move.
        }
    }
}

struct CardFaceParams<'a> {
    state: &'a AppState,
    show_repository: bool,
    item: &'a BoardTaskView,
    lane: &'a BoardLaneView,
    label_colors: &'a HashMap<&'a str, &'a str>,
    stall: Option<&'a StalledItemView>,
    read_only: bool,
    phase: Option<BoardMovePhase>,
    is_drag_overlay: bool,
    theme: &'a UsineTheme,
}

fn card_face(params: CardFaceParams<'_>) -> El {
    let CardFaceParams {
        state,
        show_repository,
        item,
        lane,
        label_colors,
        stall,
        read_only,
        phase,
        is_drag_overlay,
        theme,
    } = params;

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
            Some(
                StallReasonView::RunFailed { .. } | StallReasonView::SuppressedForOperator { .. }
            )
        );

    let effective_read_only = read_only || is_drag_overlay;

    let retry_btn = failure
        .as_ref()
        .and_then(|f| retry_button(state, f, effective_read_only, theme));
    let stall_btn = stall.and_then(|s| stall_action_button(state, item, s, effective_read_only, theme));

    let failure_action = if !stall_on_failure {
        retry_btn
    } else {
        match stall.map(|s| &s.reason) {
            Some(StallReasonView::SuppressedForOperator { .. })
            | Some(StallReasonView::RunFailed {
                agent_changed_since_configuration_failure: true,
                ..
            }) => stall_btn,
            Some(StallReasonView::ConfigurationHeld { .. }) => None,
            _ => retry_btn,
        }
    };

    let stall_note_action = if on_failure {
        None
    } else {
        stall.and_then(|s| stall_action_button(state, item, s, effective_read_only, theme))
    };

    let unexplained = item.needs_you
        && !run.is_some_and(|r| {
            r.can.approve.allowed || r.failure_unresolved || r.can.resolve_failure.allowed
        })
        && stall.is_none();

    // 1. Item Marks row (`pr(24.0)` clears top-right `⋯` button).
    let mut marks_row = row().w_full().pr(24.0).gap(10.0).center_y().flex_wrap();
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
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .truncate()
                        .shrink(),
                ),
        );
    }

    // 3. Title (13px medium `#cdd6f4`, 2-line clamp).
    body = body.child(
        text(item.title.clone())
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text)
            .max_lines(2)
            .w_full(),
    );

    // 4. Card labels (lane labels subtracted, max 3 + `+N`).
    let labels = card_labels(item, lane);
    if !labels.is_empty() {
        body = body.child(card_labels_row(&labels, label_colors, theme));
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
    if !is_drag_overlay
        && let Some(progress) = progress_message(state, item, run, phase)
    {
        body = body.child(
            text(progress)
                .key(format!("card-progress-{}", item.item_key))
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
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
        body = body.child(stall_note(state, item, stalled, named, stall_note_action, theme));
    }

    // 10. Cycle-blocked notice.
    if !is_drag_overlay && state.board_ui.cycle_blocked_items.contains(&item.item_key) {
        body = body.child(
            text("No run opened: cycle budget used up. Reset it in Needs attention")
                .key(format!("card-cycle-blocked-{}", item.item_key))
                .font(theme.kit.ty.small)
                .color(theme.colors.needs_you)
                .wrap()
                .w_full(),
        );
    }

    // 11. Inline card error.
    if !is_drag_overlay
        && let Some(err) = card_error(state, item, run)
    {
        body = body.child(
            text(err.to_owned())
                .key(format!("card-error-{}", item.item_key))
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed)
                .wrap()
                .w_full(),
        );
    }

    // 12. Conflict note.
    if item.conflicting {
        body = body.child(
            text("Conflicts with base")
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed),
        );
    }

    // 13. Unexplained attention fallback.
    if unexplained {
        body = body.child(
            text("Needs attention")
                .font(theme.kit.ty.small)
                .color(theme.colors.needs_you),
        );
    }

    body
}

fn card_labels_row(
    labels: &[&str],
    label_colors: &HashMap<&str, &str>,
    theme: &UsineTheme,
) -> El {
    let mut wrap = row().w_full().gap(4.0).flex_wrap();
    for &label in labels.iter().take(VISIBLE_LABELS) {
        let hex = label_colors.get(label).copied();
        wrap = wrap.child(github_label_chip(label, hex, theme));
    }
    if labels.len() > VISIBLE_LABELS {
        let hidden = &labels[VISIBLE_LABELS..];
        let hidden_list = hidden.join(", ");
        wrap = wrap.child(
            row()
                .h(20.0)
                .px(6.0)
                .center_y()
                .radius(999.0)
                .fill(theme.colors.surface0)
                .border(1.0, theme.colors.border_subtle)
                .help(hidden_list)
                .child(
                    text(format!("+{}", hidden.len()))
                        .font(theme.tabular_sm())
                        .color(theme.colors.subtext0),
                ),
        );
    }
    wrap
}

fn run_line(
    state: &AppState,
    run: &RunSummaryView,
    is_drag_overlay: bool,
    theme: &UsineTheme,
) -> El {
    let indicator = if run.state == "Running" {
        usine_mark_running_el(12.0, theme)
    } else {
        el().size(6.0, 6.0)
            .radius(3.0)
            .shrink_by(0.0)
            .fill(theme.colors.state_tone(run.state.as_str()))
            .a11y_hidden()
    };

    let mut main = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(indicator)
        .child(
            text(run.loop_name.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.text)
                .truncate()
                .shrink()
                .min_w(0.0),
        );

    if run.state != "AwaitingCi" {
        main = main.child(
            text(run.state.label_text())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .shrink_by(0.0),
        );
    }

    if let Some(since) = run_line_since(run) {
        let elapsed_el = if is_drag_overlay {
            text(elapsed_label(since))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0)
                .shrink_by(0.0)
                .help(run_line_time_title(run.state.as_str(), since))
        } else {
            let handle = state.live_clocks.bind(
                format!("board-run-elapsed-{}", run.id),
                since,
                LiveClockKind::BoardElapsed,
                state.deterministic_now_ms,
            );
            text(LiveClockKind::BoardElapsed.placeholder())
                .font(theme.mono_sm())
                .color(theme.colors.subtext0)
                .shrink_by(0.0)
                .help(run_line_time_title(run.state.as_str(), since))
                .live_text(&handle)
        };
        main = main.child(elapsed_el);
    }

    main = main.child(el().grow(1.0).shrink().min_w(0.0)).child(
        text(run.agent.clone())
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
            .truncate()
            .shrink()
            .min_w(0.0),
    );

    let mut stack = col().w_full().gap(4.0).child(main);

    if let Some(ci_wait) = &run.ci_wait {
        let checks_url = format!(
            "https://github.com/{}/pull/{}/checks",
            run.repository, ci_wait.pull_request
        );
        let mut wait_el = row()
            .key(format!("card-ci-wait-{}", run.id))
            .child(
                text("Waiting for CI")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.mauve),
            );
        if !is_drag_overlay {
            wait_el = wait_el
                .radius(4.0)
                .hover(theme.colors.surface0.alpha(0.60))
                .cursor(Cursor::Pointer)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    open_external_url(s, &checks_url, tx);
                });
        }
        stack = stack.child(wait_el);
    }

    if let Some(mw) = &run.machine_wait {
        stack = stack.child(
            text(format!("Waiting for {}: {}", mw.worker, mw.message))
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        );
    }

    stack
}

fn ci_handoff_line(
    source: &RunSummaryView,
    is_drag_overlay: bool,
    theme: &UsineTheme,
) -> Option<El> {
    let handoff = source.handoff.as_ref()?;
    let head_short: String = handoff.head.chars().take(8).collect();
    let fix_short: String = handoff.fix_run_id.chars().take(8).collect();
    let fix_run_id = handoff.fix_run_id.clone();

    let mut link = row()
        .key(format!("card-ci-handoff-{}", handoff.fix_run_id))
        .child(
            text(format!("{} run {fix_short}", handoff.fix_loop))
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.mauve),
        );
    if !is_drag_overlay {
        link = link
            .radius(3.0)
            .hover(theme.colors.surface0.alpha(0.60))
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut AppState| {
                s.open_run_drawer(fix_run_id.clone());
            });
    }

    Some(
        row()
            .w_full()
            .flex_wrap()
            .center_y()
            .help(handoff.reason.clone())
            .child(
                text(format!("CI failed on {head_short}; "))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            )
            .child(link)
            .child(
                text(" continues the work")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            ),
    )
}

fn failure_note(
    item: &BoardTaskView,
    failure: &RunFailure<'_>,
    action: Option<El>,
    theme: &UsineTheme,
) -> El {
    let mut note = col()
        .key(format!("card-failure-note-{}", item.item_key))
        .w_full()
        .items_start()
        .gap(6.0)
        .radius(6.0)
        .fill(theme.colors.run_failed.alpha(0.08))
        .px(8.0)
        .py(6.0)
        .child(
            text(failure.message.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed)
                .max_lines(2)
                .w_full()
                .help(failure.message.clone()),
        );
    if let Some(btn) = action {
        note = note.child(btn);
    }
    note
}

fn retry_button(
    state: &AppState,
    failure: &RunFailure<'_>,
    read_only: bool,
    theme: &UsineTheme,
) -> Option<El> {
    if read_only
        || !failure.run.can.retry.allowed
        || state
            .board_ui
            .pending_run_actions
            .contains_key(&failure.run.id)
    {
        return None;
    }
    let rid = failure.run.id.clone();
    let tip = retry_description(&failure.run.agent_brain, state);
    Some(
        Button::new("Retry")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Mini)
            .help(tip)
            .on_press(move |s: &mut AppState| {
                s.board_ui
                    .pending_run_actions
                    .insert(rid.clone(), "Retrying…".to_owned());
                s.send(AppCommand::RunAction {
                    run_id: rid.clone(),
                    action: RunActionKind::Retry,
                });
            })
            .build(&theme.kit)
            .key(format!("card-retry-btn-{}", failure.run.id)),
    )
}

fn stall_note(
    state: &AppState,
    item: &BoardTaskView,
    stalled: &StalledItemView,
    named: bool,
    action: Option<El>,
    theme: &UsineTheme,
) -> El {
    stall::stall_note_el(state, &item.item_key, stalled, named, action, theme)
}

fn stall_action_button(
    state: &AppState,
    item: &BoardTaskView,
    stalled: &StalledItemView,
    read_only: bool,
    theme: &UsineTheme,
) -> Option<El> {
    stall::stall_action_button(
        state,
        &item.item_key,
        stalled,
        StallActionAppearance::Card,
        read_only,
        theme,
    )
}
