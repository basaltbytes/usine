//! An update that the connected instance can't talk to.

use std::sync::atomic::{AtomicBool, Ordering};

use super::reconnect::configure;
use super::*;
use crate::config::PersistedConfig;
use crate::runtime::RuntimeHandle;
use crate::runtime::updates::{UpdaterTestOverride, updater_config};
use crate::updater::platform::PlatformError;
use crate::updater::verify::sha256_hex;
use crate::updater::{
    StageRequest, StagedUpdate, UpdaterConfig, UpdaterSnapshot, UpdaterStageBackend, UpdaterStatus,
};

const OLD_API: &str = "0123456789abcdef";
const NEW_API: &str = "fedcba9876543210";
const VERSION: &str = "0.11.0";

struct Installer;

impl UpdaterStageBackend for Installer {
    fn stage(&self, req: &StageRequest) -> Result<StagedUpdate, PlatformError> {
        let staged_path = req.archive_path.with_file_name("staged");
        std::fs::copy(&req.archive_path, &staged_path).expect("stage");
        Ok(StagedUpdate {
            version: req.version.clone(),
            channel: req.channel.clone(),
            sha256: req.sha256.clone(),
            installed_path: staged_path.clone(),
            staged_path,
            staged_at: "2026-12-31T12:00:00Z".to_owned(),
            notes_url: None,
            needed_contract: req.needed_contract.clone(),
        })
    }

    fn handoff(&self, _: &StagedUpdate, _: bool) -> Result<(), PlatformError> {
        Ok(())
    }
}

/// Offers [`VERSION`], which speaks [`NEW_API`].
async fn spawn_releases() -> String {
    let archive = json!("usine-archive");
    let bytes = archive.to_string();
    let manifest = json!({
        "schema": 1,
        "app": "usine",
        "artifact": "desktop",
        "channel": "stable",
        "release": {
            "version": VERSION,
            "api_contract": NEW_API,
            "targets": {
                "macos-arm64": {
                    "url": "usine.zip",
                    "size": bytes.len(),
                    "sha256": sha256_hex(bytes.as_bytes()),
                }
            }
        }
    });
    let reply = move |req: &RecordedReq| match req.target.as_str() {
        "/stable.json" => MockReply::json(200, manifest.clone()),
        _ => MockReply::json(200, archive.clone()),
    };
    spawn_mock_server(reply).await.0
}

fn instance(contract: &str) -> Arc<Mutex<RemoteServerState>> {
    let state = default_remote_state("0.14.0", "saved");
    state.lock().expect("lock").versions["contract"] = json!(contract);
    state
}

/// Starts the app, connected to the first of `origins`, and checks for updates. The app speaks the
/// API `contract`, or knows only its release.
async fn launch(
    origins: &[&str],
    options: LaunchOptions,
    contract: Option<&'static str>,
) -> (RuntimeHandle, Arc<EventRecorder>, Vec<String>, TempDir) {
    let mut config = PersistedConfig::default();
    for origin in origins.iter().rev() {
        config.upsert_remote_connection((*origin).to_owned(), None);
    }
    let ids = origins.iter().map(|origin| {
        let mut saved = config.connections.iter();
        let saved = saved.find(|connection| connection.origin() == Some(*origin));
        saved.expect("connection").id.clone()
    });
    let ids: Vec<_> = ids.collect();
    config.active_connection_id = ids.first().cloned();
    let (mut cfg, sink, _, tmp) = configure(&config, options, Some("saved"));
    cfg.client_contract = contract;
    let paths = cfg.paths_override.clone().expect("paths");
    cfg.updater_override = Some(UpdaterTestOverride {
        config: UpdaterConfig {
            manifest_base_url: spawn_releases().await,
            ..updater_config(&paths)
        },
        backend: Arc::new(Installer),
        startup_delay: None,
    });
    let handle = start_runtime_with_config(cfg);
    phase(&sink, 0, ServerPhase::Ready).await;
    assert!(handle.send(AppCommand::CheckForUpdates));
    (handle, sink, ids, tmp)
}

async fn phase(sink: &EventRecorder, from: usize, wanted: ServerPhase) {
    sink.wait_for(from, |event| match event {
        BackendEvent::ServerStatusChanged(server) => (server.phase == wanted).then_some(()),
        _ => None,
    })
    .await;
}

async fn updater(
    sink: &EventRecorder,
    from: usize,
    wanted: impl Fn(&UpdaterSnapshot) -> bool,
) -> UpdaterSnapshot {
    sink.wait_for(from, |event| match event {
        BackendEvent::UpdaterChanged(snapshot) if wanted(snapshot) => Some(snapshot.clone()),
        _ => None,
    })
    .await
}

fn ready(snapshot: &UpdaterSnapshot) -> bool {
    matches!(snapshot.status, UpdaterStatus::ReadyToRestart { .. })
}

/// Catches an app that upgrades the instance as a part of its own update.
#[tokio::test]
async fn installing_a_held_update_sends_no_upgrade_request() {
    let state = instance(OLD_API);
    let (origin, requests) = spawn_mock_server(move |req| handle_remote_request(&state, req)).await;
    let (handle, sink, _, _tmp) = launch(&[&origin], LaunchOptions::default(), Some(OLD_API)).await;
    let held = updater(&sink, 0, |snapshot| snapshot.held).await;
    assert!(matches!(held.status, UpdaterStatus::UpdateAvailable { .. }));

    assert!(handle.send(AppCommand::DownloadUpdate));
    assert!(updater(&sink, 0, ready).await.held);
    assert!(handle.send(AppCommand::RestartToUpdate));
    sink.wait_for(0, |event| {
        matches!(event, BackendEvent::UpdaterRestartRequested).then_some(())
    })
    .await;

    handle.shutdown_and_wait();
    let requests = requests.lock().expect("lock");
    let mut upgrades = requests
        .iter()
        .filter(|r| r.target.starts_with("/api/upgrade"));
    assert!(upgrades.all(|request| request.method == "GET"));
}

/// Catches an instance without `GET /api/versions` that counts as no instance.
#[tokio::test]
async fn an_instance_that_does_not_send_its_versions_holds_the_update() {
    let state = instance(OLD_API);
    let (origin, _) = spawn_mock_server(move |req| match req.target.as_str() {
        "/api/versions" => MockReply::json(404, json!({ "message": "Not found" })),
        _ => handle_remote_request(&state, req),
    })
    .await;
    let options = LaunchOptions {
        allow_version_mismatch: true,
        ..LaunchOptions::default()
    };
    let (handle, sink, _, _tmp) = launch(&[&origin], options, Some(OLD_API)).await;
    let held = updater(&sink, 0, |snapshot| snapshot.held).await;
    assert!(matches!(held.status, UpdaterStatus::UpdateAvailable { .. }));
    handle.shutdown_and_wait();
}

/// Switches to an instance that has the API of the update, and that answers only the second
/// attempt. The switch ends in the phase `end`.
async fn switch(contract: Option<&'static str>, end: ServerPhase) {
    let old = instance(OLD_API);
    let (old, _) = spawn_mock_server(move |req| handle_remote_request(&old, req)).await;
    let new = instance(NEW_API);
    let (asked, answer) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let gate = (asked.clone(), answer.clone());
    let restarts = AtomicBool::new(true);
    let (new, _) = spawn_async_mock_server(move |req| {
        let asks_versions = req.target == "/api/versions";
        let restarts = asks_versions && restarts.swap(false, Ordering::SeqCst);
        let reply = match restarts {
            true => MockReply::json(503, json!({ "message": "Restarting" })),
            false => handle_remote_request(&new, &req),
        };
        let (asked, answer) = gate.clone();
        async move {
            if asks_versions && !restarts {
                asked.notify_one();
                answer.notified().await;
            }
            reply
        }
    })
    .await;
    let (handle, sink, ids, _tmp) = launch(&[&old, &new], LaunchOptions::default(), contract).await;
    updater(&sink, 0, |snapshot| snapshot.held).await;

    let from = sink.len();
    let id = ids[1].clone();
    assert!(handle.send(AppCommand::SelectConnection { id }));
    let second_attempt = tokio::time::timeout(EVENT_WAIT, asked.notified()).await;
    second_attempt.expect("a second attempt");
    phase(&sink, from, ServerPhase::Reconnecting).await;
    let released = |event: &BackendEvent| matches!(event, BackendEvent::UpdaterChanged(snapshot) if !snapshot.held);
    assert!(!sink.snapshot()[from..].iter().any(released));

    let answered = sink.len();
    answer.notify_one();
    phase(&sink, answered, end).await;
    assert!(!updater(&sink, answered, ready).await.held);
    handle.shutdown_and_wait();
}

/// Catches an update that goes on before the app knows the API of the next instance, and one that
/// still waits although that instance has its API.
#[tokio::test]
async fn a_switch_releases_the_update_once_the_next_instance_answers() {
    switch(None, ServerPhase::Ready).await;
}

/// Catches an update that still waits for the instance that the operator left, after the next one
/// refused the app.
#[tokio::test]
async fn a_switch_to_an_instance_that_the_app_cannot_talk_to_releases_the_update() {
    switch(Some(OLD_API), ServerPhase::Idle).await;
}
