//! Headless `rune::Runtime` unit tests for the Kanban Board:
//! optimistic drag-and-drop + rollback, foldable `LaneRail`, vector `FlowArrow`, `CardMenu` +
//! Cancel dialog + lazy `Run history`, `FailureNote` / `StallNote` inline actions, `UncardedRuns`,
//! banners, and zero `live_only` warnings.

mod issue;
mod overview;
mod paging;

use std::path::PathBuf;

use rune::{Env, Runtime, Tx};
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    Action, AgentBrain, AttemptOutcomeView, AttemptSummaryView, BoardItemLink, BoardLaneSource,
    BoardLaneView, BoardTaskView, Can, CiHandoffView, ConfigurationCapabilitiesView, FailureView,
    HandedOffView, HarnessPresentationView, LoopView, RunAgainResult, RunSummaryView,
    StallReasonView, StalledItemView, UsageSummary,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, RunActionKind};

use crate::state::{AppState, BoardMovePhase, Route, TrackedBoardMove, scenes};
use crate::ui::board::flow::{FlowTone, lane_flows};
use crate::ui::board::{apply_move, card};
use crate::ui::tests_design::keyed;
use crate::ui::{on_key, view};

fn build_board_runtime() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-board-test"), Some(tx));
    let (_, setup_fn) = scenes()
        .iter()
        .find(|(name, _)| *name == "board")
        .expect("board scene should exist");
    setup_fn(&mut state);

    let mut rt = Runtime::new(state, view, (1440.0, 900.0), Env::new(true, 1.0));
    rt.on_key = Some(on_key);
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    (rt, rx)
}

/// The server's action for a stalled item.
fn stall_action(label: &str, operation: &str, parameters: &[(&str, &str)]) -> Option<Action> {
    let parameters = parameters.iter();
    Some(Action::Operation {
        label: label.to_owned(),
        operation: operation.to_owned(),
        parameters: parameters
            .map(|(k, v)| ((*k).into(), (*v).into()))
            .collect(),
        repository: None,
        confirm: false,
        can: Can::allowed(),
    })
}

fn collect_visible_text(rt: &Runtime<AppState>) -> Vec<String> {
    let mut out = Vec::new();
    for el in rt.elements() {
        if let Some(t) = el.text {
            out.push(t);
        }
        if let Some(l) = el.label {
            out.push(l);
        }
    }
    out
}

fn click_key(rt: &mut Runtime<AppState>, key: &str) {
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    let (x, y) = rt
        .find(key)
        .unwrap_or_else(|| panic!("expected element `{key}` to be mounted and laid out"));
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn drain_commands(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> Vec<AppCommand> {
    let mut out = Vec::new();
    while let Ok(cmd) = rx.try_recv() {
        out.push(cmd);
    }
    out
}

fn apply_event(rt: &mut Runtime<AppState>, event: BackendEvent) {
    let mut slot = Some(event);
    let mut dummy_tx = Tx::default();
    if let Some(ev) = slot.take() {
        rt.state.apply_backend_event(ev, &mut dummy_tx);
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn make_run(id: &str, item_key: &str, loop_name: &str, state: &str) -> RunSummaryView {
    RunSummaryView {
        id: id.to_owned(),
        item_key: item_key.to_owned(),
        loop_name: loop_name.to_owned(),
        repository: "acme/core".to_owned(),
        agent: "coding-agent".to_owned(),
        agent_brain: AgentBrain {
            harness: "custom-harness".to_owned(),
            model: "model-x".to_owned(),
            effort: "medium".to_owned(),
        },
        state: usine_rune_core::api::types::RunStateView::from(state),
        ci_wait: None,
        handoff: None,
        upgrade_wait: None,
        provider_retry: None,
        machine_wait: None,
        loop_paused: false,
        opened_at: "2026-12-08T21:10:00Z".to_owned(),
        closed_at: (state != "Running" && state != "Waiting" && state != "Queued")
            .then(|| "2026-12-08T21:20:00Z".to_owned()),
        attempts: vec![AttemptSummaryView {
            id: format!("att-{id}"),
            number: 1,
            worker: "local".to_owned(),
            worker_access: None,
            brain: AgentBrain {
                harness: "custom-harness".to_owned(),
                model: "model-x".to_owned(),
                effort: "medium".to_owned(),
            },
            agent: "coding-agent".to_owned(),
            operator_intervened: false,
            started_at: "2026-12-08T21:10:05Z".to_owned(),
            outcome: None,
            ended_at: Some("2026-12-08T21:20:00Z".to_owned()),
            salvage: None,
            start: None,
            reattached_at: None,
            out_of_memory: None,
        }],
        approval: None,
        approval_reason: None,
        run_again: None,
        pull_request_url: None,
        failure_unresolved: state == "Failed",
        can: usine_rune_core::api::types::RunCan {
            approve: if state == "Waiting" {
                usine_rune_core::api::types::Can::allowed()
            } else {
                usine_rune_core::api::types::Can::denied()
            },
            retry: if state == "Failed" {
                usine_rune_core::api::types::Can::allowed()
            } else {
                usine_rune_core::api::types::Can::denied()
            },
            edit_and_retry: if state == "Failed" {
                usine_rune_core::api::types::Can::allowed()
            } else {
                usine_rune_core::api::types::Can::denied()
            },
            resolve_failure: if state == "Failed" {
                usine_rune_core::api::types::Can::allowed()
            } else {
                usine_rune_core::api::types::Can::denied()
            },
            cancel: if state == "Running" {
                usine_rune_core::api::types::Can::allowed()
            } else {
                usine_rune_core::api::types::Can::denied()
            },
            run_again: if state == "Succeeded" {
                usine_rune_core::api::types::Can::allowed()
            } else {
                usine_rune_core::api::types::Can::denied()
            },
            ..usine_rune_core::api::types::RunCan::default()
        },
        pickable_outcomes: None,
        incomplete_workflow_run_ids: None,
    }
}

fn make_task(num: u64, title: &str, labels: &[&str]) -> BoardTaskView {
    let key = format!("acme/core#{num}");
    let label_vec: Vec<String> = labels.iter().map(|s| (*s).to_owned()).collect();
    BoardTaskView {
        item_key: key.clone(),
        kind: "issue".to_owned(),
        number: num,
        title: title.to_owned(),
        url: format!("https://github.com/acme/core/issues/{num}"),
        state: "issue-open".to_owned(),
        repository: "acme/core".to_owned(),
        labels: label_vec.clone(),
        items: vec![BoardItemLink {
            item_key: key,
            kind: "issue".to_owned(),
            number: num,
            title: title.to_owned(),
            url: format!("https://github.com/acme/core/issues/{num}"),
            state: "issue-open".to_owned(),
            labels: label_vec,
            conflicting: false,
        }],
        pull_request: None,
        run_count: 0,
        attempt_count: 0,
        run_context: Vec::new(),
        loop_states: Vec::new(),
        run: None,
        needs_you: false,
        conflicting: false,
        loops: vec!["core/implement".to_owned()],
        usage: UsageSummary::default(),
        can: None,
    }
}

#[test]
fn second_card_move_waits_for_the_write_but_not_for_the_board_reload() {
    let (mut rt, mut rx) = build_board_runtime();
    let project = rt.state.project_by_id("core").unwrap();
    let ready = project
        .board
        .lanes
        .iter()
        .find(|lane| lane.id() == "ready")
        .unwrap();
    let first = ready.items()[0].clone();
    let second = ready.items()[1].clone();
    drain_commands(&mut rx);
    super::commit_board_move(&mut rt.state, "core", &first, "working");
    super::commit_board_move(&mut rt.state, "core", &second, "working");
    assert!(
        matches!(rx.try_recv(),Ok(AppCommand::MoveItemLane { item_key, .. }) if item_key == first.item_key)
    );
    assert!(rx.try_recv().is_err());

    apply_event(
        &mut rt,
        BackendEvent::BoardMoveFinished {
            project: "core".into(),
            item_key: first.item_key,
            error: None,
        },
    );
    super::commit_board_move(&mut rt.state, "core", &second, "working");
    assert!(
        matches!(rx.try_recv(),Ok(AppCommand::MoveItemLane { item_key, .. }) if item_key == second.item_key)
    );
}

#[test]
fn board_optimistic_dnd_move_and_rollback_with_zero_live_only_warnings() {
    let (mut rt, mut rx) = build_board_runtime();

    // Advance past Rune's 250ms live_only verification window.
    rt.frame(0.4);
    rt.frame(0.4);
    assert!(
        rt.live_only_warnings().is_empty(),
        "initial board layout must emit zero live_only warnings, got: {:?}",
        rt.live_only_warnings()
    );
    assert!(
        rt.state.board_ui.lane_rects.contains_key("ready")
            && rt.state.board_ui.lane_rects.contains_key("working"),
        "expanded columns must record lane_rects via on_layout_tx"
    );

    // Header has no redundant Tasks/Loops buttons.
    assert!(rt.find("board-goto-tasks").is_none());
    assert!(rt.find("board-goto-loops").is_none());

    let (card_x, card_y) = rt
        .find("board-card-acme/core#148")
        .expect("card #148 should be mounted");
    let working_rect = *rt
        .state
        .board_ui
        .lane_rects
        .get("working")
        .expect("working lane rect");
    let drop_x = working_rect[0] + working_rect[2] * 0.5;
    let drop_y = working_rect[1] + 120.0;

    // 1. Pointer down + sub-threshold move (< 6px): drag stays inactive, overlay not mounted.
    rt.pointer_move(card_x, card_y);
    rt.pointer_down(card_x, card_y);
    rt.frame(1.0 / 60.0);
    rt.pointer_move(card_x + 3.0, card_y + 1.0);
    rt.frame(0.35);
    assert!(
        rt.state.board_ui.drag.as_ref().is_some_and(|d| !d.active),
        "sub-6px movement must not activate drag"
    );
    assert!(rt.find("board-drag-overlay").is_none());

    // 2. Move across into the `working` column (>= 6px): drag activates and mounts overlay.
    rt.pointer_move(drop_x, drop_y);
    rt.frame(1.0 / 60.0);
    assert!(
        rt.state
            .board_ui
            .drag
            .as_ref()
            .is_some_and(|d| d.active && d.over_lane_id.as_deref() == Some("working")),
        "moving over `working` must activate drag and target `working`"
    );
    assert!(
        rt.find("board-drag-overlay").is_some(),
        "active drag must mount floating DraggedCard overlay"
    );

    // 3. Subsequent movement inside the same target lane uses tx.live_only() with 0 warnings.
    rt.pointer_move(drop_x + 10.0, drop_y + 15.0);
    rt.frame(0.35);
    rt.pointer_move(drop_x - 8.0, drop_y + 22.0);
    rt.frame(0.35);
    assert!(
        rt.live_only_warnings().is_empty(),
        "in-lane GPU live_offset drag moves must emit 0 live_only warnings, got: {:?}",
        rt.live_only_warnings()
    );

    // 4. Drop onto `working`: commits optimistic TrackedBoardMove + dispatches MoveItemLane.
    rt.pointer_up(drop_x - 8.0, drop_y + 22.0);
    rt.frame(1.0 / 60.0);
    assert!(rt.state.board_ui.drag.is_none());
    assert!(rt.find("board-drag-overlay").is_none());

    let moves = rt
        .state
        .board_ui
        .moves
        .get("core")
        .expect("optimistic move should be recorded");
    assert_eq!(moves.len(), 1);
    assert_eq!(moves[0].item_key, "acme/core#148");
    assert_eq!(moves[0].to_lane, "working");
    assert_eq!(moves[0].phase, BoardMovePhase::Saving);

    let texts = collect_visible_text(&rt);
    assert!(
        texts.iter().any(|t| t == "Moving…"),
        "saving move should display Moving… progress line on card"
    );

    let cmds = drain_commands(&mut rx);
    assert!(
        cmds.iter().any(|c| matches!(
            c,
            AppCommand::MoveItemLane {
                project,
                repository,
                number: 148,
                item_key,
                to_lane,
            } if project == "core" && repository == "acme/core" && item_key == "acme/core#148" && to_lane == "working"
        )),
        "drop must dispatch MoveItemLane, got: {cmds:?}"
    );

    // Verify pure apply_move strips stale lane labels and adjusts lane total_items.
    let project = rt.state.project_by_id("core").unwrap().clone();
    let moved_lanes = apply_move(
        project.board.lanes.clone(),
        &TrackedBoardMove {
            item_key: "acme/core#148".to_owned(),
            to_lane: "working".to_owned(),
            phase: BoardMovePhase::Saving,
            source_state: "issue-open".to_owned(),
            source_lane_labels: vec!["ready".to_owned()],
            all_lane_labels: vec!["ready".to_owned(), "working".to_owned()],
        },
    );
    let ready_lane = moved_lanes.iter().find(|l| l.id() == "ready").unwrap();
    let working_lane = moved_lanes.iter().find(|l| l.id() == "working").unwrap();
    assert_eq!(ready_lane.total_items(), Some(1));
    assert_eq!(working_lane.total_items(), Some(2));
    assert_eq!(working_lane.items()[0].item_key, "acme/core#148");
    assert!(
        !working_lane.items()[0].labels.iter().any(|l| l == "ready"),
        "optimistic move must strip old lane labels"
    );

    // 5. Rollback on backend error + dismiss move error banner.
    apply_event(
        &mut rt,
        BackendEvent::BoardMoveFinished {
            project: "core".to_owned(),
            item_key: "acme/core#148".to_owned(),
            error: Some("GitHub rejected label write".to_owned()),
        },
    );
    assert!(
        !rt.state.board_ui.moves.contains_key("core"),
        "failed move must roll back optimistic TrackedBoardMove"
    );
    assert!(
        rt.find("board-move-error").is_some(),
        "move error banner must render after failed move"
    );
    click_key(&mut rt, "board-move-error-dismiss");
    assert!(
        rt.find("board-move-error").is_none(),
        "clicking dismiss must clear move error banner"
    );

    rt.frame(0.4);
    assert!(
        rt.live_only_warnings().is_empty(),
        "complete DnD lifecycle must emit 0 live_only warnings, got: {:?}",
        rt.live_only_warnings()
    );
}

#[test]
fn clicking_draggable_card_under_threshold_navigates_to_origin_issue() {
    let (mut rt, _rx) = build_board_runtime();

    // Update #142 so its current item is PR #188 linked to origin issue #142.
    if let Some(proj) = rt.state.projects.get_mut("core")
        && let Some(BoardLaneView::WritableBoardLane { items, .. }) =
            proj.board.lanes.iter_mut().find(|l| l.id() == "working")
        && let Some(task) = items.iter_mut().find(|t| t.item_key == "acme/core#142")
    {
        task.kind = "pr".to_owned();
        task.number = 188;
        task.items.push(BoardItemLink {
            item_key: "acme/core#188".to_owned(),
            kind: "pr".to_owned(),
            number: 188,
            title: task.title.clone(),
            url: "https://github.com/acme/core/pull/188".to_owned(),
            state: "pr-open".to_owned(),
            labels: Vec::new(),
            conflicting: false,
        });
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    click_key(&mut rt, "board-card-acme/core#142");
    assert_eq!(
        rt.state.route,
        Route::TaskDetail {
            project: "core".to_owned(),
            repository: "acme/core".to_owned(),
            number: 142,
        },
        "clicking a card below 6px must navigate to TaskDetail using origin_item().number"
    );
}

#[test]
fn flow_arrow_tones_and_rendering_match_web_rules() {
    let mut active_task = make_task(1, "Active work", &["ready"]);
    active_task.loops = vec!["p/work".to_owned()];
    active_task.run = Some(make_run("r-1", "acme/core#1", "p/work", "Running"));

    let mut waiting_task = make_task(2, "Waiting approval", &["working"]);
    waiting_task.loops = vec!["p/review".to_owned()];
    waiting_task.run = Some(make_run("r-2", "acme/core#2", "p/review", "Waiting"));

    let mut idle_task = make_task(3, "Idle review", &["review"]);
    idle_task.loops = vec!["p/ship".to_owned()];

    let lanes = vec![
        BoardLaneView::WritableBoardLane {
            id: "ready".to_owned(),
            name: "Ready".to_owned(),
            sources: vec![BoardLaneSource::Label {
                label: "ready".to_owned(),
            }],
            origin: "authored".to_owned(),
            labels: vec!["ready".to_owned()],
            items: vec![active_task],
            total_items: None,
        },
        BoardLaneView::WritableBoardLane {
            id: "working".to_owned(),
            name: "Working".to_owned(),
            sources: vec![BoardLaneSource::Label {
                label: "working".to_owned(),
            }],
            origin: "authored".to_owned(),
            labels: vec!["working".to_owned()],
            items: vec![waiting_task],
            total_items: None,
        },
        BoardLaneView::WritableBoardLane {
            id: "review".to_owned(),
            name: "Review".to_owned(),
            sources: vec![BoardLaneSource::Label {
                label: "review".to_owned(),
            }],
            origin: "authored".to_owned(),
            labels: vec!["review".to_owned()],
            items: vec![idle_task],
            total_items: None,
        },
        BoardLaneView::WritableBoardLane {
            id: "ship".to_owned(),
            name: "Ship".to_owned(),
            sources: vec![BoardLaneSource::Label {
                label: "ship".to_owned(),
            }],
            origin: "authored".to_owned(),
            labels: vec!["ship".to_owned()],
            items: Vec::new(),
            total_items: None,
        },
        BoardLaneView::ReadOnlyBoardLane {
            id: "done".to_owned(),
            name: "Done".to_owned(),
            sources: vec![BoardLaneSource::State {
                state: "issue-closed".to_owned(),
            }],
            origin: "authored".to_owned(),
            items: Vec::new(),
            total_items: None,
        },
    ];

    let loops = vec![
        LoopView {
            name: "p/work".to_owned(),
            trigger: "label:ready".to_owned(),
            agent: "a".to_owned(),
            paused: false,
            can: None,
        },
        LoopView {
            name: "p/review".to_owned(),
            trigger: "label:working".to_owned(),
            agent: "a".to_owned(),
            paused: false,
            can: None,
        },
        LoopView {
            name: "p/ship".to_owned(),
            trigger: "label:review".to_owned(),
            agent: "a".to_owned(),
            paused: true,
            can: None,
        },
    ];

    let flows = lane_flows(&lanes, &loops);
    assert_eq!(flows["ready"].tone, FlowTone::Active);
    assert_eq!(flows["ready"].next_lane_name, "Working");
    assert_eq!(flows["working"].tone, FlowTone::Waiting);
    assert_eq!(flows["review"].tone, FlowTone::Idle);
    assert!(flows["review"].loops[0].paused);
    assert!(
        !flows.contains_key("ship"),
        "writable lane before a read-only lane must not get a FlowArrow"
    );
    assert!(!flows.contains_key("done"));

    // Verify FlowArrow elements mount in the live board scene.
    let (rt, _rx) = build_board_runtime();
    assert!(rt.find("flow-arrow-ready").is_some());
    assert!(rt.find("flow-arrow-working").is_some());
    assert!(rt.find("flow-arrow-reviewing").is_some());
    assert!(
        rt.find("flow-arrow-changes-requested").is_none(),
        "last writable lane before closed read-only lane has no FlowArrow"
    );
}

#[test]
fn card_menu_open_run_lazy_history_cancel_dialog_run_again_and_move_to() {
    let (mut rt, mut rx) = build_board_runtime();

    // 1. Open menu on #142 (Running, can_cancel, run_count = 2 -> past_count = 1).
    click_key(&mut rt, "card-menu-btn-acme/core#142");
    assert!(rt.find("board-card-menu-body").is_some());
    assert!(rt.find("card-menu-github-acme/core#142").is_some());
    assert!(rt.find("card-menu-open-run").is_some());
    assert!(rt.find("card-menu-run-history").is_some());
    assert!(rt.find("card-menu-cancel").is_some());
    assert!(rt.find("card-menu-move-to").is_some());

    // Open run -> opens RunDrawer and closes menu.
    click_key(&mut rt, "card-menu-open-run");
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
        Some("run-142")
    );
    assert!(rt.state.board_ui.open_menu_item.is_none());
    rt.state.close_run_drawer();
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let _ = drain_commands(&mut rx);

    // 2. Lazy Run history submenu dispatches LoadTaskRunHistory and renders past runs.
    click_key(&mut rt, "card-menu-btn-acme/core#142");
    click_key(&mut rt, "card-menu-run-history");
    let cmds = drain_commands(&mut rx);
    assert!(cmds.iter().any(|c| matches!(
        c,
        AppCommand::LoadTaskRunHistory { repository, number: 142 } if repository == "acme/core"
    )));
    let texts = collect_visible_text(&rt);
    assert!(texts.iter().any(|t| t == "Loading runs…"));

    apply_event(
        &mut rt,
        BackendEvent::TaskRunHistoryLoaded {
            repository: "acme/core".to_owned(),
            number: 142,
            result: Ok(vec![
                make_run("run-142", "acme/core#142", "core/implement", "Running"),
                make_run(
                    "run-142-older",
                    "acme/core#142",
                    "core/implement",
                    "Succeeded",
                ),
            ]),
        },
    );
    assert!(
        rt.find("card-menu-history-run-run-142").is_none(),
        "currently displayed run must be filtered from Run history"
    );
    click_key(&mut rt, "card-menu-history-run-run-142-older");
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
        Some("run-142-older")
    );
    rt.state.close_run_drawer();
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let _ = drain_commands(&mut rx);

    // 3. Cancel run opens confirmation dialog -> Keep running cancels, Confirm cancel dispatches.
    click_key(&mut rt, "card-menu-btn-acme/core#142");
    click_key(&mut rt, "card-menu-cancel");
    assert!(rt.find("board-cancel-keep-btn").is_some());
    assert!(rt.find("board-cancel-confirm-btn").is_some());
    click_key(&mut rt, "board-cancel-keep-btn");
    assert!(rt.state.board_ui.confirm_cancel.is_none());
    assert!(drain_commands(&mut rx).is_empty());

    click_key(&mut rt, "card-menu-btn-acme/core#142");
    click_key(&mut rt, "card-menu-cancel");
    click_key(&mut rt, "board-cancel-confirm-btn");
    assert!(rt.state.board_ui.confirm_cancel.is_none());
    let cancel_cmds = drain_commands(&mut rx);
    assert!(cancel_cmds.iter().any(|c| matches!(
        c,
        AppCommand::RunAction { run_id, action: RunActionKind::Cancel } if run_id == "run-142"
    )));

    // 4. Run again on succeeded #139 + CycleBlocked notice.
    click_key(&mut rt, "card-menu-btn-acme/core#139");
    click_key(&mut rt, "card-menu-run-again");
    let again_cmds = drain_commands(&mut rx);
    assert!(again_cmds.iter().any(|c| matches!(
        c,
        AppCommand::RunAgainUnchanged { item_key: Some(ik), run_id, open_on_claim: true, .. }
            if ik == "acme/core#139" && run_id == "run-139"
    )));
    apply_event(
        &mut rt,
        BackendEvent::RunAgainFinished {
            item_key: Some("acme/core#139".to_owned()),
            run_id: "run-139".to_owned(),
            project: Some("core".to_owned()),
            result: Ok(RunAgainResult::CycleBlocked {
                event_id: "ev-1".to_owned(),
                ask: serde_json::json!({}),
            }),
            open_on_claim: true,
        },
    );
    assert!(
        keyed(&rt.elements(), "card-cycle-blocked-acme/core#139")
            .text
            .as_deref()
            .is_some_and(|text| text.contains("Needs attention")),
        "the blocked card must direct users to Needs attention"
    );

    // 5. Move to submenu commits optimistic move.
    click_key(&mut rt, "card-menu-btn-acme/core#148");
    click_key(&mut rt, "card-menu-move-to");
    click_key(&mut rt, "card-menu-move-lane-working");
    let move_cmds = drain_commands(&mut rx);
    assert!(move_cmds.iter().any(|c| matches!(
        c,
        AppCommand::MoveItemLane { item_key, to_lane, .. }
            if item_key == "acme/core#148" && to_lane == "working"
    )));
}

#[test]
fn failure_note_stall_note_ci_handoff_and_dynamic_harness_label_work() {
    let (mut rt, mut rx) = build_board_runtime();

    // Register a dynamic harness label (zero hardcoded harness names).
    rt.state.capabilities = ConfigurationCapabilitiesView {
        harnesses: vec!["custom-harness".to_owned()],
        harness_details: vec![HarnessPresentationView {
            id: "custom-harness".to_owned(),
            label: "Custom Runner".to_owned(),
            mark: None,
            handoff: None,
            own_tools: None,
        }],
        supervisor_harnesses: Vec::new(),
        efforts: Vec::new(),
        pools: Vec::new(),
        form_kinds: Vec::new(),
        streams: Vec::new(),
        worker_kinds: Vec::new(),
        keyed_providers: Vec::new(),
    };

    // Configure card #135 with a QuestionFailure + SuppressedForOperator stall ->
    // FailureNote carries "Mark answered" and suppresses duplicate StallNote.
    let mut q_run = make_run("run-135", "acme/core#135", "core/implement", "Failed");
    q_run.attempts[0].outcome = Some(AttemptOutcomeView::Failed {
        failure: FailureView::QuestionFailure {
            question: "Should we drop legacy columns?".to_owned(),
            message: String::new(),
        },
        report: None,
        outcome: None,
    });
    // Configure card #148 with AwaitingCi + CiHandoff from prior run.
    let mut fix_run = make_run("run-fix-99", "acme/core#148", "core/fix-ci", "AwaitingCi");
    fix_run.ci_wait = Some(CiHandoffView {
        pull_request: 201,
        head: "deadbeef12345678".to_owned(),
        fix_loop: "core/fix-ci".to_owned(),
        timeout_seconds: 600,
        on_green: Vec::new(),
        loop_labels: None,
        missing_labels_of: None,
    });
    let mut handed_off_run = make_run("run-prev-1", "acme/core#148", "core/implement", "HandedOff");
    handed_off_run.handoff = Some(HandedOffView {
        reason: "Unit check failed".to_owned(),
        head: "abcdef1234567890".to_owned(),
        fix_loop: "core/fix-ci".to_owned(),
        fix_run_id: "run-fix-99".to_owned(),
    });

    // Configure card #151 with ConfigurationFailure + RunFailed(agent_changed: true).
    let mut cfg_run = make_run("run-151", "acme/core#151", "core/implement", "Failed");
    cfg_run.attempts[0].outcome = Some(AttemptOutcomeView::Failed {
        failure: FailureView::ConfigurationFailure {
            agent: "coding-agent".to_owned(),
            harness: "custom-harness".to_owned(),
            model: "model-x".to_owned(),
            message: "Unknown model".to_owned(),
        },
        report: None,
        outcome: None,
    });

    if let Some(proj) = rt.state.projects.get_mut("core") {
        for lane in &mut proj.board.lanes {
            if let BoardLaneView::WritableBoardLane { id, items, .. } = lane {
                if id == "changes-requested"
                    && let Some(t) = items.iter_mut().find(|t| t.item_key == "acme/core#135")
                {
                    t.run = Some(q_run.clone());
                }
                if id == "ready" {
                    if let Some(t) = items.iter_mut().find(|t| t.item_key == "acme/core#148") {
                        t.run = Some(fix_run.clone());
                        t.run_context = vec![handed_off_run.clone()];
                    }
                    if let Some(t) = items.iter_mut().find(|t| t.item_key == "acme/core#151") {
                        t.run = Some(cfg_run.clone());
                    }
                }
            }
        }
    }

    rt.state.desk.not_moving.push(StalledItemView {
        repository: "acme/core".to_owned(),
        loop_name: "core/implement".to_owned(),
        item: BoardItemLink {
            item_key: "acme/core#135".to_owned(),
            kind: "issue".to_owned(),
            number: 135,
            title: "Recover cleanly".to_owned(),
            url: "https://github.com/acme/core/issues/135".to_owned(),
            state: "issue-open".to_owned(),
            labels: Vec::new(),
            conflicting: false,
        },
        reason: StallReasonView::SuppressedForOperator { run: q_run },
        action: stall_action(
            "Mark answered",
            "usine.resolve_failure",
            &[("runId", "run-135"), ("attemptId", "att-run-135")],
        ),
    });
    rt.state.desk.not_moving.push(StalledItemView {
        repository: "acme/core".to_owned(),
        loop_name: "core/implement".to_owned(),
        item: BoardItemLink {
            item_key: "acme/core#151".to_owned(),
            kind: "issue".to_owned(),
            number: 151,
            title: "Preserve scroll".to_owned(),
            url: "https://github.com/acme/core/issues/151".to_owned(),
            state: "issue-open".to_owned(),
            labels: Vec::new(),
            conflicting: false,
        },
        reason: StallReasonView::RunFailed {
            run: cfg_run,
            agent_changed_since_configuration_failure: true,
        },
        action: stall_action(
            "Retry with current agent",
            "usine.retry_with_current_agent",
            &[("runId", "run-151")],
        ),
    });

    rt.invalidate();
    rt.frame(1.0 / 60.0);

    let texts = collect_visible_text(&rt);
    assert!(
        texts.iter().any(|t| t.contains("Custom Runner")),
        "ConfigurationFailure must resolve harness label from capabilities"
    );
    assert!(
        texts.iter().any(|t| t == "Mark answered"),
        "QuestionFailure suppression must show Mark answered action"
    );
    assert!(
        rt.find("card-stall-note-acme/core#135").is_none(),
        "StallNote must be suppressed when already covered by FailureNote"
    );
    assert!(
        texts.iter().any(|t| t == "Retry with current agent"),
        "RunFailed with agent_changed must show Retry with current agent"
    );
    assert!(
        rt.find("card-ci-wait-run-fix-99").is_some(),
        "CiWaitLine must render on AwaitingCi run with ci_wait"
    );
    assert!(
        rt.find("card-ci-handoff-run-fix-99").is_some(),
        "CiHandoffLine must render when prior run handed off to current fix_run_id"
    );

    // Click Mark answered -> ResolveFailure.
    click_key(&mut rt, "card-stall-action-acme/core#135-core/implement");
    // Click Retry with current agent -> RetryWithCurrentAgent.
    click_key(&mut rt, "card-stall-action-acme/core#151-core/implement");
    // Click Reset cycle budget on #139 (seeded in board scene).
    click_key(&mut rt, "card-stall-action-acme/core#139-core/review");
    // Click CiHandoffLine link -> opens RunDrawer for fix_run_id.
    click_key(&mut rt, "card-ci-handoff-run-fix-99");
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
        Some("run-fix-99")
    );

    let cmds = drain_commands(&mut rx);
    let sent = |name: &str, key: &str, id: &str| {
        cmds.iter().any(|c| {
            matches!(c, AppCommand::CallOperation { operation, parameters, .. }
                if operation == name && parameters[key] == id)
        })
    };
    assert!(sent("usine.resolve_failure", "runId", "run-135"));
    assert!(sent("usine.resolve_failure", "attemptId", "att-run-135"));
    assert!(sent("usine.retry_with_current_agent", "runId", "run-151"));
    assert!(sent("usine.reset_cycle_budget", "askId", "ask-budget-9"));

    // Verify retry_description resolves dynamically via capabilities.
    let desc = card::retry_description(
        &AgentBrain {
            harness: "custom-harness".to_owned(),
            model: "model-x".to_owned(),
            effort: "medium".to_owned(),
        },
        &rt.state,
    );
    assert!(desc.contains("Custom Runner · model-x"));
}

/// Stalls the card `number` for `reason`, with the server's action on its run.
fn stall_card(
    rt: &mut Runtime<AppState>,
    number: u64,
    label: &str,
    operation: &str,
    reason: fn(RunSummaryView) -> StallReasonView,
) {
    let item_key = format!("acme/core#{number}");
    let lanes = &rt.state.projects["core"].board.lanes;
    let mut cards = lanes.iter().flat_map(|lane| lane.items());
    let card = cards.find(|card| card.item_key == item_key);
    let run = card.and_then(|card| card.run.clone()).expect("a run");
    let stalled = &mut rt.state.desk.not_moving;
    stalled.truncate(1);
    stalled[0].loop_name = "core/implement".to_owned();
    stalled[0].item.item_key = item_key;
    stalled[0].item.number = number;
    stalled[0].action = stall_action(label, operation, &[("runId", &run.id)]);
    stalled[0].reason = reason(run);
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
}

/// Catches a stalled card that sends its action while the same action from its menu is on its way,
/// and the reverse.
#[test]
fn a_stalled_card_and_its_menu_send_an_action_once() {
    let failed = |run| StallReasonView::RunFailed {
        run,
        agent_changed_since_configuration_failure: false,
    };
    type Reason = fn(RunSummaryView) -> StallReasonView;
    let unchanged: Reason = |run| StallReasonView::ClosedUnchanged { run };
    for (number, label, operation, menu_key, reason) in [
        (
            139,
            "Run again",
            "usine.run_again",
            "card-menu-run-again",
            unchanged,
        ),
        (
            135,
            "Retry",
            "usine.retry",
            "card-menu-retry",
            failed as Reason,
        ),
    ] {
        let menu = format!("card-menu-btn-acme/core#{number}");
        let button = format!("card-stall-action-acme/core#{number}-core/implement");
        for menu_first in [true, false] {
            let (mut rt, mut rx) = build_board_runtime();
            stall_card(&mut rt, number, label, operation, reason);
            drain_commands(&mut rx);
            let route = rt.state.route.clone();
            if menu_first {
                click_key(&mut rt, &menu);
                click_key(&mut rt, menu_key);
                click_key(&mut rt, &button);
            } else {
                click_key(&mut rt, &button);
                click_key(&mut rt, &menu);
                assert!(rt.find("board-card-menu-body").is_some());
                assert!(rt.find(menu_key).is_none(), "{label}: still in the menu");
            }
            let sent = drain_commands(&mut rx);
            let mut acted = sent.iter().filter(|cmd| {
                matches!(
                    cmd,
                    AppCommand::CallOperation { .. }
                        | AppCommand::RunAgainUnchanged { .. }
                        | AppCommand::RunAction { .. }
                )
            });
            let first = acted.next().expect("the first press");
            let from_menu = !matches!(first, AppCommand::CallOperation { .. });
            assert_eq!(from_menu, menu_first, "{label}");
            assert_eq!(acted.count(), 0, "{label}, menu first: {menu_first}");
            assert_eq!(rt.state.route, route, "{label}: the press opened the item");
        }
    }
}

/// Catches a held card that offers Retry both beside its failure and beside its stall.
#[test]
fn a_card_whose_configuration_is_held_has_one_retry() {
    let (mut rt, _rx) = build_board_runtime();
    stall_card(&mut rt, 135, "Retry", "usine.retry", |run| {
        StallReasonView::ConfigurationHeld { run }
    });
    let elements = rt.elements().into_iter().filter(|el| !el.exiting);
    let retries = elements.filter(|el| el.role == "button" && el.label.as_deref() == Some("Retry"));
    assert_eq!(retries.count(), 1);
}

#[test]
fn four_lanes_and_the_folded_rail_fit_a_1440_pt_window() {
    let (rt, _rx) = build_board_runtime();
    let elements = rt.elements();
    let right = |key: &str| {
        let el = keyed(&elements, key);
        el.rect[0] + el.rect[2]
    };
    // An overflowing strip fades its edge, which hides the rail's border.
    let strip = right("board-scroll-x");
    assert!(right("board-columns-row") <= strip);
    let rail = elements.iter().find(|el| {
        let key = el.key.as_deref();
        key.is_some_and(|key| key.starts_with("lane-rail-"))
    });
    let rail = rail.expect("folded rail");
    assert!(rail.rect[0] + rail.rect[2] < strip, "{:?}", rail.rect);
}
