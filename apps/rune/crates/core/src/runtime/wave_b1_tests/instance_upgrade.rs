//! The upgrade of an instance that is one build behind the app.

use tokio::sync::mpsc;

use super::reconnect::{Reconnect, launch};
use super::restart::{ClockedApp, token};
use super::*;
use crate::api::client::UsineClient;
use crate::commands::{InstanceUpgrade, UpgradePhase};
use crate::config::PersistedConfig;
use crate::runtime::actor::RuntimeActor;
use crate::runtime::actor::tests::test_actor;
use crate::runtime::browser_auth::{BrowserAuthExchangeOutcome, BrowserAuthExchangedEvent};
use crate::runtime::fetch::InternalEvent;
use crate::runtime::instance_upgrade::UpgradeStep;

const BEHIND: &str = "0.13.9";
/// The release of the app that `ClockedApp` launches.
const CURRENT: &str = "0.14.0";
const EFFECT: &str = "2 attempts stop their current command and resume.";

/// A fake instance that refuses another version as a real one does, and upgrades when a test says.
struct Instance {
    remote: Arc<Mutex<RemoteServerState>>,
    /// The answer to `GET /api/upgrade`.
    status: Arc<Mutex<(u16, Value)>>,
    /// The answer to `POST /api/upgrade`, and the status that follows it unless that is `null`.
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
        Self::start_for(&token(0)).await
    }

    /// Starts an instance that accepts the sign-in `token`.
    async fn start_for(token: &str) -> Self {
        let remote = default_remote_state(BEHIND, token);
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
                    // The instance restarted on the release that this answer names.
                    if body["running"] == CURRENT {
                        served.lock().unwrap().versions["release"] = json!(CURRENT);
                    }
                    MockReply::json(code, body)
                }
                ("POST", "/api/upgrade") => {
                    let (code, body, next) = accept.lock().unwrap().clone();
                    if !next.is_null() {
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

    /// Returns the sign-ins that the upgrade calls had.
    fn upgraders(&self) -> Vec<String> {
        let calls = self.upgrade_calls().into_iter();
        calls
            .map(|mut call| call.headers.remove("authorization").unwrap())
            .collect()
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
        phase: Some(UpgradePhase::Installing),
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
    for (phase, shown) in [
        ("waiting", UpgradePhase::Waiting),
        ("installing", UpgradePhase::Installing),
    ] {
        let instance = Instance::start().await;
        instance.answer_read(200, upgrade_view(phase, Some("It goes on.")));
        let app = ClockedApp::launch(&[&instance.origin]);
        assert_eq!(app.next_upgrade(0).await, InstanceUpgrade::Available);
        let followed = InstanceUpgrade::Running {
            phase: Some(shown),
            message: Some("It goes on.".to_owned()),
        };
        assert_eq!(app.after(AppCommand::ReadInstanceUpgrade).await, followed);
        if shown == UpgradePhase::Waiting {
            instance.answer_read(200, upgrade_view("idle", None));
            assert_eq!(app.polled().await, InstanceUpgrade::Available);
        }
        assert_eq!(instance.requests(), 0);
    }
}

/// Catches a second upgrade from a press that the screen sent before the first one disabled the
/// button, and a repeated read that takes the question away.
#[tokio::test(start_paused = true)]
async fn repeated_presses_send_one_read_and_one_request() {
    let instance = Instance::start().await;
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.next_upgrade(0).await, InstanceUpgrade::Available);
    let asked = app.after(AppCommand::ReadInstanceUpgrade).await;
    assert_eq!(asked, confirmation());
    app.commands.send(AppCommand::ReadInstanceUpgrade).unwrap();
    let_requests_arrive().await;
    assert_eq!(instance.upgrade_calls().len(), 1);

    app.commands.send(AppCommand::UpgradeInstance).unwrap();
    assert_eq!(app.after(AppCommand::UpgradeInstance).await, running());
    let_requests_arrive().await;
    assert_eq!(instance.requests(), 1);
}

/// Catches a failure for an upgrade that started although a proxy answered its request, and a
/// refusal during the upgrade that the app takes for a restart.
#[tokio::test(start_paused = true)]
async fn an_upgrade_without_an_answer_is_followed_until_the_instance_refuses() {
    for (code, expected) in [
        (401, InstanceUpgrade::NoSignIn),
        (403, InstanceUpgrade::NotAdmin),
    ] {
        let instance = Instance::start().await;
        *instance.request.lock().unwrap() = (502, json!({}), installing());
        let app = ClockedApp::launch(&[&instance.origin]);
        assert_eq!(app.confirmed().await, running());
        instance.answer_read(code, error("auth.refused", "No"));
        assert_eq!(app.polled().await, expected);
        assert_eq!(instance.requests(), 1);
    }
}

/// Catches a failure for an upgrade that succeeded, when the instance restarts between the reads of
/// a poll.
#[tokio::test(start_paused = true)]
async fn a_restart_during_a_poll_connects_the_app() {
    let instance = Instance::start().await;
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.confirmed().await, running());
    let restarted = app.sink.len();
    let idle = json!({ "running": CURRENT, "phase": "idle", "available": null, "message": null });
    instance.answer_read(200, idle);
    app.advance(2).await;
    app.wait_for_phase(restarted, ServerPhase::Ready).await;
    let events = app.sink.snapshot();
    let failed = |event: &BackendEvent| {
        matches!(
            event,
            BackendEvent::InstanceUpgradeChanged(InstanceUpgrade::Failed { .. })
        )
    };
    assert!(!events[restarted..].iter().any(failed));
}

/// Catches an installation that never ends on the screen, because the instance gives no phase that
/// the app knows, and an app that then misses the new release.
#[tokio::test(start_paused = true)]
async fn an_upgrade_without_a_phase_is_not_shown_as_an_installation() {
    let instance = Instance::start().await;
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.confirmed().await, running());
    let message = "Install failed.";
    instance.answer_read(200, json!({ "running": BEHIND, "message": message }));
    let unknown = InstanceUpgrade::Running {
        phase: None,
        message: Some(message.to_owned()),
    };
    assert_eq!(app.polled().await, unknown);
    instance.answer_read(200, json!({ "running": CURRENT }));
    app.advance(2).await;
    app.wait_for_phase(0, ServerPhase::Ready).await;
}

/// Catches an upgrade of another saved instance than the one on the screen, or one with the sign-in
/// of another.
#[tokio::test(start_paused = true)]
async fn an_upgrade_goes_to_the_selected_instance_with_its_own_sign_in() {
    let first = Instance::start().await;
    let second = Instance::start_for(&token(1)).await;
    let app = ClockedApp::launch(&[&first.origin, &second.origin]);
    assert_eq!(app.next_upgrade(0).await, InstanceUpgrade::Available);
    let id = app.connections[1].clone();
    let selected = app.after(AppCommand::SelectConnection { id }).await;
    assert_eq!(selected, InstanceUpgrade::Available);
    let asked = app.after(AppCommand::ReadInstanceUpgrade).await;
    assert_eq!(asked, confirmation());
    assert_eq!(app.after(AppCommand::UpgradeInstance).await, running());

    assert_eq!(second.requests(), 1);
    let own = format!("Bearer {}", token(1));
    assert!(second.upgraders().iter().all(|sign_in| *sign_in == own));
    assert!(first.upgrade_calls().is_empty());
}

/// Writes a command-line token to `folder`, and launches the app with it for `origin`.
fn launch_with_cli_token(
    folder: &TempDir,
    config: PersistedConfig,
    origin: &str,
    saved: Option<&str>,
) -> Reconnect {
    let token_file = folder.path().join("token");
    std::fs::write(&token_file, "cli").unwrap();
    let options = LaunchOptions {
        origin: Some(origin.to_owned()),
        token_file: Some(token_file),
        ..LaunchOptions::default()
    };
    launch(config, options, saved)
}

async fn next_offer(sink: &EventRecorder, from: usize) -> InstanceUpgrade {
    sink.wait_for(from, |event| match event {
        BackendEvent::InstanceUpgradeChanged(InstanceUpgrade::Reading) => None,
        BackendEvent::InstanceUpgradeChanged(state) => Some(state.clone()),
        _ => None,
    })
    .await
}

/// Catches an upgrade with a command-line token in place of the saved sign-in, and a refusal that
/// deletes a sign-in that the instance didn't refuse.
#[tokio::test]
async fn a_refusal_forgets_only_the_saved_sign_in_that_the_upgrade_used() {
    for replaced in [false, true] {
        let instance = Instance::start_for("cli").await;
        instance.answer_read(401, error("auth.unauthenticated", "Sign in"));
        let mut config = PersistedConfig::default();
        let id = config.upsert_remote_connection(instance.origin.clone(), None);
        let folder = TempDir::new().unwrap();
        let app = launch_with_cli_token(&folder, config, &instance.origin, Some("saved"));
        let offer = next_offer(&app.sink, 0).await;
        assert_eq!(offer, InstanceUpgrade::Available);

        let item = format!("connection:{id}");
        let newer = token_item(&instance.origin, "newer");
        if replaced {
            app.store.set(&item, &newer).unwrap();
        }
        let seen = app.sink.len();
        assert!(app.handle.send(AppCommand::ReadInstanceUpgrade));
        let refused = next_offer(&app.sink, seen).await;
        assert_eq!(refused, InstanceUpgrade::NoSignIn);
        assert_eq!(instance.upgraders(), ["Bearer saved"]);

        // The token of the command line still connects the app.
        instance.run_release(CURRENT);
        assert!(app.handle.send(AppCommand::RetryServer));
        app.sink
            .wait_for(seen, |event| {
                matches!(event, BackendEvent::SessionLoaded(_)).then_some(())
            })
            .await;
        app.handle.shutdown_and_wait();
        let kept = replaced.then_some(newer);
        assert_eq!(app.store.get(&item).unwrap(), kept);
    }
}

/// Catches an **Upgrade instance** button that works with a token that the app keeps in memory only.
#[tokio::test]
async fn a_command_line_token_offers_no_upgrade() {
    let instance = Instance::start_for("cli").await;
    let folder = TempDir::new().unwrap();
    let config = PersistedConfig::default();
    let app = launch_with_cli_token(&folder, config, &instance.origin, None);
    let offer = next_offer(&app.sink, 0).await;
    assert_eq!(offer, InstanceUpgrade::NoSignIn);
    assert!(app.handle.send(AppCommand::ReadInstanceUpgrade));
    let_requests_arrive().await;
    app.handle.shutdown_and_wait();
    assert!(instance.upgrade_calls().is_empty());
}

/// An actor on an app of release `CURRENT`, whose events a test hands to it.
struct Actor {
    actor: RuntimeActor,
    sink: Arc<EventRecorder>,
    _steps: mpsc::UnboundedReceiver<InternalEvent>,
}

impl Actor {
    fn new() -> Self {
        let sink = Arc::new(EventRecorder::new());
        let (mut actor, steps) = test_actor(sink.clone());
        actor.client_version = CURRENT.to_owned();
        Self {
            actor,
            sink,
            _steps: steps,
        }
    }

    /// Handles `event` of the running generation, and returns the state that it leads to.
    async fn handle(
        &mut self,
        event: impl FnOnce(u64) -> InternalEvent,
    ) -> Option<InstanceUpgrade> {
        let seen = self.sink.len();
        let event = event(self.actor.current_gen());
        let (_commands, mut received) = mpsc::unbounded_channel();
        assert!(self.actor.handle_internal(event, &mut received).await);
        let events = self.sink.snapshot().into_iter().skip(seen);
        events
            .filter_map(|event| match event {
                BackendEvent::InstanceUpgradeChanged(state) => Some(state),
                _ => None,
            })
            .next_back()
    }

    /// Tells the app, which `client` connects, that its instance is too old.
    async fn mismatch(&mut self, client: UsineClient) -> Option<InstanceUpgrade> {
        self.actor.client = Some(Arc::new(client));
        self.handle(|generation| InternalEvent::VersionMismatch {
            generation,
            server: BEHIND.to_owned(),
            client: CURRENT.to_owned(),
        })
        .await
    }
}

const FIRST: &str = "http://127.0.0.1:4190";
const SECOND: &str = "http://127.0.0.1:4191";

/// Catches an answer of one instance that shows on the screen of the next one.
#[tokio::test]
async fn a_late_answer_does_not_change_the_upgrade_of_another_instance() {
    let mut app = Actor::new();
    let available = Some(InstanceUpgrade::Available);
    let first = UsineClient::new_remote(FIRST, "first").unwrap();
    assert_eq!(app.mismatch(first).await, available);
    let generation = app.actor.current_gen();
    let second = UsineClient::new_remote(SECOND, "second").unwrap();
    assert_eq!(app.mismatch(second).await, available);

    let not_admin = |generation| InternalEvent::InstanceUpgradeStep {
        generation,
        step: UpgradeStep::Show(InstanceUpgrade::NotAdmin),
    };
    assert_eq!(app.handle(|_| not_admin(generation)).await, None);
    let own = app.handle(not_admin).await;
    assert_eq!(own, Some(InstanceUpgrade::NotAdmin));
}

/// Catches an upgrade through the server that the app itself starts and stops.
#[tokio::test]
async fn a_local_instance_offers_no_upgrade() {
    let local = UsineClient::new(FIRST, "admin").unwrap();
    let offer = Actor::new().mismatch(local).await;
    assert_eq!(offer, Some(InstanceUpgrade::NoSignIn));
}

/// Catches an upgrade of the connected instance when a sign-in to another one finds that one too
/// old.
#[tokio::test]
async fn a_sign_in_to_an_older_instance_does_not_offer_to_upgrade_the_connected_one() {
    let mut app = Actor::new();
    let connected = UsineClient::new_remote(FIRST, "first").unwrap();
    app.actor.client = Some(Arc::new(connected));
    let seq = app.actor.browser_auth_seq;
    let offer = app
        .handle(|generation| InternalEvent::BrowserAuthExchanged {
            generation,
            seq,
            exchanged: Box::new(BrowserAuthExchangedEvent {
                connection_id: "second".to_owned(),
                saved_connection: true,
                origin: SECOND.to_owned(),
                device_token_name: "App".to_owned(),
                outcome: BrowserAuthExchangeOutcome::VersionMismatch {
                    server: BEHIND.to_owned(),
                    client: CURRENT.to_owned(),
                },
            }),
        })
        .await;
    assert_eq!(offer, Some(InstanceUpgrade::NoSignIn));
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
