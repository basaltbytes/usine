use std::collections::HashSet;
use tokio::sync::mpsc;

use super::*;
use crate::api::client::tests::transport::serve;
use crate::config::PersistedConfig;
use crate::runtime::RuntimeHandle;

pub(super) struct Reconnect {
    pub(super) handle: RuntimeHandle,
    pub(super) sink: Arc<EventRecorder>,
    pub(super) store: Arc<MemorySecretStore>,
    _tmp: TempDir,
}

pub(super) fn reconnect(origin: String) -> Reconnect {
    let mut config = PersistedConfig::default();
    config.upsert_remote_connection(origin, None);
    launch(config, LaunchOptions::default(), Some("saved"))
}

pub(super) fn launch(
    config: PersistedConfig,
    options: LaunchOptions,
    token: Option<&str>,
) -> Reconnect {
    let (cfg, sink, store, tmp) = configure(&config, options, token);
    Reconnect {
        handle: start_runtime_with_config(cfg),
        sink,
        store,
        _tmp: tmp,
    }
}

/// Saves `config`, with `token` as the sign-in of each connection, for an app that hasn't started.
pub(super) fn configure(
    config: &PersistedConfig,
    options: LaunchOptions,
    token: Option<&str>,
) -> (
    ActorStartConfig,
    Arc<EventRecorder>,
    Arc<MemorySecretStore>,
    TempDir,
) {
    let tmp = TempDir::new().unwrap();
    let paths = temp_paths(&tmp);
    config.save(&paths.config_file).unwrap();
    let store = Arc::new(MemorySecretStore::persistent());
    if let Some(token) = token {
        for connection in &config.connections {
            let item = token_item(connection.origin().unwrap(), token);
            store
                .set(&format!("connection:{}", connection.id), &item)
                .unwrap();
        }
    }
    let sink = Arc::new(EventRecorder::new());
    let mut cfg = ActorStartConfig::new(options, sink.clone(), store.clone());
    cfg.paths_override = Some(paths);
    cfg.client_version = "0.14.0".to_owned();
    cfg.client_contract = Some("0123456789abcdef");
    (cfg, sink, store, tmp)
}

/// The requests that an attempt to connect with a saved sign-in sends at the same time.
pub(super) const CONNECTION_READS: [&str; 3] =
    ["/api/versions", "/api/auth/info", "/api/auth/session"];

/// The requests that the app sends at the same time once its saved sign-in is accepted.
pub(super) const INITIAL_READS: [&str; 12] = [
    "/api/changes",
    "/api/views/overview",
    "/api/views/desk",
    "/api/tokens",
    "/api/configuration/capabilities",
    "/api/configuration/models",
    "/api/operations",
    "/api/agents",
    "/api/computers",
    "/api/conversations/status",
    "/api/conversations",
    "/api/conversations/unread",
];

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
    expect_reads(&mut requests, &CONNECTION_READS).await;
    versions.notify_one();
    expect_reads(&mut requests, &INITIAL_READS).await;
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
    // The models of the instance reach the app, whose forms suggest them.
    let catalog = app
        .sink
        .wait_for(0, |event| match event {
            BackendEvent::ModelCatalogLoaded(catalog) => Some(catalog.clone()),
            _ => None,
        })
        .await;
    let models = catalog.models("codex").iter();
    let models: Vec<_> = models.map(|model| model.id.as_str()).collect();
    assert_eq!(models, ["gpt-next"]);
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
async fn connected_operations_return_their_request_ids_on_success_and_refusal() {
    let state = default_remote_state("0.14.0", "saved");
    let (origin, _) =
        spawn_mock_server(
            move |req| match (req.method.as_str(), req.target.as_str()) {
                ("POST", "/api/operations/sync") => MockReply::json(
                    200,
                    json!({"code": "synced", "data": {}, "message": "Synced"}),
                ),
                ("POST", "/api/operations/publish") => MockReply::json(
                    403,
                    json!({"code": "access.denied", "data": {}, "message": "Permission denied"}),
                ),
                _ => handle_remote_request(&state, req),
            },
        )
        .await;
    let app = reconnect(origin);
    app.sink
        .wait_for(0, |event| {
            matches!(event, BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready)
                .then_some(())
        })
        .await;

    for (request_id, operation, success) in [(42, "sync", true), (73, "publish", false)] {
        let start = app.sink.len();
        assert!(app.handle.send(AppCommand::CallOperation {
            request_id,
            operation: operation.into(),
            parameters: Default::default(),
            repository: None,
            label: operation.into(),
        }));
        let result = app
            .sink
            .wait_for(start, |event| match event {
                BackendEvent::OperationResult {
                    request_id, result, ..
                } => Some((*request_id, result.is_ok())),
                _ => None,
            })
            .await;
        assert_eq!(result, (request_id, success));
    }
    app.handle.shutdown_and_wait();
}

/// Catches an app that waits for the models forever, and so can't save an agent, because the instance
/// doesn't have them.
#[tokio::test]
async fn a_failed_read_of_the_models_reaches_the_app() {
    let state = default_remote_state("0.14.0", "saved");
    let (origin, _) = spawn_mock_server(move |req| match req.target.as_str() {
        "/api/configuration/models" => MockReply::json(404, json!({})),
        _ => handle_remote_request(&state, req),
    })
    .await;
    let app = reconnect(origin);
    app.sink
        .wait_for(0, |event| {
            matches!(event, BackendEvent::ModelCatalogLoadFailed).then_some(())
        })
        .await;
    app.handle.shutdown_and_wait();
}

pub(super) async fn loopback() -> (String, TcpListener) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    (
        format!("http://{}", listener.local_addr().unwrap()),
        listener,
    )
}

async fn pending_preflight(listener: &TcpListener) -> HashMap<String, TcpStream> {
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut sockets = HashMap::new();
        for _ in 0..3 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = read_request(&mut socket).await.unwrap();
            sockets.insert(req.target, socket);
        }
        sockets
    })
    .await
    .unwrap()
}

async fn reply(socket: &mut TcpStream, status: u16, body: Value) {
    let body = body.to_string();
    let response = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    socket.write_all(response.as_bytes()).await.unwrap();
}

/// Catches a client that `RetryServer` builds again: its request never arrives on a connection
/// that the launch opened before sign-in.
///
/// One launch can't tell. The client also opens a connection when a request starts before the
/// previous one returns to the pool, and uses the one that is ready first.
#[tokio::test]
async fn retry_reuses_the_connection_opened_before_sign_in() {
    for _ in 0..10 {
        let (origin, mut requests) = serve(|request| {
            let body = match request.target.as_str() {
                "/api/versions" => json!({"release":"0.14.0","api":"0.14.0"}),
                _ => json!({"github":true}),
            };
            ("", body.to_string().into_bytes())
        })
        .await;
        let mut config = PersistedConfig::default();
        config.upsert_remote_connection(origin, None);
        let app = launch(config, LaunchOptions::default(), None);
        let reused = tokio::time::timeout(Duration::from_secs(30), async {
            let mut opened = HashSet::new();
            for path in ["/api/versions", "/api/auth/info"] {
                let (connection, request) = requests.recv().await.unwrap();
                assert_eq!(request.target, path);
                opened.insert(connection);
            }
            app.sink
                .wait_for(0, |event| {
                    matches!(event, BackendEvent::SignedOut { .. }).then_some(())
                })
                .await;

            assert!(app.handle.send(AppCommand::RetryServer));
            let (connection, request) = requests.recv().await.unwrap();
            assert_eq!(request.target, "/api/versions");
            opened.contains(&connection)
        })
        .await
        .unwrap();
        app.handle.shutdown_and_wait();
        if reused {
            return;
        }
    }
    panic!("no retry reused a connection");
}

#[tokio::test]
async fn cli_token_wins_over_the_saved_token_for_the_same_origin() {
    let state = default_remote_state("0.14.0", "cli");
    let (origin, requests) = spawn_mock_server(move |req| handle_remote_request(&state, req)).await;
    let mut config = PersistedConfig::default();
    let id = config.upsert_remote_connection(origin.clone(), None);
    let tmp = TempDir::new().unwrap();
    let token_file = tmp.path().join("token");
    std::fs::write(&token_file, "cli").unwrap();
    let app = launch(
        config,
        LaunchOptions {
            origin: Some(origin),
            token_file: Some(token_file),
            ..LaunchOptions::default()
        },
        Some("saved"),
    );

    app.sink
        .wait_for(0, |event| {
            matches!(event, BackendEvent::SessionLoaded(_)).then_some(())
        })
        .await;
    app.handle.shutdown_and_wait();
    let requests = requests.lock().unwrap();
    let session = requests
        .iter()
        .find(|req| req.target == "/api/auth/session")
        .unwrap();
    assert_eq!(session.headers["authorization"], "Bearer cli");
    let item = app.store.get(&format!("connection:{id}")).unwrap();
    assert!(item.unwrap().contains("saved"));
}

#[tokio::test]
async fn late_auth_info_cannot_replace_the_selected_connections_sign_in_options() {
    let (first, listener) = loopback().await;
    let state = default_remote_state("0.14.0", "saved");
    let (second, _) = spawn_mock_server(move |req| handle_remote_request(&state, req)).await;
    let mut config = PersistedConfig::default();
    let id = config.upsert_remote_connection(second.clone(), None);
    config.upsert_remote_connection(first, None);
    let app = launch(config, LaunchOptions::default(), Some("saved"));
    let mut pending = pending_preflight(&listener).await;
    reply(
        pending.get_mut("/api/versions").unwrap(),
        200,
        json!({"release":"0.14.0","api":"0.14.0"}),
    )
    .await;
    app.sink
        .wait_for(0, |event| {
            matches!(event, BackendEvent::VersionsLoaded(_)).then_some(())
        })
        .await;

    assert!(app.handle.send(AppCommand::SelectConnection { id }));
    app.sink
        .wait_for(0, |event| {
            matches!(event, BackendEvent::ServerStatusChanged(snap)
                if snap.phase == ServerPhase::Ready && snap.url.as_ref() == Some(&second)
            )
            .then_some(())
        })
        .await;
    app.sink
        .wait_for(0, |event| {
            matches!(event, BackendEvent::AuthInfoLoaded(_)).then_some(())
        })
        .await;

    let info = pending.get_mut("/api/auth/info").unwrap();
    reply(
        info,
        200,
        json!({"github":false,"uiUrl":"https://old.example.com"}),
    )
    .await;
    // The detached read holds the last client for the first origin until it handles the reply.
    let bytes = tokio::time::timeout(Duration::from_secs(30), info.read(&mut [0]))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bytes, 0);
    app.handle.shutdown_and_wait();
    for event in app.sink.snapshot() {
        if let BackendEvent::AuthInfoLoaded(info) = event {
            assert_eq!(info.ui_url.as_deref(), Some("https://ui.example.com"));
        }
    }
}

#[tokio::test]
async fn incompatible_version_takes_priority_over_rejected_saved_session() {
    let (origin, listener) = loopback().await;
    let mut config = PersistedConfig::default();
    let id = config.upsert_remote_connection(origin, None);
    let app = launch(config, LaunchOptions::default(), Some("saved"));
    let mut pending = pending_preflight(&listener).await;
    reply(
        pending.get_mut("/api/auth/session").unwrap(),
        401,
        json!({"code":"auth.unauthenticated","data":{},"message":"Token revoked or expired"}),
    )
    .await;
    reply(
        pending.get_mut("/api/versions").unwrap(),
        200,
        json!({"release":"0.15.0","api":"0.15.0"}),
    )
    .await;
    let mut mismatched = false;
    app.sink
        .wait_for(0, |event| match event {
            BackendEvent::VersionGateChanged(VersionGateState::Mismatched { server, client })
                if server == "0.15.0" && client == "0.14.0" =>
            {
                mismatched = true;
                None
            }
            BackendEvent::ServerStatusChanged(snap)
                if mismatched && snap.phase == ServerPhase::Idle =>
            {
                Some(())
            }
            _ => None,
        })
        .await;
    app.handle.shutdown_and_wait();
    let item = app.store.get(&format!("connection:{id}")).unwrap();
    assert!(item.unwrap().contains("saved"));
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
