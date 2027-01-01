//! The upgrade of an instance that is one build behind the app.

use tokio::sync::mpsc;

use super::reconnect::launch;
use super::restart::{ClockedApp, configure_signed_in, token};
use super::*;
use crate::api::client::UsineClient;
use crate::commands::{InstanceUpgrade, UpgradePhase};
use crate::config::PersistedConfig;
use crate::runtime::actor::RuntimeActor;
use crate::runtime::actor::tests::test_actor_at;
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
    /// The answer to `GET /api/versions` when it isn't the one of the release that runs.
    versions: Arc<Mutex<Option<(u16, Value)>>>,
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
        let versions = Arc::new(Mutex::new(None));
        let named_versions = versions.clone();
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
                ("GET", "/api/versions") => {
                    let other: Option<(u16, Value)> = named_versions.lock().unwrap().clone();
                    match other {
                        Some((code, body)) => MockReply::json(code, body),
                        None => handle_remote_request(&served, req),
                    }
                }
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
            versions,
            status,
            request,
            origin,
            received,
        }
    }

    fn answer_read(&self, code: u16, body: Value) {
        *self.status.lock().unwrap() = (code, body);
    }

    fn answer_versions(&self, answer: Option<(u16, Value)>) {
        *self.versions.lock().unwrap() = answer;
    }

    fn run_release(&self, release: &str) {
        self.remote.lock().unwrap().versions["release"] = json!(release);
    }

    /// Names `CURRENT` in the read of the versions, whatever release refuses the other requests.
    fn advertise_current(&self) {
        let mut versions = self.remote.lock().unwrap().versions.clone();
        versions["release"] = json!(CURRENT);
        versions["api"] = json!(CURRENT);
        self.answer_versions(Some((200, versions)));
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

/// Returns the states after the events before `from`.
fn upgrades(sink: &EventRecorder, from: usize) -> Vec<InstanceUpgrade> {
    let events = sink.snapshot().into_iter().skip(from);
    events
        .filter_map(|event| match event {
            BackendEvent::InstanceUpgradeChanged(state) => Some(state),
            _ => None,
        })
        .collect()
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

/// Catches a request without an answer that hides a failure when no upgrade started, and one whose
/// error replaces the failure of the upgrade that it did start.
#[tokio::test(start_paused = true)]
async fn a_request_without_an_answer_is_the_failure_only_when_no_upgrade_started() {
    let idle = upgrade_view("idle", None);
    let instance = Instance::start().await;
    *instance.request.lock().unwrap() = (504, json!({}), idle.clone());
    let app = ClockedApp::launch(&[&instance.origin]);
    let InstanceUpgrade::Failed { message } = app.confirmed().await else {
        panic!("the request failed");
    };
    assert!(message.contains("504"), "{message}");

    let instance = Instance::start().await;
    *instance.request.lock().unwrap() = (504, json!({}), installing());
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.confirmed().await, running());
    instance.answer_read(200, idle);
    let rolled_back = failed("Upgrade from 0.13.9 to 0.14.0 failed");
    assert_eq!(app.polled().await, rolled_back);
}

/// Catches an app that forgets the sign-in, or blames the role of the member, because a proxy
/// refused the read of the versions, which carries no sign-in.
#[tokio::test(start_paused = true)]
async fn a_refused_read_of_the_versions_keeps_the_sign_in() {
    for code in [401, 403] {
        let instance = Instance::start().await;
        let app = ClockedApp::launch(&[&instance.origin]);
        assert_eq!(app.confirmed().await, running());
        let saved = app.saved_item(0);
        assert!(saved.is_some());
        let upgrading = app.sink.len();
        instance.answer_versions(Some((code, error("proxy.refused", "No"))));
        app.advance(2).await;
        let_requests_arrive().await;
        assert_eq!(upgrades(&app.sink, upgrading), []);
        assert_eq!(app.saved_item(0), saved);

        // The app still follows the upgrade.
        instance.answer_versions(None);
        instance.run_release(CURRENT);
        app.advance(2).await;
        app.wait_for_phase(upgrading, ServerPhase::Ready).await;
    }
}

/// Catches an instance that the app can't upgrade because a rollback came between the check of its
/// version and the one of the session.
#[tokio::test(start_paused = true)]
async fn an_instance_that_the_session_check_finds_too_old_can_be_upgraded() {
    let instance = Instance::start().await;
    instance.advertise_current();
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.next_upgrade(0).await, InstanceUpgrade::Available);
    let asked = app.after(AppCommand::ReadInstanceUpgrade).await;
    assert_eq!(asked, confirmation());
    assert_eq!(instance.upgraders(), [format!("Bearer {}", token(0))]);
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

/// Writes a command-line token to `folder`, and returns the options to launch the app with it for
/// `origin`.
fn cli_token(folder: &TempDir, origin: &str) -> LaunchOptions {
    let token_file = folder.path().join("token");
    std::fs::write(&token_file, "cli").unwrap();
    LaunchOptions {
        origin: Some(origin.to_owned()),
        token_file: Some(token_file),
        ..LaunchOptions::default()
    }
}

/// The request that tells the app that the instance is too old.
#[derive(Clone, Copy, Debug)]
enum FoundBy {
    VersionRead,
    SessionCheck,
    LaterRequest,
}

/// Catches an upgrade, or the refusal of its sign-in, that goes to the active connection of the file
/// instead of the one that the command line names. This includes the saved sign-in of one instance
/// that the app sends to the other.
#[tokio::test(start_paused = true)]
async fn a_command_line_token_keeps_the_upgrade_on_its_own_connection() {
    for found_by in [
        FoundBy::VersionRead,
        FoundBy::SessionCheck,
        FoundBy::LaterRequest,
    ] {
        let active = Instance::start().await;
        let named = Instance::start_for("cli").await;
        let refusal = error("auth.unauthenticated", "Sign in");
        *named.request.lock().unwrap() = (401, refusal, Value::Null);
        match found_by {
            FoundBy::VersionRead => {}
            FoundBy::SessionCheck => named.advertise_current(),
            FoundBy::LaterRequest => named.run_release(CURRENT),
        }
        let folder = TempDir::new().unwrap();
        let options = cli_token(&folder, &named.origin);
        let app = ClockedApp::launch_with(&[&active.origin, &named.origin], options);
        let kept = app.saved_item(0);
        assert!(kept.is_some());
        if matches!(found_by, FoundBy::LaterRequest) {
            app.wait_for_phase(0, ServerPhase::Ready).await;
            named.run_release(BEHIND);
            app.commands.send(AppCommand::RefreshAll).unwrap();
        }

        let refused = app.confirmed().await;
        assert_eq!(refused, InstanceUpgrade::NoSignIn, "{found_by:?}");
        let own = format!("Bearer {}", token(1));
        assert_eq!(named.upgraders(), [own.clone(), own], "{found_by:?}");
        assert!(active.upgrade_calls().is_empty(), "{found_by:?}");
        let_requests_arrive().await;
        assert_eq!(app.saved_item(0), kept, "{found_by:?}");
        assert_eq!(app.saved_item(1), None, "{found_by:?}");
    }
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
        let app = launch(config, cli_token(&folder, &instance.origin), Some("saved"));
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
    let app = launch(config, cli_token(&folder, &instance.origin), None);
    let offer = next_offer(&app.sink, 0).await;
    assert_eq!(offer, InstanceUpgrade::NoSignIn);
    assert!(app.handle.send(AppCommand::ReadInstanceUpgrade));
    let_requests_arrive().await;
    app.handle.shutdown_and_wait();
    assert!(instance.upgrade_calls().is_empty());
}

/// The actor of an app of release `CURRENT`, whose commands and events a test hands to it.
struct Actor {
    actor: RuntimeActor,
    sink: Arc<EventRecorder>,
    /// The saved connections, in the order of the origins.
    connections: Vec<String>,
    _steps: mpsc::UnboundedReceiver<InternalEvent>,
    _tmp: TempDir,
}

impl Actor {
    /// Saves a connection to each of `origins`, signed in with its `token`. None is selected.
    fn new(origins: &[&str]) -> Self {
        let saved = configure_signed_in(origins, LaunchOptions::default());
        let paths = saved.cfg.paths_override.unwrap();
        let (mut actor, steps) = test_actor_at(paths, saved.sink.clone());
        actor.secret_store = saved.cfg.secret_store;
        actor.client_version = CURRENT.to_owned();
        Self {
            actor,
            sink: saved.sink,
            connections: saved.connections,
            _steps: steps,
            _tmp: saved.tmp,
        }
    }

    /// Connects to connection `index`, and returns the state that this leads to.
    async fn select(&mut self, index: usize) -> Option<InstanceUpgrade> {
        let seen = self.sink.len();
        let id = self.connections[index].clone();
        let (_commands, mut received) = mpsc::unbounded_channel();
        let command = AppCommand::SelectConnection { id };
        assert!(self.actor.handle_command(command, &mut received).await);
        self.last_upgrade(seen)
    }

    /// Handles `event`, and returns the state that it leads to.
    async fn handle(&mut self, event: InternalEvent) -> Option<InstanceUpgrade> {
        let seen = self.sink.len();
        let (_commands, mut received) = mpsc::unbounded_channel();
        assert!(self.actor.handle_internal(event, &mut received).await);
        self.last_upgrade(seen)
    }

    fn last_upgrade(&self, from: usize) -> Option<InstanceUpgrade> {
        upgrades(&self.sink, from).pop()
    }
}

/// Catches an answer of one instance that shows on the screen of the next one.
#[tokio::test]
async fn a_late_answer_does_not_change_the_upgrade_of_another_instance() {
    let first = Instance::start().await;
    let second = Instance::start_for(&token(1)).await;
    let mut app = Actor::new(&[&first.origin, &second.origin]);
    assert_eq!(app.select(0).await, Some(InstanceUpgrade::Available));
    let left = app.actor.current_gen();
    assert_eq!(app.select(1).await, Some(InstanceUpgrade::Available));

    let not_admin = |generation| InternalEvent::InstanceUpgradeStep {
        generation,
        step: UpgradeStep::Show(InstanceUpgrade::NotAdmin),
    };
    assert_eq!(app.handle(not_admin(left)).await, None);
    let own = app.handle(not_admin(app.actor.current_gen())).await;
    assert_eq!(own, Some(InstanceUpgrade::NotAdmin));
}

/// Catches an upgrade through the server that the app itself starts and stops.
#[tokio::test]
async fn a_local_instance_offers_no_upgrade() {
    let folder = TempDir::new().unwrap();
    let paths = temp_paths(&folder);
    let sink = Arc::new(EventRecorder::new());
    let (mut actor, _steps) = test_actor_at(paths, sink.clone());
    actor.client_version = CURRENT.to_owned();
    let local = UsineClient::new("http://127.0.0.1:4190", "admin").unwrap();
    actor.client = Some(Arc::new(local));
    let mismatch = InternalEvent::VersionMismatch {
        generation: actor.current_gen(),
        server: BEHIND.to_owned(),
        client: CURRENT.to_owned(),
    };
    let (_commands, mut received) = mpsc::unbounded_channel();
    assert!(actor.handle_internal(mismatch, &mut received).await);
    assert_eq!(next_offer(&sink, 0).await, InstanceUpgrade::NoSignIn);
}

/// Catches an upgrade of the connected instance when a sign-in to another one finds that one too
/// old.
#[tokio::test]
async fn a_sign_in_to_an_older_instance_does_not_offer_to_upgrade_the_connected_one() {
    let connected = Instance::start().await;
    connected.run_release(CURRENT);
    let older = Instance::start_for(&token(1)).await;
    let mut app = Actor::new(&[&connected.origin, &older.origin]);
    assert_eq!(app.select(0).await, None);
    assert!(app.actor.client.is_some());

    let exchanged = InternalEvent::BrowserAuthExchanged {
        generation: app.actor.current_gen(),
        seq: app.actor.browser_auth_seq,
        exchanged: Box::new(BrowserAuthExchangedEvent {
            connection_id: app.connections[1].clone(),
            saved_connection: true,
            origin: older.origin.clone(),
            device_token_name: "App".to_owned(),
            outcome: BrowserAuthExchangeOutcome::VersionMismatch {
                server: BEHIND.to_owned(),
                client: CURRENT.to_owned(),
            },
        }),
    };
    let offer = app.handle(exchanged).await;
    assert_eq!(offer, Some(InstanceUpgrade::NoSignIn));
}

/// Catches a screen without buttons that stays when the instance doesn't come back, and one that
/// goes away because of an earlier outage that ended.
#[tokio::test(start_paused = true)]
async fn an_instance_that_stays_away_is_checked_again() {
    let instance = Instance::start().await;
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.confirmed().await, running());
    let away = app.sink.len();
    for (seconds, code, body) in [
        (200, 502, json!({})),
        (2, 200, installing()),
        (102, 502, json!({})),
    ] {
        instance.answer_read(code, body);
        app.advance(seconds).await;
        let_requests_arrive().await;
        assert!(!checked_again(&app, away));
    }
    app.advance(200).await;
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

/// Catches an upgrade that a confirmation still starts after the operator signed out.
#[tokio::test(start_paused = true)]
async fn signing_out_ends_the_upgrade() {
    let instance = Instance::start().await;
    let app = ClockedApp::launch(&[&instance.origin]);
    assert_eq!(app.next_upgrade(0).await, InstanceUpgrade::Available);
    let asked = app.after(AppCommand::ReadInstanceUpgrade).await;
    assert_eq!(asked, confirmation());
    let sign_out = AppCommand::SignOut {
        revoke_remote: false,
    };
    assert_eq!(app.after(sign_out).await, InstanceUpgrade::NoSignIn);
    app.commands.send(AppCommand::UpgradeInstance).unwrap();
    let_requests_arrive().await;
    assert_eq!(instance.requests(), 0);
}
