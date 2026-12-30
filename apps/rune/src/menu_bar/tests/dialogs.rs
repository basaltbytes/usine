//! Picks in the menu while the window behind the icon still has a dialog open, and the dialog of a
//! server that stops.

use std::fs;
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use usine_rune_core::commands::EventSink;
use usine_rune_core::config::{DesktopPaths, LaunchOptions};
use usine_rune_core::keychain::MemorySecretStore;
use usine_rune_core::runtime::{RuntimeHandle, start_isolated_runtime};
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
        ("Settings…", |state| state.route == Route::AppSettings),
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

/// The text of the dialog under its title, while the server finishes a step of `runs`.
fn wait_text(rt: &mut Runtime<AppState>, runs: Option<usize>) -> Option<String> {
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::StopWaitsForRuns(runs), tx));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    let shown = rt.elements().into_iter().filter(|e| !e.exiting);
    let mut texts = shown.filter_map(|e| e.text);
    texts.find(|text| text.starts_with("Finishing"))
}

/// Catches a dialog that names the wrong number of runs, or a step when no run is in one.
#[test]
fn the_wait_for_the_server_says_how_many_runs_finish_a_step() {
    let (mut rt, _sent) = mount_scene("quit-waits", (1360.0, 860.0), |_| {});
    let mut says = |runs| wait_text(&mut rt, runs);
    let two = says(Some(2));
    assert_eq!(
        two.as_deref(),
        Some("Finishing the current step of 2 runs.")
    );
    let one = says(Some(1));
    assert_eq!(one.as_deref(), Some("Finishing the current step of 1 run."));
    let unknown = says(None);
    assert_eq!(
        unknown.as_deref(),
        Some("Finishing the current step of the runs in progress.")
    );
    assert_eq!(says(Some(0)), None);
    assert!(offers(&rt, "Quit now"));

    // The skip ends the steps.
    assert!(wait_text(&mut rt, Some(2)).is_some());
    rt.click("server-stop-skip-btn");
    assert_eq!(wait_text(&mut rt, Some(2)), None);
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

struct Events(mpsc::Sender<BackendEvent>);

impl EventSink for Events {
    fn emit(&self, event: BackendEvent) {
        // The test can end before the runtime does.
        drop(self.0.send(event));
    }
}

/// The app over a real server that hands over until the second request.
struct Live {
    ui: Runtime<AppState>,
    runtime: Arc<RuntimeHandle>,
    events: mpsc::Receiver<BackendEvent>,
    folder: tempfile::TempDir,
    _sent: Sent,
}

impl Live {
    fn start() -> Self {
        let folder = tempfile::tempdir().expect("folder");
        let path = |name: &str| folder.path().join(name);
        let entry = path("server.cjs");
        let server = include_str!("../../../tests/fixtures/stopping-server.cjs");
        fs::write(&entry, server).expect("server");
        fs::create_dir(path("instance")).expect("instance folder");
        fs::write(path("instance/handover"), "until the second request").expect("handover");
        let (sink, events) = mpsc::channel();
        let runtime = start_isolated_runtime(
            LaunchOptions {
                instance_dir: Some(path("instance")),
                server_entry: Some(entry),
                // The default port can belong to the server of a test that runs at the same time.
                preferred_port: 0,
                allow_version_mismatch: true,
                ..LaunchOptions::default()
            },
            Arc::new(Events(sink)),
            Arc::new(MemorySecretStore::persistent()),
            DesktopPaths::from_roots(path("config"), path("cache"), path("data"), path("home")),
        );
        let (ui, sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            state.set_handover_skip(runtime.handover_skip());
        });
        let mut live = Self {
            ui,
            runtime: Arc::new(runtime),
            events,
            folder,
            _sent: sent,
        };
        live.follow(ServerPhase::Ready);
        live
    }

    /// Draws what the runtime reports, until the server reaches `phase`.
    fn follow(&mut self, phase: ServerPhase) {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let event = self.events.recv_timeout(left);
            let event = event.unwrap_or_else(|_| panic!("the server doesn't reach {phase:?}"));
            let reached = matches!(&event, BackendEvent::ServerStatusChanged(server) if server.phase == phase);
            self.ui.update(|s, tx| s.apply_backend_event(event, tx));
            if reached {
                break;
            }
        }
        self.ui.settle_all();
        self.ui.frame(1.0 / 60.0);
    }

    fn requests(&self) -> String {
        let requests = self.folder.path().join("instance/signals");
        fs::read_to_string(requests).expect("a stop request")
    }
}

impl Drop for Live {
    /// Keeps a test that fails from waiting for the handover.
    fn drop(&mut self) {
        self.runtime.handover_skip().skip();
    }
}

/// Catches **Quit now** when it closes the wait without telling the server.
#[test]
fn quit_now_ends_the_handover_of_the_server() {
    let mut live = Live::start();
    live.ui.update(|s, _| s.on_quitting());
    let runtime = Arc::clone(&live.runtime);
    let (quit, ended) = mpsc::channel();
    std::thread::spawn(move || {
        runtime.shutdown_and_wait();
        quit.send(()).expect("the test waits");
    });
    live.follow(ServerPhase::Stopping);
    assert_eq!(live.requests(), "1");
    assert!(offers(&live.ui, "Quit now"));

    live.ui.click("server-stop-skip-btn");
    let quit = ended.recv_timeout(Duration::from_secs(30));
    assert!(quit.is_ok(), "the quit still waits for the handover");
    assert_eq!(live.requests(), "2");
}

/// Catches **Stop now** when it leaves the switch to another folder waiting.
#[test]
fn stop_now_ends_the_handover_before_a_switch() {
    let mut live = Live::start();
    let other = live.folder.path().join("other");
    fs::create_dir(&other).expect("other folder");
    live.runtime.send(AppCommand::SwitchInstance(other));
    live.follow(ServerPhase::Stopping);
    assert_eq!(live.requests(), "1");
    assert!(offers(&live.ui, "Stop now"));

    live.ui.click("server-stop-skip-btn");
    live.follow(ServerPhase::Ready);
    assert_eq!(live.requests(), "2");
}
