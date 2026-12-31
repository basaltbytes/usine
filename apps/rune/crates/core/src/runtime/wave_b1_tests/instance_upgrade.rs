//! The upgrade of an instance that is one build behind the app.

use super::reconnect::launch;
use super::restart::{ClockedApp, token};
use super::*;
use crate::commands::{InstanceUpgrade, UpgradePhase};
use crate::config::PersistedConfig;

const BEHIND: &str = "0.13.9";
/// The release of the app that `ClockedApp` launches.
const CURRENT: &str = "0.14.0";
const EFFECT: &str = "2 attempts stop their current command and resume.";

/// A fake instance that refuses another version as a real one does, and upgrades when a test says.
struct Instance {
    remote: Arc<Mutex<RemoteServerState>>,
    /// The answer to `GET /api/upgrade`.
    status: Arc<Mutex<(u16, Value)>>,
    /// The answer to `POST /api/upgrade`, and the status that follows a success.
    request: Arc<Mutex<(u16, Value, Value)>>,
    origin: String,
    received: Arc<Mutex<Vec<RecordedReq>>>,
}

fn upgrade_view(phase: &str, message: Option<&str>) -> Value {
    // Fields that this app can't read stand for those of another release.
    json!({
        "running": BEHIND, "available": CURRENT, "phase": phase, "message": message,
        "effect": { "now": EFFECT, "idle": 7 }, "channel": ["other"], "outcome": "other",
    })
}

fn installing() -> Value {
    upgrade_view("installing", Some("usine upgrades to 0.14.0."))
}

impl Instance {
    async fn start() -> Self {
        let remote = default_remote_state(BEHIND, &token(0));
        let status = Arc::new(Mutex::new((200, upgrade_view("idle", None))));
        let request = Arc::new(Mutex::new((200, json!({ "ok": true }), installing())));
        let (served, answer, accept) = (remote.clone(), status.clone(), request.clone());
        let (origin, received) = spawn_mock_server(move |req| {
            let release = served.lock().unwrap().versions["release"].clone();
            let named = req.headers.get("x-usine-api-version");
            if req.target != "/api/versions" && named.is_some_and(|named| release != **named) {
                return MockReply::json(
                    426,
                    json!({
                        "code": "api.version_mismatch",
                        "data": { "server": release, "client": named },
                        "message": "Another version"
                    }),
                );
            }
            match (req.method.as_str(), req.target.as_str()) {
                ("GET", "/api/upgrade") => {
                    let (code, body) = answer.lock().unwrap().clone();
                    MockReply::json(code, body)
                }
                ("POST", "/api/upgrade") => {
                    let (code, body, next) = accept.lock().unwrap().clone();
                    if code == 200 {
                        *answer.lock().unwrap() = (200, next);
                    }
                    MockReply::json(code, body)
                }
                _ => handle_remote_request(&served, req),
            }
        })
        .await;
        Self {
            remote,
            status,
            request,
            origin,
            received,
        }
    }

    fn answer_read(&self, code: u16, body: Value) {
        *self.status.lock().unwrap() = (code, body);
    }

    fn run_release(&self, release: &str) {
        self.remote.lock().unwrap().versions["release"] = json!(release);
    }

    fn upgrade_calls(&self) -> Vec<RecordedReq> {
        let received = self.received.lock().unwrap();
        let calls = received.iter().filter(|req| req.target == "/api/upgrade");
        calls.cloned().collect()
    }

    fn requests(&self) -> usize {
        let calls = self.upgrade_calls();
        calls.iter().filter(|req| req.method == "POST").count()
    }
}

fn error(code: &str, message: &str) -> Value {
    json!({ "code": code, "data": {}, "message": message })
}

impl ClockedApp {
    /// Waits for the next state after the events before `from`.
    async fn next_upgrade(&self, from: usize) -> InstanceUpgrade {
        self.sink
            .wait_for(from, |event| match event {
                BackendEvent::InstanceUpgradeChanged(InstanceUpgrade::Reading)
                | BackendEvent::InstanceUpgradeChanged(InstanceUpgrade::Confirming {
                    sent: true,
                    ..
                }) => None,
                BackendEvent::InstanceUpgradeChanged(state) => Some(state.clone()),
                _ => None,
            })
            .await
    }

    /// Sends `command` and returns the state that its answer leads to.
    async fn after(&self, command: AppCommand) -> InstanceUpgrade {
        let sent = self.sink.len();
        self.commands.send(command).unwrap();
        self.next_upgrade(sent).await
    }

    async fn confirmed(&self) -> InstanceUpgrade {
        assert_eq!(self.next_upgrade(0).await, InstanceUpgrade::Available);
        let asked = self.after(AppCommand::ReadInstanceUpgrade).await;
        assert_eq!(asked, confirmation());
        self.after(AppCommand::UpgradeInstance).await
    }

    /// Polls once, and returns the state that it leads to.
    async fn polled(&self) -> InstanceUpgrade {
        let seen = self.sink.len();
        self.advance(2).await;
        self.next_upgrade(seen).await
    }
}

fn confirmation() -> InstanceUpgrade {
    InstanceUpgrade::Confirming {
        version: CURRENT.to_owned(),
        effect: Some(EFFECT.to_owned()),
        sent: false,
    }
}

fn running() -> InstanceUpgrade {
    InstanceUpgrade::Running {
        phase: UpgradePhase::Installing,
        message: Some("usine upgrades to 0.14.0.".to_owned()),
    }
}

fn failed(message: &str) -> InstanceUpgrade {
    InstanceUpgrade::Failed {
        message: message.to_owned(),
    }
}

/// Catches calls that the older instance refuses because they name a version, an upgrade that
/// starts before the operator confirms it, and a screen that stays after the upgrade.
#[tokio::test(start_paused = true)]
async fn a_confirmed_upgrade_connects_once_the_versions_match() {
    let instance = Instance::start().await;
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.next_upgrade(0).await, InstanceUpgrade::Available);
    // A confirmation without a question does nothing.
    app.commands.send(AppCommand::UpgradeInstance).unwrap();
    app.advance(10).await;
    assert!(instance.upgrade_calls().is_empty());

    let asked = app.after(AppCommand::ReadInstanceUpgrade).await;
    assert_eq!(asked, confirmation());
    app.advance(10).await;
    assert_eq!(instance.requests(), 0);

    assert_eq!(app.after(AppCommand::UpgradeInstance).await, running());
    instance.run_release(CURRENT);
    app.advance(2).await;
    app.wait_for_phase(0, ServerPhase::Ready).await;

    assert_eq!(instance.requests(), 1);
    for call in instance.upgrade_calls() {
        assert!(!call.headers.contains_key("x-usine-api-version"));
        assert_eq!(
            call.headers["authorization"],
            format!("Bearer {}", token(0))
        );
        if call.method == "POST" {
            assert_eq!(call.body, "{}");
        }
    }
}

/// Catches an app that asks for the upgrade of an instance when it is the older side itself, also
/// after an upgrade to a release that is newer than the app.
#[tokio::test(start_paused = true)]
async fn an_instance_that_gets_ahead_of_the_app_asks_for_an_app_update() {
    let instance = Instance::start().await;
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.confirmed().await, running());
    let upgrading = app.sink.len();
    instance.run_release("0.15.0");
    app.advance(2).await;
    app.sink
        .wait_for(upgrading, |event| match event {
            BackendEvent::VersionGateChanged(gate) => gate.requires_app_update().then_some(()),
            _ => None,
        })
        .await;
    let events = app.sink.snapshot();
    assert!(
        !events[upgrading..]
            .iter()
            .any(|event| matches!(event, BackendEvent::InstanceUpgradeChanged(_)))
    );
}

/// Catches an **Upgrade instance** button that has no sign-in to work with.
#[tokio::test]
async fn an_app_without_a_saved_sign_in_offers_no_upgrade() {
    let instance = Instance::start().await;
    let mut config = PersistedConfig::default();
    config.upsert_remote_connection(instance.origin.clone(), None);
    let app = launch(config, LaunchOptions::default(), None);
    let offered = app
        .sink
        .wait_for(0, |event| match event {
            BackendEvent::InstanceUpgradeChanged(state) => Some(state.clone()),
            _ => None,
        })
        .await;
    assert_eq!(offered, InstanceUpgrade::NoSignIn);
    app.handle.shutdown_and_wait();
}

/// Catches a refused read that looks like a confirmation, or that hides why the app can't upgrade.
#[tokio::test(start_paused = true)]
async fn a_refused_read_says_what_the_operator_can_do() {
    let mut no_release = upgrade_view("idle", None);
    no_release["available"] = Value::Null;
    for (code, body, expected) in [
        (
            401,
            error("auth.unauthenticated", "Sign in"),
            InstanceUpgrade::NoSignIn,
        ),
        (
            403,
            error("auth.forbidden", "No"),
            InstanceUpgrade::NotAdmin,
        ),
        (200, no_release, InstanceUpgrade::NoNewerRelease),
        (200, json!({}), InstanceUpgrade::NoNewerRelease),
        (
            503,
            error("usine.unavailable", "Not now."),
            failed("Not now."),
        ),
    ] {
        let instance = Instance::start().await;
        instance.answer_read(code, body);
        let app = ClockedApp::launch(&[&instance.origin]);
        assert_eq!(app.next_upgrade(0).await, InstanceUpgrade::Available);
        let read = app.after(AppCommand::ReadInstanceUpgrade).await;
        assert_eq!(read, expected);
        app.commands.send(AppCommand::UpgradeInstance).unwrap();
        app.advance(4).await;
        assert_eq!(instance.requests(), 0, "{expected:?}");
    }
}

/// Catches a refused request that the app takes for a running upgrade.
#[tokio::test(start_paused = true)]
async fn a_refused_request_shows_the_message_of_the_server() {
    let instance = Instance::start().await;
    let refusal = error("usine.upgrade_refused", "A dependency is missing.");
    *instance.request.lock().unwrap() = (409, refusal, Value::Null);
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.confirmed().await, failed("A dependency is missing."));
}

/// Catches a screen that waits forever for an upgrade that failed.
#[tokio::test(start_paused = true)]
async fn a_failed_upgrade_ends_with_its_message() {
    for (phase, message, expected) in [
        (
            "failed",
            Some("npm can't install it."),
            "npm can't install it.",
        ),
        // The instance is back on its release after a rollback.
        ("idle", None, "Upgrade from 0.13.9 to 0.14.0 failed"),
    ] {
        let instance = Instance::start().await;
        let app = ClockedApp::launch(&[&instance.origin]);
        assert_eq!(app.confirmed().await, running());
        instance.answer_read(502, json!({}));
        app.advance(2).await;
        instance.answer_read(200, upgrade_view(phase, message));
        assert_eq!(app.polled().await, failed(expected));
    }
}

/// Catches a second request for an upgrade that already runs, and a failure for one that another
/// admin canceled.
#[tokio::test(start_paused = true)]
async fn an_upgrade_that_already_runs_is_followed_without_a_request() {
    let instance = Instance::start().await;
    instance.answer_read(200, upgrade_view("waiting", Some("It waits.")));
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.next_upgrade(0).await, InstanceUpgrade::Available);
    let waiting = InstanceUpgrade::Running {
        phase: UpgradePhase::Waiting,
        message: Some("It waits.".to_owned()),
    };
    assert_eq!(app.after(AppCommand::ReadInstanceUpgrade).await, waiting);
    instance.answer_read(200, upgrade_view("idle", None));
    assert_eq!(app.polled().await, InstanceUpgrade::Available);
    assert_eq!(instance.requests(), 0);
}

/// Catches a screen without buttons that stays when the instance doesn't come back.
#[tokio::test(start_paused = true)]
async fn an_instance_that_stays_away_is_checked_again() {
    let instance = Instance::start().await;
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.confirmed().await, running());
    instance.answer_read(502, json!({}));
    let away = app.sink.len();
    app.advance(200).await;
    let_requests_arrive().await;
    assert!(!checked_again(&app, away));
    app.advance(100).await;
    app.sink
        .wait_for(away, |event| is_check(event).then_some(()))
        .await;
}

/// Gives requests that the app sent, or a request that it shouldn't send, the time to arrive.
async fn let_requests_arrive() {
    for _ in 0..10 {
        loopback_delay().await;
    }
}

fn checked_again(app: &ClockedApp, from: usize) -> bool {
    app.sink.snapshot()[from..].iter().any(is_check)
}

fn is_check(event: &BackendEvent) -> bool {
    matches!(
        event,
        BackendEvent::VersionGateChanged(VersionGateState::Checking)
    )
}

/// Catches an upgrade that goes on for a connection that the operator removed.
#[tokio::test(start_paused = true)]
async fn removing_the_connection_ends_the_upgrade() {
    let instance = Instance::start().await;
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.confirmed().await, running());
    let id = app.connections[0].clone();
    let removed = app.sink.len();
    app.commands
        .send(AppCommand::RemoveConnection { id })
        .unwrap();
    app.wait_for_phase(removed, ServerPhase::Idle).await;
    let calls = instance.received.lock().unwrap().len();
    app.advance(2).await;
    let_requests_arrive().await;
    assert_eq!(instance.received.lock().unwrap().len(), calls);
}
