//! Held keys, repeated presses, and presses beside an open run drawer.

use usine_rune_core::api::types::Can;
use usine_rune_core::commands::RunActionKind;

use super::*;

const PERSONA: &str = "agent-persona-textarea-coding-agent";

/// Holds a key: one press, then the repeats that the system sends.
fn hold(rt: &mut Runtime<AppState>, ev: &KeyEvent) {
    press(rt, ev.clone());
    for _ in 0..3 {
        rt.repeat_key(ev.clone());
        frame(rt);
    }
}

fn command_enter() -> KeyEvent {
    KeyEvent {
        key: Key::Enter,
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    }
}

fn approved(sent: &mut Sent) -> Vec<String> {
    let runs = sent_commands(sent).into_iter().filter_map(|cmd| match cmd {
        AppCommand::RunAction {
            run_id,
            action: RunActionKind::Approve,
        } => Some(run_id),
        _ => None,
    });
    runs.collect()
}

/// Overview with a key on `need.approve` and three runs that wait for approval.
fn open_approvals() -> (Runtime<AppState>, Sent) {
    let (mut rt, sent) = open("overview", json!({ "mod+e": "need.approve" }));
    let Some(FactoryOverview::Ready { needs_you, .. }) = &mut rt.state.overview else {
        panic!("overview")
    };
    let need = |i: u8| {
        json!({
            "_tag": "ApprovalNeed", "id": format!("review-{i}"), "runId": format!("run-14{i}"),
            "can": { "approve": Can::allowed(), "cancel": Can::allowed() },
            "notice": { "title": format!("Review {i}"), "actions": [
                { "_tag": "Operation", "label": "Approve", "operation": "usine.approve" }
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
    assert_eq!(approved(&mut sent), ["run-141"]);

    let finished = BackendEvent::RunActionFinished {
        run_id: "run-141".to_owned(),
        label: "Approved".to_owned(),
        error: None,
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
            rt.update(|state, _| state.open_run_drawer("run-9".to_owned()));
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
        calls.filter(|call| call.starts_with(area)).count()
    };
    assert!(offers(&rt, "run.") > 0);
    rt.update(|state, _| state.open_run_drawer("run-9".to_owned()));
    frame(&mut rt);
    assert_eq!(offers(&rt, "run."), 0, "the drawer still loads its run");
    assert!(offers(&rt, "task.move") > 0);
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
