//! The question before a quit that interrupts what runs on this computer.

use super::*;
use crate::ui::scenes::computers::on_remote;

/// The app on a remote instance, which has `open_turns` on this computer.
fn app(open_turns: u64, icon: bool) -> Runtime<AppState> {
    let (rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        on_remote(state, true, Vec::new());
        state.computers.this.open_turns = open_turns;
        state.assume_menu_bar(Some(icon));
    });
    rt
}

fn frame(rt: &mut Runtime<AppState>) {
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn quit(rt: &mut Runtime<AppState>, reason: QuitReason) -> QuitResponse {
    let mut answer = None;
    rt.update(|s, tx| answer = Some(s.on_quit_request(reason, tx)));
    frame(rt);
    answer.expect("answer")
}

/// Catches an app that quits over a running conversation, also when its window closes without the
/// icon, and one that asks when the window only hides, when nothing runs, or at a logout.
#[test]
fn a_running_conversation_is_asked_about_only_before_a_quit_stops_it() {
    assert_eq!(close(&mut app(0, false)), CloseResponse::Close);
    assert_eq!(
        quit(&mut app(0, true), QuitReason::User),
        QuitResponse::Quit
    );
    assert_eq!(
        quit(&mut app(1, true), QuitReason::SessionEnd),
        QuitResponse::Quit
    );
    let mut hidden = app(1, true);
    assert_eq!(close(&mut hidden), CloseResponse::Defer);
    assert!(hidden.state.window_hidden() && !hidden.state.asks_to_quit());

    let mut rt = app(1, false);
    assert_eq!(close(&mut rt), CloseResponse::Defer);
    frame(&mut rt);
    let dialog = rt.accessibility_json().to_string();
    assert!(dialog.contains("A conversation is running on this computer"));
    assert!(dialog.contains("Quitting stops it. You can run it again later."));
    assert!(!dialog.contains("continue when you open usine again"));
    rt.click("quit-cancel-btn");
    frame(&mut rt);
    assert!(!rt.state.asks_to_quit());
    assert_eq!(rt.shell_request, None);

    assert_eq!(quit(&mut rt, QuitReason::User), QuitResponse::Defer);
    rt.click("quit-confirm-btn");
    assert_eq!(rt.shell_request, Some(Shell::Quit));
}

/// Catches a question that stays after the conversation ended, and one that leaves out the runs of
/// a server that stops too.
#[test]
fn the_question_follows_what_a_quit_interrupts() {
    let mut rt = app(1, true);
    rt.state.server.pid = Some(4190);
    pick(&mut rt, "app.quit");
    let dialog = rt.accessibility_json().to_string();
    assert!(dialog.contains("A conversation is running on this computer"));
    assert!(dialog.contains("on this computer. "), "{dialog}");
    assert!(dialog.contains("when you open usine again"), "{dialog}");

    rt.state.server.pid = None;
    let mut this = rt.state.computers.this.clone();
    this.open_turns = 0;
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::ThisComputerChanged(this), tx));
    assert!(!rt.state.asks_to_quit());
}

/// Catches a question that says a quit stops a conversation of the local server for good, one that a
/// closing window skips, one over a conversation of a remote instance, and one that repeats while
/// the app quits.
#[test]
fn a_conversation_of_the_local_server_continues_when_the_app_opens_again() {
    let app = |pid: Option<u32>, runs: bool| {
        let (rt, _sent) = mount_scene("conversations", (1360.0, 860.0), |state| {
            assert_eq!(state.running_conversations(), 1);
            state.server.pid = pid;
            state.assume_menu_bar(Some(false));
            if !runs {
                state.desk.running.clear();
            }
        });
        rt
    };
    assert_eq!(close(&mut app(None, false)), CloseResponse::Close);
    assert_eq!(
        quit(&mut app(None, false), QuitReason::User),
        QuitResponse::Quit
    );

    let asks: [fn(&mut Runtime<AppState>); 2] = [
        |rt| assert_eq!(close(rt), CloseResponse::Defer),
        |rt| assert_eq!(quit(rt, QuitReason::User), QuitResponse::Defer),
    ];
    for ask in asks {
        let mut rt = app(Some(4190), false);
        ask(&mut rt);
        frame(&mut rt);
        let dialog = rt.accessibility_json().to_string();
        assert!(dialog.contains("A conversation is running on this computer"));
        assert!(dialog.contains("It continues when you open usine again."));
        assert!(!dialog.contains("Quitting stops"), "{dialog}");

        rt.update(|s, _| s.on_quitting());
        assert_eq!(close(&mut rt), CloseResponse::Close);
        assert_eq!(quit(&mut rt, QuitReason::User), QuitResponse::Quit);
        assert!(!rt.state.asks_to_quit());
    }

    let mut rt = app(Some(4190), true);
    let runs = rt.state.desk.running.len();
    assert_eq!(runs, 1);
    assert_eq!(quit(&mut rt, QuitReason::User), QuitResponse::Defer);
    let dialog = rt.accessibility_json().to_string();
    assert!(!dialog.contains("Quitting stops"), "{dialog}");
    assert!(dialog.contains("1 run is in progress on this computer."));

    let mut rt = app(Some(4190), false);
    rt.state.computers.this.open_turns = 1;
    assert_eq!(quit(&mut rt, QuitReason::User), QuitResponse::Defer);
    let dialog = rt.accessibility_json().to_string();
    assert!(dialog.contains("Quitting stops the conversation of the remote instance."));
    assert!(dialog.contains("The one of the local server continues when you open usine again."));

    rt.update(|s, _| s.on_quitting());
    assert_eq!(quit(&mut rt, QuitReason::User), QuitResponse::Quit);
}

/// Catches a quit that interrupts runs without a word, a question that a remote instance or a
/// logout doesn't need, and one whose first key press quits.
#[test]
fn quitting_asks_only_when_it_stops_a_server_with_runs() {
    let quits = |pid: Option<u32>, runs: bool| {
        let mut window = None;
        let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            state.server.pid = pid;
            if !runs {
                state.desk.running.clear();
            }
            window = Some(Requests::attach(state));
        });
        pick(&mut rt, "app.quit");
        let asks = rt.state.asks_to_quit();
        let asked = window.expect("window").take();
        assert_eq!(asked.concat(), if asks { "open" } else { "" });
        assert_eq!(rt.shell_request, (!asks).then_some(Shell::Quit));
        let mut logout = None;
        let mut again = None;
        rt.update(|s, tx| {
            logout = Some(s.on_quit_request(QuitReason::SessionEnd, tx));
            again = Some(s.on_quit_request(QuitReason::User, tx));
        });
        assert_eq!(logout, Some(QuitResponse::Quit));
        assert_eq!(asks, again == Some(QuitResponse::Defer));
        (rt, asks)
    };
    assert!(!quits(None, true).1);
    assert!(!quits(Some(4190), false).1);

    let (mut rt, asks) = quits(Some(4190), true);
    assert!(asks);
    let focused = rt.elements().into_iter().find(|e| e.focused);
    assert_eq!(focused.and_then(|e| e.label).as_deref(), Some("Cancel"));
    rt.key(rune::Key::Escape.into());
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.asks_to_quit());
    assert_eq!(rt.shell_request, None);

    let (mut confirmed, _) = quits(Some(4190), true);
    confirmed.click("quit-confirm-btn");
    assert_eq!(confirmed.shell_request, Some(Shell::Quit));

    // The last run ends while the question is open.
    pick(&mut rt, "app.quit");
    assert!(rt.state.asks_to_quit());
    let desk = usine_rune_core::api::types::DeskView::default();
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::DeskLoaded(desk), tx));
    assert!(!rt.state.asks_to_quit());
}

/// Catches an update that stops a running conversation without a word, one whose updater already
/// waits for the app to end while the question is open, and one that asks twice.
#[test]
fn an_update_asks_before_it_stops_a_conversation() {
    let app = |open_turns: u64| {
        let (mut rt, mut sent) = mount_scene("desktop-updates", (1360.0, 860.0), |state| {
            on_remote(state, true, Vec::new());
            state.computers.this.open_turns = open_turns;
        });
        while sent.try_recv().is_ok() {}
        rt.click("updates-restart-btn");
        frame(&mut rt);
        (rt, sent)
    };
    let updates = |sent: &mut Sent| {
        let sent = std::iter::from_fn(|| sent.try_recv().ok());
        sent.filter(|command| matches!(command, AppCommand::RestartToUpdate))
            .count()
    };
    let updater_waits = |rt: &mut Runtime<AppState>| {
        rt.update(|s, tx| s.apply_backend_event(BackendEvent::UpdaterRestartRequested, tx));
        frame(rt);
    };

    let (mut rt, mut sent) = app(1);
    assert!(rt.state.asks_to_quit());
    assert_eq!(updates(&mut sent), 0);
    rt.click("quit-cancel-btn");
    frame(&mut rt);
    assert!(!rt.state.asks_to_quit());
    assert_eq!((updates(&mut sent), rt.shell_request), (0, None));

    let (mut rt, mut sent) = app(1);
    rt.click("quit-confirm-btn");
    frame(&mut rt);
    assert_eq!((updates(&mut sent), rt.shell_request), (1, None));
    updater_waits(&mut rt);
    assert!(!rt.state.asks_to_quit());
    assert_eq!(rt.shell_request, Some(Shell::Quit));

    // A conversation can start while the updater does.
    for (open_turns, request) in [(0, Some(Shell::Quit)), (1, None)] {
        let (mut rt, mut sent) = app(0);
        assert_eq!(updates(&mut sent), 1);
        rt.state.computers.this.open_turns = open_turns;
        updater_waits(&mut rt);
        assert_eq!(rt.state.asks_to_quit(), open_turns > 0);
        assert_eq!(rt.shell_request, request);
    }
}
