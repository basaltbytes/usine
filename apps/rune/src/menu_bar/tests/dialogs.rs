//! Picks in the menu while the window behind the icon still has a dialog open.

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
