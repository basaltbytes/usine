//! What the server answers while the page that asked is in another tab.

use usine_rune_core::api::types::RunDetailView;
use usine_rune_core::commands::{ReadError, TaskKey};

use super::*;
use crate::ui::scenes::detail::sample_run_detail;

fn loaded(detail: RunDetailView) -> BackendEvent {
    BackendEvent::RunLoaded {
        detail,
        append_tail: false,
        prepend_earlier: false,
        earlier_attempt_id: None,
    }
}

fn task_failed(number: u64, error: ReadError) -> BackendEvent {
    let key = TaskKey {
        repository: "acme/core".to_owned(),
        number,
    };
    BackendEvent::TaskLoadFailed { key, error }
}

/// Catches a page that loads for ever, because its read failed behind another tab.
#[test]
fn a_read_that_fails_behind_another_tab_shows_in_its_own() {
    let (mut rt, mut rx) = open("overview", 860.0, |_| {});
    run(&mut rt, "tab.open:task.open:core/acme/core#999");
    press(&mut rt, shortcut('1'));
    apply(&mut rt, task_failed(999, ReadError::NotFound));
    assert!(!on_screen(&rt, "Task not found"));
    sent(&mut rx);

    press(&mut rt, shortcut('2'));
    assert!(on_screen(&rt, "Task not found"));
    // The page asks again and keeps the error until the answer.
    let asked = |cmd: &AppCommand| matches!(cmd, AppCommand::OpenTask { number: 999, .. });
    assert!(sent(&mut rx).iter().any(asked));
}

/// Catches the error of a board or of a run that only the page on screen could have.
#[test]
fn a_failed_board_and_a_failed_run_keep_their_errors_behind_another_tab() {
    let (mut rt, _rx) = open("overview", 860.0, |state| {
        // Only a board that never loaded shows the error in place of its lanes.
        state.refresh.board_updated.clear();
    });
    run(&mut rt, "tab.open:nav.board:core");
    press(&mut rt, shortcut('1'));
    run(&mut rt, "tab.open:run.open:core/run-999");
    press(&mut rt, shortcut('1'));
    apply(
        &mut rt,
        BackendEvent::ProjectLoadFailed {
            project: "core".to_owned(),
            full: false,
            error: ReadError::NotFound,
        },
    );
    apply(
        &mut rt,
        BackendEvent::RunLoadFailed {
            run_id: "run-999".to_owned(),
            error: "The run store is offline".to_owned(),
        },
    );
    assert!(rt.state.project_error.is_none());
    press(&mut rt, shortcut('3'));
    assert_eq!(rt.state.refresh.warning(), None);
    assert!(on_screen(&rt, "Project not found"));
    press(&mut rt, shortcut('1'));
    // A failure is only worth a warning once it lasts.
    rt.frame(61.0);
    assert_eq!(rt.state.refresh.warning(), None);

    press(&mut rt, shortcut('2'));
    assert!(matches!(rt.state.route, Route::RunDetail { .. }));
    settle(&mut rt);
    let warning = rt.state.refresh.warning();
    assert_eq!(warning, Some("The run store is offline"));

    press(&mut rt, shortcut('3'));
    assert_eq!(rt.state.refresh.warning(), Some("Project not found"));
}

/// Catches the conversation of the supervisor panel, or its draft, on the page of another tab.
#[test]
fn the_supervisor_panel_leaves_the_conversation_of_a_tab() {
    let (mut rt, _rx) = open("conversations", 860.0, |_| {});
    let mut other = rt.state.active_conversation.clone().expect("conv-1");
    other.conversation.id = "conv-2".to_owned();
    run(&mut rt, "conversation.open:conv-1");
    run(&mut rt, "tab.open:nav.overview");
    run(&mut rt, "supervisor.open:conv-2");
    let shown = |rt: &Runtime<AppState>| rt.state.conversation_ui.selected_conversation_id.clone();
    assert_eq!(shown(&rt).as_deref(), Some("conv-2"));
    apply(&mut rt, BackendEvent::ConversationLoaded(other.clone()));
    click(&mut rt, "panel-conv-composer-input");
    rt.paste("Two words");
    settle(&mut rt);

    press(&mut rt, shortcut('1'));
    assert_eq!(rt.state.page_conversation(), Some("conv-1"));
    assert!(!rt.state.conversation_panel.open);
    assert!(!on_screen(&rt, "Two words"));
    press(&mut rt, shortcut('2'));
    run(&mut rt, "supervisor.open:conv-2");
    apply(&mut rt, BackendEvent::ConversationLoaded(other));
    assert!(on_screen(&rt, "Two words"));
}

/// Catches a run in a tab whose read moves the drawer of another run.
#[test]
fn a_read_of_a_parked_run_leaves_the_drawer_of_another_run() {
    let (mut rt, _rx) = open("run-long-output", 480.0, |_| {});
    wheel_over(&mut rt, "run-detail-scroll", 40.0);
    run(&mut rt, "tab.open:nav.overview");
    let mut detail = sample_run_detail();
    let parked = loaded(rt.state.loaded_run("run-142").cloned().expect("the run"));

    run(&mut rt, "run.open-drawer:run-31");
    let drawer = |rt: &Runtime<AppState>| {
        let drawer = rt.state.run_drawer.as_ref().expect("a drawer");
        (drawer.run_id.clone(), drawer.at_bottom, drawer.unread_count)
    };
    let loading = drawer(&rt);
    assert_eq!(loading, ("run-31".to_owned(), true, 0));
    apply(&mut rt, parked.clone());
    assert_eq!(drawer(&rt), loading);
    assert!(rt.state.active_run.as_ref().is_some_and(|run| run.loading));

    detail.run.id = "run-31".to_owned();
    apply(&mut rt, loaded(detail));
    let open = drawer(&rt);
    apply(&mut rt, parked);
    assert_eq!(drawer(&rt), open);
}

/// Catches unread activity of a run in a tab that the drawer of another run counts as its own.
#[test]
fn new_activity_of_a_parked_run_is_not_unread_in_the_drawer_of_another() {
    let (mut rt, _rx) = open("run-long-output", 480.0, |_| {});
    let mut shown = rt.state.loaded_run("run-142").cloned().expect("the run");
    shown.run.id = "run-31".to_owned();
    run(&mut rt, "nav.overview");
    run(&mut rt, "tab.open-behind:run.open:core/run-111");
    let mut parked = sample_run_detail();
    parked.run.id = "run-111".to_owned();
    apply(&mut rt, loaded(parked.clone()));

    run(&mut rt, "run.open-drawer:run-31");
    apply(&mut rt, loaded(shown));
    click(&mut rt, "run-drawer-tabs/segment1");
    wheel_over(&mut rt, "run-drawer-transcript-scroll", -200.0);
    let unread = |rt: &Runtime<AppState>| {
        let drawer = rt.state.run_drawer.as_ref().expect("a drawer");
        (drawer.at_bottom, drawer.unread_count)
    };
    assert_eq!(unread(&rt), (false, 0));

    let mut message = parked.transcript.last().cloned().expect("an event");
    message.sequence += 1;
    message.payload = json!({"_tag": "OperatorMessage", "message": "Go on"});
    parked.transcript.push(message);
    apply(&mut rt, loaded(parked));
    assert_eq!(unread(&rt), (false, 0));
}

/// Catches the answer about the changes on GitHub that is lost when it comes before the run.
#[test]
fn the_changes_of_a_run_can_come_before_the_run() {
    for parked in [false, true] {
        let (mut rt, _rx) = open("overview", 860.0, |_| {});
        run(&mut rt, "tab.open:run.open:core/run-999");
        if parked {
            press(&mut rt, shortcut('1'));
        }
        apply(
            &mut rt,
            BackendEvent::RunGitHubChangesLoaded {
                run_id: "run-999".to_owned(),
                result: Err("Offline".to_owned()),
            },
        );
        let mut detail = sample_run_detail();
        detail.run.id = "run-999".to_owned();
        apply(&mut rt, loaded(detail));
        if parked {
            press(&mut rt, shortcut('2'));
        }
        assert!(
            on_screen(&rt, "GitHub changes not loaded: Offline"),
            "parked: {parked}"
        );
    }
}
