//! Held keys, repeated presses, and presses beside an open run drawer.

use crate::commands::ids;
use crate::ui::tests::run;
use usine_rune_core::api::types::{Can, Message};

use super::*;

pub(super) const PERSONA: &str = "agent-persona-textarea-coding-agent";

/// Holds a key: one press, then the repeats that the system sends.
pub(super) fn hold(rt: &mut Runtime<AppState>, ev: &KeyEvent) {
    press(rt, ev.clone());
    for _ in 0..3 {
        rt.repeat_key(ev.clone());
        frame(rt);
    }
}

pub(super) fn command_enter() -> KeyEvent {
    KeyEvent {
        key: Key::Enter,
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    }
}

/// The approvals sent since the last call: the run of each, and the ID that its result names.
fn approvals(sent: &mut Sent) -> Vec<(String, u64)> {
    let sent = sent_commands(sent).into_iter();
    let approvals = sent.filter_map(|cmd| match cmd {
        AppCommand::CallOperation {
            operation,
            parameters,
            request_id,
            ..
        } if operation == "usine.approve" => {
            Some((parameters["runId"].as_str()?.to_owned(), request_id))
        }
        _ => None,
    });
    approvals.collect()
}

pub(super) fn approved(sent: &mut Sent) -> Vec<String> {
    approvals(sent).into_iter().map(|(run, _)| run).collect()
}

/// A button of a notice that calls `operation` with `parameters`.
fn action(label: &str, operation: &str, parameters: Value) -> Value {
    json!({ "_tag": "Operation", "label": label, "operation": operation, "parameters": parameters })
}

/// Overview with a key on `need.approve` and three runs that wait for approval.
pub(super) fn open_approvals() -> (Runtime<AppState>, Sent) {
    let (mut rt, sent) = open("overview", json!({ "mod+e": "need.approve" }));
    let Some(FactoryOverview::Ready { needs_you, .. }) = &mut rt.state.overview else {
        panic!("overview")
    };
    let need = |i: u8| {
        let approve = json!({ "runId": format!("run-14{i}") });
        json!({
            "_tag": "ApprovalNeed", "id": format!("review-{i}"), "runId": format!("run-14{i}"),
            "can": { "approve": Can::allowed(), "cancel": Can::allowed() },
            "notice": { "title": format!("Review {i}"), "actions": [
                action("Approve", "usine.approve", approve)
            ] }
        })
    };
    *needs_you = (1..=3).map(|i| NeedView::from_raw(need(i))).collect();
    rt.invalidate();
    frame(&mut rt);
    (rt, sent)
}

/// Catches a held key that approves one run after the other, and a second press that approves the
/// next run while the first approval is still on its way.
#[test]
fn a_key_without_a_target_approves_one_run_until_the_server_answers() {
    let (mut rt, mut sent) = open_approvals();
    hold(&mut rt, &shortcut('e'));
    press(&mut rt, shortcut('e'));
    let sent_once = approvals(&mut sent);
    let [(run, request_id)] = &sent_once[..] else {
        panic!("expected one approval: {sent_once:?}")
    };
    assert_eq!(run, "run-141");

    let finished = BackendEvent::OperationResult {
        request_id: *request_id,
        operation: "usine.approve".to_owned(),
        label: "Approve".to_owned(),
        result: Ok(Message::default()),
    };
    rt.update(|state, tx| state.apply_backend_event(finished, tx));
    frame(&mut rt);
    press(&mut rt, shortcut('e'));
    assert_eq!(approved(&mut sent), ["run-142"]);
}

/// Catches a key that approves another run while the first one asks whether to cancel it.
#[test]
fn a_key_without_a_target_waits_while_an_entry_asks_to_confirm() {
    let (mut rt, mut sent) = open_approvals();
    rt.update(|state, tx| {
        assert!(state.run_command("need.cancel", tx));
    });
    frame(&mut rt);
    press(&mut rt, shortcut('e'));
    rt.update(|state, tx| {
        assert!(!state.run_command("need.cancel", tx));
    });
    assert_eq!(approved(&mut sent), Vec::<String>::new());
    let first = Some("review-1".to_owned());
    assert_eq!(rt.state.overview_confirm_cancel, first);
}

/// Catches a key that approves the very run whose cancellation the notification tray asks about.
#[test]
fn a_key_without_a_target_waits_while_the_tray_asks_to_confirm() {
    for command in ["need.approve", "need.dismiss"] {
        let (mut rt, mut sent) = open_failures(json!({ "mod+e": command }));
        rt.click("toolbar-notifications");
        frame(&mut rt);
        rt.click("tray-need-cancel-run-review");
        frame(&mut rt);
        assert!(rt.find("tray-need-confirm-cancel-review").is_some());
        sent_commands(&mut sent);
        press(&mut rt, shortcut('e'));
        assert!(sent_commands(&mut sent).is_empty(), "{command}");

        rt.click("tray-need-keep-running-review");
        frame(&mut rt);
        press(&mut rt, shortcut('e'));
        assert_eq!(sent_commands(&mut sent).len(), 1, "{command}");
    }
}

/// Fills the Overview with three failed runs, and an entry that waits for approval before them.
fn open_failures(keymap: Value) -> (Runtime<AppState>, Sent) {
    let (mut rt, sent) = open("overview", keymap);
    let Some(FactoryOverview::Ready { needs_you, .. }) = &mut rt.state.overview else {
        panic!("overview")
    };
    let failure = |i: u8| {
        let run = format!("run-{i}");
        let ci = json!({ "runId": run, "attemptId": format!("attempt-{i}") });
        json!({
            "_tag": "RunFailureNeed", "id": format!("n-{i}"), "runId": format!("run-{i}"),
            "attention": { "id": format!("n-{i}"), "revision": "1" },
            "unfinishedCiAttemptId": format!("attempt-{i}"),
            "can": { "retry": Can::allowed(), "dismissNeed": Can::allowed() },
            "notice": { "title": run, "actions": [
                action("Apply CI labels", "usine.apply_ci_labels", ci),
                action("Retry", "usine.retry", json!({ "runId": run })),
            ] },
        })
    };
    let approval = json!({
        "_tag": "ApprovalNeed", "id": "review", "runId": "run-9",
        "attention": { "id": "review", "revision": "1" },
        "can": {
            "approve": Can::allowed(), "cancel": Can::allowed(), "dismissNeed": Can::allowed(),
        },
        "notice": { "title": "Review", "actions": [
            action("Approve", "usine.approve", json!({ "runId": "run-9" })),
        ] },
    });
    *needs_you = std::iter::once(approval)
        .chain((1..=3).map(failure))
        .map(NeedView::from_raw)
        .collect();
    rt.invalidate();
    frame(&mut rt);
    (rt, sent)
}

/// Catches a key that works its way down the list, one entry per press, while the server has not
/// answered the first press yet.
#[test]
fn repeated_presses_without_a_target_act_on_one_entry() {
    for command in ["need.retry", "need.apply-ci-labels", "need.dismiss"] {
        let (mut rt, mut sent) = open_failures(json!({ "mod+e": command }));
        for _ in 0..3 {
            press(&mut rt, shortcut('e'));
        }
        let acted = sent_commands(&mut sent).into_iter().filter(|cmd| {
            matches!(
                cmd,
                AppCommand::CallOperation { .. } | AppCommand::DismissNeed { .. }
            )
        });
        assert_eq!(acted.count(), 1, "{command}");
    }
}

/// Catches a documented shortcut that no longer reaches its button, and a Pick shortcut that picks
/// another outcome.
#[test]
fn the_pick_and_discard_shortcuts_run_the_buttons_they_name() {
    let keymap = json!({
        "mod+e": "need.pick-outcome:ship/failure",
        "mod+j": "need.discard-leftovers:removed",
    });
    let (mut rt, mut sent) = open("overview", keymap);
    let pick = |outcome: &str| {
        let parameters = json!({ "runId": "run-1", "attemptId": "a", "outcome": outcome });
        action(&format!("Pick {outcome}"), "usine.pick_outcome", parameters)
    };
    let mut discard = action(
        "Discard leftovers",
        "usine.discard_leftovers",
        json!({ "worker": "retired-1" }),
    );
    discard["confirm"] = json!(true);
    let needs = [
        json!({
            "_tag": "RunFailureNeed", "id": "failure", "runId": "run-1",
            "notice": { "title": "Failed", "actions": [pick("merge"), pick("ship")] },
        }),
        json!({
            "_tag": "UnconfiguredWorkerNeed", "id": "removed", "worker": "retired-1",
            "notice": { "title": "Removed", "actions": [discard] },
        }),
    ];
    let overview = rt.state.overview.as_mut().expect("overview");
    overview.set_attention(needs.map(NeedView::from_raw).to_vec(), vec![]);
    rt.invalidate();
    frame(&mut rt);
    let mut called = move |rt: &mut Runtime<AppState>| {
        frame(rt);
        let sent = sent_commands(&mut sent).into_iter();
        sent.filter_map(|cmd| match cmd {
            AppCommand::CallOperation {
                operation,
                parameters,
                ..
            } => Some((operation, Value::Object(parameters))),
            _ => None,
        })
        .collect::<Vec<_>>()
    };

    press(&mut rt, shortcut('e'));
    let ship = json!({ "runId": "run-1", "attemptId": "a", "outcome": "ship" });
    assert_eq!(called(&mut rt), [("usine.pick_outcome".to_owned(), ship)]);

    press(&mut rt, shortcut('j'));
    assert_eq!(called(&mut rt), []);
    rt.click("operation-confirm-submit-btn");
    let worker = json!({ "worker": "retired-1" });
    let discarded = [("usine.discard_leftovers".to_owned(), worker)];
    assert_eq!(called(&mut rt), discarded);
}

/// Catches a dismissal of the next entry while the first one asks whether to cancel its run.
#[test]
fn a_dismiss_key_waits_while_an_entry_asks_to_confirm() {
    let (mut rt, mut sent) = open_failures(json!({ "mod+e": "need.dismiss" }));
    rt.click("need-cancel-run-review");
    assert!(rt.find("need-confirm-cancel-review").is_some());
    press(&mut rt, shortcut('e'));
    assert!(sent_commands(&mut sent).is_empty());

    rt.click("need-keep-running-review");
    press(&mut rt, shortcut('e'));
    let sent = sent_commands(&mut sent);
    assert!(matches!(&sent[..], [AppCommand::DismissNeed { id, .. }] if id == "review"));
}

/// Catches a dismissal that only a pointer can take back, and a key that takes back the next one
/// too while the first is on its way.
#[test]
fn a_key_takes_back_one_dismissal_like_its_button() {
    let undone = |by_key: bool| {
        let (mut rt, mut sent) = open("overview", json!({ "mod+e": "need.undo-dismiss" }));
        let Some(FactoryOverview::Ready {
            needs_you,
            dismissed_needs,
            ..
        }) = &mut rt.state.overview
        else {
            panic!("overview")
        };
        needs_you.clear();
        let need = |id: &str, can: bool| {
            NeedView::from_raw(json!({
                "_tag": "RunFailureNeed", "id": id, "runId": id,
                "notice": { "title": id },
                "attention": { "id": id, "revision": "7" },
                "can": { "undoDismissNeed": { "allowed": can } },
            }))
        };
        *dismissed_needs = vec![need("kept", false), need("first", true), need("next", true)];
        rt.state.dismissed_expanded = true;
        rt.invalidate();
        frame(&mut rt);
        let entries = rt.state.commands.entries(&rt.state);
        assert!(entries.iter().any(|entry| entry.title == "Undo · first"));
        if by_key {
            press(&mut rt, shortcut('e'));
            press(&mut rt, shortcut('e'));
        } else {
            rt.click("need-undo-first");
        }
        let sent = sent_commands(&mut sent).into_iter();
        sent.filter_map(|cmd| match cmd {
            AppCommand::UndoDismissNeed { id, revision } => Some((id, revision)),
            _ => None,
        })
        .collect::<Vec<_>>()
    };
    assert_eq!(undone(true), [("first".to_owned(), "7".to_owned())]);
    assert_eq!(undone(false), undone(true));
}

/// Catches a held ⌘K that opens and closes the palette over and over.
#[test]
fn a_held_key_runs_its_command_once() {
    let (mut rt, _sent) = open("overview", Value::Null);
    hold(&mut rt, &shortcut('k'));
    assert!(rt.state.palette_open);
}

/// Catches a zoom key that stops after one step while it is held.
#[test]
fn a_held_zoom_key_goes_on() {
    let zoomed = |hold_key: bool| {
        let (mut rt, _sent) = open("loops", Value::Null);
        let zoom = rt.state.loops_ui.zoom;
        if hold_key {
            hold(&mut rt, &letter("+"));
        } else {
            press(&mut rt, letter("+"));
        }
        rt.state.loops_ui.zoom - zoom
    };
    assert!(zoomed(true) > zoomed(false));
}

/// Catches a second press of a task page's run action that sends it to the server again.
#[test]
fn a_second_press_on_the_task_page_sends_nothing_until_the_first_is_answered() {
    let keymap = json!({
        "mod+e": "run.run-again",
        "mod+j": "run.retry",
        "mod+u": "run.approve",
        "mod+y": "run.resolve",
    });
    for key in ['e', 'j', 'u', 'y'] {
        let (mut rt, mut sent) = open("task", keymap.clone());
        let task = rt.state.active_task.as_mut().and_then(|t| t.task.as_mut());
        let run = &mut task.expect("task").runs[0];
        run.can.run_again = Can::allowed();
        run.can.retry = Can::allowed();
        run.can.approve = Can::allowed();
        run.can.resolve_failure = Can::allowed();
        rt.invalidate();
        frame(&mut rt);
        sent_commands(&mut sent);
        let ran = |sent: &mut Sent| {
            let sent = sent_commands(sent).into_iter();
            sent.filter(|cmd| {
                matches!(
                    cmd,
                    AppCommand::RunAction { .. } | AppCommand::RunAgainUnchanged { .. }
                )
            })
            .count()
        };
        // Both before the page renders again, then once more after it did.
        rt.key(shortcut(key));
        rt.key(shortcut(key));
        frame(&mut rt);
        press(&mut rt, shortcut(key));
        assert_eq!(ran(&mut sent), 1, "{key}");
    }
}

/// Catches ⌘Enter that no longer saves the editor while a run is open beside it.
#[test]
fn command_enter_saves_the_editor_beside_a_run_drawer() {
    for drawer in [false, true] {
        let (mut rt, mut sent) = open("agent-detail-unsaved", Value::Null);
        if drawer {
            rt.update(|state, _| run(state, ids::RUN_OPEN.on("run-9")));
            frame(&mut rt);
        }
        rt.click(PERSONA);
        frame(&mut rt);
        let field = rt.elements().into_iter().find(|e| e.focused);
        assert!(field.is_some_and(|e| e.path.contains(PERSONA)));
        sent_commands(&mut sent);
        press(&mut rt, command_enter());
        let saves = sent_commands(&mut sent)
            .into_iter()
            .filter(|cmd| matches!(cmd, AppCommand::SaveConfigurationEntity { .. }));
        assert_eq!(saves.count(), 1, "drawer: {drawer}");
    }
}

/// Catches a key that acts on the newest run of the task while the drawer shows another one.
#[test]
fn a_run_command_acts_on_the_run_in_the_drawer_only() {
    let (mut rt, _sent) = open("task", Value::Null);
    let offers = |rt: &Runtime<AppState>, area: &str| {
        let entries = rt.state.commands.entries(&rt.state).into_iter();
        let calls = entries.filter_map(|entry| Some(entry.call?.to_string()));
        let of_area = calls.filter(|call| call.starts_with(area));
        of_area.collect::<Vec<_>>()
    };
    assert!(!offers(&rt, "run.").is_empty());
    rt.update(|state, _| run(state, ids::RUN_OPEN.on("run-9")));
    frame(&mut rt);
    let of_drawer = offers(&rt, "run.");
    assert_eq!(
        of_drawer,
        ["run.open-page"],
        "the drawer still loads its run"
    );
    assert!(!offers(&rt, "task.move").is_empty());
}

/// Catches a palette row without the key that runs it, because the key names no item, and a row
/// that shows a key which acts on another item.
#[test]
fn a_key_without_a_target_shows_on_the_row_it_acts_on() {
    let (mut rt, _sent) = open_approvals();
    let label = |chord: &str| Value::from(chord.parse::<rune::Chord>().expect("chord").label());
    press(&mut rt, shortcut('k'));
    let row = |i: u8| format!("palette-item-page-need.approve:review-{i}");
    assert_eq!(shortcut_of(&rt, &row(1)), label("mod+e"));
    assert_eq!(shortcut_of(&rt, &row(2)), Value::Null);
}
