use std::collections::HashSet;
use tokio::sync::mpsc;

use super::*;
use crate::runtime::RuntimeHandle;

struct Reconnect {
    handle: RuntimeHandle,
    sink: Arc<EventRecorder>,
    store: Arc<MemorySecretStore>,
    key: String,
    _tmp: TempDir,
}

fn reconnect(origin: String) -> Reconnect {
    let tmp = TempDir::new().unwrap();
    let paths = temp_paths(&tmp);
    let mut config = crate::config::PersistedConfig::default();
    let id = config.upsert_remote_connection(origin, None);
    config.save(&paths.config_file).unwrap();
    let key = format!("connection:{id}");
    let store = Arc::new(MemorySecretStore::persistent());
    store.set(&key, "saved").unwrap();
    let sink = Arc::new(EventRecorder::new());
    let mut cfg = ActorStartConfig::new(LaunchOptions::default(), sink.clone(), store.clone());
    cfg.paths_override = Some(paths);
    cfg.client_version = "0.14.0".to_owned();
    cfg.client_contract = Some("0123456789abcdef");
    let handle = start_runtime_with_config(cfg);
    Reconnect {
        handle,
        sink,
        store,
        key,
        _tmp: tmp,
    }
}

async fn expect_reads(requests: &mut mpsc::UnboundedReceiver<String>, paths: &[&str]) {
    let mut missing: HashSet<_> = paths.iter().copied().collect();
    let received = tokio::time::timeout(Duration::from_secs(30), async {
        while !missing.is_empty() {
            let path = requests.recv().await.unwrap();
            assert!(missing.remove(path.as_str()), "unexpected request {path}");
        }
    })
    .await;
    assert!(received.is_ok(), "missing requests {missing:?}");
}

#[tokio::test]
async fn saved_session_starts_all_initial_reads_before_overview_or_auth_info_returns() {
    let state = default_remote_state("0.14.1", "saved");
    state.lock().unwrap().versions["contract"] = json!("0123456789abcdef");
    let (tx, mut requests) = mpsc::unbounded_channel();
    let versions = Arc::new(Notify::new());
    let overview = Arc::new(Notify::new());
    let info = Arc::new(Notify::new());
    let (origin, recorded) = spawn_async_mock_server({
        let versions = versions.clone();
        let overview = overview.clone();
        let info = info.clone();
        move |req| {
            let gate = match req.target.as_str() {
                "/api/versions" => Some(versions.clone()),
                "/api/views/overview" => Some(overview.clone()),
                "/api/auth/info" => Some(info.clone()),
                _ => None,
            };
            let reply = handle_remote_request(&state, &req);
            tx.send(req.target).unwrap();
            async move {
                if let Some(gate) = gate {
                    gate.notified().await;
                }
                reply
            }
        }
    })
    .await;

    let app = reconnect(origin);
    expect_reads(
        &mut requests,
        &["/api/versions", "/api/auth/info", "/api/auth/session"],
    )
    .await;
    versions.notify_one();
    expect_reads(
        &mut requests,
        &[
            "/api/changes",
            "/api/views/overview",
            "/api/views/desk",
            "/api/tokens",
            "/api/configuration/capabilities",
            "/api/operations",
            "/api/agents",
            "/api/conversations/status",
            "/api/conversations",
            "/api/conversations/unread",
        ],
    )
    .await;
    overview.notify_one();
    info.notify_one();
    app.sink
        .wait_for(0, |event| {
            matches!(event, BackendEvent::OverviewLoaded(_)).then_some(())
        })
        .await;
    app.sink
        .wait_for(0, |event| {
            matches!(event, BackendEvent::AuthInfoLoaded(_)).then_some(())
        })
        .await;
    app.handle.shutdown_and_wait();
    for req in recorded.lock().unwrap().iter() {
        if req.target != "/api/versions" {
            assert_eq!(req.headers["x-usine-api-version"], "0123456789abcdef");
        }
        let public = matches!(req.target.as_str(), "/api/versions" | "/api/auth/info");
        assert_eq!(
            req.headers.contains_key("authorization"),
            !public,
            "{}",
            req.target
        );
    }
}

#[tokio::test]
async fn incompatible_version_takes_priority_over_rejected_saved_session() {
    let state = default_remote_state("0.15.0", "different-token");
    let session = Arc::new(Notify::new());
    let (origin, _) = spawn_async_mock_server(move |req| {
        let session = session.clone();
        let reply = handle_remote_request(&state, &req);
        async move {
            match req.target.as_str() {
                "/api/versions" => session.notified().await,
                "/api/auth/session" => session.notify_one(),
                _ => {}
            }
            reply
        }
    })
    .await;
    let app = reconnect(origin);
    app.sink
        .wait_for(0, |event| {
            matches!(event,
                BackendEvent::VersionGateChanged(VersionGateState::Mismatched { server, client })
                if server == "0.15.0" && client == "0.14.0"
            )
            .then_some(())
        })
        .await;
    app.handle.shutdown_and_wait();
    assert_eq!(app.store.get(&app.key).unwrap().as_deref(), Some("saved"));
    assert!(!app.sink.snapshot().iter().any(|event| matches!(
        event,
        BackendEvent::SignedOut { .. } | BackendEvent::SessionLoaded(_)
    )));
}

#[tokio::test]
async fn release_only_server_can_reject_the_initial_fingerprint_and_still_connect() {
    let state = default_remote_state("0.14.0", "saved");
    let (origin, _) = spawn_mock_server(move |req| {
        if req
            .headers
            .get("x-usine-api-version")
            .is_some_and(|version| version != "0.14.0")
        {
            return MockReply::json(
                426,
                json!({
                    "code": "api.version_mismatch",
                    "message": "Expected release",
                    "data": { "server": "0.14.0", "client": "0123456789abcdef" }
                }),
            );
        }
        handle_remote_request(&state, req)
    })
    .await;
    let app = reconnect(origin);
    app.sink
        .wait_for(0, |event| {
            matches!(event,
                BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
            )
            .then_some(())
        })
        .await;
    app.sink
        .wait_for(0, |event| {
            matches!(event, BackendEvent::AuthInfoLoaded(_)).then_some(())
        })
        .await;
    app.handle.shutdown_and_wait();
}
