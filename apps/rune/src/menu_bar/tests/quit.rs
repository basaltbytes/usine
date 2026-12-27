//! The question before a quit that interrupts what runs on this computer.

use usine_rune_core::updater::UpdaterStatus;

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

/// The dialog of a staged update, over the state of `scene` after `change`.
fn staged_update(scene: &str, change: fn(&mut AppState)) -> (Runtime<AppState>, Sent) {
    let (staged, _sent) = mount_scene("desktop-updates", (1360.0, 860.0), |_| {});
    let (rt, mut sent) = mount_scene(scene, (1360.0, 860.0), |state| {
        state.updater = staged.state.updater.clone();
        state.updates_modal_open = true;
        change(state);
    });
    while sent.try_recv().is_ok() {}
    (rt, sent)
}

/// How often the app started the updater since the last call.
fn updates(sent: &mut Sent) -> usize {
    let sent = std::iter::from_fn(|| sent.try_recv().ok());
    sent.filter(|command| matches!(command, AppCommand::RestartToUpdate))
        .count()
}

/// What the updater tells once it started: it can't stop anymore, and waits for the app to end.
fn updater_waits(rt: &mut Runtime<AppState>) {
    let mut updater = rt.state.updater.clone();
    updater.status = UpdaterStatus::Applying {
        version: "0.11.0".to_owned(),
    };
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::UpdaterChanged(updater), tx));
    frame(rt);
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::UpdaterRestartRequested, tx));
    frame(rt);
}

/// Catches an update that stops a conversation or a run without a word, a question whose button
/// says that the app only quits, one whose updater already waits for the app to end, and one that
/// leaves no way to restart after the member keeps the app running.
#[test]
fn an_update_asks_before_it_stops_what_runs_here() {
    let of_remote: fn(&mut AppState) = |state| {
        on_remote(state, true, Vec::new());
        state.computers.this.open_turns = 1;
    };
    let run: fn(&mut AppState) = |state| {
        state.server.pid = Some(4190);
        assert_eq!(state.running_conversations(), 0);
    };
    let local: fn(&mut AppState) = |state| {
        state.server.pid = Some(4190);
        state.desk.running.clear();
    };
    for (scene, busy) in [
        ("overview", of_remote),
        ("overview", run),
        ("conversations", local),
    ] {
        let (mut rt, mut sent) = staged_update(scene, busy);
        let answers: [fn(&mut Runtime<AppState>); 2] = [
            |rt| rt.click("quit-cancel-btn"),
            |rt| {
                rt.key(rune::Key::Escape.into());
            },
        ];
        for keep_running in answers {
            rt.click("updates-restart-btn");
            frame(&mut rt);
            assert!(rt.state.asks_to_quit());
            keep_running(&mut rt);
            frame(&mut rt);
            assert!(!rt.state.asks_to_quit());
            assert_eq!((updates(&mut sent), rt.shell_request), (0, None));
            rt.update(|s, tx| assert!(s.run_command(ids::UPDATES_OPEN, tx)));
            frame(&mut rt);
        }

        rt.click("updates-restart-btn");
        frame(&mut rt);
        let confirm = accessibility_node(&rt, "quit-confirm-btn");
        assert_eq!(confirm["name"], json!("Restart"));
        rt.click("quit-confirm-btn");
        frame(&mut rt);
        assert_eq!((updates(&mut sent), rt.shell_request), (1, None));
        updater_waits(&mut rt);
        assert!(!rt.state.asks_to_quit());
        assert_eq!(rt.shell_request, Some(Shell::Quit));
    }
}

/// Catches a question after the updater started. It gives up when the app doesn't end, and the app
/// then says that it applies the update until its next start.
#[test]
fn a_conversation_that_starts_after_the_updater_does_not_hold_it_back() {
    let (mut rt, mut sent) = staged_update("overview", |state| {
        on_remote(state, true, Vec::new());
    });
    rt.click("updates-restart-btn");
    frame(&mut rt);
    assert_eq!((updates(&mut sent), rt.shell_request), (1, None));
    rt.state.computers.this.open_turns = 1;
    updater_waits(&mut rt);
    assert!(!rt.state.asks_to_quit());
    assert_eq!(rt.shell_request, Some(Shell::Quit));
}
