use super::*;

#[tokio::test]
async fn remote_client_verifies_session_and_never_calls_local_bootstrap_link() {
    let (base_url, recorded) = spawn_mock_http(|req| match req.target.as_str() {
        "/api/auth/session" => MockResponse::json(
            200,
            &json!({
                "member": { "id": 7, "login": "remote-op" },
                "permissions": [],
                "csrf": "unused"
            }),
        ),
        "/api/views/overview" => MockResponse::json(
            401,
            &json!({ "code": "auth.unauthorized", "data": {}, "message": "Token expired" }),
        ),
        other => MockResponse::json(500, &json!({ "error": "UnexpectedPath", "message": other })),
    })
    .await;
    let client = UsineClient::new_remote(&base_url, "dev_token_xyz").expect("remote client");
    assert!(client.is_remote());

    let session = client.verify_session().await.expect("verify session");
    assert_eq!(
        session.member.as_ref().map(|m| m.login.as_str()),
        Some("remote-op")
    );
    assert_eq!(client.member_login().as_deref(), Some("remote-op"));

    // A 401 on a device-token client must NOT attempt `/api/auth/link` upgrade.
    let err = client.overview().await.expect_err("401 propagates");
    assert!(matches!(err, ApiError::Http { status: 401, .. }));

    let reqs = recorded.lock().expect("lock").clone();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].target, "/api/auth/session");
    assert_eq!(
        reqs[0].headers.get("authorization").map(String::as_str),
        Some("Bearer dev_token_xyz")
    );
    assert_eq!(reqs[1].target, "/api/views/overview");
    assert_eq!(
        reqs[1].headers.get("authorization").map(String::as_str),
        Some("Bearer dev_token_xyz")
    );
}

#[tokio::test]
async fn project_blob_reads_plain_text_percent_encodes_repo_and_validates_sha() {
    let sha1 = "c".repeat(40);
    let sha256 = "0123456789abcdef".repeat(4);
    let expected_path_sha1 = format!("/api/projects/workspace/basaltbytes%2Fusine/blobs/{sha1}");
    let expected_path_sha256 =
        format!("/api/projects/workspace/basaltbytes%2Fusine/blobs/{sha256}");
    let not_found_sha = "f".repeat(40);
    let expected_path_404 =
        format!("/api/projects/workspace/basaltbytes%2Fusine/blobs/{not_found_sha}");

    let p1 = expected_path_sha1.clone();
    let p2 = expected_path_sha256.clone();
    let p404 = expected_path_404.clone();

    let (base_url, recorded) = spawn_mock_http(move |req| {
        if req.method == "GET" && req.target == p1 {
            MockResponse {
                status: 200,
                headers: vec![(
                    "content-type".to_owned(),
                    "text/plain; charset=utf-8".to_owned(),
                )],
                body: "export const changed = true;\n// not JSON!\n".to_owned(),
                cut: false,
            }
        } else if req.method == "GET" && req.target == p2 {
            MockResponse {
                status: 200,
                headers: vec![(
                    "content-type".to_owned(),
                    "text/plain; charset=utf-8".to_owned(),
                )],
                body: "sha256-blob\n".to_owned(),
                cut: false,
            }
        } else if req.method == "GET" && req.target == p404 {
            MockResponse::json(
                404,
                &json!({ "error": "BlobNotFoundError", "message": "No such blob" }),
            )
        } else {
            MockResponse::json(
                500,
                &json!({ "error": "Unexpected", "message": req.target }),
            )
        }
    })
    .await;

    let client = UsineClient::new(&base_url, "tok").expect("client");

    // Malformed SHAs are refused locally without making any HTTP request.
    for bad_sha in [
        "main",
        &"C".repeat(40),
        &"c".repeat(41),
        &"c".repeat(39),
        "..%2F..%2Fsecret",
    ] {
        let err = client
            .project_blob("workspace", "basaltbytes/usine", bad_sha)
            .await
            .expect_err("malformed SHA rejected");
        assert!(matches!(err, ApiError::InvalidParameter(_)), "{bad_sha}");
    }
    assert!(recorded.lock().expect("lock").is_empty());

    // Valid 40-char SHA-1 and 64-char SHA-256 blobs return raw plain text.
    let body1 = client
        .project_blob("workspace", "basaltbytes/usine", &sha1)
        .await
        .expect("sha1 blob");
    assert_eq!(body1, "export const changed = true;\n// not JSON!\n");

    let body2 = client
        .project_blob("workspace", "basaltbytes/usine", &sha256)
        .await
        .expect("sha256 blob");
    assert_eq!(body2, "sha256-blob\n");

    // Non-2xx decodes structured error body.
    let err_404 = client
        .project_blob("workspace", "basaltbytes/usine", &not_found_sha)
        .await
        .expect_err("404 error");
    assert!(matches!(
        err_404,
        ApiError::Http {
            status: 404,
            code: Some(ref c),
            ..
        } if c == "BlobNotFoundError"
    ));

    let reqs = recorded.lock().expect("lock").clone();
    assert_eq!(reqs.len(), 3);
    assert_eq!(reqs[0].target, expected_path_sha1);
    assert_eq!(reqs[1].target, expected_path_sha256);
    assert_eq!(reqs[2].target, expected_path_404);
}

#[tokio::test]
async fn walkthrough_review_reads_null_and_populated_and_saves_strict_json() {
    use crate::walkthrough::{ReviewMark, WalkthroughReviewState};
    use std::collections::BTreeMap;

    let saved_body: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let saved_body_clone = Arc::clone(&saved_body);

    let (base_url, recorded) =
        spawn_mock_http(
            move |req| match (req.method.as_str(), req.target.as_str()) {
                ("GET", "/api/runs/run-empty/outputs/walkthrough/review") => MockResponse {
                    status: 200,
                    headers: vec![("content-type".to_owned(), "application/json".to_owned())],
                    body: "null".to_owned(),
                    cut: false,
                },
                ("GET", "/api/runs/run-review/outputs/walkthrough/review") => {
                    let stored = saved_body_clone.lock().expect("lock").clone();
                    MockResponse {
                        status: 200,
                        headers: vec![("content-type".to_owned(), "application/json".to_owned())],
                        body: stored.unwrap_or_else(|| "null".to_owned()),
                        cut: false,
                    }
                }
                ("PUT", "/api/runs/run-review/outputs/walkthrough/review") => {
                    if req.body.contains(&"b".repeat(40)) {
                        return MockResponse::json(
                            409,
                            &json!({
                                "error": "WalkthroughStampMismatchError",
                                "message": "Stamp does not match walkthrough commit"
                            }),
                        );
                    }
                    *saved_body_clone.lock().expect("lock") = Some(req.body.clone());
                    MockResponse::json(200, &json!({ "ok": true }))
                }
                _ => {
                    MockResponse::json(404, &json!({ "error": "NotFound", "message": req.target }))
                }
            },
        )
        .await;

    let client = UsineClient::new(&base_url, "tok").expect("client");

    // 1. Null response decodes to Ok(None).
    assert_eq!(
        client
            .walkthrough_review("run-empty", "walkthrough")
            .await
            .expect("empty review"),
        None
    );

    // 2. Save without `pr` omits `"pr"` key on the wire, and rereads cleanly.
    let mut sections = BTreeMap::new();
    sections.insert(
        "intro".to_owned(),
        ReviewMark {
            hash: "hash-intro".to_owned(),
            at: "2026-12-10T07:00:00Z".to_owned(),
        },
    );
    let mut files = BTreeMap::new();
    files.insert(
        "intro//src/index.ts".to_owned(),
        ReviewMark {
            hash: "file-hash".to_owned(),
            at: "2026-12-10T07:01:00Z".to_owned(),
        },
    );
    let state_without_pr = WalkthroughReviewState {
        version: 1,
        walkthrough: "walkthroughs/review.md".to_owned(),
        pr: None,
        stamp: "a".repeat(40),
        sections,
        files,
    };
    client
        .save_walkthrough_review("run-review", "walkthrough", &state_without_pr)
        .await
        .expect("save without pr");

    let reread = client
        .walkthrough_review("run-review", "walkthrough")
        .await
        .expect("reread");
    assert_eq!(reread, Some(state_without_pr.clone()));

    // 3. Save with mismatched stamp surfaces 409 WalkthroughStampMismatchError.
    let mut bad_stamp = state_without_pr;
    bad_stamp.stamp = "b".repeat(40);
    bad_stamp.pr = Some(42);
    let conflict = client
        .save_walkthrough_review("run-review", "walkthrough", &bad_stamp)
        .await
        .expect_err("stamp mismatch");
    assert!(matches!(
        conflict,
        ApiError::Http {
            status: 409,
            code: Some(ref c),
            ..
        } if c == "WalkthroughStampMismatchError"
    ));

    let reqs = recorded.lock().expect("lock").clone();
    let put_without_pr = &reqs[1];
    assert_eq!(put_without_pr.method, "PUT");
    assert!(!put_without_pr.body.contains("\"pr\""));
    let put_with_pr = &reqs[3];
    assert!(put_with_pr.body.contains("\"pr\":42"));
}

#[test]
fn decodes_restart_required_reload_preflight_and_factory_config_refusals() {
    use crate::api::types::ReloadPreflightCause;
    use crate::commands::{ConfigurationWriteError, PermissionAnswer};

    assert_eq!(PermissionAnswer::Once.as_wire_str(), "once");
    assert_eq!(PermissionAnswer::Always.as_wire_str(), "always");
    assert_eq!(PermissionAnswer::Deny.as_wire_str(), "deny");
    assert_eq!(
        serde_json::to_string(&crate::api::types::AnswerPermissionRequest {
            answer: PermissionAnswer::Always.as_wire_str().to_owned(),
        })
        .expect("serialize always"),
        r#"{"answer":"always"}"#
    );

    let restart_body = json!({
        "code": "configuration.restart_required",
        "data": {
            "blocks": ["tracing", "workers"],
            "fields": ["tracing", "workers.build-1.kind"]
        },
        "message": "Restart usine up to apply changes\\."
    })
    .to_string();
    let restart_err = decode_http_error_body(reqwest::StatusCode::CONFLICT, &restart_body);
    match &restart_err {
        ApiError::RestartRequired {
            message,
            blocks,
            fields,
        } => {
            assert_eq!(message, "Restart usine up to apply changes.");
            assert_eq!(blocks, &vec!["tracing".to_owned(), "workers".to_owned()]);
            assert_eq!(
                fields,
                &vec!["tracing".to_owned(), "workers.build-1.kind".to_owned()]
            );
            assert!(restart_err.to_string().contains("workers.build-1.kind"));
        }
        other => panic!("expected RestartRequired, got {other:?}"),
    }
    assert!(matches!(
        ConfigurationWriteError::from_api_error(&restart_err),
        ConfigurationWriteError::RestartRequired { .. }
    ));

    let preflight_body = json!({
        "code": "configuration.reload_preflight_failed",
        "data": {
            "agents": ["developer"],
            "workers": ["build-1"],
            "cause": {
                "_tag": "WorkerCapabilityError",
                "worker": "build-1",
                "capability": "git",
                "message": "git binary not found"
            }
        },
        "message": "Worker build-1 missing git"
    })
    .to_string();
    let preflight_err = decode_http_error_body(reqwest::StatusCode::CONFLICT, &preflight_body);
    match &preflight_err {
        ApiError::ReloadPreflight {
            message,
            agents,
            workers,
            cause,
        } => {
            assert_eq!(message, "Worker build-1 missing git");
            assert_eq!(agents, &vec!["developer".to_owned()]);
            assert_eq!(workers, &vec!["build-1".to_owned()]);
            assert_eq!(
                cause.as_ref(),
                &ReloadPreflightCause::WorkerCapabilityError {
                    worker: "build-1".to_owned(),
                    capability: "git".to_owned(),
                    message: "git binary not found".to_owned(),
                }
            );
            assert_eq!(cause.message(), Some("git binary not found"));
        }
        other => panic!("expected ReloadPreflight, got {other:?}"),
    }
    assert!(matches!(
        ConfigurationWriteError::from_api_error(&preflight_err),
        ConfigurationWriteError::ReloadPreflight { .. }
    ));

    let factory_body = json!({
        "code": "configuration.load_failed",
        "data": {
            "file": "usine.yaml",
            "stage": "parse"
        },
        "message": "Unexpected YAML scalar"
    })
    .to_string();
    let factory_err =
        decode_http_error_body(reqwest::StatusCode::UNPROCESSABLE_ENTITY, &factory_body);
    match &factory_err {
        ApiError::FactoryConfig {
            message,
            file,
            stage,
        } => {
            assert_eq!(message, "Unexpected YAML scalar");
            assert_eq!(file, "usine.yaml");
            assert_eq!(stage, "parse");
            assert!(factory_err.to_string().contains("usine.yaml"));
        }
        other => panic!("expected FactoryConfig, got {other:?}"),
    }
    assert!(matches!(
        ConfigurationWriteError::from_api_error(&factory_err),
        ConfigurationWriteError::FactoryConfig { .. }
    ));

    // Verify percent-encoding and exact paths/queries for all full-mode endpoints.
    let client = UsineClient::new("http://127.0.0.1:17332", "tok").expect("client");
    assert_eq!(
        client
            .endpoint_url(&["api", "statistics"], &[("window", "7d")])
            .expect("statistics url")
            .as_str(),
        "http://127.0.0.1:17332/api/statistics?window=7d"
    );
    assert_eq!(
        client
            .endpoint_url(&["api", "statistics", "runs"], &[("window", "all")])
            .expect("run statistics url")
            .as_str(),
        "http://127.0.0.1:17332/api/statistics/runs?window=all"
    );
    assert_eq!(
        client
            .endpoint_url(
                &["api", "configuration", "labels", "basaltbytes/usine"],
                &[]
            )
            .expect("labels url")
            .path(),
        "/api/configuration/labels/basaltbytes%2Fusine"
    );
    assert_eq!(
        client
            .endpoint_url(
                &["api", "configuration", "revisions"],
                &[
                    ("project", "core"),
                    ("kind", "loop"),
                    ("identifier", "core/work"),
                    ("before", "10"),
                    ("limit", "50"),
                ],
            )
            .expect("revisions url")
            .as_str(),
        "http://127.0.0.1:17332/api/configuration/revisions?project=core&kind=loop&identifier=core%2Fwork&before=10&limit=50"
    );
    assert_eq!(
        client
            .endpoint_url(&["api", "configuration", "revisions", "9", "revert"], &[])
            .expect("revert url")
            .path(),
        "/api/configuration/revisions/9/revert"
    );
    assert_eq!(
        client
            .endpoint_url(&["api", "workers", "build-1", "preflight"], &[])
            .expect("preflight url")
            .path(),
        "/api/workers/build-1/preflight"
    );
    assert_eq!(
        client
            .endpoint_url(&["api", "supervisor", "grants", "g-1"], &[])
            .expect("grant url")
            .path(),
        "/api/supervisor/grants/g-1"
    );
    assert_eq!(
        client
            .endpoint_url(&["api", "tokens", "tok-1", "scopes"], &[])
            .expect("scopes url")
            .path(),
        "/api/tokens/tok-1/scopes"
    );
    assert_eq!(
        client
            .endpoint_url(&["api", "auth", "sign-out"], &[])
            .expect("sign-out url")
            .path(),
        "/api/auth/sign-out"
    );
}

#[tokio::test]
async fn full_mode_endpoints_match_exact_wire_paths_queries_and_payloads() {
    use crate::api::types::{
        AddMemberRequest, ConfigurationEntityKey, ConfigurationWrite, CreateTokenRequest,
        GitHubIdentityView, PermissionGrant, PermissionScope, SetTokenScopesRequest,
        StatisticsWindow, TokenOperationsUpdate, UpgradeRequest,
    };
    use crate::commands::PermissionAnswer;

    let (base_url, recorded) = spawn_mock_http(|req| {
        match (req.method.as_str(), req.target.as_str()) {
            ("GET", "/api/statistics?window=7d") => MockResponse::json(
                200,
                &json!({
                    "window": "7d",
                    "from": "2026-12-04T00:00:00Z",
                    "to": "2026-12-10T12:00:00Z",
                    "bucket": "day",
                    "loops": [],
                    "tasks": [],
                    "medianMillis": null,
                    "periods": [],
                    "firstTimeRight": 0,
                    "operatorActions": 0,
                    "time": null,
                    "tokens": null,
                    "untimed": null,
                    "unmetered": 0,
                    "agents": []
                }),
            ),
            ("GET", "/api/statistics/runs?window=all") => MockResponse::json(
                200,
                &json!({
                    "window": "all",
                    "from": "2026-01-01T00:00:00Z",
                    "to": "2026-12-10T12:00:00Z",
                    "bucket": "week",
                    "runs": { "succeeded": 3, "failed": 0, "canceled": 1 }
                }),
            ),
            ("GET", "/api/configuration/repositories") => {
                MockResponse::json(200, &json!(["acme/core", "acme/web"]))
            }
            ("GET", "/api/configuration/labels/acme%2Fcore") => MockResponse::json(
                200,
                &json!([{ "name": "ready", "color": "0e8a16", "description": "Ready" }]),
            ),
            (
                "GET",
                "/api/configuration/revisions?project=core&kind=loop&before=10&limit=25",
            ) => MockResponse::json(
                200,
                &json!({
                    "revisions": [{
                        "number": 9,
                        "actor": "ada",
                        "time": "2026-12-10T09:00:00Z",
                        "message": "Update",
                        "entities": [{ "kind": "loop", "identifier": "core/work" }],
                        "existing": [{
                            "key": { "kind": "loop", "identifier": "core/work" },
                            "project": "core"
                        }]
                    }],
                    "nextBefore": null
                }),
            ),
            ("GET", "/api/configuration/revisions/9?project=core") => MockResponse::json(
                200,
                &json!({
                    "number": 9,
                    "actor": "ada",
                    "time": "2026-12-10T09:00:00Z",
                    "message": "Update",
                    "entities": [],
                    "changes": [{
                        "key": { "kind": "loop", "identifier": "core/work" },
                        "before": null,
                        "after": { "name": "core/work" },
                        "beforeText": null,
                        "afterText": "name: core/work\n"
                    }],
                    "can": {
                        "revertConfigurationRevision": { "allowed": true }
                    }
                }),
            ),
            ("POST", "/api/configuration/revisions/9/revert") => MockResponse::json(
                200,
                &json!({
                    "number": 10,
                    "actor": "ada",
                    "time": "2026-12-10T09:05:00Z",
                    "message": "Revert",
                    "entities": [],
                    "changes": []
                }),
            ),
            ("GET", "/api/configuration/writes") => MockResponse::json(
                200,
                &json!([{ "save": "save-12345678", "expected": 9, "step": "apply" }]),
            ),
            ("GET", "/api/workers") => MockResponse::json(
                200,
                &json!({
                    "workers": [{ "name": "local", "kind": "local", "maxConcurrentAttempts": 2 }],
                    "removedWorkers": [{ "name": "old", "running": 0 }]
                }),
            ),
            ("POST", "/api/workers/local/preflight") => MockResponse::json(
                200,
                &json!({
                    "worker": "local",
                    "prerequisites": { "_tag": "Passed", "checkedAt": "2026-12-10T09:00:00Z" },
                    "harnesses": [],
                    "containerLimits": null,
                    "findings": []
                }),
            ),
            ("GET", "/api/upgrade") => MockResponse::json(
                200,
                &json!({
                    "running": "0.7.0",
                    "channel": "latest",
                    "mode": "propose",
                    "supported": true,
                    "available": "0.8.0",
                    "phase": "idle",
                    "target": null,
                    "message": null,
                    "outcome": null
                }),
            ),
            ("POST", "/api/upgrade") | ("DELETE", "/api/upgrade") => {
                MockResponse::json(200, &json!({ "ok": true }))
            }
            ("GET", "/api/supervisor/grants") => MockResponse::json(200, &json!({ "grants": [] })),
            ("DELETE", "/api/supervisor/grants/g-1") => MockResponse::json(
                200,
                &json!({
                    "id": "g-1",
                    "operation": "retry",
                    "summary": "Retry",
                    "project": "core",
                    "member": { "id": 7, "login": "ada" },
                    "request": "r-1",
                    "createdAt": "2026-12-10T09:00:00Z",
                    "lastUsedAt": null,
                    "revoked": { "by": "ada", "at": "2026-12-10T10:00:00Z" },
                    "applies": false,
                    "revocable": false
                }),
            ),
            ("GET", "/api/supervisor/actions") => {
                MockResponse::json(200, &json!({ "actions": [] }))
            }
            ("GET", "/api/members") => MockResponse::json(
                200,
                &json!([{ "id": 7, "login": "ada", "addedAt": 1700000000000i64, "addedBy": "local" }]),
            ),
            ("POST", "/api/members") | ("DELETE", "/api/members/7") => {
                MockResponse::json(200, &json!({ "ok": true }))
            }
            ("GET", "/api/github") => MockResponse::json(
                200,
                &json!({ "kind": "personal", "login": "ada", "source": "gh" }),
            ),
            ("GET", "/api/tokens") => MockResponse::json(
                200,
                &json!([{
                    "id": "tok-1",
                    "name": "cli",
                    "createdAt": 1700000000000i64,
                    "lastUsedAt": 1700000001000i64,
                    "kind": "device",
                    "scopes": [{ "permission": "admin", "scope": { "_tag": "Instance" } }],
                    "expiresAt": null
                }]),
            ),
            ("POST", "/api/tokens") => {
                MockResponse::json(200, &json!({ "token": "secret-token-once" }))
            }
            ("PUT", "/api/tokens/tok-1/scopes") | ("DELETE", "/api/tokens/tok-1") => {
                MockResponse::json(200, &json!({ "ok": true }))
            }
            ("POST", "/api/conversations/c1/requests/r1/answer") => MockResponse::json(
                200,
                &json!({
                    "id": "r1",
                    "conversation": "c1",
                    "turn": "t1",
                    "toolCall": null,
                    "operation": "retry",
                    "summary": "Retry",
                    "target": "run 1",
                    "project": "core",
                    "permission": "operate",
                    "grantable": true,
                    "requestedAt": "2026-12-10T09:00:00Z",
                    "state": { "_tag": "Allowed" },
                    "reportedIn": null,
                    "answerable": false
                }),
            ),
            ("POST", "/api/auth/sign-out") => MockResponse::json(200, &json!({ "ok": true })),
            _ => MockResponse::json(
                404,
                &json!({ "error": "NotFound", "message": format!("unmatched {} {}", req.method, req.target) }),
            ),
        }
    })
    .await;

    let client = UsineClient::new(&base_url, "admin-tok").expect("client");

    let stats = client
        .statistics(StatisticsWindow::Days7)
        .await
        .expect("stats");
    assert_eq!(stats.window, StatisticsWindow::Days7);
    let run_stats = client
        .run_statistics(StatisticsWindow::All)
        .await
        .expect("run stats");
    assert_eq!(run_stats.runs.succeeded, 3);

    assert_eq!(
        client.configuration_repositories().await.expect("repos"),
        vec!["acme/core".to_owned(), "acme/web".to_owned()]
    );
    let labels = client
        .configuration_labels("acme/core")
        .await
        .expect("labels");
    assert_eq!(labels.len(), 1);
    let revs = client
        .configuration_revisions(Some("core"), Some("loop"), None, Some(10), Some(25))
        .await
        .expect("revisions");
    assert_eq!(revs.revisions[0].number, 9);
    let existing = &revs.revisions[0].existing[0];
    assert_eq!(
        existing.key,
        ConfigurationEntityKey::new("loop", "core/work")
    );
    assert_eq!(existing.project.as_deref(), Some("core"));
    let rev = client
        .configuration_revision(9, Some("core"))
        .await
        .expect("rev 9");
    assert_eq!(rev.number, 9);
    assert_eq!(rev.changes.len(), 1);
    assert_eq!(
        rev.changes[0].after_text.as_deref(),
        Some("name: core/work\n")
    );
    assert!(
        rev.can
            .as_ref()
            .is_some_and(|c| c.revert_configuration_revision.allowed)
    );
    let reverted = client
        .revert_configuration_revision(
            9,
            &ConfigurationWrite {
                expected: 9,
                message: Some("Revert".to_owned()),
                save: None,
            },
        )
        .await
        .expect("revert");
    assert_eq!(reverted.number, 10);
    let writes = client.configuration_writes().await.expect("writes");
    assert_eq!(writes[0].step, "apply");

    let workers = client.workers().await.expect("workers");
    assert_eq!(workers.workers.len(), 1);
    assert_eq!(workers.removed_workers.len(), 1);
    let pf = client
        .run_worker_preflight("local")
        .await
        .expect("preflight");
    assert_eq!(pf.worker, "local");

    let upg = client.upgrade().await.expect("upgrade");
    assert_eq!(upg.available.as_deref(), Some("0.8.0"));
    assert!(
        client
            .start_upgrade(&UpgradeRequest {
                timing: "idle".to_owned(),
                version: None,
            })
            .await
            .expect("start upgrade")
            .ok
    );
    assert!(client.cancel_upgrade().await.expect("cancel upgrade").ok);

    assert!(
        client
            .supervisor_grants()
            .await
            .expect("grants")
            .grants
            .is_empty()
    );
    let revoked = client
        .revoke_standing_grant("g-1")
        .await
        .expect("revoke grant");
    assert!(!revoked.applies);
    assert!(
        client
            .supervisor_actions()
            .await
            .expect("actions")
            .actions
            .is_empty()
    );

    let members = client.members().await.expect("members");
    assert_eq!(members[0].login, "ada");
    assert!(
        client
            .add_member(&AddMemberRequest {
                login: "grace".to_owned(),
            })
            .await
            .expect("add member")
            .ok
    );
    assert!(client.remove_member(7).await.expect("remove member").ok);
    assert_eq!(
        client.github_identity().await.expect("github identity"),
        GitHubIdentityView::Personal {
            login: "ada".to_owned(),
            source: "gh".to_owned(),
        }
    );

    let tokens = client.tokens().await.expect("tokens");
    assert_eq!(tokens[0].id, "tok-1");
    let created = client
        .create_token(&CreateTokenRequest {
            name: "ci".to_owned(),
            scopes: vec![PermissionGrant {
                permission: "read".to_owned(),
                scope: PermissionScope::Instance,
            }],
            operations: None,
            plugin_operations: Some(vec!["linear.sync".to_owned()]),
            expires_at: None,
        })
        .await
        .expect("create token");
    assert_eq!(created.token, "secret-token-once");
    assert!(
        client
            .set_token_scopes(
                "tok-1",
                &SetTokenScopesRequest {
                    scopes: vec![PermissionGrant {
                        permission: "read".to_owned(),
                        scope: PermissionScope::Instance,
                    }],
                    operations: TokenOperationsUpdate::Clear,
                    plugin_operations: Some(vec!["linear.sync".to_owned()]),
                },
            )
            .await
            .expect("set scopes")
            .ok
    );
    assert!(client.revoke_token("tok-1").await.expect("revoke token").ok);

    let _ = client
        .answer_permission_request("c1", "r1", PermissionAnswer::Always)
        .await
        .expect("answer always");
    assert!(client.sign_out().await.expect("sign out").ok);

    let reqs = recorded.lock().expect("lock").clone();
    let scopes_req = reqs
        .iter()
        .find(|r| r.method == "PUT" && r.target == "/api/tokens/tok-1/scopes")
        .expect("scopes req");
    assert!(scopes_req.body.contains(r#""operations":null"#));
    assert!(
        scopes_req
            .body
            .contains(r#""pluginOperations":["linear.sync"]"#)
    );
    let answer_req = reqs
        .iter()
        .find(|r| r.target == "/api/conversations/c1/requests/r1/answer")
        .expect("answer req");
    assert_eq!(answer_req.body, r#"{"answer":"always"}"#);
}

#[tokio::test]
async fn versions_operations_and_plugins_endpoints_match_wire_contract() {
    let (base_url, recorded) = spawn_mock_http(|req| {
        match (req.method.as_str(), req.target.as_str()) {
            ("GET", "/api/versions") => MockResponse::json(
                200,
                &json!({
                    "release": "0.14.0",
                    "api": "1.2",
                    "major": 1,
                    "revision": 2,
                    "minimumClientRevision": 0
                }),
            ),
            ("GET", "/api/operations") => MockResponse::json(
                200,
                &json!([{
                    "name": "linear.sync",
                    "plugin": "linear",
                    "label": "Sync Linear issues",
                    "permission": "operate",
                    "scope": "repository",
                    "confirm": false,
                    "parameters": { "force": { "type": "boolean" } }
                }]),
            ),
            ("POST", "/api/operations/linear.sync") => MockResponse::json(
                200,
                &json!({
                    "code": "plugin.synced",
                    "data": { "count": 3 },
                    "message": "Synced 3 issues from Linear\\."
                }),
            ),
            ("GET", "/api/configuration/plugins") => MockResponse::json(
                200,
                &json!({
                    "trust": { "code": "plugins.trust", "data": {}, "message": "Plugins run in process." },
                    "agentOperations": { "code": "plugins.ops", "data": {}, "message": "Grant per token." },
                    "plugins": [{
                        "name": "linear",
                        "bundled": false,
                        "package": "@acme/usine-linear",
                        "version": "1.0.0",
                        "level": "0.4",
                        "adapter": null,
                        "load": "Loaded",
                        "reason": null,
                        "running": true,
                        "preflight": null,
                        "manifest": {
                            "settings": {},
                            "secrets": [{ "id": "LINEAR_KEY", "description": "API token", "required": true, "variable": "LINEAR_KEY", "set": true }],
                            "egress": ["api.linear.app"],
                            "streams": [{ "name": "linear.issue", "label": "Linear issue", "settings": {} }],
                            "webhook": false,
                            "uses": [],
                            "factoryEvents": [],
                            "operations": [{
                                "name": "linear.sync",
                                "label": "Sync Linear issues",
                                "permission": "operate",
                                "scope": "repository",
                                "confirm": false
                            }]
                        },
                        "can": {
                            "runPreflight": { "allowed": true }
                        }
                    }]
                }),
            ),
            ("POST", "/api/plugins/linear/preflight") => MockResponse::json(
                200,
                &json!({
                    "plugin": "linear",
                    "outcome": "Passed",
                    "findings": [{ "code": "linear.ok", "title": "Connected", "message": "Connected to Linear\\." }],
                    "at": "2026-12-12T08:00:00Z"
                }),
            ),
            ("POST", "/api/plugins/noop/preflight") => MockResponse {
                status: 200,
                headers: vec![("content-type".to_owned(), "application/json".to_owned())],
                body: "null".to_owned(),
                cut: false,
            },
            ("GET", "/api/views/configuration") => MockResponse::json(
                200,
                &json!({
                    "settings": { "ciPollInterval": 45 },
                    "projects": [],
                    "loops": [],
                    "agents": [],
                    "workers": []
                }),
            ),
            ("GET", "/api/configuration/capabilities") => MockResponse::json(
                200,
                &json!({
                    "harnesses": [],
                    "providers": [],
                    "streams": [{ "name": "linear:issue", "repository": "none" }],
                    "formKinds": ["project", "loop"],
                    "workerKinds": ["local", "ssh"],
                    "keyedProviders": [{ "id": "prov-a", "label": "Provider A" }]
                }),
            ),
            _ => MockResponse::json(
                404,
                &json!({ "code": "http.not_found", "data": {}, "message": format!("unmatched {} {}", req.method, req.target) }),
            ),
        }
    })
    .await;

    let client = UsineClient::new(&base_url, "admin-tok").expect("client");

    let versions = client.versions().await.expect("versions");
    assert_eq!(versions.release, "0.14.0");
    assert_eq!(versions.api, "1.2");
    assert_eq!(versions.major, Some(1));
    assert_eq!(versions.revision, Some(2));
    assert_eq!(versions.minimum_client_revision, Some(0));

    let ops = client.plugin_operations().await.expect("ops");
    assert_eq!(ops.len(), 1);
    assert_eq!(ops[0].name, "linear.sync");
    assert_eq!(ops[0].plugin, "linear");
    assert_eq!(ops[0].scope, "repository");
    assert!(!ops[0].confirm);

    let mut params = serde_json::Map::new();
    params.insert("force".to_owned(), json!(true));
    let msg = client
        .call_operation("linear.sync", params, None)
        .await
        .expect("call operation without repo");
    assert_eq!(msg.code, "plugin.synced");
    assert_eq!(msg.plain(), "Synced 3 issues from Linear.");

    let _ = client
        .call_operation("linear.sync", serde_json::Map::new(), Some("acme/repo"))
        .await
        .expect("call operation with repo");

    let plugins = client.configuration_plugins().await.expect("plugins");
    assert_eq!(plugins.plugins.len(), 1);
    assert_eq!(plugins.plugins[0].name, "linear");
    assert!(plugins.plugins[0].can.run_preflight.allowed);

    let pf = client
        .run_plugin_preflight("linear")
        .await
        .expect("preflight")
        .expect("preflight result");
    assert_eq!(pf.plugin, "linear");
    assert_eq!(pf.outcome, "Passed");
    assert_eq!(pf.findings.len(), 1);
    assert_eq!(pf.findings[0].message_plain(), "Connected to Linear.");

    let pf_none = client
        .run_plugin_preflight("noop")
        .await
        .expect("noop preflight");
    assert!(pf_none.is_none());

    let cfg = client.configuration().await.expect("configuration");
    let settings = cfg.settings.expect("settings");
    assert_eq!(settings.ci_poll_interval, Some(45));
    assert_eq!(settings.poll_interval, None);
    assert_eq!(settings.webhooks, None);

    let caps = client
        .configuration_capabilities()
        .await
        .expect("capabilities");
    assert_eq!(caps.form_kinds, vec!["project", "loop"]);
    assert_eq!(caps.worker_kinds, vec!["local", "ssh"]);
    assert_eq!(caps.keyed_providers.len(), 1);
    assert_eq!(caps.keyed_providers[0].id, "prov-a");
    assert_eq!(caps.streams[0].repository.as_deref(), Some("none"));

    let reqs = recorded.lock().expect("lock").clone();
    // `repository: None` MUST serialize as `"repository":null` (required by OperationCallPayload).
    let op_null = &reqs[2];
    assert_eq!(op_null.method, "POST");
    assert_eq!(op_null.target, "/api/operations/linear.sync");
    assert_eq!(
        serde_json::from_str::<Value>(&op_null.body).expect("parse"),
        json!({ "parameters": { "force": true }, "repository": null })
    );
    let op_repo = &reqs[3];
    assert_eq!(
        serde_json::from_str::<Value>(&op_repo.body).expect("parse"),
        json!({ "parameters": {}, "repository": "acme/repo" })
    );
    assert_eq!(reqs[7].target, "/api/views/configuration");
    assert!(!reqs[7].headers.contains_key("x-usine-view"));
    assert_eq!(reqs[8].target, "/api/configuration/capabilities");
}

#[tokio::test]
async fn desktop_auth_info_pkce_setup_manifest_and_identity_endpoints_match_1645() {
    use crate::api::types::{
        AppAuthRequestPayload, AppAuthTokenPayload, SetupIdentityOutcome, SetupIdentityRefusedRepo,
        SetupManifestRequest,
    };

    let info_with_ui = Arc::new(Mutex::new(true));
    let info_with_ui_clone = Arc::clone(&info_with_ui);

    let (base_url, recorded) =
        spawn_mock_http(
            move |req| match (req.method.as_str(), req.target.as_str()) {
                ("GET", "/api/auth/info") => {
                    if *info_with_ui_clone.lock().expect("lock") {
                        MockResponse::json(
                            200,
                            &json!({ "github": true, "uiUrl": "https://ui.example.com" }),
                        )
                    } else {
                        MockResponse::json(200, &json!({ "github": false, "uiUrl": null }))
                    }
                }
                ("POST", "/api/auth/app/requests") => {
                    MockResponse::json(200, &json!({ "request": "app-req-42" }))
                }
                ("POST", "/api/auth/app/token") => {
                    if req.body.contains("bad-code") {
                        MockResponse::json(
                            401,
                            &json!({
                                "code": "auth.app_code_refused",
                                "data": {},
                                "message": "Authorization code refused"
                            }),
                        )
                    } else {
                        MockResponse::json(200, &json!({ "token": "issued-device-token" }))
                    }
                }
                ("POST", "/api/setup/manifest") => MockResponse::json(
                    200,
                    &json!({
                        "action": "https://github.com/settings/apps/new",
                        "manifest": "{\"name\":\"usine\"}",
                        "start": "http://127.0.0.1:7331/api/setup/app/start?state=st-1"
                    }),
                ),
                ("POST", "/api/setup/identity") => {
                    if req.body.contains("personal") {
                        MockResponse::json(
                            200,
                            &json!({
                                "_tag": "AccessRefused",
                                "repositories": [
                                    { "repository": "acme/private", "message": "Grant push access" }
                                ]
                            }),
                        )
                    } else {
                        MockResponse::json(200, &json!({ "_tag": "Saved" }))
                    }
                }
                _ => MockResponse::json(
                    404,
                    &json!({ "code": "http.not_found", "data": {}, "message": req.target }),
                ),
            },
        )
        .await;

    // 1. Public client: GET /api/auth/info (uiUrl present and null), no Authorization header.
    let public = UsineClient::new_public(&base_url).expect("public client");
    assert!(public.is_public());
    assert!(!public.is_remote());
    assert!(!public.is_local_admin_mode());
    assert_eq!(public.auth_mode(), AuthMode::Public);

    let info1 = public.auth_info().await.expect("auth info with uiUrl");
    assert!(info1.github);
    assert_eq!(info1.ui_url.as_deref(), Some("https://ui.example.com"));

    *info_with_ui.lock().expect("lock") = false;
    let info2 = public.auth_info().await.expect("auth info null uiUrl");
    assert!(!info2.github);
    assert_eq!(info2.ui_url, None);

    // 2. POST /api/auth/app/requests via Public omits Authorization; via LocalAdmin includes Bearer.
    let app_payload = AppAuthRequestPayload {
        name: "usine desktop on mac".to_owned(),
        challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM".to_owned(),
        return_to: "usine-desktop://auth".to_owned(),
        scopes: None,
        expires_at: None,
    };
    let pub_req = public
        .create_app_auth_request(&app_payload)
        .await
        .expect("public app request");
    assert_eq!(pub_req.request, "app-req-42");

    let local = UsineClient::new(&base_url, "local-admin-secret").expect("local client");
    assert!(local.is_local_admin_mode());
    let local_req = local
        .create_app_auth_request(&app_payload)
        .await
        .expect("local admin app request");
    assert_eq!(local_req.request, "app-req-42");

    // 3. POST /api/auth/app/token succeeds (200) and decodes 401 auth.app_code_refused.
    let token_ok = public
        .exchange_app_auth_token(&AppAuthTokenPayload {
            code: "good-code".to_owned(),
            verifier: "good-verifier".to_owned(),
        })
        .await
        .expect("exchange ok");
    assert_eq!(token_ok.token, "issued-device-token");

    let token_err = public
        .exchange_app_auth_token(&AppAuthTokenPayload {
            code: "bad-code".to_owned(),
            verifier: "bad-verifier".to_owned(),
        })
        .await
        .expect_err("exchange refused");
    assert!(matches!(
        token_err,
        ApiError::Http { status: 401, code: Some(ref c), .. } if c == "auth.app_code_refused"
    ));

    // 4. POST /api/setup/manifest with returnTo and POST /api/setup/identity (Saved & AccessRefused).
    let manifest = local
        .create_setup_manifest(&SetupManifestRequest {
            name: "usine-dev".to_owned(),
            organization: None,
            return_to: Some("usine-desktop://setup".to_owned()),
        })
        .await
        .expect("setup manifest");
    assert_eq!(manifest.action, "https://github.com/settings/apps/new");
    assert_eq!(
        manifest.start.as_deref(),
        Some("http://127.0.0.1:7331/api/setup/app/start?state=st-1")
    );

    assert_eq!(
        local
            .save_setup_identity_outcome("app")
            .await
            .expect("saved"),
        SetupIdentityOutcome::Saved
    );
    assert_eq!(
        local
            .save_setup_identity_outcome("personal")
            .await
            .expect("access refused"),
        SetupIdentityOutcome::AccessRefused {
            repositories: vec![SetupIdentityRefusedRepo {
                repository: "acme/private".to_owned(),
                message: "Grant push access".to_owned(),
            }],
        }
    );

    let reqs = recorded.lock().expect("lock").clone();
    // Public requests never send Authorization.
    assert!(!reqs[0].headers.contains_key("authorization"));
    assert!(!reqs[2].headers.contains_key("authorization"));
    assert!(!reqs[4].headers.contains_key("authorization"));
    // LocalAdmin app request sends Authorization: Bearer <local_admin_token> for first-member enrolment.
    assert_eq!(
        reqs[3].headers.get("authorization").map(String::as_str),
        Some("Bearer local-admin-secret")
    );
}

#[tokio::test]
async fn sends_api_version_header_decodes_426_and_never_follows_redirects() {
    let (other_base, other_recorded) =
        spawn_mock_http(|_| MockResponse::json(200, &json!({ "stolen": true }))).await;
    let redirect_target = format!("{other_base}/steal");

    let (base_url, recorded) = spawn_mock_http(move |req| match req.target.as_str() {
        "/api/views/overview" => MockResponse::json(
            426,
            &json!({
                "code": "api.version_mismatch",
                "data": { "server": "0.15.0", "client": "0.14.0" },
                "message": "Client 0\\.14\\.0 cannot talk to server 0\\.15\\.0"
            }),
        ),
        "/api/views/desk" => MockResponse {
            status: 302,
            headers: vec![("location".to_owned(), redirect_target.clone())],
            body: String::new(),
            cut: false,
        },
        _ => MockResponse::json(
            404,
            &json!({ "code": "http.not_found", "data": {}, "message": "not found" }),
        ),
    })
    .await;

    let client = UsineClient::new_remote(&base_url, "super-secret-bearer")
        .expect("remote client")
        .with_client_version(Some("0.14.0".to_owned()));
    assert_eq!(client.client_version(), Some("0.14.0"));

    // 1. 426 api.version_mismatch decodes cleanly and x-usine-api-version header was sent.
    let err = client.overview().await.expect_err("426 mismatch");
    assert!(matches!(
        err,
        ApiError::VersionMismatch {
            ref server,
            ref client,
            ..
        } if server == "0.15.0" && client == "0.14.0"
    ));

    // 2. 302 redirect to another host is NOT followed and never leaks Authorization.
    let redir_err = client.desk().await.expect_err("302 not followed");
    assert!(matches!(redir_err, ApiError::Http { status: 302, .. }));
    assert!(
        other_recorded.lock().expect("lock").is_empty(),
        "redirect target host must never receive forwarded request or Authorization header"
    );

    let reqs = recorded.lock().expect("lock").clone();
    assert_eq!(
        reqs[0]
            .headers
            .get("x-usine-api-version")
            .map(String::as_str),
        Some("0.14.0")
    );
    assert_eq!(
        reqs[1]
            .headers
            .get("x-usine-api-version")
            .map(String::as_str),
        Some("0.14.0")
    );
}
