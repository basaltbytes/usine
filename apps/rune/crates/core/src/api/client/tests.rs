use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::*;
use crate::commands::EssentialPermissionAnswer;
use crate::test_clock::loopback_delay;

#[derive(Clone, Debug)]
pub(crate) struct RecordedRequest {
    pub(crate) method: String,
    pub(crate) target: String,
    pub(crate) headers: HashMap<String, String>,
    pub(crate) body: String,
}

#[derive(Clone)]
pub(crate) struct MockResponse {
    status: u16,
    pub(crate) headers: Vec<(String, String)>,
    body: String,
    /// Whether the server closes the connection instead of answering.
    cut: bool,
}

impl MockResponse {
    pub(crate) fn cut() -> Self {
        Self {
            cut: true,
            ..Self::no_content()
        }
    }

    pub(crate) fn json(status: u16, value: &Value) -> Self {
        Self {
            status,
            headers: vec![("content-type".to_owned(), "application/json".to_owned())],
            body: value.to_string(),
            cut: false,
        }
    }

    pub(crate) fn no_content() -> Self {
        Self {
            status: 204,
            headers: Vec::new(),
            body: String::new(),
            cut: false,
        }
    }
}

pub(crate) async fn spawn_mock_http<F>(handler: F) -> (String, Arc<Mutex<Vec<RecordedRequest>>>)
where
    F: Fn(&RecordedRequest) -> MockResponse + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let recorded_clone = Arc::clone(&recorded);
    let handler = Arc::new(handler);

    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let recorded = Arc::clone(&recorded_clone);
            let handler = Arc::clone(&handler);
            tokio::spawn(async move {
                let Some(req) = read_http_request(&mut socket).await else {
                    return;
                };
                recorded.lock().expect("lock").push(req.clone());
                loopback_delay().await;
                let resp = handler(&req);
                if resp.cut {
                    return;
                }
                let mut head = format!(
                    "HTTP/1.1 {} OK\r\nContent-Length: {}\r\nConnection: close\r\n",
                    resp.status,
                    resp.body.len()
                );
                for (name, value) in resp.headers {
                    head.push_str(&format!("{name}: {value}\r\n"));
                }
                head.push_str("\r\n");
                if socket.write_all(head.as_bytes()).await.is_err() {
                    return;
                }
                let _ = socket.write_all(resp.body.as_bytes()).await.ok();
            });
        }
    });

    (format!("http://127.0.0.1:{port}"), recorded)
}

pub(crate) async fn read_http_request(
    socket: &mut tokio::net::TcpStream,
) -> Option<RecordedRequest> {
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

    let head_str = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let mut lines = head_str.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();

    let mut headers = HashMap::new();
    let mut content_length: usize = 0;
    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            let key = name.trim().to_ascii_lowercase();
            let value = val.trim().to_owned();
            if key == "content-length" {
                content_length = value.parse().unwrap_or(0);
            }
            headers.insert(key, value);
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

    Some(RecordedRequest {
        method,
        target,
        headers,
        body,
    })
}

#[test]
fn validates_strict_loopback_base_urls() {
    assert!(UsineClient::new("http://127.0.0.1:17332", "tok").is_ok());
    assert!(UsineClient::new("http://localhost:17332", "tok").is_ok());
    assert!(UsineClient::new("https://127.0.0.1:17332", "tok").is_err());
    assert!(UsineClient::new("http://example.com:17332", "tok").is_err());
    assert!(UsineClient::new("http://192.168.0.1:17332", "tok").is_err());
    assert!(UsineClient::new("http://127.0.0.1", "tok").is_err());
    assert!(UsineClient::new("http://127.0.0.1:17332/api", "tok").is_err());
    assert!(UsineClient::new("http://127.0.0.1:17332", "   ").is_err());
}

#[tokio::test]
async fn sends_views_routes_without_view_header_strict_json_and_splits_loop_path() {
    let (base_url, recorded) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("GET", "/api/views/overview") => MockResponse::json(
            200,
            &json!({ "_tag": "Ready", "webPages": "essential" }),
        ),
        ("GET", "/api/views/navigation") => MockResponse::json(
            200,
            &json!({
                "_tag": "Ready",
                "webPages": "full",
                "projects": [{
                    "id": "main",
                    "name": "Main",
                    "repository": "acme/repo",
                    "status": "active"
                }]
            }),
        ),
        ("GET", "/api/views/attention") => MockResponse::json(
            200,
            &json!({
                "needsYou": [{
                    "_tag": "SourceFailureNeed",
                    "attention": { "id": "source-failure:main/work", "revision": "rev-1" },
                    "projects": ["main"],
                    "notice": {
                        "code": "need.source_failure",
                        "data": {},
                        "severity": "warning",
                        "title": "Source failed for main\\_work",
                        "message": "Check token \\[expired\\]",
                        "actions": []
                    }
                }],
                "dismissedNeeds": []
            }),
        ),
        ("GET", "/api/views/desk") => MockResponse::json(200, &json!({})),
        ("GET", "/api/views/projects/main/board") => MockResponse::json(
            200,
            &json!({
                "id": "main",
                "repository": "acme/repo",
                "status": "active",
                "board": { "lanes": [] }
            }),
        ),
        ("GET", "/api/views/tasks/acme/repo/42") => MockResponse::json(
            200,
            &json!({
                "repository": "acme/repo",
                "number": 42,
                "title": "Fix bug",
                "current": "acme/repo#42",
                "lane": { "id": "todo", "name": "Todo" }
            }),
        ),
        ("GET", "/api/views/runs/run-1?after=12") => MockResponse::json(
            200,
            &json!({
                "run": {
                    "id": "run-1",
                    "itemKey": "acme/repo#42",
                    "loop": "main/work",
                    "repository": "acme/repo",
                    "agent": "builder",
                    "agentBrain": { "harness": "h", "model": "m", "effort": "medium" },
                    "state": {
                        "_tag": "Running",
                        "label": { "code": "run.state.running", "data": {}, "message": "Running" }
                    },
                    "openedAt": "2026-12-08T00:00:00Z",
                    "can": {
                        "cancel": { "allowed": true }
                    }
                },
                "duration": {},
                "usage": {}
            }),
        ),
        ("POST", "/api/loops/main/work/pause") => MockResponse::json(200, &json!({ "ok": true })),
        ("POST", "/api/conversations/c1/requests/r1/answer") => MockResponse::json(
            200,
            &json!({
                "id": "r1",
                "conversation": "c1",
                "turn": "t1",
                "toolCall": null,
                "operation": "merge",
                "summary": "Merge PR",
                "target": "acme/repo",
                "project": "main",
                "permission": "maintain",
                "requestedAt": "2026-12-08T00:00:00Z",
                "state": { "_tag": "Answered" },
                "reportedIn": null,
                "answerable": false
            }),
        ),
        _ => MockResponse::json(
            404,
            &json!({ "code": "http.not_found", "data": {}, "message": format!("unmatched {} {}", req.method, req.target) }),
        ),
    })
    .await;

    let client = UsineClient::new(&base_url, "admin-secret").expect("client");

    let ov = client.overview().await.expect("overview");
    assert_eq!(ov.web_pages(), "essential");
    let nav = client.overview_shell().await.expect("navigation");
    assert_eq!(nav.web_pages(), "full");
    let att = client.overview_attention().await.expect("attention");
    assert_eq!(att.needs_you.len(), 1);
    assert_eq!(att.needs_you[0].attention_id(), "source-failure:main/work");
    assert_eq!(att.needs_you[0].title(), "Source failed for main_work");
    let _ = client.desk().await.expect("desk");
    let _ = client.project("main").await.expect("project");
    let _ = client.task("acme/repo", 42).await.expect("task");
    let tail = client.run_tail("run-1", 12).await.expect("run_tail");
    assert_eq!(tail.run.state, "Running");
    assert!(tail.run.can.cancel.allowed);
    assert!(!tail.run.can.retry.allowed);
    let _ = client
        .toggle_loop_pause("main/work", true)
        .await
        .expect("pause");
    let _ = client
        .answer_permission_request("c1", "r1", EssentialPermissionAnswer::Once)
        .await
        .expect("answer once");
    let _ = client
        .answer_permission_request("c1", "r1", EssentialPermissionAnswer::Deny)
        .await
        .expect("answer deny");

    let reqs = recorded.lock().expect("lock").clone();
    assert_eq!(reqs.len(), 10);

    // Native client never sends Origin or legacy x-usine-view headers.
    for req in &reqs {
        assert!(!req.headers.contains_key("origin"));
        assert!(!req.headers.contains_key("x-usine-view"));
        assert_eq!(
            req.headers.get("authorization").map(String::as_str),
            Some("Bearer admin-secret")
        );
    }

    assert_eq!(reqs[0].target, "/api/views/overview");
    assert_eq!(reqs[1].target, "/api/views/navigation");
    assert_eq!(reqs[2].target, "/api/views/attention");
    assert_eq!(reqs[3].target, "/api/views/desk");
    assert_eq!(reqs[4].target, "/api/views/projects/main/board");
    assert_eq!(reqs[5].target, "/api/views/tasks/acme/repo/42");
    assert_eq!(reqs[6].target, "/api/views/runs/run-1?after=12");
    assert_eq!(reqs[7].target, "/api/loops/main/work/pause");
    assert!(reqs[7].body.is_empty());

    assert_eq!(reqs[8].body, r#"{"answer":"once"}"#);
    assert_eq!(reqs[9].body, r#"{"answer":"deny"}"#);
}

#[tokio::test]
async fn upgrades_member_session_with_token_mode_and_respects_bootstrap_and_not_a_member() {
    #[derive(Clone, Copy)]
    enum Mode {
        BootstrapTrue,
        NotAMember403,
        MemberFragmentUrl,
        MemberBareNoWeb,
    }

    let mode = Arc::new(Mutex::new(Mode::BootstrapTrue));
    let mode_clone = Arc::clone(&mode);

    let (base_url, recorded) = spawn_mock_http(move |req| {
        let current = *mode_clone.lock().expect("lock");
        match (req.method.as_str(), req.target.as_str()) {
            ("POST", "/api/auth/link") => match current {
                Mode::MemberBareNoWeb => MockResponse::json(200, &json!({ "url": "bare-link-tok" })),
                _ => MockResponse::json(
                    200,
                    &json!({ "url": "http://127.0.0.1:17332/sign-in#link=one%2Btime-tok" }),
                ),
            },
            ("POST", "/api/auth/link/consume") => match current {
                Mode::BootstrapTrue => {
                    MockResponse::json(200, &json!({ "ok": true, "bootstrap": true }))
                }
                Mode::NotAMember403 => MockResponse::json(
                    403,
                    &json!({
                        "code": "auth.not_a_member",
                        "data": {},
                        "message": "No enrolled members yet"
                    }),
                ),
                Mode::MemberFragmentUrl => MockResponse::json(
                    200,
                    &json!({
                        "ok": true,
                        "bootstrap": false,
                        "token": "member-device-secret"
                    }),
                ),
                Mode::MemberBareNoWeb => MockResponse::json(
                    200,
                    &json!({
                        "ok": true,
                        "bootstrap": false,
                        "token": "bare-member-secret"
                    }),
                ),
            },
            ("GET", "/api/auth/session") => MockResponse::json(
                200,
                &json!({
                    "member": { "id": 7, "login": "octocat" },
                    "csrf": "unused"
                }),
            ),
            _ => MockResponse::json(
                409,
                &json!({ "code": "run.operation_rejected", "data": {}, "message": "already \\_closed\\_" }),
            ),
        }
    })
    .await;

    // 1. Bootstrap mode keeps admin token and returns Ok(None).
    *mode.lock().expect("lock") = Mode::BootstrapTrue;
    let bootstrap_client = UsineClient::new(&base_url, "admin-tok").expect("client");
    assert_eq!(
        bootstrap_client
            .upgrade_to_member_session()
            .await
            .expect("bootstrap consume"),
        None
    );
    assert_eq!(bootstrap_client.active_bearer(), "admin-tok");

    // 2. 403 auth.not_a_member (0 members with as:"token") keeps local admin token and returns Ok(None).
    *mode.lock().expect("lock") = Mode::NotAMember403;
    let setup_client = UsineClient::new(&base_url, "admin-tok").expect("client");
    assert_eq!(
        setup_client
            .upgrade_to_member_session()
            .await
            .expect("not a member stays on admin"),
        None
    );
    assert_eq!(setup_client.active_bearer(), "admin-tok");

    // 3. Normal mode upgrades via JSON token (no Set-Cookie) and percent-decodes #link=.
    *mode.lock().expect("lock") = Mode::MemberFragmentUrl;
    let client = UsineClient::new(&base_url, "admin-tok").expect("client");
    let login = client
        .upgrade_to_member_session()
        .await
        .expect("member upgrade");
    assert_eq!(login.as_deref(), Some("octocat"));
    assert_eq!(client.active_bearer(), "member-device-secret");
    assert_eq!(client.member_login().as_deref(), Some("octocat"));

    // 4. Bare token from --no-web server upgrades cleanly as well.
    *mode.lock().expect("lock") = Mode::MemberBareNoWeb;
    let bare_client = UsineClient::new(&base_url, "admin-tok").expect("client");
    assert_eq!(
        bare_client
            .upgrade_to_member_session()
            .await
            .expect("bare token upgrade")
            .as_deref(),
        Some("octocat")
    );
    assert_eq!(bare_client.active_bearer(), "bare-member-secret");

    // Verify ConsumeLink payloads sent `as: "token"` and decoded tokens, and session used member token.
    let reqs = recorded.lock().expect("lock").clone();
    let consume_reqs: Vec<&RecordedRequest> = reqs
        .iter()
        .filter(|r| r.target == "/api/auth/link/consume")
        .collect();
    assert_eq!(consume_reqs.len(), 4);
    assert_eq!(
        serde_json::from_str::<Value>(&consume_reqs[2].body).expect("parse fragment consume"),
        json!({ "token": "one+time-tok", "as": "token" })
    );
    assert_eq!(
        serde_json::from_str::<Value>(&consume_reqs[3].body).expect("parse bare consume"),
        json!({ "token": "bare-link-tok", "as": "token" })
    );

    let session_req = reqs
        .iter()
        .find(|r| r.target == "/api/auth/session")
        .expect("session call");
    assert_eq!(
        session_req.headers.get("authorization").map(String::as_str),
        Some("Bearer member-device-secret")
    );

    // 5. Structured HTTP error decoding.
    let err = client.overview().await.expect_err("409 error");
    match err {
        ApiError::Http {
            status,
            code,
            message,
        } => {
            assert_eq!(status, 409);
            assert_eq!(code.as_deref(), Some("run.operation_rejected"));
            assert_eq!(message, "already _closed_");
        }
        other => panic!("expected ApiError::Http, got {other:?}"),
    }
}

#[test]
fn percent_encodes_slashed_entity_identifiers_as_single_segment() {
    let client = UsineClient::new("http://127.0.0.1:17332", "tok").expect("client");
    let url = client
        .endpoint_url(
            &[
                "api",
                "configuration",
                "entities",
                "loop",
                "usine/start-dev",
            ],
            &[],
        )
        .expect("url");
    assert_eq!(
        url.path(),
        "/api/configuration/entities/loop/usine%2Fstart-dev"
    );

    let label_url = client
        .endpoint_url(
            &["api", "configuration", "entities", "label", "usine/area/ui"],
            &[],
        )
        .expect("label url");
    assert_eq!(
        label_url.path(),
        "/api/configuration/entities/label/usine%2Farea%2Fui"
    );
}

#[test]
fn decodes_structured_configuration_refusals_and_version_mismatch() {
    let stale_body = json!({
        "code": "configuration.stale_revision",
        "data": { "expected": 4, "current": 7 },
        "message": "The configuration changed\\."
    })
    .to_string();
    match decode_http_error_body(reqwest::StatusCode::CONFLICT, &stale_body) {
        ApiError::StaleRevision {
            expected,
            current,
            message,
        } => {
            assert_eq!(expected, 4);
            assert_eq!(current, 7);
            assert_eq!(message, "The configuration changed.");
        }
        other => panic!("expected StaleRevision, got {other:?}"),
    }

    let invalid_body = json!({
        "code": "configuration.invalid",
        "data": {
            "problems": [
                {
                    "entity": { "kind": "loop", "identifier": "usine/start-dev" },
                    "path": ["trigger", "label", 0],
                    "message": "Invalid label",
                    "expression": "item.state == 'OPEN'",
                    "position": 5
                }
            ]
        },
        "message": "Loop validation failed"
    })
    .to_string();
    match decode_http_error_body(reqwest::StatusCode::UNPROCESSABLE_ENTITY, &invalid_body) {
        ApiError::ConfigurationInvalid { message, problems } => {
            assert_eq!(message, "Loop validation failed");
            assert_eq!(problems.len(), 1);
            assert_eq!(problems[0].entity.kind, "loop");
            assert_eq!(problems[0].entity.identifier, "usine/start-dev");
            assert_eq!(problems[0].path_strings(), vec!["trigger", "label", "0"]);
            assert_eq!(problems[0].position, Some(5));
        }
        other => panic!("expected ConfigurationInvalid, got {other:?}"),
    }

    let revert_body = json!({
        "code": "configuration.revert_blocked",
        "data": {
            "entities": [
                { "kind": "project", "identifier": "usine" }
            ]
        },
        "message": "Later revisions modified these entities"
    })
    .to_string();
    match decode_http_error_body(reqwest::StatusCode::CONFLICT, &revert_body) {
        ApiError::ConfigurationRevertBlocked { message, entities } => {
            assert_eq!(message, "Later revisions modified these entities");
            assert_eq!(entities.len(), 1);
            assert_eq!(entities[0].kind, "project");
            assert_eq!(entities[0].identifier, "usine");
        }
        other => panic!("expected ConfigurationRevertBlocked, got {other:?}"),
    }

    // HTTP 426 api.version_mismatch decodes to ApiError::VersionMismatch.
    let mismatch_body = json!({
        "code": "api.version_mismatch",
        "data": { "server": "2.0", "client": "1.0" },
        "message": "Client API 1\\.0 is incompatible with server API 2\\.0"
    })
    .to_string();
    match decode_http_error_body(reqwest::StatusCode::UPGRADE_REQUIRED, &mismatch_body) {
        ApiError::VersionMismatch {
            server,
            client,
            message,
        } => {
            assert_eq!(server, "2.0");
            assert_eq!(client, "1.0");
            assert_eq!(
                message,
                "Client API 1.0 is incompatible with server API 2.0"
            );
        }
        other => panic!("expected VersionMismatch, got {other:?}"),
    }

    // `/api/ready` 503 legacy `{ "error": "Starting" }` still decodes gracefully.
    let starting_body = json!({ "error": "Starting" }).to_string();
    match decode_http_error_body(reqwest::StatusCode::SERVICE_UNAVAILABLE, &starting_body) {
        ApiError::Http {
            status,
            code,
            message,
        } => {
            assert_eq!(status, 503);
            assert_eq!(code.as_deref(), Some("Starting"));
            assert_eq!(message, "Starting");
        }
        other => panic!("expected ApiError::Http for 503 Starting, got {other:?}"),
    }
}

#[test]
fn configuration_request_payloads_omit_unset_optional_fields() {
    use crate::api::types::{
        ConfigurationReplacement, ConfigurationWrite, LoopDraftRequest, LoopPreviewRequest,
    };

    let rep = ConfigurationReplacement {
        expected: 3,
        value: Some(json!({ "name": "ready" })),
        text: None,
        message: None,
        save: None,
        position: None,
    };
    let rep_json = serde_json::to_value(&rep).expect("serialize replacement");
    assert_eq!(
        rep_json,
        json!({ "expected": 3, "value": { "name": "ready" } })
    );

    let write = ConfigurationWrite {
        expected: 5,
        message: None,
        save: Some("abc".to_owned()),
    };
    let write_json = serde_json::to_value(&write).expect("serialize write");
    assert_eq!(write_json, json!({ "expected": 5, "save": "abc" }));

    let draft = LoopDraftRequest {
        name: "usine/start-dev".to_owned(),
        value: Some(json!({})),
        text: None,
    };
    let draft_json = serde_json::to_value(&draft).expect("serialize draft");
    assert_eq!(
        draft_json,
        json!({ "name": "usine/start-dev", "value": {} })
    );

    let preview = LoopPreviewRequest {
        name: "usine/start-dev".to_owned(),
        value: json!({}),
        item_key: None,
    };
    let preview_json = serde_json::to_value(&preview).expect("serialize preview");
    assert_eq!(
        preview_json,
        json!({ "name": "usine/start-dev", "value": {} })
    );
}

#[tokio::test]
async fn configuration_entity_check_and_preview_endpoints_use_exact_wire_contracts() {
    use crate::api::types::{
        ConfigurationReplacement, ConfigurationWrite, LoopDraftRequest, LoopPreviewRequest,
    };

    let (base_url, recorded) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("GET", "/api/configuration/head") => MockResponse::json(200, &json!({ "number": 12 })),
        ("GET", "/api/configuration/entities/loop/usine%2Fstart-dev") => MockResponse::json(
            200,
            &json!({
                "key": { "kind": "loop", "identifier": "usine/start-dev" },
                "value": { "name": "usine/start-dev" },
                "text": "---\n---\nPrompt",
                "number": 12
            }),
        ),
        ("PUT", "/api/configuration/entities/loop/usine%2Fstart-dev") => MockResponse::json(
            200,
            &json!({
                "number": 13,
                "actor": "octocat",
                "time": "2026-12-09T00:00:00Z",
                "message": "Update loop",
                "entities": [{ "kind": "loop", "identifier": "usine/start-dev" }],
                "changes": []
            }),
        ),
        ("DELETE", "/api/configuration/entities/label/usine%2Fold-label") => MockResponse::json(
            200,
            &json!({
                "number": 14,
                "actor": "octocat",
                "time": "2026-12-09T00:01:00Z",
                "message": null,
                "entities": [{ "kind": "label", "identifier": "usine/old-label" }],
                "changes": []
            }),
        ),
        ("POST", "/api/configuration/loops/check") => MockResponse::json(
            200,
            &json!({
                "problems": [
                    { "path": ["trigger", "if"], "message": "Syntax error", "position": 2 }
                ]
            }),
        ),
        ("POST", "/api/configuration/loops/preview") => MockResponse::json(
            200,
            &json!({
                "stream": "issue",
                "items": [
                    {
                        "itemKey": "acme/repo#1",
                        "repository": "acme/repo",
                        "kind": "issue",
                        "number": 1,
                        "title": "Demo",
                        "url": "https://github.com/acme/repo/issues/1",
                        "state": "issue-open",
                        "priority": -1
                    }
                ],
                "total": 1,
                "prompt": { "itemKey": "acme/repo#1", "text": "Fix #1" },
                "repositoriesWithoutItems": [],
                "failures": []
            }),
        ),
        _ => MockResponse::json(
            404,
            &json!({ "error": "ConfigurationNotFound", "message": format!("unmatched {} {}", req.method, req.target) }),
        ),
    })
    .await;

    let client = UsineClient::new(&base_url, "admin-tok").expect("client");

    let head = client.configuration_head().await.expect("head");
    assert_eq!(head.number, 12);

    let entity = client
        .configuration_entity("loop", "usine/start-dev")
        .await
        .expect("entity");
    assert_eq!(entity.number, 12);
    assert_eq!(entity.key.identifier, "usine/start-dev");

    let rev = client
        .replace_configuration_entity(
            "loop",
            "usine/start-dev",
            &ConfigurationReplacement {
                expected: 12,
                value: Some(json!({ "name": "usine/start-dev" })),
                text: None,
                message: Some("Update loop".to_owned()),
                save: None,
                position: None,
            },
        )
        .await
        .expect("replace");
    assert_eq!(rev.number, 13);

    let del = client
        .delete_configuration_entity(
            "label",
            "usine/old-label",
            &ConfigurationWrite {
                expected: 13,
                message: None,
                save: Some("save-1".to_owned()),
            },
        )
        .await
        .expect("delete");
    assert_eq!(del.number, 14);

    let checked = client
        .check_loop(&LoopDraftRequest {
            name: "usine/start-dev".to_owned(),
            value: Some(json!({ "name": "usine/start-dev" })),
            text: None,
        })
        .await
        .expect("check");
    assert_eq!(checked.problems.len(), 1);
    assert_eq!(checked.problems[0].path_strings(), vec!["trigger", "if"]);

    let preview = client
        .preview_loop(&LoopPreviewRequest {
            name: "usine/start-dev".to_owned(),
            value: json!({ "name": "usine/start-dev" }),
            item_key: None,
        })
        .await
        .expect("preview");
    assert_eq!(preview.total, 1);
    assert_eq!(preview.items[0].priority, -1);
    assert_eq!(
        preview.prompt.as_ref().map(|p| p.text.as_str()),
        Some("Fix #1")
    );

    let reqs = recorded.lock().expect("lock").clone();
    assert_eq!(reqs.len(), 6);
    assert_eq!(
        reqs[1].target,
        "/api/configuration/entities/loop/usine%2Fstart-dev"
    );
    assert_eq!(
        reqs[3].target,
        "/api/configuration/entities/label/usine%2Fold-label"
    );
    assert_eq!(reqs[3].body, r#"{"expected":13,"save":"save-1"}"#);
}

#[tokio::test]
async fn agents_task_full_edit_retry_run_again_and_cycle_reset_match_wire_contract() {
    use crate::api::types::{ConversationAnchorPayload, EditAndRetryRequest, RunAgainResult};
    use crate::commands::RunActionKind;

    let (base_url, recorded) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("GET", "/api/agents") => MockResponse::json(200, &json!(["builder", "reviewer"])),
        ("GET", "/api/views/tasks/acme/repo/42/history") => MockResponse::json(
            200,
            &json!({
                "repository": "acme/repo",
                "number": 42,
                "title": "Fix bug",
                "current": "acme/repo#42",
                "lane": { "id": "todo", "name": "Todo" },
                "runs": [{
                    "id": "run-1",
                    "itemKey": "acme/repo#42",
                    "loop": "main/work",
                    "repository": "acme/repo",
                    "agent": "builder",
                    "agentBrain": { "harness": "h1", "model": "m1", "effort": "medium" },
                    "state": "Succeeded",
                    "openedAt": "2026-12-08T00:00:00Z"
                }]
            }),
        ),
        ("POST", "/api/runs/run-1/edit-and-retry") => MockResponse::json(200, &json!({ "ok": true })),
        ("POST", "/api/runs/run-1/run-again") => MockResponse::json(
            200,
            &json!({ "_tag": "Claimed", "eventId": "ev-1", "runId": "run-2" }),
        ),
        ("POST", "/api/runs/run-blocked/run-again") => MockResponse::json(
            200,
            &json!({ "_tag": "CycleBlocked", "eventId": "ev-2", "ask": { "id": "ask-1", "limit": 3 } }),
        ),
        ("POST", "/api/conversations") => MockResponse::json(
            200,
            &json!({
                "conversation": {
                    "id": "conv-1",
                    "title": "main/work run on #42",
                    "scope": { "_tag": "Project", "project": "main" },
                    "createdBy": "operator",
                    "createdAt": "2026-12-08T00:00:00Z"
                },
                "messages": [],
                "turns": [],
                "requests": []
            }),
        ),
        _ => MockResponse::json(
            404,
            &json!({ "error": "NotFound", "message": format!("unmatched {} {}", req.method, req.target) }),
        ),
    })
    .await;

    let client = UsineClient::new(&base_url, "admin-tok").expect("client");

    let agents = client.agents().await.expect("agents");
    assert_eq!(agents, vec!["builder".to_owned(), "reviewer".to_owned()]);

    let full_task = client.task_full("acme/repo", 42).await.expect("task_full");
    assert_eq!(full_task.runs.len(), 1);

    client
        .run_action(
            "run-1",
            &RunActionKind::EditAndRetry {
                task: "Revised prompt".to_owned(),
                agent: "reviewer".to_owned(),
            },
        )
        .await
        .expect("edit and retry");

    let claimed = client
        .run_again(
            "run-1",
            &EditAndRetryRequest {
                task: "Prompt".to_owned(),
                agent: "builder".to_owned(),
            },
        )
        .await
        .expect("run again claimed");
    assert!(matches!(claimed, RunAgainResult::Claimed { ref run_id, .. } if run_id == "run-2"));

    let blocked = client
        .run_again(
            "run-blocked",
            &EditAndRetryRequest {
                task: "Prompt".to_owned(),
                agent: "builder".to_owned(),
            },
        )
        .await
        .expect("run again blocked");
    assert!(matches!(blocked, RunAgainResult::CycleBlocked { .. }));

    let conv = client
        .create_conversation(
            Some("main"),
            Some("main/work run on #42"),
            Some(ConversationAnchorPayload {
                kind: "run".to_owned(),
                reference: "run-1".to_owned(),
            }),
            "Check this run",
            Default::default(),
            None,
        )
        .await
        .expect("create conversation");
    assert_eq!(conv.conversation.id, "conv-1");

    let reqs = recorded.lock().expect("lock").clone();
    assert_eq!(reqs[1].target, "/api/views/tasks/acme/repo/42/history");
    assert!(!reqs[1].headers.contains_key("x-usine-view"));
    assert_eq!(
        reqs[2].body,
        r#"{"task":"Revised prompt","agent":"reviewer"}"#
    );
    assert!(
        reqs[5]
            .body
            .contains(r#""anchor":{"kind":"run","reference":"run-1"}"#)
    );
    assert!(reqs[5].body.contains(r#""title":"main/work run on #42""#));
    assert!(!reqs[5].body.contains(r#""reply""#));
}

#[tokio::test]
async fn new_run_task_diff_text_output_and_targeted_intervene_endpoints_match_wire_contract() {
    use crate::api::types::{FileChangesScope, FilePatchView, InterventionTarget};
    use crate::commands::InterveneKind;

    let (base_url, recorded) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("GET", "/api/views/projects/main") => MockResponse::json(
            200,
            &json!({
                "id": "main",
                "repository": "acme/repo",
                "status": "active",
                "board": { "lanes": [] }
            }),
        ),
        ("GET", "/api/runs/run-1/github-changes") => MockResponse::json(
            200,
            &json!({
                "attempts": [{
                    "attemptId": "att-1",
                    "changes": [
                        { "_tag": "BoardMoved", "at": "2026-12-09T01:00:00Z", "fromLane": "Todo", "toLane": "Doing" }
                    ]
                }]
            }),
        ),
        ("GET", "/api/runs/run-1/text/task?offset=0") => MockResponse::json(
            200,
            &json!({
                "runId": "run-1",
                "part": "task",
                "attemptId": null,
                "text": "Part 1 ",
                "offset": 0,
                "length": 13,
                "nextOffset": 7
            }),
        ),
        ("GET", "/api/runs/run-1/text/task?offset=7") => MockResponse::json(
            200,
            &json!({
                "runId": "run-1",
                "part": "task",
                "attemptId": null,
                "text": "Part 2",
                "offset": 7,
                "length": 13,
                "nextOffset": null
            }),
        ),
        ("GET", "/api/projects/acme/repo/tasks/42/runs?offset=25") => MockResponse::json(
            200,
            &json!({
                "runs": [],
                "total": 30,
                "nextOffset": null
            }),
        ),
        (
            "GET",
            "/api/views/projects/main/pull-requests/acme%2Frepo/42/files?scope=PullRequestFiles&base=aaa&head=bbb",
        ) => MockResponse::json(
            200,
            &json!({
                "base": "aaa",
                "head": "bbb",
                "files": [{
                    "path": "src/main.rs",
                    "oldPath": null,
                    "status": "modified",
                    "additions": 1,
                    "deletions": 0,
                    "patch": { "kind": "text", "text": "@@ -1 +1,2 @@\n+hi", "truncated": false },
                    "test": false,
                    "generated": false
                }],
                "filesTruncated": false
            }),
        ),
        (
            "GET",
            "/api/views/projects/main/pull-requests/acme%2Frepo/42/files?scope=CommitRangeFiles&base=aaa&head=stale",
        ) => MockResponse::json(
            409,
            &json!({
                "code": "code_host.pull_request_files_changed",
                "data": {},
                "message": "Head moved"
            }),
        ),
        ("GET", "/api/runs/run-1/outputs/walkthrough") => MockResponse::json(
            200,
            &json!({ "summary": "All good" }),
        ),
        ("GET", "/api/runs/run-1/outputs/old") => MockResponse::json(
            410,
            &json!({ "error": "StepOutputPrunedError", "message": "Output pruned" }),
        ),
        ("POST", "/api/runs/run-1/intervene") => MockResponse::json(200, &json!({ "ok": true })),
        ("GET", "/api/projects/acme/repo/items/42") => MockResponse::json(
            200,
            &json!({
                "itemKey": "acme/repo#42",
                "repository": "acme/repo",
                "kind": "issue",
                "number": 42,
                "title": "Demo",
                "url": "https://github.com/acme/repo/issues/42",
                "state": "issue-open",
                "labels": [],
                "author": "octocat",
                "entries": [],
                "entriesTotal": 0,
                "omitted": 0,
                "next": null
            }),
        ),
        _ => MockResponse::json(
            404,
            &json!({ "error": "NotFound", "message": format!("unmatched {} {}", req.method, req.target) }),
        ),
    })
    .await;

    let client = UsineClient::new(&base_url, "admin-tok").expect("client");

    let proj = client.project_full("main").await.expect("project_full");
    assert_eq!(proj.id.as_deref(), Some("main"));

    let gh = client
        .run_github_changes("run-1")
        .await
        .expect("github changes");
    assert_eq!(gh.attempts.len(), 1);

    let full_text = client
        .run_text_all("run-1", "task", None)
        .await
        .expect("run_text_all");
    assert_eq!(full_text, "Part 1 Part 2");

    let runs_page = client
        .task_runs_page("acme/repo", 42, 25)
        .await
        .expect("task_runs_page");
    assert_eq!(runs_page.total, 30);

    let files = client
        .pull_request_files(
            "main",
            "acme/repo",
            42,
            FileChangesScope::PullRequestFiles,
            "aaa",
            "bbb",
        )
        .await
        .expect("pull_request_files");
    assert_eq!(files.files.len(), 1);
    assert!(matches!(files.files[0].patch, FilePatchView::Text { .. }));

    let stale_err = client
        .pull_request_files(
            "main",
            "acme/repo",
            42,
            FileChangesScope::CommitRangeFiles,
            "aaa",
            "stale",
        )
        .await
        .expect_err("stale 409");
    assert!(matches!(
        stale_err,
        ApiError::Http { status: 409, code: Some(ref c), .. } if c == "code_host.pull_request_files_changed"
    ));

    let out = client
        .step_output("run-1", "walkthrough")
        .await
        .expect("step_output");
    assert_eq!(out["summary"], json!("All good"));

    let pruned_err = client
        .step_output("run-1", "old")
        .await
        .expect_err("pruned 410");
    assert!(matches!(pruned_err, ApiError::Http { status: 410, .. }));

    let _ = client
        .intervene(
            "run-1",
            "att-1",
            Some(InterventionTarget::Child {
                session_id: "child-9".to_owned(),
            }),
            &InterveneKind::Steer("Check edge case".to_owned()),
        )
        .await
        .expect("intervene");

    let item = client
        .item("acme/repo", 42, None, None)
        .await
        .expect("item");
    assert_eq!(item.number, 42);

    let reqs = recorded.lock().expect("lock").clone();
    assert_eq!(reqs[0].target, "/api/views/projects/main");
    assert!(!reqs[0].headers.contains_key("x-usine-view"));
    assert_eq!(
        reqs[5].target,
        "/api/views/projects/main/pull-requests/acme%2Frepo/42/files?scope=PullRequestFiles&base=aaa&head=bbb"
    );
    assert!(!reqs[5].headers.contains_key("x-usine-view"));
    assert!(
        reqs[9]
            .body
            .contains(r#""target":{"_tag":"Child","sessionId":"child-9"}"#)
    );
}

#[test]
fn remote_client_validates_origin_scheme_and_rejects_cleartext_non_loopback() {
    assert!(UsineClient::new_remote("https://usine.example.com", "tok").is_ok());
    assert!(UsineClient::new_remote("https://usine.example.com:8443/", "tok").is_ok());
    assert!(UsineClient::new_remote("http://127.0.0.1:7331", "tok").is_ok());
    assert!(UsineClient::new_remote("http://localhost:7331", "tok").is_ok());

    assert!(UsineClient::new_remote("http://usine.example.com", "tok").is_err());
    assert!(UsineClient::new_remote("https://user:pass@usine.example.com", "tok").is_err());
    assert!(UsineClient::new_remote("https://usine.example.com/subpath", "tok").is_err());
    assert!(UsineClient::new_remote("https://usine.example.com?q=1", "tok").is_err());
    assert!(UsineClient::new_remote("https://usine.example.com", "   ").is_err());
}

mod remote;
pub(crate) mod transport;

#[tokio::test]
async fn conversation_unread_count_uses_the_member_endpoint() {
    let (url, _) = spawn_mock_http(|request| {
        assert_eq!(request.method, "GET");
        assert_eq!(request.target, "/api/conversations/unread");
        assert_eq!(request.headers["authorization"], "Bearer device");
        MockResponse::json(200, &json!({ "count": 12 }))
    })
    .await;
    let client = UsineClient::new_remote(url, "device").unwrap();
    assert_eq!(client.unread_conversations().await.unwrap(), 12);
}

mod actions;
mod attachments;

#[tokio::test]
async fn setup_recovery_posts_saved_file_contents_and_replaces_without_a_body() {
    let (base, requests) =
        spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
            ("POST", "/api/setup/restore" | "/api/setup/replace-app") => {
                MockResponse::json(200, &json!({"ok": true}))
            }
            _ => MockResponse::json(404, &json!({})),
        })
        .await;
    let client = UsineClient::new(&base, "admin").unwrap();
    let credentials = r#"{"appId":123,"privateKey":"sample"}"#;
    assert!(client.restore_setup(credentials).await.unwrap().ok);
    assert!(client.replace_setup_app().await.unwrap().ok);
    let requests = requests.lock().unwrap();
    assert_eq!(requests[0].target, "/api/setup/restore");
    assert_eq!(
        serde_json::from_str::<Value>(&requests[0].body).unwrap(),
        json!({"credentials": credentials})
    );
    assert_eq!(requests[1].target, "/api/setup/replace-app");
    assert!(requests[1].body.is_empty());
}

#[tokio::test]
async fn configuration_drafts_encode_scoped_names_and_send_only_the_edited_side() {
    use crate::api::types::ConfigurationDraft;
    let (base, requests) =
        spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
            ("GET", "/api/configuration/templates/loop/p%2Ftriage")
            | ("POST", "/api/configuration/entities/loop/p%2Ftriage/draft") => MockResponse::json(
                200,
                &json!({
                    "key":{"kind":"loop","identifier":"p/triage"}, "value":null,
                    "text":"---", "problems":[{"path":["agent"],"message":"Required"}]
                }),
            ),
            _ => MockResponse::json(404, &json!({})),
        })
        .await;
    let client = UsineClient::new(&base, "admin").unwrap();
    let template = client
        .configuration_template("loop", "p/triage")
        .await
        .unwrap();
    assert_eq!(template.key.identifier, "p/triage");
    let source = ConfigurationDraft::Source {
        text: template.text,
    };
    let form = ConfigurationDraft::Form {
        value: json!({"agent":"dev"}),
    };
    for draft in [source, form] {
        let view = client
            .configuration_draft("loop", "p/triage", &draft)
            .await
            .unwrap();
        assert_eq!(view.problems[0].message, "Required");
    }
    let requests = requests.lock().unwrap();
    assert_eq!(requests[1].body, r#"{"text":"---"}"#);
    assert_eq!(requests[2].body, r#"{"value":{"agent":"dev"}}"#);
}

#[tokio::test]
async fn conditional_get_revalidates_the_retained_body_and_returns_a_replacement_tag() {
    let (url, _) = spawn_mock_http(|request| {
        let tag = request.headers.get("if-none-match").map(String::as_str);
        let mut response = if tag == Some("\"new\"") {
            MockResponse::json(304, &Value::Null)
        } else {
            assert_eq!(tag, Some("\"old\""));
            MockResponse::json(200, &json!({"revision": 2}))
        };
        response.headers.push(("etag".into(), "\"new\"".into()));
        response
    })
    .await;
    let client = UsineClient::new(url, "token").unwrap();
    let path = &["api", "views", "navigation"];
    let Conditional::Modified(next) = client
        .get_conditional::<Value>(path, &[], Some("\"old\""))
        .await
        .unwrap()
    else {
        panic!("changed body");
    };
    assert_eq!(next.value["revision"], 2);
    assert_eq!(next.etag.as_deref(), Some("\"new\""));
    assert!(matches!(
        client
            .get_conditional::<Value>(path, &[], next.etag.as_deref())
            .await
            .unwrap(),
        Conditional::NotModified
    ));
}

#[tokio::test]
async fn task_review_reads_latest_matching_project_thread_by_anchor() {
    let (url, _) = spawn_mock_http(|request| {
        let entry = |id:&str,project:&str,day:u32| json!({
            "conversation":{"id":id,"title":"Review","scope":{"_tag":"Project","project":project},"createdBy":"a","createdAt":"2026-01-01T00:00:00Z"},
            "lastActivity":format!("2026-01-{day:02}T00:00:00Z"),"lastMessage":1,"preview":"","archived":false
        });
        match request.target.as_str() {
            "/api/conversations?anchor=3871cd5e0ab431489da89529fb9a93497b347988d9daec3a42b744ca227172f4" =>
                MockResponse::json(200, &json!({"conversations":[entry("other","docs",4),entry("latest","core",3),entry("older","core",2)]})),
            "/api/conversations/latest" => MockResponse::json(200, &entry("latest","core",3)),
            _ => MockResponse::json(404, &json!({})),
        }
    }).await;
    let client = UsineClient::new_remote(url, "device").unwrap();
    let anchor = crate::api::types::ConversationAnchorPayload::task_review("acme/core", 142);
    let view = client
        .anchored_conversation("core", &anchor)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(view.conversation.id, "latest");
}

/// Catches a server without archives that the app takes for a credential without a member.
#[test]
fn a_listed_conversation_needs_its_archived_state_and_takes_null() {
    use crate::api::types::ConversationListEntry;

    let mut entry = json!({
        "conversation": {
            "id": "c",
            "title": "Why?",
            "scope": {"_tag": "Instance"},
            "createdBy": "operator",
            "createdAt": "2026-12-10T10:00:00.000Z",
        },
        "lastMessage": 1,
        "lastActivity": "2026-12-10T10:00:00.000Z",
        "preview": "",
    });
    let decode = |entry: &Value| serde_json::from_value::<ConversationListEntry>(entry.clone());
    let missing = decode(&entry).expect_err("the field is required");
    assert!(missing.to_string().contains("archived"), "{missing}");
    for (sent, read) in [
        (Value::Null, None),
        (true.into(), Some(true)),
        (false.into(), Some(false)),
    ] {
        entry["archived"] = sent;
        assert_eq!(decode(&entry).expect("entry").archived, read);
    }
}
