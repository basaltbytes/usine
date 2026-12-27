//! Cards that explain a failure or a stall, and the action that each offers.

use super::*;
use crate::commands::ids;
use crate::state::RunState;
use crate::ui::scenes::detail::sample_run_detail;
use crate::ui::tests::run;
use crate::ui::tests_design::is_disabled;
use usine_rune_core::api::types::RunCan;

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

/// Takes the requests that act on a run.
fn sent_actions(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> Vec<AppCommand> {
    let mut sent = drain_commands(rx);
    sent.retain(|cmd| {
        matches!(
            cmd,
            AppCommand::CallOperation { .. }
                | AppCommand::RunAgainUnchanged { .. }
                | AppCommand::RunAction { .. }
        )
    });
    sent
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
                let open = format!("card-menu-acme/core#{number}-menu");
                assert!(rt.find(&open).is_some());
                assert!(rt.find(menu_key).is_none(), "{label}: still in the menu");
            }
            let sent = sent_actions(&mut rx);
            assert_eq!(sent.len(), 1, "{label}, menu first: {menu_first}: {sent:?}");
            let from_menu = !matches!(sent[0], AppCommand::CallOperation { .. });
            assert_eq!(from_menu, menu_first, "{label}");
            assert_eq!(rt.state.route, route, "{label}: the press opened the item");
        }
    }
}

/// Catches a run drawer that sends its action, or its edited task, while the action of the stalled
/// card beside it is on its way, and the reverse.
#[test]
fn a_stalled_card_and_the_drawer_of_its_run_send_an_action_once() {
    let card = "card-stall-action-acme/core#139-core/implement";
    for (edited, in_drawer) in [
        (false, "run-drawer-action-run-again"),
        (true, "run-drawer-edit-submit"),
    ] {
        for drawer_first in [true, false] {
            let (mut rt, mut rx) = build_board_runtime();
            // Wide enough for the card beside the drawer.
            rt.set_viewport((2240.0, 1400.0), 1.0);
            rt.state.agents = vec!["coding-agent".to_owned()];
            stall_card(&mut rt, 139, "Run again", "usine.run_again", |run| {
                StallReasonView::ClosedUnchanged { run }
            });
            let mut detail = sample_run_detail();
            detail.run.id = "run-139".to_owned();
            detail.run.state = "Succeeded".into();
            detail.run.pull_request_url = None;
            detail.run.can = RunCan {
                run_again: Can::allowed(),
                ..RunCan::default()
            };
            run(&mut rt.state, ids::RUN_OPEN.on("run-139"));
            rt.state.active_run = Some(RunState::from_detail(detail));
            rt.invalidate();
            if edited {
                click_key(&mut rt, "run-drawer-actions-more");
                click_key(&mut rt, "run-drawer-more-edit-run-again");
            }
            drain_commands(&mut rx);

            let (first, second) = if drawer_first {
                (in_drawer, card)
            } else {
                (card, in_drawer)
            };
            click_key(&mut rt, first);
            assert!(is_disabled(&rt, second), "{second} after {first}");
            click_key(&mut rt, second);
            let sent = sent_actions(&mut rx);
            assert_eq!(sent.len(), 1, "{first}, then {second}: {sent:?}");
            let from_drawer = matches!(sent[0], AppCommand::RunAction { .. });
            assert_eq!(from_drawer, drawer_first, "{second}");
        }
    }
}

/// Catches a card that offers its action while the first press waits for its result, or that stops
/// offering it once the server has refused.
#[test]
fn a_refused_action_can_be_sent_again_from_its_card() {
    let refusal = || "Another run is open.".to_owned();
    let retried = BackendEvent::RunActionFinished {
        run_id: "run-135".to_owned(),
        label: "Retry run".to_owned(),
        error: Some(refusal()),
    };
    let ran_again = BackendEvent::RunAgainFinished {
        item_key: Some("acme/core#139".to_owned()),
        run_id: "run-139".to_owned(),
        project: Some("core".to_owned()),
        result: Err(refusal()),
        open_on_claim: true,
    };
    for (menu, action, refused) in [
        (None, "card-retry-btn-run-135", &retried),
        (Some("acme/core#135"), "card-menu-retry", &retried),
        (Some("acme/core#139"), "card-menu-run-again", &ran_again),
    ] {
        let (mut rt, mut rx) = build_board_runtime();
        let show = |rt: &mut Runtime<AppState>| {
            if let Some(item) = menu {
                click_key(rt, &format!("card-menu-btn-{item}"));
            }
        };
        for _ in 0..2 {
            show(&mut rt);
            drain_commands(&mut rx);
            click_key(&mut rt, action);
            assert_eq!(sent_actions(&mut rx).len(), 1, "{action}");

            show(&mut rt);
            assert!(rt.find(action).is_none(), "{action} while it is pending");
            rt.state.board_ui.open_menu_item = None;
            apply_event(&mut rt, refused.clone());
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
