use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;

use crate::EVENT_WAIT;
use crate::api::types::{AuthInfoView, SetupIdentityOutcome};
use crate::auth_flow::challenge_for_verifier;
use crate::commands::{
    AppCommand, BackendEvent, BrowserAuthState, EventSink, ServerPhase, SetupManifestState,
};
use crate::config::{DesktopPaths, LaunchOptions};
use crate::keychain::{KeychainStatus, MemorySecretStore, SecretStore};
use crate::runtime::{ActorStartConfig, start_runtime_with_config};
use crate::test_clock::loopback_delay;
use crate::version_gate::VersionGateState;

// ---------------------------------------------------------------------------
// Test Event Sink & Mock HTTP/SSE Server Harness
// ---------------------------------------------------------------------------

/// How long the mock server keeps a stream open: past every wait, so that no reconnect can
/// satisfy one.
const SSE_HOLD: Duration = Duration::from_secs(300);

struct EventRecorder {
    events: Mutex<Vec<BackendEvent>>,
    notify: Notify,
}

impl EventRecorder {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
            notify: Notify::new(),
        }
    }

    fn snapshot(&self) -> Vec<BackendEvent> {
        self.events.lock().expect("lock").clone()
    }

    fn len(&self) -> usize {
        self.events.lock().expect("lock").len()
    }

    async fn wait_for<F, T>(&self, from_idx: usize, mut predicate: F) -> T
    where
        F: FnMut(&BackendEvent) -> Option<T>,
    {
        let deadline = tokio::time::Instant::now() + EVENT_WAIT;
        let mut cursor = from_idx;
        loop {
            // Created before the scan, so that it also hears an event that lands during the scan.
            let emitted = self.notify.notified();
            {
                let guard = self.events.lock().expect("lock");
                while cursor < guard.len() {
                    if let Some(found) = predicate(&guard[cursor]) {
                        return found;
                    }
                    cursor += 1;
                }
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for expected BackendEvent; seen events: {:?}",
                self.snapshot()
            );
            drop(tokio::time::timeout(remaining, emitted).await);
        }
    }
}

impl EventSink for EventRecorder {
    fn emit(&self, event: BackendEvent) {
        self.events.lock().expect("lock").push(event);
        self.notify.notify_waiters();
    }
}

#[derive(Clone, Debug)]
pub(super) struct RecordedReq {
    pub(super) method: String,
    pub(super) target: String,
    pub(super) headers: HashMap<String, String>,
    body: String,
}

pub(super) enum MockReply {
    Json { status: u16, body: Value },
    Sse { body: String, keep_open: bool },
}

impl MockReply {
    fn json(status: u16, body: Value) -> Self {
        Self::Json { status, body }
    }
}

async fn spawn_mock_server<F>(handler: F) -> (String, Arc<Mutex<Vec<RecordedReq>>>)
where
    F: Fn(&RecordedReq) -> MockReply + Send + Sync + 'static,
{
    spawn_async_mock_server(move |req| std::future::ready(handler(&req))).await
}

pub(super) async fn spawn_async_mock_server<F, Fut>(
    handler: F,
) -> (String, Arc<Mutex<Vec<RecordedReq>>>)
where
    F: Fn(RecordedReq) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = MockReply> + Send,
{
    serve_mock(
        TcpListener::bind("127.0.0.1:0").await.expect("bind"),
        handler,
    )
}

fn serve_mock<F, Fut>(listener: TcpListener, handler: F) -> (String, Arc<Mutex<Vec<RecordedReq>>>)
where
    F: Fn(RecordedReq) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = MockReply> + Send,
{
    let port = listener.local_addr().expect("addr").port();
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let recorded_clone = Arc::clone(&recorded);
    let handler = Arc::new(handler);

    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let recorded = Arc::clone(&recorded_clone);
            let handler = Arc::clone(&handler);
            tokio::spawn(async move {
                let Some(req) = read_request(&mut socket).await else {
                    return;
                };
                recorded.lock().expect("lock").push(req.clone());
                loopback_delay().await;
                send_reply(&mut socket, handler(req).await).await;
            });
        }
    });

    (format!("http://127.0.0.1:{port}"), recorded)
}

async fn send_reply(socket: &mut TcpStream, reply: MockReply) {
    match reply {
        MockReply::Json { status, body } => {
            let body_str = body.to_string();
            let resp = format!(
                "HTTP/1.1 {status} OK\r\n\
                 Content-Type: application/json\r\n\
                 Content-Length: {}\r\n\
                 Connection: close\r\n\r\n\
                 {body_str}",
                body_str.len()
            );
            drop(socket.write_all(resp.as_bytes()).await);
        }
        MockReply::Sse { body, keep_open } => {
            let head = format!(
                "HTTP/1.1 200 OK\r\n\
                 Content-Type: text/event-stream\r\n\
                 Cache-Control: no-store\r\n\
                 Connection: close\r\n\r\n\
                 {body}"
            );
            if socket.write_all(head.as_bytes()).await.is_err() {
                return;
            }
            if keep_open {
                tokio::time::sleep(SSE_HOLD).await;
            }
        }
    }
}

async fn read_request(socket: &mut TcpStream) -> Option<RecordedReq> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = socket.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let mut lines = head.split("\r\n");
    let first = lines.next()?;
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();

    let mut headers = HashMap::new();
    let mut content_length = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_owned();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }

    let body_start = header_end + 4;
    while buf.len() < body_start + content_length {
        let n = socket.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body = String::from_utf8_lossy(&buf[body_start..body_start + content_length]).into_owned();
    Some(RecordedReq {
        method,
        target,
        headers,
        body,
    })
}

fn temp_paths(tmp: &TempDir) -> DesktopPaths {
    DesktopPaths::from_roots(
        tmp.path().join("config"),
        tmp.path().join("cache"),
        tmp.path().join("data"),
        tmp.path().join("default-instance"),
    )
}

fn dir_contains_text(dir: &Path, needle: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if dir_contains_text(&path, needle) {
                return true;
            }
        } else if let Ok(raw) = std::fs::read_to_string(&path)
            && raw.contains(needle)
        {
            return true;
        }
    }
    false
}

/// The keychain item of a connection that signed in to `origin`.
fn token_item(origin: &str, token: &str) -> String {
    json!({ "origin": origin, "token": token }).to_string()
}

pub(super) fn default_remote_state(release: &str, token: &str) -> Arc<Mutex<RemoteServerState>> {
    Arc::new(Mutex::new(RemoteServerState {
        versions: json!({
            "release": release,
            "api": release,
            "major": null,
            "revision": null,
            "minimumClientRevision": null
        }),
        auth_info: json!({ "github": true, "uiUrl": "https://ui.example.com" }),
        valid_token: Some(token.to_owned()),
        last_challenge: None,
        last_return_to: None,
        last_token_name: None,
        request_counter: 0,
        sse_frames:
            "id: 1\nevent: change\ndata: {\"revision\":1,\"reset\":true,\"changes\":[]}\n\n"
                .to_owned(),
        force_426_mid_session: false,
        sign_out_calls: 0,
    }))
}

pub(super) struct RemoteServerState {
    versions: Value,
    auth_info: Value,
    valid_token: Option<String>,
    last_challenge: Option<String>,
    last_return_to: Option<String>,
    last_token_name: Option<String>,
    request_counter: u64,
    sse_frames: String,
    force_426_mid_session: bool,
    sign_out_calls: usize,
}

pub(super) fn handle_remote_request(
    state: &Arc<Mutex<RemoteServerState>>,
    req: &RecordedReq,
) -> MockReply {
    let mut st = state.lock().expect("lock");
    match (req.method.as_str(), req.target.as_str()) {
        ("GET", "/api/versions") => MockReply::json(200, st.versions.clone()),
        ("GET", "/api/auth/info") => MockReply::json(200, st.auth_info.clone()),
        ("POST", "/api/auth/app/requests") => {
            let parsed: Value = serde_json::from_str(&req.body).expect("app request json");
            st.last_challenge = parsed
                .get("challenge")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            st.last_return_to = parsed
                .get("returnTo")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            st.last_token_name = parsed
                .get("name")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            st.request_counter += 1;
            MockReply::json(
                200,
                json!({ "request": format!("req-{}", st.request_counter) }),
            )
        }
        ("POST", "/api/auth/app/token") => {
            let parsed: Value = serde_json::from_str(&req.body).expect("app token json");
            let code = parsed.get("code").and_then(Value::as_str).unwrap_or("");
            let verifier = parsed.get("verifier").and_then(Value::as_str).unwrap_or("");
            let expected_challenge = st.last_challenge.as_deref().unwrap_or("");
            if code.starts_with("good") && challenge_for_verifier(verifier) == expected_challenge {
                let tok = st
                    .valid_token
                    .clone()
                    .unwrap_or_else(|| "issued_tok".to_owned());
                MockReply::json(200, json!({ "token": tok }))
            } else {
                MockReply::json(
                    401,
                    json!({
                        "code": "auth.app_code_refused",
                        "data": {},
                        "message": "Invalid PKCE verifier or code"
                    }),
                )
            }
        }
        _ => {
            if st.force_426_mid_session {
                return MockReply::json(
                    426,
                    json!({
                        "code": "api.version_mismatch",
                        "data": { "server": "0.99.0", "client": req.headers.get("x-usine-api-version") },
                        "message": "Server upgraded mid-session"
                    }),
                );
            }
            let expected_auth = st.valid_token.as_ref().map(|t| format!("Bearer {t}"));
            let actual_auth = req.headers.get("authorization").cloned();
            if expected_auth.is_none() || actual_auth != expected_auth {
                return MockReply::json(
                    401,
                    json!({
                        "code": "auth.unauthenticated",
                        "data": {},
                        "message": "Token revoked or expired"
                    }),
                );
            }
            match (req.method.as_str(), req.target.as_str()) {
                ("GET", "/api/auth/session") => MockReply::json(
                    200,
                    json!({
                        "member": { "id": 7, "login": "octocat" },
                        "permissions": [{ "permission": "admin", "scope": { "_tag": "Instance" } }],
                        "csrf": "csrf-1"
                    }),
                ),
                ("GET", "/api/tokens") => {
                    let name = st
                        .last_token_name
                        .clone()
                        .unwrap_or_else(|| "usine desktop".to_owned());
                    MockReply::json(
                        200,
                        json!([
                            {
                                "id": "tok-browser-1",
                                "name": "Browser",
                                "createdAt": 1_700_000_000_000i64,
                                "lastUsedAt": 1_700_000_000_100i64,
                                "kind": "session",
                                "scopes": []
                            },
                            {
                                "id": "tok-device-current",
                                "name": name,
                                "createdAt": 1_700_000_001_000i64,
                                "lastUsedAt": 1_700_000_005_000i64,
                                "kind": "device",
                                "scopes": [{ "permission": "admin", "scope": { "_tag": "Instance" } }]
                            }
                        ]),
                    )
                }
                ("POST", "/api/auth/sign-out") => {
                    st.sign_out_calls += 1;
                    st.valid_token = None;
                    MockReply::json(200, json!({ "ok": true }))
                }
                ("GET", "/api/views/overview") | ("GET", "/api/views/navigation") => {
                    MockReply::json(200, json!({ "_tag": "Ready", "webPages": "full" }))
                }
                ("GET", "/api/views/attention") => {
                    MockReply::json(200, json!({ "needsYou": [], "dismissedNeeds": [] }))
                }
                ("GET", "/api/views/desk") => MockReply::json(200, json!({})),
                ("GET", "/api/configuration/capabilities") => MockReply::json(200, json!({})),
                ("GET", "/api/configuration/models") => {
                    let model = json!({ "id": "gpt-next", "label": "GPT Next", "options": [] });
                    MockReply::json(
                        200,
                        json!({ "codex": { "options": [], "models": [model] } }),
                    )
                }
                ("GET", "/api/operations") | ("GET", "/api/agents") => {
                    MockReply::json(200, json!([]))
                }
                ("GET", "/api/conversations/status") => {
                    MockReply::json(200, json!({ "ready": false }))
                }
                ("GET", "/api/conversations") => {
                    MockReply::json(200, json!({ "conversations": [] }))
                }
                ("GET", "/api/changes") => MockReply::Sse {
                    body: st.sse_frames.clone(),
                    keep_open: true,
                },
                _ => MockReply::json(200, json!({ "ok": true })),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 1. Keychain persistence, unavailable fallback & Connections Manager
// ---------------------------------------------------------------------------

#[tokio::test]
async fn keychain_persistence_reconnects_after_restart_and_unavailable_falls_back_to_memory() {
    let token = "usine_secret_remote_token_999";
    let state = default_remote_state("0.14.0", token);
    let state_for_server = Arc::clone(&state);
    let (origin, _reqs) =
        spawn_mock_server(move |req| handle_remote_request(&state_for_server, req)).await;

    // --- Part A: Persistent SecretStore ---
    let tmp = TempDir::new().expect("temp dir");
    let paths = temp_paths(&tmp);
    let persistent_store = Arc::new(MemorySecretStore::persistent());

    {
        let sink = Arc::new(EventRecorder::new());
        let mut cfg = ActorStartConfig::new(
            LaunchOptions {
                origin: Some(origin.clone()),
                ..LaunchOptions::default()
            },
            sink.clone(),
            Arc::clone(&persistent_store) as Arc<dyn SecretStore>,
        );
        cfg.paths_override = Some(paths.clone());
        cfg.client_version = "0.14.0".to_owned();
        let handle = start_runtime_with_config(cfg);

        // Frame 1 emits ConnectionsUpdated with Available keychain status.
        let (conns, status) = sink
            .wait_for(0, |ev| match ev {
                BackendEvent::ConnectionsUpdated {
                    connections,
                    keychain_status,
                    ..
                } => Some((connections.clone(), keychain_status.clone())),
                _ => None,
            })
            .await;
        assert_eq!(status, KeychainStatus::Available);
        let remote_id = conns
            .iter()
            .find(|c| c.origin() == Some(origin.as_str()))
            .expect("remote connection saved")
            .id
            .clone();

        // Reject cleartext non-loopback http:// remote connection with clear ErrorBanner.
        let before_bad = sink.len();
        handle.send(AppCommand::AddRemoteConnection {
            origin: "http://example.com:7331".to_owned(),
            name: Some("Bad".to_owned()),
        });
        let err_msg = sink
            .wait_for(before_bad, |ev| match ev {
                BackendEvent::ErrorBanner(Some(msg)) => Some(msg.clone()),
                _ => None,
            })
            .await;
        assert!(err_msg.contains("loopback"), "unexpected error: {err_msg}");

        // Sign in via PKCE browser flow.
        handle.send(AppCommand::SetUrlSchemeRegistered(true));
        let before_signin = sink.len();
        handle.send(AppCommand::StartRemoteBrowserSignIn {
            connection_id: remote_id.clone(),
        });
        let req_id = sink
            .wait_for(before_signin, |ev| match ev {
                BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Waiting {
                    request_id,
                    ..
                }) => Some(request_id.clone()),
                _ => None,
            })
            .await;

        let before_cb = sink.len();
        handle.send(AppCommand::HandleIncomingUrl(format!(
            "usine-desktop://auth?request={req_id}&code=good-code-1"
        )));
        sink.wait_for(before_cb, |ev| {
            matches!(
                ev,
                BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
            )
            .then_some(())
        })
        .await;
        let current_tok = sink
            .wait_for(before_cb, |ev| match ev {
                BackendEvent::CurrentDeviceTokenLoaded(Some(tok)) => Some(tok.clone()),
                _ => None,
            })
            .await;
        assert_eq!(current_tok.id, "tok-device-current");

        // Rename and verify persistence; verify config.json contains ZERO token bytes.
        let before_rename = sink.len();
        handle.send(AppCommand::RenameConnection {
            id: remote_id.clone(),
            name: "Prod Cluster".to_owned(),
        });
        sink.wait_for(before_rename, |ev| match ev {
            BackendEvent::ConnectionsUpdated { connections, .. }
                if connections.iter().any(|c| c.name == "Prod Cluster") =>
            {
                Some(())
            }
            _ => None,
        })
        .await;
        assert!(
            !dir_contains_text(tmp.path(), token),
            "token must never be written to config.json or disk"
        );
        handle.shutdown_and_wait();
    }

    // Restart with the SAME persistent store and NO CLI `--origin` -> auto-reconnects!
    {
        let sink = Arc::new(EventRecorder::new());
        let mut cfg = ActorStartConfig::new(
            LaunchOptions::default(),
            sink.clone(),
            Arc::clone(&persistent_store) as Arc<dyn SecretStore>,
        );
        cfg.paths_override = Some(paths.clone());
        cfg.client_version = "0.14.0".to_owned();
        let handle = start_runtime_with_config(cfg);

        sink.wait_for(0, |ev| {
            matches!(
                ev,
                BackendEvent::ServerStatusChanged(snap)
                    if snap.phase == ServerPhase::Ready
                        && snap.member_login.as_deref() == Some("octocat")
            )
            .then_some(())
        })
        .await;

        assert!(sink.snapshot().iter().any(|ev| matches!(
            ev,
            BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::CheckingSavedSignIn
        )));

        // Removing the remote connection deletes its keychain entry.
        let remote_id = sink
            .wait_for(0, |ev| match ev {
                BackendEvent::ConnectionsUpdated {
                    active_connection_id: Some(id),
                    ..
                } => Some(id.clone()),
                _ => None,
            })
            .await;
        let key = format!("connection:{remote_id}");
        assert!(persistent_store.get(&key).expect("get").is_some());
        handle.send(AppCommand::RemoveConnection { id: remote_id });
        sink.wait_for(0, |ev| match ev {
            BackendEvent::ConnectionsUpdated { connections, .. }
                if !connections.iter().any(|c| c.is_remote()) =>
            {
                Some(())
            }
            _ => None,
        })
        .await;
        assert_eq!(persistent_store.get(&key).expect("deleted"), None);
        handle.shutdown_and_wait();
    }

    // --- Part B: Unavailable SecretStore fallback ---
    let tmp_unavail = TempDir::new().expect("temp dir unavailable");
    let paths_unavail = temp_paths(&tmp_unavail);
    {
        let store1 = Arc::new(MemorySecretStore::unavailable("no secret service"));
        let sink = Arc::new(EventRecorder::new());
        let mut cfg = ActorStartConfig::new(
            LaunchOptions {
                origin: Some(origin.clone()),
                ..LaunchOptions::default()
            },
            sink.clone(),
            store1,
        );
        cfg.paths_override = Some(paths_unavail.clone());
        cfg.client_version = "0.14.0".to_owned();
        let handle = start_runtime_with_config(cfg);

        let remote_id = sink
            .wait_for(0, |ev| match ev {
                BackendEvent::ConnectionsUpdated {
                    connections,
                    keychain_status: KeychainStatus::Unavailable(reason),
                    ..
                } if reason == "no secret service" => connections
                    .iter()
                    .find(|c| c.origin() == Some(origin.as_str()))
                    .map(|c| c.id.clone()),
                _ => None,
            })
            .await;

        handle.send(AppCommand::SetUrlSchemeRegistered(true));
        let before = sink.len();
        handle.send(AppCommand::StartRemoteBrowserSignIn {
            connection_id: remote_id,
        });
        let req_id = sink
            .wait_for(before, |ev| match ev {
                BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Waiting {
                    request_id,
                    ..
                }) => Some(request_id.clone()),
                _ => None,
            })
            .await;
        let before_cb = sink.len();
        handle.send(AppCommand::HandleIncomingUrl(format!(
            "usine-desktop://auth?request={req_id}&code=good-mem-only"
        )));
        sink.wait_for(before_cb, |ev| {
            matches!(
                ev,
                BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
            )
            .then_some(())
        })
        .await;
        assert!(!sink.snapshot().iter().any(|ev| matches!(
            ev,
            BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::CheckingSavedSignIn
        )));
        assert!(
            !dir_contains_text(tmp_unavail.path(), token),
            "unavailable keychain must write zero token files to disk"
        );
        handle.shutdown_and_wait();
    }

    // Restart with fresh unavailable store -> lands signed out!
    {
        let store2 = Arc::new(MemorySecretStore::unavailable("no secret service"));
        let sink = Arc::new(EventRecorder::new());
        let mut cfg = ActorStartConfig::new(LaunchOptions::default(), sink.clone(), store2);
        cfg.paths_override = Some(paths_unavail);
        cfg.client_version = "0.14.0".to_owned();
        let handle = start_runtime_with_config(cfg);

        sink.wait_for(0, |ev| {
            matches!(
                ev,
                BackendEvent::ConnectionsUpdated {
                    keychain_status: KeychainStatus::Unavailable(_),
                    ..
                }
            )
            .then_some(())
        })
        .await;
        sink.wait_for(0, |ev| {
            matches!(
                ev,
                BackendEvent::SignedOut {
                    error: None,
                    disconnected: true
                }
            )
            .then_some(())
        })
        .await;
        handle.shutdown_and_wait();
    }
}

// ---------------------------------------------------------------------------
// 2. Remote browser sign-in (custom scheme, loopback, --no-web, SSE, SignOut, 401)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn remote_browser_signin_handles_pkce_guards_loopback_noweb_sse_signout_and_401() {
    let token = "usine_tok_pkce_42";
    let state = default_remote_state("0.14.1", token);
    {
        let mut st = state.lock().expect("lock");
        st.versions["contract"] = json!("0123456789abcdef");
        // Simulate `--no-web` personal-identity server (`github: false, uiUrl: null`) + SSE change.
        st.auth_info = json!({ "github": false, "uiUrl": null });
        st.sse_frames = concat!(
            "id: 1\nevent: change\ndata: {\"revision\":1,\"reset\":true,\"changes\":[]}\n\n",
            "id: 2\nevent: change\ndata: {\"revision\":2,\"reset\":false,\"changes\":[{\"kind\":\"attention\",\"id\":\"instance\"}]}\n\n"
        )
        .to_owned();
    }
    let state_clone = Arc::clone(&state);
    let (origin, recorded) =
        spawn_mock_server(move |req| handle_remote_request(&state_clone, req)).await;

    let tmp = TempDir::new().expect("temp dir");
    let paths = temp_paths(&tmp);
    let store = Arc::new(MemorySecretStore::persistent());
    let sink = Arc::new(EventRecorder::new());
    let mut cfg = ActorStartConfig::new(
        LaunchOptions {
            origin: Some(origin.clone()),
            ..LaunchOptions::default()
        },
        sink.clone(),
        Arc::clone(&store) as Arc<dyn SecretStore>,
    );
    cfg.paths_override = Some(paths);
    cfg.client_version = "0.14.0".to_owned();
    cfg.client_contract = Some("0123456789abcdef");
    let handle = start_runtime_with_config(cfg);

    // Wait for AuthInfoLoaded from `--no-web` server + remote connection ID.
    let auth_info = sink
        .wait_for(0, |ev| match ev {
            BackendEvent::AuthInfoLoaded(info) => Some(info.clone()),
            _ => None,
        })
        .await;
    assert_eq!(
        auth_info,
        AuthInfoView {
            github: false,
            ui_url: None,
        }
    );
    let remote_id = sink
        .wait_for(0, |ev| match ev {
            BackendEvent::ConnectionsUpdated { connections, .. } => connections
                .iter()
                .find(|c| c.origin() == Some(origin.as_str()))
                .map(|c| c.id.clone()),
            _ => None,
        })
        .await;

    // 1. Custom URL scheme: ignore mismatched request ID, handle denied, then succeed!
    handle.send(AppCommand::SetUrlSchemeRegistered(true));
    let idx = sink.len();
    handle.send(AppCommand::StartRemoteBrowserSignIn {
        connection_id: remote_id.clone(),
    });
    let (req1, auth_url1) = sink
        .wait_for(idx, |ev| match ev {
            BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Waiting {
                request_id,
                authorize_url,
                enrolling_first_member: false,
                ..
            }) => Some((request_id.clone(), authorize_url.clone())),
            _ => None,
        })
        .await;
    assert_eq!(
        auth_url1,
        format!("{origin}/api/auth/app/authorize?request={req1}")
    );
    assert_eq!(
        state.lock().expect("lock").last_return_to.as_deref(),
        Some("usine-desktop://auth")
    );

    // Mismatched request ID is ignored and triggers ZERO token exchange requests.
    let token_calls_before = recorded
        .lock()
        .expect("lock")
        .iter()
        .filter(|r| r.target == "/api/auth/app/token")
        .count();
    handle.send(AppCommand::HandleIncomingUrl(
        "usine-desktop://auth?request=wrong-req&code=good-ignored".to_owned(),
    ));
    tokio::time::sleep(Duration::from_millis(60)).await;
    let token_calls_after = recorded
        .lock()
        .expect("lock")
        .iter()
        .filter(|r| r.target == "/api/auth/app/token")
        .count();
    assert_eq!(token_calls_before, token_calls_after);

    // `error=denied` transitions to Failed.
    let idx = sink.len();
    handle.send(AppCommand::HandleIncomingUrl(format!(
        "usine-desktop://auth?request={req1}&error=denied"
    )));
    let denied_msg = sink
        .wait_for(idx, |ev| match ev {
            BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Failed { message, .. }) => {
                Some(message.clone())
            }
            _ => None,
        })
        .await;
    assert!(denied_msg.contains("denied"));

    // 2. Ephemeral loopback fallback (url_scheme_registered = false).
    handle.send(AppCommand::SetUrlSchemeRegistered(false));
    let idx = sink.len();
    handle.send(AppCommand::StartRemoteBrowserSignIn {
        connection_id: remote_id.clone(),
    });
    let req2 = sink
        .wait_for(idx, |ev| match ev {
            BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Waiting {
                request_id, ..
            }) => Some(request_id.clone()),
            _ => None,
        })
        .await;
    let loopback_return = state
        .lock()
        .expect("lock")
        .last_return_to
        .clone()
        .expect("loopback returnTo");
    assert!(
        loopback_return.starts_with("http://127.0.0.1:") && loopback_return.ends_with("/return"),
        "expected loopback /return URL, got {loopback_return}"
    );
    let parsed_cb = reqwest::Url::parse(&loopback_return).expect("parse loopback return");
    let cb_port = parsed_cb.port().expect("loopback port");

    // Simulate browser redirect hitting the ephemeral loopback callback listener.
    let before_cb = sink.len();
    let mut cb_sock = TcpStream::connect(("127.0.0.1", cb_port))
        .await
        .expect("connect loopback callback");
    cb_sock
        .write_all(
            format!(
                "GET /return?request={req2}&code=good-loopback HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .expect("send loopback callback");
    let mut cb_resp = String::new();
    cb_sock
        .read_to_string(&mut cb_resp)
        .await
        .expect("read loopback response");
    assert!(cb_resp.starts_with("HTTP/1.1 200 OK"));

    // Connects, receives SSE change notice -> triggers AttentionLoaded!
    sink.wait_for(before_cb, |ev| {
        matches!(
            ev,
            BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
        )
        .then_some(())
    })
    .await;
    sink.wait_for(before_cb, |ev| {
        matches!(ev, BackendEvent::AttentionLoaded { .. }).then_some(())
    })
    .await;
    sink.wait_for(before_cb, |ev| {
        matches!(ev, BackendEvent::SseConnectionChanged(true)).then_some(())
    })
    .await;
    let keychain_key = format!("connection:{remote_id}");
    let item = store.get(&keychain_key).expect("get").expect("token");
    let item: Value = serde_json::from_str(&item).expect("item");
    assert_eq!(item, json!({ "origin": origin, "token": token }));
    for path in [
        "/api/auth/app/requests",
        "/api/auth/app/token",
        "/api/changes",
    ] {
        let reqs = recorded.lock().expect("lock");
        let request = reqs
            .iter()
            .find(|r| r.target == path)
            .expect("recorded request");
        assert_eq!(
            request
                .headers
                .get("x-usine-api-version")
                .map(String::as_str),
            Some("0123456789abcdef"),
            "{path} must use the negotiated API fingerprint"
        );
    }

    // 3. SignOut revokes remotely and deletes keychain token.
    let before_signout = sink.len();
    handle.send(AppCommand::SignOut {
        revoke_remote: true,
    });
    sink.wait_for(before_signout, |ev| {
        matches!(
            ev,
            BackendEvent::SignedOut {
                error: None,
                disconnected: true
            }
        )
        .then_some(())
    })
    .await;
    assert_eq!(state.lock().expect("lock").sign_out_calls, 1);
    assert_eq!(
        store.get(&keychain_key).expect("cleared after signout"),
        None
    );

    // 4. Mid-session HTTP 401 deletes keychain token and lands signed out.
    state.lock().expect("lock").valid_token = Some("usine_tok_revoked_mid".to_owned());
    store
        .set(&keychain_key, &token_item(&origin, "usine_tok_revoked_mid"))
        .expect("seed token");
    let before_reconnect = sink.len();
    handle.send(AppCommand::SelectConnection {
        id: remote_id.clone(),
    });
    sink.wait_for(before_reconnect, |ev| {
        matches!(
            ev,
            BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
        )
        .then_some(())
    })
    .await;

    // Revoke token server-side and trigger an API read -> HTTP 401 purges keychain!
    state.lock().expect("lock").valid_token = None;
    let before_401 = sink.len();
    handle.send(AppCommand::RefreshAll);
    sink.wait_for(before_401, |ev| {
        matches!(
            ev,
            BackendEvent::SignedOut {
                error: Some(_),
                disconnected: true
            }
        )
        .then_some(())
    })
    .await;
    assert_eq!(store.get(&keychain_key).expect("purged on 401"), None);

    handle.shutdown_and_wait();
}

// ---------------------------------------------------------------------------
// 3. Local setup flows (manifest callback + polling + personal cutover + first-member enrolment)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn local_setup_manifest_polling_personal_cutover_and_first_member_enrolment() {
    struct LocalMockState {
        setup_unavailable: bool,
        setup_tag: String,
        last_manifest_return_to: Option<String>,
        last_app_req_auth: Option<String>,
        last_challenge: Option<String>,
        personal_member_token: String,
        enrolled_member_token: String,
        admin_token: String,
    }

    let admin_token = "local-admin-setup-secret".to_owned();
    let personal_token = "personal-member-device-tok".to_owned();
    let enrolled_token = "enrolled-app-member-tok".to_owned();

    let st = Arc::new(Mutex::new(LocalMockState {
        setup_unavailable: false,
        setup_tag: "NoApp".to_owned(),
        last_manifest_return_to: None,
        last_app_req_auth: None,
        last_challenge: None,
        personal_member_token: personal_token.clone(),
        enrolled_member_token: enrolled_token.clone(),
        admin_token: admin_token.clone(),
    }));
    let st_clone = Arc::clone(&st);

    let (base_url, recorded) = spawn_mock_server(move |req| {
        let mut s = st_clone.lock().expect("lock");
        match (req.method.as_str(), req.target.as_str()) {
            ("GET", "/api/versions") => MockReply::json(
                200,
                json!({
                    "release": "0.14.1",
                    "api": "0.14.0",
                    "contract": "0123456789abcdef",
                    "major": null,
                    "revision": null,
                    "minimumClientRevision": null
                }),
            ),
            ("GET", "/api/auth/info") => {
                MockReply::json(200, json!({ "github": true, "uiUrl": null }))
            }
            ("GET", "/api/views/overview" | "/api/views/navigation") => MockReply::json(
                200,
                json!({ "_tag": "NeedsSetup", "webPages": "essential" }),
            ),
            ("GET", "/api/views/attention") => {
                MockReply::json(200, json!({ "needsYou": [], "dismissedNeeds": [] }))
            }
            ("GET", "/api/views/desk") => MockReply::json(200, json!({})),
            ("GET", "/api/providers") => {
                MockReply::json(200, json!({ "targets": [], "logins": [] }))
            }
            ("GET", "/api/setup/runtime") => MockReply::json(200, json!({"ready": false})),
            ("GET", "/api/setup") if s.setup_unavailable => {
                MockReply::json(503, json!({"message":"Setup unavailable"}))
            }
            ("GET", "/api/setup") => {
                let tag = s.setup_tag.clone();
                MockReply::json(200, json!({ "_tag": tag, "problems": [] }))
            }
            ("POST", "/api/setup/manifest") => {
                let parsed: Value = serde_json::from_str(&req.body).expect("manifest json");
                s.last_manifest_return_to = parsed
                    .get("returnTo")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                MockReply::json(
                    200,
                    json!({
                        "action": "https://github.com/settings/apps/new",
                        "manifest": "{}",
                        "start": "http://127.0.0.1:17332/api/setup/app/start?state=st-1"
                    }),
                )
            }
            ("POST", "/api/setup/identity") => {
                s.setup_tag = "Repositories".to_owned();
                MockReply::json(200, json!({ "_tag": "Saved" }))
            }
            ("POST", "/api/auth/link") => {
                MockReply::json(200, json!({ "url": "one-time-link-token" }))
            }
            ("POST", "/api/auth/link/consume") => {
                let parsed: Value = serde_json::from_str(&req.body).expect("consume json");
                assert_eq!(parsed.get("as").and_then(Value::as_str), Some("token"));
                MockReply::json(
                    200,
                    json!({
                        "ok": true,
                        "bootstrap": false,
                        "token": s.personal_member_token
                    }),
                )
            }
            ("POST", "/api/auth/app/requests") => {
                s.last_app_req_auth = req.headers.get("authorization").cloned();
                let parsed: Value = serde_json::from_str(&req.body).expect("app req json");
                s.last_challenge = parsed
                    .get("challenge")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                MockReply::json(200, json!({ "request": "setup-enrol-req-1" }))
            }
            ("POST", "/api/auth/app/token") => {
                let parsed: Value = serde_json::from_str(&req.body).expect("app tok json");
                let verifier = parsed.get("verifier").and_then(Value::as_str).unwrap_or("");
                assert_eq!(
                    Some(challenge_for_verifier(verifier)),
                    s.last_challenge.clone()
                );
                MockReply::json(200, json!({ "token": s.enrolled_member_token }))
            }
            ("GET", "/api/auth/session") => {
                let auth = req.headers.get("authorization").map(String::as_str);
                if auth == Some(&format!("Bearer {}", s.personal_member_token)) {
                    MockReply::json(
                        200,
                        json!({
                            "member": { "id": 11, "login": "alice-personal" },
                            "permissions": [{ "permission": "admin", "scope": { "_tag": "Instance" } }]
                        }),
                    )
                } else if auth == Some(&format!("Bearer {}", s.enrolled_member_token)) {
                    MockReply::json(
                        200,
                        json!({
                            "member": { "id": 12, "login": "bob-enrolled" },
                            "permissions": [{ "permission": "admin", "scope": { "_tag": "Instance" } }]
                        }),
                    )
                } else {
                    assert_eq!(auth, Some(format!("Bearer {}", s.admin_token).as_str()));
                    MockReply::json(200, json!({ "member": null, "permissions": [] }))
                }
            }
            ("GET", "/api/changes") => MockReply::Sse {
                body: "id: 1\nevent: change\ndata: {\"revision\":1,\"reset\":true,\"changes\":[]}\n\n"
                    .to_owned(),
                keep_open: true,
            },
            _ => MockReply::json(200, json!({ "ok": true })),
        }
    })
    .await;

    // --- Subtest A: Manifest callback, failure, polling without callback, and personal cutover ---
    {
        let tmp = TempDir::new().expect("temp dir local");
        let paths = temp_paths(&tmp);
        let sink = Arc::new(EventRecorder::new());
        let mut cfg = ActorStartConfig::new(
            LaunchOptions::default(),
            sink.clone(),
            Arc::new(MemorySecretStore::persistent()),
        );
        cfg.paths_override = Some(paths);
        cfg.client_version = "0.14.0".to_owned();
        cfg.client_contract = Some("0123456789abcdef");
        cfg.setup_poll_interval = Duration::from_millis(50);
        cfg.preconnected_local = Some((base_url.clone(), admin_token.clone()));
        let handle = start_runtime_with_config(cfg);

        sink.wait_for(0, |ev| {
            matches!(
                ev,
                BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
            )
            .then_some(())
        })
        .await;

        // 1. StartSetupManifest with custom scheme -> leaves Waiting via `result=created` callback.
        handle.send(AppCommand::SetUrlSchemeRegistered(true));
        let idx = sink.len();
        handle.send(AppCommand::StartSetupManifest {
            name: "usine-local".to_owned(),
            organization: None,
        });
        let start_url = sink
            .wait_for(idx, |ev| match ev {
                BackendEvent::SetupManifestStateChanged(SetupManifestState::Waiting {
                    start_url,
                    ..
                }) => Some(start_url.clone()),
                _ => None,
            })
            .await;
        assert!(start_url.contains("/api/setup/app/start?state=st-1"));
        assert_eq!(
            st.lock().expect("lock").last_manifest_return_to.as_deref(),
            Some("usine-desktop://setup")
        );

        st.lock().expect("lock").setup_tag = "NeedsInstallation".to_owned();
        let idx = sink.len();
        handle.send(AppCommand::HandleIncomingUrl(
            "usine-desktop://setup?result=created".to_owned(),
        ));
        sink.wait_for(idx, |ev| {
            matches!(
                ev,
                BackendEvent::SetupManifestStateChanged(SetupManifestState::Idle)
            )
            .then_some(())
        })
        .await;

        // 2. `result=failed&error=...` emits SetupManifestState::Failed.
        st.lock().expect("lock").setup_tag = "NoApp".to_owned();
        let idx = sink.len();
        handle.send(AppCommand::StartSetupManifest {
            name: "usine-dup".to_owned(),
            organization: Some("acme".to_owned()),
        });
        sink.wait_for(idx, |ev| {
            matches!(
                ev,
                BackendEvent::SetupManifestStateChanged(SetupManifestState::Waiting { .. })
            )
            .then_some(())
        })
        .await;
        let idx = sink.len();
        handle.send(AppCommand::HandleIncomingUrl(
            "usine-desktop://setup?result=failed&error=App+name+taken".to_owned(),
        ));
        let err_msg = sink
            .wait_for(idx, |ev| match ev {
                BackendEvent::SetupManifestStateChanged(SetupManifestState::Failed { message }) => {
                    Some(message.clone())
                }
                _ => None,
            })
            .await;
        assert_eq!(err_msg, "App name taken");

        // 3. Leaves Waiting via polling WITHOUT callback (and loopback returnTo).
        handle.send(AppCommand::SetUrlSchemeRegistered(false));
        let idx = sink.len();
        handle.send(AppCommand::StartSetupManifest {
            name: "usine-poll".to_owned(),
            organization: None,
        });
        sink.wait_for(idx, |ev| {
            matches!(
                ev,
                BackendEvent::SetupManifestStateChanged(SetupManifestState::Waiting { .. })
            )
            .then_some(())
        })
        .await;
        let poll_return = st
            .lock()
            .expect("lock")
            .last_manifest_return_to
            .clone()
            .expect("loopback setup returnTo");
        assert!(
            poll_return.starts_with("http://127.0.0.1:") && poll_return.ends_with("/setup-return")
        );

        st.lock().expect("lock").setup_tag = "NeedsInstallation".to_owned();
        let idx = sink.len();
        sink.wait_for(idx, |ev| {
            matches!(
                ev,
                BackendEvent::SetupManifestStateChanged(SetupManifestState::Idle)
            )
            .then_some(())
        })
        .await;

        // 4. SaveSetupIdentity("personal") cuts over client from admin token to member token.
        st.lock().expect("lock").setup_tag = "PersonalReady".to_owned();
        let idx = sink.len();
        handle.send(AppCommand::OpenSetup);
        sink.wait_for(idx, |ev| {
            matches!(ev, BackendEvent::SetupLoaded { setup, .. } if setup.tag() == "PersonalReady")
                .then_some(())
        })
        .await;

        let req_count_before = recorded.lock().expect("lock").len();
        let idx = sink.len();
        handle.send(AppCommand::SaveSetupIdentity {
            identity: "personal".to_owned(),
        });
        sink.wait_for(idx, |ev| {
            matches!(
                ev,
                BackendEvent::SetupIdentityOutcomeLoaded(SetupIdentityOutcome::Saved)
            )
            .then_some(())
        })
        .await;
        sink.wait_for(idx, |ev| {
            matches!(
                ev,
                BackendEvent::SessionLoaded(sess)
                    if sess.member.as_ref().map(|m| m.login.as_str()) == Some("alice-personal")
            )
            .then_some(())
        })
        .await;
        sink.wait_for(idx, |ev| {
            matches!(ev, BackendEvent::OverviewShellLoaded(_)).then_some(())
        })
        .await;
        sink.wait_for(idx, |ev| {
            matches!(ev, BackendEvent::AttentionLoaded { .. }).then_some(())
        })
        .await;
        sink.wait_for(idx, |ev| {
            matches!(ev, BackendEvent::SetupLoaded { setup, .. } if setup.tag() == "Repositories")
                .then_some(())
        })
        .await;

        let post_reqs: Vec<RecordedReq> =
            recorded.lock().expect("lock")[req_count_before..].to_vec();
        let upgraded_setup_call = post_reqs.iter().any(|r| {
            r.target == "/api/setup"
                && r.headers.get("authorization").map(String::as_str)
                    == Some(&format!("Bearer {personal_token}"))
        });
        assert!(
            upgraded_setup_call,
            "subsequent /api/setup must carry upgraded personal member token"
        );

        st.lock().expect("lock").setup_unavailable = true;
        let idx = sink.len();
        handle.send(AppCommand::CheckSetup);
        sink.wait_for(idx, |ev| {
            matches!(ev, BackendEvent::SetupLoadFailed(_)).then_some(())
        })
        .await;
        st.lock().expect("lock").setup_unavailable = false;

        handle.shutdown_and_wait();
    }

    // --- Subtest B: StartSetupMemberSignIn (App-identity first-member enrolment) ---
    {
        st.lock().expect("lock").setup_tag = "Repositories".to_owned();
        let tmp = TempDir::new().expect("temp dir enrol");
        let paths = temp_paths(&tmp);
        let sink = Arc::new(EventRecorder::new());
        let mut cfg = ActorStartConfig::new(
            LaunchOptions::default(),
            sink.clone(),
            Arc::new(MemorySecretStore::persistent()),
        );
        cfg.paths_override = Some(paths);
        cfg.client_version = "0.14.0".to_owned();
        cfg.client_contract = Some("0123456789abcdef");
        cfg.preconnected_local = Some((base_url, admin_token.clone()));
        let handle = start_runtime_with_config(cfg);

        sink.wait_for(0, |ev| {
            matches!(ev, BackendEvent::SetupLoaded { .. }).then_some(())
        })
        .await;

        handle.send(AppCommand::SetUrlSchemeRegistered(true));
        let idx = sink.len();
        handle.send(AppCommand::StartSetupMemberSignIn);
        let req_id = sink
            .wait_for(idx, |ev| match ev {
                BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Waiting {
                    request_id,
                    enrolling_first_member: true,
                    ..
                }) => Some(request_id.clone()),
                _ => None,
            })
            .await;

        assert_eq!(
            st.lock().expect("lock").last_app_req_auth.as_deref(),
            Some(format!("Bearer {admin_token}").as_str()),
            "first-member enrolment must send local admin Bearer header on /api/auth/app/requests"
        );

        let before_enrol_cb = recorded.lock().expect("lock").len();
        let idx = sink.len();
        handle.send(AppCommand::HandleIncomingUrl(format!(
            "usine-desktop://auth?request={req_id}&code=enrol-code-1"
        )));
        sink.wait_for(idx, |ev| {
            matches!(
                ev,
                BackendEvent::SessionLoaded(sess)
                    if sess.member.as_ref().map(|m| m.login.as_str()) == Some("bob-enrolled")
            )
            .then_some(())
        })
        .await;
        sink.wait_for(idx, |ev| {
            matches!(
                ev,
                BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Idle)
            )
            .then_some(())
        })
        .await;

        sink.wait_for(idx, |ev| {
            matches!(ev, BackendEvent::SetupLoaded { .. }).then_some(())
        })
        .await;
        sink.wait_for(idx, |ev| {
            matches!(ev, BackendEvent::OverviewLoaded(_)).then_some(())
        })
        .await;
        let enrol_reqs: Vec<RecordedReq> =
            recorded.lock().expect("lock")[before_enrol_cb..].to_vec();
        for request in &enrol_reqs {
            assert_eq!(
                request
                    .headers
                    .get("x-usine-api-version")
                    .map(String::as_str),
                Some("0123456789abcdef"),
                "{} must retain the local API fingerprint after enrolment",
                request.target
            );
        }
        assert!(
            enrol_reqs.iter().any(|r| {
                r.target == "/api/setup"
                    && r.headers.get("authorization").map(String::as_str)
                        == Some(&format!("Bearer {enrolled_token}"))
            }),
            "post-enrolment /api/setup must carry adopted member token"
        );
        assert!(
            enrol_reqs.iter().any(|r| {
                r.target == "/api/views/overview"
                    && r.headers.get("authorization").map(String::as_str)
                        == Some(&format!("Bearer {enrolled_token}"))
            }),
            "post-enrolment /api/views/overview must carry adopted member token"
        );

        handle.shutdown_and_wait();
    }
}

// ---------------------------------------------------------------------------
// 4. Pre-flight & mid-session API version gate (Step 6 of #1634)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn version_gate_blocks_incompatible_before_any_followup_and_allows_compatible_and_one_behind()
{
    // Helper to launch a remote actor with explicit client_version & supported_api_major.
    async fn run_case(
        server_versions: Value,
        client_version: &str,
        supported_api_major: Option<u64>,
    ) -> (Vec<BackendEvent>, Vec<RecordedReq>) {
        let token = "tok_vgate";
        let state = default_remote_state("0.14.0", token);
        state.lock().expect("lock").versions = server_versions;
        let state_clone = Arc::clone(&state);
        let (origin, recorded) =
            spawn_mock_server(move |req| handle_remote_request(&state_clone, req)).await;

        let tmp = TempDir::new().expect("temp dir vgate");
        let paths = temp_paths(&tmp);
        let store = Arc::new(MemorySecretStore::persistent());
        let sink = Arc::new(EventRecorder::new());

        let token_file = tmp.path().join("token.txt");
        std::fs::write(&token_file, token).expect("write token file");
        let mut cfg = ActorStartConfig::new(
            LaunchOptions {
                origin: Some(origin),
                token_file: Some(token_file),
                ..LaunchOptions::default()
            },
            sink.clone(),
            store,
        );
        cfg.paths_override = Some(paths);
        cfg.client_version = client_version.to_owned();
        cfg.client_contract = Some("0123456789abcdef");
        cfg.supported_api_major = supported_api_major;
        let handle = start_runtime_with_config(cfg);

        // Wait until version gate resolves beyond Checking.
        let gate = sink
            .wait_for(0, |ev| match ev {
                BackendEvent::VersionGateChanged(g) if !matches!(g, VersionGateState::Checking) => {
                    Some(g.clone())
                }
                _ => None,
            })
            .await;

        if gate.blocks_connection() {
            sink.wait_for(0, |ev| {
                matches!(
                    ev,
                    BackendEvent::ServerStatusChanged(snap)
                        if snap.phase == ServerPhase::Idle && snap.remote_origin.is_some()
                )
                .then_some(())
            })
            .await;
            tokio::time::sleep(Duration::from_millis(60)).await;
        } else {
            sink.wait_for(0, |ev| {
                matches!(
                    ev,
                    BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
                )
                .then_some(())
            })
            .await;
        }

        handle.shutdown_and_wait();
        let reqs = recorded.lock().expect("lock").clone();
        (sink.snapshot(), reqs)
    }

    // Independent next releases with the same contract can authenticate and read the instance.
    let (events, reqs) = run_case(
        json!({
            "release": "0.10.1-next.901.gcfdb0ee.1.1",
            "api": "0.14.0-next.901.gcfdb0ee.1.1",
            "contract": "0123456789abcdef",
            "major": null
        }),
        "0.10.1-next.903.g7376d45.1.1",
        None,
    )
    .await;
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
    )));
    assert!(reqs.iter().any(|r| r.target == "/api/auth/session"));
    for request in reqs.iter().filter(|r| r.target != "/api/versions") {
        assert_eq!(
            request
                .headers
                .get("x-usine-api-version")
                .map(String::as_str),
            Some("0123456789abcdef"),
            "{} must use the negotiated API fingerprint",
            request.target
        );
    }

    // A new wire schema can precede a release bump.
    let (events, reqs) = run_case(
        json!({
            "release": "0.14.0", "api": "0.14.0", "major": null,
            "contract": "fedcba9876543210"
        }),
        "0.14.0",
        None,
    )
    .await;
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::VersionGateChanged(VersionGateState::Mismatched { .. })
    )));
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0].target, "/api/versions");

    // 1. Pre-v1 mismatched release -> blocks immediately after GET /api/versions with ZERO follow-up!
    let (events, reqs) = run_case(
        json!({ "release": "0.15.0", "api": "0.15.0", "major": null }),
        "0.14.0",
        None,
    )
    .await;
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::VersionGateChanged(VersionGateState::Mismatched { server, client })
            if server == "0.15.0" && client == "0.14.0"
    )));
    let paths: Vec<&str> = reqs.iter().map(|r| r.target.as_str()).collect();
    assert_eq!(
        paths,
        vec!["/api/versions"],
        "blocked pre-v1 mismatch must send ZERO subsequent requests"
    );
    assert_eq!(
        reqs[0]
            .headers
            .get("x-usine-api-version")
            .map(String::as_str),
        Some("0.14.0")
    );

    // 2. Pre-v1 matching release -> connects normally!
    let (events, reqs) = run_case(
        json!({ "release": "0.14.0", "api": "0.14.0", "major": null }),
        "0.14.0",
        None,
    )
    .await;
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::VersionGateChanged(VersionGateState::Compatible)
    )));
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
    )));
    let session = reqs
        .iter()
        .find(|r| r.target == "/api/auth/session")
        .expect("session");
    assert_eq!(
        session
            .headers
            .get("x-usine-api-version")
            .map(String::as_str),
        Some("0.14.0")
    );

    // 3. Post-v1 server one major behind -> emits OneMajorBehind and connects!
    let (events, _reqs) = run_case(
        json!({ "release": "1.9.0", "api": "1.9", "major": 1, "revision": 9 }),
        "2.0.0",
        Some(2),
    )
    .await;
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::VersionGateChanged(VersionGateState::OneMajorBehind {
            server,
            client,
            server_major: 1,
            supported_major: 2,
        }) if server == "1.9.0" && client == "2.0.0"
    )));
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
    )));

    // 4. Post-v1 server newer major -> emits ClientTooOld and blocks with ZERO subsequent requests!
    let (events, reqs) = run_case(
        json!({ "release": "2.0.0", "api": "2.0", "major": 2, "revision": 0 }),
        "1.4.0",
        Some(1),
    )
    .await;
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::VersionGateChanged(VersionGateState::ClientTooOld {
            server,
            client,
            server_major: 2,
            supported_major: 1,
        }) if server == "2.0.0" && client == "1.4.0"
    )));
    let paths: Vec<&str> = reqs.iter().map(|r| r.target.as_str()).collect();
    assert_eq!(
        paths,
        vec!["/api/versions"],
        "ClientTooOld must send ZERO subsequent requests"
    );

    // 5. Mid-session HTTP 426 api.version_mismatch stops SSE, clears client, emits Mismatched!
    let token = "tok_mid_426";
    let state = default_remote_state("0.14.1", token);
    state.lock().expect("lock").versions["contract"] = json!("0123456789abcdef");
    let state_clone = Arc::clone(&state);
    let (origin, _reqs) =
        spawn_mock_server(move |req| handle_remote_request(&state_clone, req)).await;
    let tmp = TempDir::new().expect("temp dir mid426");
    let token_file = tmp.path().join("tok.txt");
    std::fs::write(&token_file, token).expect("write tok");
    let sink = Arc::new(EventRecorder::new());
    let mut cfg = ActorStartConfig::new(
        LaunchOptions {
            origin: Some(origin),
            token_file: Some(token_file),
            ..LaunchOptions::default()
        },
        sink.clone(),
        Arc::new(MemorySecretStore::persistent()),
    );
    cfg.paths_override = Some(temp_paths(&tmp));
    cfg.client_version = "0.14.0".to_owned();
    cfg.client_contract = Some("0123456789abcdef");
    let handle = start_runtime_with_config(cfg);

    sink.wait_for(0, |ev| {
        matches!(
            ev,
            BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
        )
        .then_some(())
    })
    .await;

    state.lock().expect("lock").force_426_mid_session = true;
    let idx = sink.len();
    handle.send(AppCommand::RefreshAll);
    sink.wait_for(idx, |ev| {
        matches!(
            ev,
            BackendEvent::VersionGateChanged(VersionGateState::Mismatched { server, client })
                if server == "0.99.0" && client == "0.14.0"
        )
        .then_some(())
    })
    .await;
    handle.shutdown_and_wait();
}

mod hand_edits;
mod held_update;
mod instance_upgrade;
mod plugins;
mod preferences;
mod reconnect;
mod restart;
mod server_stop;
mod tokens;

#[tokio::test]
async fn startup_401_on_stored_remote_token_clears_keychain_and_lands_signed_out() {
    let state = default_remote_state("0.14.0", "active-server-token");
    let state_clone = Arc::clone(&state);
    let (origin, _reqs) =
        spawn_mock_server(move |req| handle_remote_request(&state_clone, req)).await;

    let tmp = TempDir::new().expect("temp dir 401");
    let paths = temp_paths(&tmp);
    let mut cfg_file = crate::config::PersistedConfig::default();
    let stale = token_item(&origin, "revoked-stale-token");
    let conn_id = cfg_file.upsert_remote_connection(origin, Some("Stale Remote".to_owned()));
    cfg_file.save(&paths.config_file).expect("save config");

    let store = Arc::new(MemorySecretStore::persistent());
    let key = format!("connection:{conn_id}");
    store.set(&key, &stale).expect("seed stale");

    let sink = Arc::new(EventRecorder::new());
    let mut cfg = ActorStartConfig::new(
        LaunchOptions::default(),
        sink.clone(),
        Arc::clone(&store) as Arc<dyn SecretStore>,
    );
    cfg.paths_override = Some(paths);
    cfg.client_version = "0.14.0".to_owned();
    let handle = start_runtime_with_config(cfg);

    let msg = sink
        .wait_for(0, |ev| match ev {
            BackendEvent::SignedOut {
                error: Some(err),
                disconnected: true,
            } => Some(err.clone()),
            _ => None,
        })
        .await;
    assert!(msg.contains("expired"), "unexpected 401 message: {msg}");
    assert_eq!(store.get(&key).expect("key cleared"), None);
    handle.shutdown_and_wait();
}

#[test]
fn matches_current_device_token_and_redacts_incoming_url_debug() {
    use crate::api::types::InstanceTokenView;
    use crate::runtime::connections::match_current_device_token;

    let make_tok =
        |id: &str, name: &str, kind: &str, created_at: i64, last_used_at: Option<i64>| {
            InstanceTokenView {
                id: id.to_owned(),
                name: name.to_owned(),
                created_at,
                last_used_at,
                kind: kind.to_owned(),
                scopes: Vec::new(),
                operations: None,
                plugin_operations: Vec::new(),
                unknown_operations: None,
                expires_at: None,
            }
        };

    // Single token always matches.
    let single = vec![make_tok("t1", "any", "device", 10, None)];
    assert_eq!(
        match_current_device_token(&single, None).map(|t| t.id),
        Some("t1".to_owned())
    );

    // Multiple tokens pick most recently used device token matching device_token_name.
    let multi = vec![
        make_tok("sess", "usine desktop on mac", "session", 100, Some(999)),
        make_tok("old", "usine desktop on mac", "device", 10, Some(50)),
        make_tok("new", "usine desktop on mac", "device", 20, Some(200)),
        make_tok("other", "ci runner", "device", 30, Some(500)),
    ];
    assert_eq!(
        match_current_device_token(&multi, Some("usine desktop on mac")).map(|t| t.id),
        Some("new".to_owned())
    );
    // Ambiguous multiple device tokens with non-matching name return None.
    assert_eq!(match_current_device_token(&multi, Some("unknown")), None);

    // AppCommand::HandleIncomingUrl Debug output must never leak secret auth codes.
    let cmd = AppCommand::HandleIncomingUrl(
        "usine-desktop://auth?request=req-1&code=super_secret_pkce_code".to_owned(),
    );
    let dbg = format!("{cmd:?}");
    assert!(!dbg.contains("super_secret_pkce_code"));
    assert!(dbg.contains("[REDACTED]"));
}

#[tokio::test]
async fn lazy_keychain_transition_to_unavailable_reemits_connections_updated() {
    use crate::keychain::SecretStoreError;

    struct TransitioningStore {
        status: Mutex<KeychainStatus>,
    }

    impl TransitioningStore {
        fn new() -> Self {
            Self {
                status: Mutex::new(KeychainStatus::Available),
            }
        }
    }

    impl SecretStore for TransitioningStore {
        fn status(&self) -> KeychainStatus {
            self.status.lock().expect("lock").clone()
        }

        fn get(&self, _key: &str) -> Result<Option<String>, SecretStoreError> {
            *self.status.lock().expect("lock") =
                KeychainStatus::Unavailable("keychain locked".to_owned());
            Ok(None)
        }

        fn set(&self, _key: &str, _secret: &str) -> Result<(), SecretStoreError> {
            *self.status.lock().expect("lock") =
                KeychainStatus::Unavailable("keychain locked".to_owned());
            Ok(())
        }

        fn delete(&self, _key: &str) -> Result<(), SecretStoreError> {
            *self.status.lock().expect("lock") =
                KeychainStatus::Unavailable("keychain locked".to_owned());
            Ok(())
        }
    }

    let state = default_remote_state("0.14.0", "usine_tok_lazy");
    let state_clone = Arc::clone(&state);
    let (origin, _reqs) =
        spawn_mock_server(move |req| handle_remote_request(&state_clone, req)).await;

    let tmp = TempDir::new().expect("temp dir");
    let paths = temp_paths(&tmp);
    let store = Arc::new(TransitioningStore::new());
    let sink = Arc::new(EventRecorder::new());
    let mut cfg = ActorStartConfig::new(
        LaunchOptions {
            origin: Some(origin),
            ..LaunchOptions::default()
        },
        sink.clone(),
        store,
    );
    cfg.paths_override = Some(paths);
    cfg.client_version = "0.14.0".to_owned();
    let handle = start_runtime_with_config(cfg);

    // Initial emission starts Available, then first remote keychain `get()` flips to Unavailable
    // and re-emits `ConnectionsUpdated` so the UI shows the no-keychain warning immediately.
    sink.wait_for(0, |ev| {
        matches!(
            ev,
            BackendEvent::ConnectionsUpdated {
                keychain_status: KeychainStatus::Unavailable(reason),
                ..
            } if reason == "keychain locked"
        )
        .then_some(())
    })
    .await;

    handle.shutdown_and_wait();
}

#[tokio::test]
async fn cli_local_override_exposes_running_connection_id_and_updates_on_removal() {
    let state = default_remote_state("0.14.0", "admin-local-tok");
    let state_clone = Arc::clone(&state);
    let (local_base_url, _reqs) =
        spawn_mock_server(move |req| handle_remote_request(&state_clone, req)).await;

    let tmp = TempDir::new().expect("temp dir");
    let paths = temp_paths(&tmp);
    let dir_a = tmp.path().join("folder-a");
    let dir_b = tmp.path().join("folder-b");
    let dir_c = tmp.path().join("folder-c");
    std::fs::create_dir_all(&dir_a).expect("dir a");
    std::fs::create_dir_all(&dir_b).expect("dir b");
    std::fs::create_dir_all(&dir_c).expect("dir c");

    // Save folders A, B, and C, leaving A as the persisted active default.
    let mut persisted = crate::config::PersistedConfig::default();
    let id_a = persisted.upsert_local_connection(dir_a.clone(), Some("Folder A".to_owned()));
    let id_b = persisted.upsert_local_connection(dir_b.clone(), Some("Folder B".to_owned()));
    let id_c = persisted.upsert_local_connection(dir_c.clone(), Some("Folder C".to_owned()));
    assert!(persisted.set_active_connection(&id_a));
    persisted.save(&paths.config_file).expect("save config");

    // Launch overriding the active folder to saved folder B via CLI positional argument.
    let sink = Arc::new(EventRecorder::new());
    let mut cfg = ActorStartConfig::new(
        LaunchOptions {
            instance_dir: Some(dir_b.clone()),
            ..LaunchOptions::default()
        },
        sink.clone(),
        Arc::new(MemorySecretStore::persistent()),
    );
    cfg.paths_override = Some(paths);
    cfg.client_version = "0.14.0".to_owned();
    cfg.preconnected_local = Some((local_base_url, "admin-local-tok".to_owned()));
    let handle = start_runtime_with_config(cfg);

    let (active_id, running_id) = sink
        .wait_for(0, |ev| match ev {
            BackendEvent::ConnectionsUpdated {
                active_connection_id,
                running_connection_id,
                ..
            } => Some((active_connection_id.clone(), running_connection_id.clone())),
            _ => None,
        })
        .await;
    assert_eq!(active_id.as_deref(), Some(id_a.as_str()));
    assert_eq!(
        running_id.as_deref(),
        Some(id_b.as_str()),
        "CLI override targeting saved folder B must expose B as running_connection_id while keeping A as saved default"
    );

    sink.wait_for(0, |ev| {
        matches!(
            ev,
            BackendEvent::ServerStatusChanged(snap) if snap.phase == ServerPhase::Ready
        )
        .then_some(())
    })
    .await;

    // Removing inactive C preserves both A (saved active) and B (running).
    let before_remove_c = sink.len();
    handle.send(AppCommand::RemoveConnection { id: id_c.clone() });
    let (active_after_c, running_after_c) = sink
        .wait_for(before_remove_c, |ev| match ev {
            BackendEvent::ConnectionsUpdated {
                connections,
                active_connection_id,
                running_connection_id,
                ..
            } if !connections.iter().any(|c| c.id == id_c) => {
                Some((active_connection_id.clone(), running_connection_id.clone()))
            }
            _ => None,
        })
        .await;
    assert_eq!(active_after_c.as_deref(), Some(id_a.as_str()));
    assert_eq!(running_after_c.as_deref(), Some(id_b.as_str()));

    // Removing running B switches active_target back to saved default A and emits A as running.
    let before_remove_b = sink.len();
    handle.send(AppCommand::RemoveConnection { id: id_b.clone() });
    let (active_after_b, running_after_b) = sink
        .wait_for(before_remove_b, |ev| match ev {
            BackendEvent::ConnectionsUpdated {
                connections,
                active_connection_id,
                running_connection_id,
                ..
            } if !connections.iter().any(|c| c.id == id_b) => {
                Some((active_connection_id.clone(), running_connection_id.clone()))
            }
            _ => None,
        })
        .await;
    assert_eq!(active_after_b.as_deref(), Some(id_a.as_str()));
    assert_eq!(
        running_after_b.as_deref(),
        Some(id_a.as_str()),
        "removing running CLI-override folder B must update running_connection_id to fallback folder A"
    );

    handle.shutdown_and_wait();
}

#[tokio::test]
async fn switching_from_mismatched_remote_to_failing_local_bootstrap_clears_version_gate() {
    let state = default_remote_state("0.15.0", "tok_mismatch_switch");
    let state_clone = Arc::clone(&state);
    let (origin, _reqs) =
        spawn_mock_server(move |req| handle_remote_request(&state_clone, req)).await;

    let tmp = TempDir::new().expect("temp dir");
    let paths = temp_paths(&tmp);
    // Use a regular file as the saved local folder path so `ensure_essential_instance` fails
    // before local server discovery or preflight on every platform (including root CI containers).
    let failing_local_path = tmp.path().join("unwritable-instance-path");
    std::fs::write(&failing_local_path, b"not a directory").expect("create blocking file");

    let mut persisted = crate::config::PersistedConfig::default();
    let local_id = persisted
        .upsert_local_connection(failing_local_path.clone(), Some("Broken Local".to_owned()));
    let expected_local_dir = persisted
        .connection_by_id(&local_id)
        .and_then(|conn| conn.instance_dir())
        .expect("saved local dir")
        .to_path_buf();
    let remote_id =
        persisted.upsert_remote_connection(origin.clone(), Some("Mismatched Remote".to_owned()));
    assert!(persisted.set_active_connection(&remote_id));
    persisted.save(&paths.config_file).expect("save config");

    let sink = Arc::new(EventRecorder::new());
    let mut cfg = ActorStartConfig::new(
        LaunchOptions::default(),
        sink.clone(),
        Arc::new(MemorySecretStore::persistent()),
    );
    cfg.paths_override = Some(paths);
    cfg.client_version = "0.14.0".to_owned();
    let handle = start_runtime_with_config(cfg);

    // Confirm remote blocks with VersionGateState::Mismatched.
    sink.wait_for(0, |ev| {
        matches!(
            ev,
            BackendEvent::VersionGateChanged(VersionGateState::Mismatched { server, client })
                if server == "0.15.0" && client == "0.14.0"
        )
        .then_some(())
    })
    .await;

    // Switch to the failing local folder; bootstrap must fail and clear the blocking gate first.
    let before_switch = sink.len();
    handle.send(AppCommand::SelectConnection {
        id: local_id.clone(),
    });
    let err_msg = sink
        .wait_for(before_switch, |ev| match ev {
            BackendEvent::ServerStatusChanged(snap)
                if snap.phase == ServerPhase::Error
                    && snap.remote_origin.is_none()
                    && snap.instance_dir == expected_local_dir =>
            {
                snap.error.clone()
            }
            _ => None,
        })
        .await;
    assert!(
        err_msg.contains("failed to prepare instance directory"),
        "expected bootstrap failure error, got: {err_msg}"
    );

    let post_switch = &sink.snapshot()[before_switch..];
    let gate_clear_pos = post_switch.iter().position(|ev| {
        matches!(
            ev,
            BackendEvent::VersionGateChanged(gate) if !gate.blocks_connection()
        )
    });
    let error_pos = post_switch.iter().position(|ev| {
        matches!(
            ev,
            BackendEvent::ServerStatusChanged(snap)
                if snap.phase == ServerPhase::Error && snap.remote_origin.is_none()
        )
    });
    assert!(
        gate_clear_pos.is_some() && error_pos.is_some() && gate_clear_pos < error_pos,
        "switching off a mismatched remote must emit a non-blocking VersionGateChanged before local bootstrap fails; events: {post_switch:?}"
    );
    assert!(
        !post_switch.iter().any(|ev| matches!(
            ev,
            BackendEvent::VersionGateChanged(gate) if gate.blocks_connection()
        )),
        "no blocking version gate should remain after switching to the local folder"
    );

    handle.shutdown_and_wait();
}
