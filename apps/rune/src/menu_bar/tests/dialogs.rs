//! Picks in the menu while the window behind the icon still has a dialog open.

use usine_rune_core::server::HandoverSkip;

use super::*;
use crate::state::OperationCall;

/// Closes the window over the details of entry 9, on a server that stops with the app.
fn hidden_with_details() -> Runtime<AppState> {
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, [approval(9, true), approval(12, true)]);
        state.server.pid = Some(4190);
        state.assume_menu_bar(Some(true));
    });
    rt.click("need-details-need-9");
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(shows_details(&rt));
    assert_eq!(close(&mut rt), CloseResponse::Defer);
    rt
}

fn shows_details(rt: &Runtime<AppState>) -> bool {
    let mut elements = rt.elements().into_iter();
    elements.any(|element| element.path.contains("need-details-dialog"))
}

fn operation() -> OperationCall {
    OperationCall {
        label: "Publish".to_owned(),
        operation: "plugin.publish".to_owned(),
        parameters: Default::default(),
        repository: None,
    }
}

fn pick_label(rt: &mut Runtime<AppState>, label: &str) {
    let mut items = published(&rt.state).into_iter();
    let item = items.find(|(_, drawn, _)| drawn.starts_with(label));
    pick(rt, &item.expect(label).0);
}

/// Catches a question whether to quit that another dialog covers, or that leaves the keyboard on
/// the covered one.
#[test]
fn the_question_whether_to_quit_is_above_every_dialog() {
    let mut rt = hidden_with_details();
    pick_label(&mut rt, "Quit usine");
    assert!(!shows_details(&rt));
    let focused = rt.elements().into_iter().find(|e| e.focused);
    assert_eq!(focused.and_then(|e| e.label).as_deref(), Some("Cancel"));

    // A script can still open a dialog while the question is open.
    rt.update(|s, _| s.pending_operation_confirm = Some(operation()));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("operation-confirm-submit-btn").is_some());
    rt.click("quit-confirm-btn");
    assert_eq!(rt.shell_request, Some(Shell::Quit));
}

/// Catches a dialog about one entry that stays over the page or the dialog that the operator picked.
#[test]
fn a_pick_closes_the_details_and_the_question_about_an_operation() {
    type Opened = fn(&AppState) -> bool;
    let picks: [(&str, Opened); 2] = [
        ("Settings…", |state| state.app_settings_open),
        ("#12 ", |state| state.route == run_page("run-12")),
    ];
    for (label, opened) in picks {
        let mut rt = hidden_with_details();
        rt.update(|s, _| s.pending_operation_confirm = Some(operation()));
        pick_label(&mut rt, label);
        assert!(opened(&rt.state), "{label}");
        assert!(!shows_details(&rt), "{label}");
        assert!(rt.find("operation-confirm-submit-btn").is_none(), "{label}");
    }
}

fn offers(rt: &Runtime<AppState>, label: &str) -> bool {
    let mut elements = rt.elements().into_iter();
    elements.any(|element| element.label.as_deref() == Some(label))
}

fn stopping(state: &AppState) -> BackendEvent {
    let mut snapshot = state.server.clone();
    snapshot.phase = ServerPhase::Stopping;
    BackendEvent::ServerStatusChanged(snapshot)
}

/// Catches a quit that waits for minutes behind a hidden window, or one that offers no way to end
/// the wait.
#[test]
fn a_quit_that_waits_for_the_server_shows_the_window_and_a_skip() {
    let mut window = None;
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        state.server.pid = Some(4190);
        state.assume_menu_bar(Some(true));
        state.set_handover_skip(HandoverSkip::default());
        window = Some(Requests::attach(state));
    });
    let window = window.expect("window");
    assert_eq!(close(&mut rt), CloseResponse::Defer);
    rt.update(|s, _| s.on_quitting());
    assert_eq!(window.take(), ["hide"]);

    rt.update(|s, tx| {
        let event = stopping(s);
        s.apply_backend_event(event, tx);
    });
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert_eq!(window.take(), ["open"]);
    assert!(offers(&rt, "Quit now"));

    // Escape doesn't hide a wait that goes on.
    rt.key(rune::Key::Escape.into());
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    rt.click("server-stop-skip-btn");
    assert!(rt.state.skips_handover());

    // Another quit joins the one that waits.
    pick_label(&mut rt, "Quit usine");
    assert!(!rt.state.asks_to_quit());
}

/// A switch to another folder stops the server too, and the app stays open.
#[test]
fn a_switch_that_waits_for_the_server_ends_with_its_next_phase() {
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        state.server.pid = Some(4190);
    });
    rt.update(|s, tx| {
        let event = stopping(s);
        s.apply_backend_event(event, tx);
    });
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(offers(&rt, "Stop now"));
    rt.click("server-stop-skip-btn");

    rt.update(|s, tx| {
        let mut next = s.server.clone();
        next.phase = ServerPhase::Bootstrapping;
        s.apply_backend_event(BackendEvent::ServerStatusChanged(next), tx);
    });
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("server-stop-skip-btn").is_none());
    assert!(!rt.state.skips_handover());
}
