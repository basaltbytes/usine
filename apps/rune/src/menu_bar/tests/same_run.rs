//! Approvals of one run from the menu and from the places of the window that show the run.

use usine_rune_core::api::types::{
    Action, BoardLaneView, Can, DeskView, RunAgainResult, StallReasonView, StalledItemView,
};

use super::*;
use crate::state::RunDrawerState;
use crate::ui::scenes::sample_run_summary;

/// The places that show run 142, and the controls that approve it there.
const PLACES: [(&str, &[&str]); 4] = [
    ("overview", &["need-notice-action-need-142-0"]),
    ("run-approval", &["run-page-action-approve"]),
    ("run-drawer", &["run-drawer-action-approve"]),
    ("board", &["card-menu-btn-acme/core#142", "approve"]),
];

fn mount(scene: &str) -> (Runtime<AppState>, Sent) {
    mount_scene(scene, (1360.0, 860.0), |state| {
        set_needs(state, [approval(9, true), approval(142, true)]);
        if let Some(detail) = state
            .active_run
            .as_mut()
            .and_then(|run| run.detail.as_mut())
        {
            detail.run.can.approve = Can::allowed();
        }
        let lanes = state.projects.values_mut();
        for lane in lanes.flat_map(|project| &mut project.board.lanes) {
            let (BoardLaneView::WritableBoardLane { items, .. }
            | BoardLaneView::ReadOnlyBoardLane { items, .. }) = lane;
            for run in items.iter_mut().filter_map(|item| item.run.as_mut()) {
                run.can.approve = Can::allowed();
            }
        }
        state.assume_menu_bar(Some(true));
    })
}

fn press(rt: &mut Runtime<AppState>, controls: &[&str]) {
    for control in controls {
        if rt.find(control).is_some() {
            rt.click(control);
            rt.settle_all();
            rt.frame(1.0 / 60.0);
        }
    }
}

fn finished(error: Option<&str>) -> BackendEvent {
    BackendEvent::RunActionFinished {
        run_id: "run-142".to_owned(),
        label: "Approve".to_owned(),
        error: error.map(str::to_owned),
    }
}

/// Catches a second approval from the menu while the first one from the window is pending, an entry
/// that a failed or an old read keeps after the approval, and a refusal that the menu doesn't show.
#[test]
fn the_menu_knows_of_an_approval_from_a_place_that_shows_the_run() {
    for (scene, controls) in PLACES {
        let (mut rt, mut sent) = mount(scene);
        approvals(&mut sent);
        for error in [Some("The branch is gone"), None] {
            press(&mut rt, controls);
            let approval = sent_approval(&mut sent, "run-142");
            let (_, label, enabled) = approve_item(&rt.state, 142);
            assert_eq!((label.as_str(), enabled), ("Approving…", false), "{scene}");
            assert_eq!(rt.state.approval_refusal("need-142"), None, "{scene}");
            pick(&mut rt, "need.approve:need-142");
            assert!(approvals(&mut sent).is_empty(), "{scene}");

            rt.update(|s, tx| s.apply_backend_event(answered(&approval, error), tx));
            rt.settle_all();
            rt.frame(1.0 / 60.0);
            assert_eq!(rt.state.approval_refusal("need-142"), error, "{scene}");
        }

        assert_eq!(close(&mut rt), CloseResponse::Defer);
        let old = || [9, 142].map(|number| NeedView::from_raw(approval(number, true)));
        let mut overview = rt.state.overview.clone().expect("overview");
        overview.set_attention(old().into(), old().into());
        for event in [
            BackendEvent::AttentionLoadFailed("Unavailable".to_owned()),
            BackendEvent::AttentionLoaded {
                needs_you: old().into(),
                dismissed_needs: old().into(),
            },
            BackendEvent::OverviewLoaded(overview),
        ] {
            let case = format!("{scene}: {event:?}");
            rt.update(|s, tx| s.apply_backend_event(event, tx));
            pick(&mut rt, "need.approve:need-142");
            assert!(approvals(&mut sent).is_empty(), "{case}");
            let count = rt.state.menu_bar.icon.as_ref().expect("icon").look().count;
            assert_eq!(count, 1, "{case}");
            assert!(approve_item(&rt.state, 9).2, "{case}");
            let dismissed = rt.state.overview.iter().flat_map(|o| o.dismissed_needs());
            assert!(
                !dismissed
                    .into_iter()
                    .any(|need| need.run_id() == Some("run-142"))
            );
        }
    }
}

/// Catches a run that failed after its approval and never shows, and an approval that hides the
/// entry of another instance.
#[test]
fn only_the_approval_entry_of_an_approved_run_stays_hidden() {
    let (mut state, _sent) = state_with([approval(142, true)]);
    let mut tx = rune::Tx::at(1.0);
    assert!(state.approve_need("need-142"));
    state.apply_backend_event(finished(None), &mut tx);
    let read = || BackendEvent::AttentionLoaded {
        needs_you: [approval(142, true), failure(142)]
            .map(NeedView::from_raw)
            .into(),
        dismissed_needs: Vec::new(),
    };
    state.apply_backend_event(read(), &mut tx);
    assert!(!state.approve_need("need-142"));
    assert!(state.active_need("failed-142").is_some());

    let overview = state.overview.clone().expect("overview");
    state.reset_instance_state();
    state.overview = Some(overview);
    state.apply_backend_event(read(), &mut tx);
    assert_eq!(state.needs_you_total(), 2);
}

/// Catches a place that offers a run for approval while the approval from the menu is pending, and
/// one that stays locked after a refusal.
#[test]
fn a_place_that_shows_the_run_waits_for_the_approval_from_the_menu() {
    for (scene, controls) in PLACES {
        let (mut rt, mut sent) = mount(scene);
        approvals(&mut sent);
        pick(&mut rt, "need.approve:need-142");
        let approval = sent_approval(&mut sent, "run-142");
        press(&mut rt, controls);
        assert!(approvals(&mut sent).is_empty(), "{scene}");
        // The menu of the card leaves it out.
        let button = controls[controls.len() - 1];
        let states = |button| accessibility_node(&rt, button)["states"].to_string();
        assert!(
            rt.find(button).is_none() || states(button).contains("disabled"),
            "{scene}"
        );

        let refused = answered(&approval, Some("The branch is gone"));
        rt.update(|s, tx| {
            s.row_menu = None;
            s.apply_backend_event(refused, tx);
        });
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        press(&mut rt, controls);
        assert_eq!(approvals(&mut sent), ["run-142"], "{scene}");
    }
}

/// Makes run 142 wait for its approval in every read. Such a run has no attempt on the desk.
fn run_142_waits(state: &mut AppState) {
    state.desk.running.retain(|entry| entry.run.id != "run-142");
    let mut found = 0;
    let projects = state.projects.values_mut();
    let projects = projects.chain(state.projects_full.values_mut());
    for lane in projects.flat_map(|project| &mut project.board.lanes) {
        let (BoardLaneView::WritableBoardLane { items, .. }
        | BoardLaneView::ReadOnlyBoardLane { items, .. }) = lane;
        let runs = items.iter_mut().filter_map(|item| item.run.as_mut());
        for run in runs.filter(|run| run.id == "run-142") {
            let mut waiting = sample_run_summary("run-142", "core/implement", "Waiting");
            waiting.item_key.clone_from(&run.item_key);
            waiting.can.cancel = Can::allowed();
            *run = waiting;
            found += 1;
        }
    }
    assert_eq!(found, 2, "the run in both reads of the project");
}

/// Catches an approval from the menu of a run that a row of the window asks whether to cancel, one
/// of another run that waits for the answer too, and a lock that outlives the question.
#[test]
fn the_menu_waits_while_a_task_row_asks_whether_to_cancel_the_run() {
    let (mut rt, mut sent) = mount_scene("tasks", (1360.0, 860.0), |state| {
        set_needs(state, [approval(9, true), approval(142, true)]);
        run_142_waits(state);
        state.assume_menu_bar(Some(true));
    });
    let (x, y) = rt.find("tasks-memo-core-acme/core#142").expect("row");
    rt.pointer_move(x, y);
    rt.secondary_down(x, y);
    rt.secondary_up(x, y);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    press(&mut rt, &["cancel-run"]);
    assert!(rt.find("cancel-run-keep-btn").is_some());
    approvals(&mut sent);

    pick(&mut rt, "need.approve:need-142");
    assert!(approvals(&mut sent).is_empty());
    assert!(rt.find("cancel-run-keep-btn").is_some());
    pick(&mut rt, "need.approve:need-9");
    assert_eq!(approvals(&mut sent), ["run-9"]);

    press(&mut rt, &["cancel-run-keep-btn"]);
    pick(&mut rt, "need.approve:need-142");
    assert_eq!(approvals(&mut sent), ["run-142"]);
}

/// Drains the commands, and names the action and the run of each one that acts on a run.
fn run_commands(sent: &mut Sent) -> Vec<(&'static str, String)> {
    let sent = std::iter::from_fn(|| sent.try_recv().ok());
    let runs = sent.filter_map(|command| match command {
        AppCommand::RunAction {
            run_id,
            action: RunActionKind::RunAgain { .. },
        }
        | AppCommand::RunAgainUnchanged { run_id, .. } => Some(("run again", run_id)),
        command if approved_run(&command).is_some() => {
            approved_run(&command).map(|run| ("approve", run))
        }
        AppCommand::RunAction { run_id, .. } => Some(("other", run_id)),
        AppCommand::CallOperation {
            operation,
            parameters,
            ..
        } if operation == "usine.run_again" => {
            let run = parameters["runId"].as_str().expect("run");
            Some(("run again", run.to_owned()))
        }
        _ => None,
    });
    runs.collect()
}

/// The answer to **Run again** of issue `number`. `item` tells whether a card sent it.
fn ran_again(number: u64, item: bool, result: Result<RunAgainResult, String>) -> BackendEvent {
    BackendEvent::RunAgainFinished {
        item_key: item.then(|| format!("acme/core#{number}")),
        run_id: format!("run-{number}"),
        project: Some("core".to_owned()),
        result,
        open_on_claim: true,
    }
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|s, tx| s.apply_backend_event(event, tx));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn enabled(rt: &Runtime<AppState>, control: &str) -> bool {
    let states = accessibility_node(rt, control)["states"].to_string();
    !states.contains("disabled")
}

/// Catches a second **Run again** of a run from its drawer while the one from its card is on its
/// way, the same in the opposite order, and a control that stays locked after a refusal.
#[test]
fn a_card_and_the_drawer_beside_it_run_a_run_again_once() {
    const CARD: [&str; 2] = ["card-menu-btn-acme/core#139", "run-again"];
    const DRAWER: &str = "run-drawer-action-run-again";
    for first in [&CARD[..], &[DRAWER]] {
        let (mut rt, mut sent) = mount_scene("run-drawer", (2240.0, 1400.0), |state| {
            state.run_drawer = Some(RunDrawerState::new(
                "run-139".to_owned(),
                Some("core".to_owned()),
            ));
            let detail = state
                .active_run
                .as_mut()
                .and_then(|run| run.detail.as_mut());
            let run = &mut detail.expect("detail").run;
            run.id = "run-139".to_owned();
            run.can.cancel = Can::denied();
            run.can.run_again = Can::allowed();
        });
        run_commands(&mut sent);
        let once = [("run again", "run-139".to_owned())];
        press(&mut rt, first);
        assert_eq!(run_commands(&mut sent), once, "{first:?}");
        assert!(!enabled(&rt, DRAWER), "{first:?}");
        press(&mut rt, &CARD[..1]);
        assert!(
            rt.find("task-menu-acme/core#139-menu").is_some(),
            "{first:?}"
        );
        assert!(rt.find(CARD[1]).is_none(), "{first:?}");
        // A press that was on its way when the controls changed.
        let item = || Some("acme/core#139".to_owned());
        rt.state
            .run_again_unchanged("run-139", Some("core"), item());
        assert!(run_commands(&mut sent).is_empty(), "{first:?}");

        rt.state.row_menu = None;
        let refused = Err("Unavailable".to_owned());
        apply(&mut rt, ran_again(139, first == CARD, refused));
        assert!(enabled(&rt, DRAWER), "{first:?}");
        press(&mut rt, &CARD);
        assert_eq!(run_commands(&mut sent), once, "{first:?}");
    }
}

/// Catches an approval from the menu while **Run again** of the same run is on its way from its
/// stalled row, the same in the opposite order, and a lock that outlives the answer or holds
/// another run.
#[test]
fn a_stalled_row_and_the_menu_send_one_action_on_a_run_at_a_time() {
    const ROW: &str = "row-stall-action-acme/core#142-core/implement";
    let mount = || {
        let (rt, mut sent) = mount_scene("overview", (1360.0, 2400.0), |state| {
            set_needs(state, [approval(9, true), approval(142, true)]);
            let mut run = state.desk.running[0].run.clone();
            run.id = "run-142".to_owned();
            run.can.run_again = Can::allowed();
            state.desk = DeskView {
                not_moving: vec![StalledItemView {
                    repository: run.repository.clone(),
                    loop_name: run.loop_name.clone(),
                    item: state.desk.running[0].item.clone().expect("item"),
                    reason: StallReasonView::ClosedUnchanged { run },
                    action: Some(Action::Operation {
                        operation: "usine.run_again".to_owned(),
                        label: "Run again".to_owned(),
                        parameters: serde_json::Map::from_iter([(
                            "runId".to_owned(),
                            json!("run-142"),
                        )]),
                        repository: None,
                        confirm: false,
                        can: Can::allowed(),
                    }),
                }],
                ..DeskView::default()
            };
            state.assume_menu_bar(Some(true));
        });
        run_commands(&mut sent);
        (rt, sent)
    };

    let (mut rt, mut sent) = mount();
    rt.click(ROW);
    let mut commands = std::iter::from_fn(|| sent.try_recv().ok());
    let request_id = commands.find_map(|command| match command {
        AppCommand::CallOperation { request_id, .. } => Some(request_id),
        _ => None,
    });
    let request_id = request_id.expect("Run again");
    assert!(!approve_item(&rt.state, 142).2);
    pick(&mut rt, "need.approve:need-142");
    assert!(run_commands(&mut sent).is_empty());
    assert!(approve_item(&rt.state, 9).2);
    let refused = BackendEvent::OperationResult {
        request_id,
        operation: "usine.run_again".to_owned(),
        label: "Run again".to_owned(),
        result: Err("Unavailable".to_owned()),
    };
    apply(&mut rt, refused);
    assert!(approve_item(&rt.state, 142).2);
    pick(&mut rt, "need.approve:need-142");
    assert_eq!(run_commands(&mut sent), [("approve", "run-142".to_owned())]);

    let (mut rt, mut sent) = mount();
    pick(&mut rt, "need.approve:need-142");
    let approval = sent_approval(&mut sent, "run-142");
    assert!(!enabled(&rt, ROW));
    rt.state.run_again_unchanged("run-142", None, None);
    assert!(run_commands(&mut sent).is_empty());
    apply(&mut rt, answered(&approval, Some("The branch is gone")));
    assert!(enabled(&rt, ROW));
    rt.click(ROW);
    assert_eq!(
        run_commands(&mut sent),
        [("run again", "run-142".to_owned())]
    );
}
