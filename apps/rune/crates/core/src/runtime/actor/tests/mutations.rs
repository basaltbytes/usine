use serde_json::json;

use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use crate::api::types::{BrainSpec, CreateIssuePayload, Effort, PlaceChoice};
use crate::commands::{ConversationCreateOrigin, RunActionKind};
use crate::flow::{EntitySaveFailure, LoopText};

pub(super) fn mutation_context(url: &str, sink: Arc<RecordingSink>) -> FetchCtx {
    FetchCtx {
        reads: Default::default(),
        client: Arc::new(UsineClient::new(url, "token").expect("client")),
        sink,
        generation: Arc::new(AtomicU64::new(1)),
        my_gen: 1,
        internal_tx: mpsc::unbounded_channel().0,
        allow_member_upgrade: false,
    }
}

fn create_issue() -> AppCommand {
    AppCommand::CreateIssue {
        project: "main".into(),
        draft: CreateIssuePayload {
            repository: "acme/web".into(),
            title: "Keyboard focus".into(),
            body: "Tab and Shift+Tab".into(),
            to_lane: None,
        },
    }
}

#[tokio::test]
async fn rejected_issue_reports_the_error_without_refreshing_the_board_or_overview() {
    let (url, requests) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("POST", "/api/projects/main/issues") => {
            MockResponse::json(422, &json!({"message":"Invalid issue title"}))
        }
        _ => MockResponse::json(404, &json!({})),
    })
    .await;
    let sink = Arc::new(RecordingSink::new());
    let plan = mutation_context(&url, sink.clone())
        .execute_mutation(create_issue(), ActiveView::default())
        .await;
    assert!(plan.is_empty());

    assert!(sink.snapshot().iter().any(|event| matches!(event,
        BackendEvent::IssueCreated { project, result: Err(error) }
            if project == "main" && error.contains("Invalid issue title")
    )));
    let requests = requests.lock().expect("requests");
    assert!(
        !requests
            .iter()
            .any(|req| req.target.starts_with("/api/views/")),
        "{requests:?}"
    );
}

#[tokio::test]
async fn check_upgrade_loads_fresh_registry_status_instead_of_the_cached_version() {
    let (url, _) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("POST", "/api/upgrade/check") => MockResponse::json(
            200,
            &json!({"running":"1.0","available":"1.1","channel":"latest","mode":"manual","supported":true,"phase":"idle"}),
        ),
        _ => MockResponse::json(404, &json!({})),
    }).await;
    let sink = Arc::new(RecordingSink::new());
    mutation_context(&url, sink.clone())
        .execute_mutation(AppCommand::CheckUpgrade, ActiveView::default())
        .await;

    assert!(sink.snapshot().iter().any(|event| matches!(event,
        BackendEvent::UpgradeLoaded(Ok(status)) if status.available.as_deref() == Some("1.1")
    )));
}

/// Catches a failure for an upgrade that started although its request was cut, and a cut request
/// that looks like a success when no upgrade started.
#[tokio::test]
async fn a_cut_upgrade_request_fails_only_when_no_upgrade_is_under_way() {
    let start = AppCommand::StartUpgrade {
        timing: "now".into(),
        version: None,
    };
    for command in [start, AppCommand::CheckUpgrade] {
        for (phase, under_way) in [("waiting", true), ("installing", true), ("idle", false)] {
            let (url, requests) = spawn_mock_http(move |req| match req.method.as_str() {
                "POST" => MockResponse::cut(),
                _ => MockResponse::json(
                    200,
                    &json!({"running":"1.0","available":"1.1","channel":"latest","mode":"manual","supported":true,"phase":phase}),
                ),
            })
            .await;
            let sink = Arc::new(RecordingSink::new());
            mutation_context(&url, sink.clone())
                .execute_mutation(command.clone(), ActiveView::default())
                .await;

            let case = format!("{command:?} while {phase}");
            let events = sink.snapshot();
            let shown = events.iter().any(|event| {
                matches!(event, BackendEvent::UpgradeLoaded(Ok(view)) if view.phase == phase)
            });
            assert_eq!(shown, under_way, "{case}: {events:?}");
            let failed = events.iter().any(|event| {
                matches!(
                    event,
                    BackendEvent::UpgradeLoaded(Err(_))
                        | BackendEvent::UpgradeStarted { error: Some(_) }
                        | BackendEvent::ActionFinished { error: Some(_), .. }
                )
            });
            assert_eq!(failed, !under_way, "{case}: {events:?}");
            let requests = requests.lock().expect("requests");
            let sent = requests.iter().filter(|req| req.method == "POST").count();
            assert_eq!(sent, 1, "{case}");
        }
    }
}

#[tokio::test]
async fn creating_a_loop_preserves_template_fields_and_sets_agent_and_item_access() {
    let (url, requests) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("GET", "/api/configuration/head") => MockResponse::json(200, &json!({"number": 17})),
        ("GET", "/api/configuration/templates/loop/main%2Ftriage") => MockResponse::json(
            200,
            &json!({
                "key": {"kind": "loop", "identifier": "main/triage"},
                "value": {
                    "trigger": {"on": "github.issue", "label": ["incoming"]},
                    "prompt": "Classify the issue", "agent": "default", "item": "exclusive"
                },
                "text": "---\n---\nClassify the issue", "problems": []
            }),
        ),
        ("PUT", "/api/configuration/entities/loop/main%2Ftriage") => {
            MockResponse::json(200, &json!({"number": 18}))
        }
        _ => MockResponse::json(404, &json!({})),
    })
    .await;
    let command = AppCommand::CreateLoop {
        project: "main".into(),
        short_name: "triage".into(),
        agent: "reviewer".into(),
        item: "shared".into(),
        message: None,
    };
    mutation_context(&url, Arc::new(RecordingSink::new()))
        .execute_mutation(command, ActiveView::default())
        .await;

    let requests = requests.lock().expect("requests");
    let put = requests
        .iter()
        .find(|req| {
            req.method == "PUT" && req.target == "/api/configuration/entities/loop/main%2Ftriage"
        })
        .expect("loop replacement");
    let body: serde_json::Value = serde_json::from_str(&put.body).expect("replacement JSON");
    assert_eq!(body["expected"], 17);
    assert_eq!(
        body["value"],
        json!({
            "trigger": {"on": "github.issue", "label": ["incoming"]},
            "prompt": "Classify the issue", "agent": "reviewer", "item": "shared"
        })
    );
}

#[tokio::test]
async fn probing_an_available_name_returns_its_server_template_and_current_revision() {
    use crate::commands::ConfigurationEntityProbe;

    let (url, _) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("GET", "/api/configuration/head") => MockResponse::json(200, &json!({"number": 23})),
        ("GET", "/api/configuration/templates/worker/runner") => MockResponse::json(
            200,
            &json!({
                "key": {"kind": "worker", "identifier": "runner"},
                "value": {"kind": "local"}, "text": "kind: local\n", "problems": []
            }),
        ),
        _ => MockResponse::json(404, &json!({})),
    })
    .await;
    let sink = Arc::new(RecordingSink::new());
    mutation_context(&url, sink.clone())
        .probe_configuration_entity("worker".into(), "runner".into())
        .await;

    let events = sink.snapshot();
    let [
        BackendEvent::ConfigurationEntityProbed {
            result: Ok(ConfigurationEntityProbe::Available { head, template }),
            ..
        },
    ] = events.as_slice()
    else {
        panic!("expected an available worker template, got {events:?}");
    };
    assert_eq!(*head, 23);
    assert_eq!(template.key.identifier, "runner");
    assert_eq!(template.value, json!({"kind": "local"}));
    assert_eq!(template.text, "kind: local\n");
}

#[tokio::test]
async fn refused_and_offline_entry_actions_release_the_entry_and_report_the_error() {
    use crate::api::types::AttentionRef;
    use crate::commands::{AttentionTarget, InterveneKind};

    let (url, _) =
        spawn_mock_http(|_| MockResponse::json(403, &json!({"message":"Entry action refused"})))
            .await;
    let entry = AttentionRef {
        id: "n".into(),
        revision: "v".into(),
    };
    let dismiss = AppCommand::DismissNeed {
        id: entry.id.clone(),
        revision: entry.revision.clone(),
    };
    let answer = AppCommand::Intervene {
        run_id: "r".into(),
        attempt_id: "a".into(),
        target: None,
        action: InterveneKind::ReturnAnswer,
        review_request: None,
    };
    for (action, target) in [
        (dismiss, AttentionTarget::Entry(entry)),
        (answer, AttentionTarget::Answer("r".into())),
    ] {
        let refused = Arc::new(RecordingSink::new());
        let plan = mutation_context(&url, refused.clone())
            .execute_mutation(action.clone(), ActiveView::default())
            .await;
        assert!(plan.is_empty());

        let offline = Arc::new(RecordingSink::new());
        let (mut actor, _) = test_actor(offline.clone());
        actor.dispatch_mutation(action);
        for (sink, reason) in [
            (refused, "Entry action refused"),
            (offline, "server is not running"),
        ] {
            let events = sink.snapshot();
            assert!(
                events.iter().any(|event| matches!(event,
                    BackendEvent::AttentionActionFinished { target: ended, error: Some(error) }
                        if *ended == target && error.contains(reason)
                )),
                "{events:?}"
            );
            assert!(
                events.iter().any(|event| matches!(event,
                    BackendEvent::ActionFinished { error: Some(error), .. }
                        if error.contains(reason)
                )),
                "{events:?}"
            );
        }
    }
}

/// Catches a message that stays in the box after it was sent, and a **Resume** or a comment on a
/// diff that clears the text of the box. All three send a `Steer`.
#[tokio::test]
async fn only_a_sent_message_clears_the_box() {
    use crate::commands::InterveneKind;

    let (url, _) = spawn_mock_http(|_| MockResponse::json(200, &json!({"ok": true}))).await;
    let message = InterveneKind::Message {
        text: "Go on".into(),
        release: true,
    };
    let resume = InterveneKind::Resume {
        message: true,
        release: true,
    };
    let comment = InterveneKind::Steer("Why?".into());
    for (action, review_request, clears) in [
        (message, None, Some(true)),
        (resume, None, Some(false)),
        (comment, Some(43), None),
    ] {
        let sink = Arc::new(RecordingSink::new());
        let command = AppCommand::Intervene {
            run_id: "r".into(),
            attempt_id: "a".into(),
            target: None,
            action,
            review_request,
        };
        mutation_context(&url, sink.clone())
            .execute_mutation(command, ActiveView::default())
            .await;
        let events = sink.snapshot();
        let [event] = &events[..] else {
            panic!("expected one event, got {events:?}");
        };
        let cleared = match event {
            BackendEvent::InterveneFinished {
                clear_draft,
                error: None,
                ..
            } => Some(*clear_draft),
            BackendEvent::TaskReviewSent { .. } => None,
            _ => panic!("{events:?}"),
        };
        assert_eq!(cleared, clears);
    }
}

/// Catches a second event for the result of an operation. The app shows a toast for
/// `OperationResult`, and another for each `ActionFinished`.
#[tokio::test]
async fn an_operation_reports_its_result_in_one_event() {
    let (url, _) = spawn_mock_http(|request| match request.target.as_str() {
        "/api/operations/usine.retry" => MockResponse::json(
            200,
            &json!({"code":"core.retried","data":{},"message":"Done"}),
        ),
        _ => MockResponse::json(403, &json!({"message":"Operation refused"})),
    })
    .await;
    let call = |operation: &str| AppCommand::CallOperation {
        request_id: 7,
        operation: operation.into(),
        parameters: serde_json::Map::new(),
        repository: None,
        label: "Act".into(),
    };
    let reported = |sink: &RecordingSink| {
        let events = sink.snapshot();
        let [
            BackendEvent::OperationResult {
                request_id: 7,
                result,
                ..
            },
        ] = events.as_slice()
        else {
            panic!("expected one result, got {events:?}");
        };
        result.clone().map(|message| message.message)
    };
    for (operation, succeeds) in [("usine.retry", true), ("usine.approve", false)] {
        let sink = Arc::new(RecordingSink::new());
        mutation_context(&url, sink.clone())
            .execute_mutation(call(operation), ActiveView::default())
            .await;
        assert_eq!(reported(&sink).is_ok(), succeeds, "{operation}");
    }

    let offline = Arc::new(RecordingSink::new());
    let (mut actor, _) = test_actor(offline.clone());
    actor.dispatch_mutation(call("usine.retry"));
    let error = reported(&offline).expect_err("offline");
    assert!(error.contains("server is not running"), "{error}");
}

/// Keeps each GET connection open until the test drops the server.
async fn hold_reads() -> (String, mpsc::UnboundedReceiver<String>) {
    use crate::api::client::tests::read_http_request;
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut held = Vec::new();
        loop {
            let (mut socket, _) = tokio::select! {
                _ = tx.closed() => break,
                Ok(connection) = listener.accept() => connection,
            };
            let Some(request) = read_http_request(&mut socket).await else {
                continue;
            };
            let saved_revision = "/api/configuration/revisions/18";
            if request.method == "GET" && request.target != saved_revision {
                held.push(socket);
                if tx.send(request.target).is_err() {
                    break;
                }
                continue;
            }
            let body = match request.target.as_str() {
                "/api/projects/main/issues" => json!({"repository":"acme/web","number":42,"url":"https://github.com/acme/web/issues/42"}),
                "/api/projects/acme/web/pulls/42/merge" => {
                    assert_eq!(serde_json::from_str::<serde_json::Value>(&request.body).unwrap(), json!({"head":"a","method":"merge"}));
                    json!({"pullRequest":42,"method":"merge","head":"a","commit":"b","branchDeleted":false})
                }
                "/api/configuration/entities/worker/test" => json!({"number":18}),
                "/api/configuration/entities/loop/main%2Ftriage" => json!({"number":18,"changes":[{"key":{"kind":"loop","identifier":"main/triage"}}]}),
                target if target == saved_revision => json!({"number":18}),
                "/api/runs/r/run-again" => {
                    assert_eq!(serde_json::from_str::<serde_json::Value>(&request.body).unwrap(), json!({"task":"Review","agent":"reviewer"}));
                    json!({"_tag":"Claimed","eventId":"e","runId":"next"})
                }
                "/api/operations/usine.discard_leftovers" => json!({"code":"core.leftovers_discarded","data":{},"message":"Done"}),
                _ => json!({"ok":true}),
            }.to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    });
    (url, rx)
}

#[tokio::test]
async fn writes_finish_with_reads_held_and_only_refresh_visible_resources() {
    use crate::api::types::{
        ChangeTarget, ConfigurationReplacement, ConfigurationWrite, EditAndRetryRequest,
    };
    use crate::commands::RunActionKind;
    use std::time::Duration;

    let commands = [
        AppCommand::RunAction {
            run_id: "r".into(),
            action: RunActionKind::Approve,
        },
        AppCommand::MoveItemLane {
            project: "main".into(),
            repository: "acme/web".into(),
            number: 42,
            item_key: "acme/web#42".into(),
            to_lane: "done".into(),
        },
        AppCommand::DismissNeed {
            id: "n".into(),
            revision: "v".into(),
        },
        AppCommand::UndoDismissNeed {
            id: "n".into(),
            revision: "v".into(),
        },
        AppCommand::CallOperation {
            request_id: 3,
            operation: "usine.discard_leftovers".into(),
            parameters: serde_json::Map::from_iter([("worker".into(), json!("old"))]),
            repository: None,
            label: "Discard leftovers".into(),
        },
        AppCommand::MergePull {
            task: TaskKey {
                repository: "acme/web".into(),
                number: 42,
            },
            repository: "acme/web".into(),
            pull_number: 42,
            head: "a".into(),
            method: "merge".into(),
        },
        AppCommand::ToggleLoopPause {
            loop_name: "main/review".into(),
            pause: true,
        },
        AppCommand::SaveConfigurationEntity {
            kind: "worker".into(),
            identifier: "test".into(),
            replacement: ConfigurationReplacement {
                expected: 17,
                value: Some(json!({})),
                text: None,
                message: None,
                save: Some("save-1".into()),
                position: None,
            },
        },
        AppCommand::DeleteConfigurationEntity {
            kind: "worker".into(),
            identifier: "test".into(),
            write: ConfigurationWrite {
                expected: 17,
                message: None,
                save: Some("save-2".into()),
            },
        },
        AppCommand::SaveLoopText {
            request_id: 5,
            project: "main".into(),
            name: "main/triage".into(),
            expected: 17,
            original_text: LoopText::Stored("agent: old".into()),
            text: "agent: reviewer".into(),
            message: None,
        },
        AppCommand::RunAgainUnchanged {
            item_key: None,
            run_id: "r".into(),
            project: None,
            open_on_claim: true,
            loaded: Some(EditAndRetryRequest {
                task: "Review".into(),
                agent: "reviewer".into(),
            }),
        },
        create_issue(),
    ];
    for command in commands {
        let (url, mut reads) = hold_reads().await;
        let sink = Arc::new(RecordingSink::new());
        let (mut actor, mut internal) = test_actor(sink.clone());
        actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
        actor.active_view.enter_project("main".into(), false);
        if matches!(command, AppCommand::RunAction { .. }) {
            actor.active_view.run_id = Some("r".into());
            actor.active_view.run_last_seq = Some(7);
            actor
                .active_view
                .unfolded_lanes
                .insert(("main".into(), "done".into()));
        }
        let yaml = matches!(command, AppCommand::SaveLoopText { .. });
        if yaml {
            actor.active_view.enter_loops(Some("main".into()));
        }
        let sent = match &command {
            AppCommand::SaveConfigurationEntity { replacement, .. } => replacement.save.clone(),
            AppCommand::DeleteConfigurationEntity { write, .. } => write.save.clone(),
            _ => None,
        };
        let config = sent.is_some() || matches!(command, AppCommand::CallOperation { .. });
        if config {
            actor
                .active_view
                .enter_config_section(ConfigSection::Workers);
        }
        let mut cmd_rx = mpsc::unbounded_channel().1;
        actor.dispatch_mutation(command.clone());
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut expected = HashSet::from(["/api/views/navigation", "/api/views/attention"]);
            if !matches!(
                command,
                AppCommand::MoveItemLane { .. }
                    | AppCommand::CreateIssue { .. }
                    | AppCommand::SaveLoopText { .. }
            ) {
                expected.insert("/api/views/desk");
            }
            if config {
                expected.extend([
                    "/api/views/configuration",
                    "/api/configuration/capabilities",
                    "/api/configuration/models",
                    "/api/agents",
                    "/api/auth/session",
                    "/api/workers",
                    "/api/configuration/plugins",
                ]);
                // No operation changes the agents or the member.
                if matches!(command, AppCommand::CallOperation { .. }) {
                    expected.remove("/api/agents");
                    expected.remove("/api/auth/session");
                }
            } else if yaml {
                expected.extend([
                    "/api/views/configuration",
                    "/api/configuration/capabilities",
                    "/api/configuration/models",
                ]);
            } else {
                expected.insert("/api/views/projects/main/board");
            }
            if matches!(command, AppCommand::RunAction { .. }) {
                expected.extend([
                    "/api/projects/main/lanes/done/items?offset=0",
                    "/api/views/runs/r?after=7",
                    "/api/runs/r/github-changes",
                ]);
            }
            while !expected.is_empty() {
                let path = tokio::select! {
                    Some(event) = internal.recv() => {
                        actor.handle_internal(event, &mut cmd_rx).await;
                        continue;
                    }
                    Some(path) = reads.recv() => path,
                };
                assert!(
                    expected.remove(path.as_str()),
                    "{command:?}: unexpected GET {path}, waiting for {expected:?}"
                );
            }

            let events = sink.snapshot();
            if yaml {
                assert!(
                    events.iter().any(|event| matches!(event,
                        BackendEvent::LoopTextSaved { request_id: 5, project, name, revision: 18, text }
                        if project == "main" && name == "main/triage" && text.as_str() == "agent: reviewer"
                    )),
                    "{events:?}"
                );
            }
            assert!(
                events.iter().any(|event| matches!(
                    (&command, event),
                    (
                        AppCommand::RunAction { .. },
                        BackendEvent::RunActionFinished { error: None, .. }
                    ) | (
                        AppCommand::MoveItemLane { .. },
                        BackendEvent::BoardMoveFinished { error: None, .. }
                    ) | (
                        AppCommand::DismissNeed { .. }
                            | AppCommand::UndoDismissNeed { .. }
                            | AppCommand::ToggleLoopPause { .. }
                            | AppCommand::SaveLoopText { .. },
                        BackendEvent::ActionFinished { error: None, .. }
                    ) | (
                        AppCommand::CallOperation { .. },
                        BackendEvent::OperationResult { result: Ok(_), .. }
                    ) | (
                        AppCommand::MergePull { .. },
                        BackendEvent::MergePullFinished { error: None, .. }
                    ) | (
                        AppCommand::SaveConfigurationEntity { .. },
                        BackendEvent::ConfigurationEntitySaved { result: Ok(_), .. }
                    ) | (
                        AppCommand::DeleteConfigurationEntity { .. },
                        BackendEvent::ConfigurationEntityDeleted { result: Ok(_), .. }
                    ) | (
                        AppCommand::RunAgainUnchanged { .. },
                        BackendEvent::RunAgainFinished { result: Ok(_), .. }
                    ) | (
                        AppCommand::CreateIssue { .. },
                        BackendEvent::IssueCreated { result: Ok(_), .. }
                    )
                )),
                "{command:?}: {events:?}"
            );
            let finished = events.iter().find_map(|event| match event {
                BackendEvent::ConfigurationEntitySaved { save, .. }
                | BackendEvent::ConfigurationEntityDeleted { save, .. } => save.clone(),
                _ => None,
            });
            assert_eq!(finished, sent);
            assert_eq!(actor.config_save_in_flight, 0);
            if matches!(command, AppCommand::RunAction { .. }) {
                actor.handle_change_notice(ChangeNotice {
                    revision: 1,
                    reset: false,
                    changes: ["project", "item", "attention", "navigation", "activity"]
                        .into_iter()
                        .map(|kind| ChangeTarget {
                            kind: kind.into(),
                            id: if kind == "item" {
                                "acme/web#42"
                            } else {
                                "main"
                            }
                            .into(),
                            repository: None,
                        })
                        .collect(),
                });
            }
            if let Ok(path) = tokio::time::timeout(Duration::from_millis(50), reads.recv()).await {
                panic!("{command:?}: unexpected extra GET {path:?}");
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "write or parallel reads stalled: {command:?}, {:?}",
                sink.snapshot()
            )
        });
    }
}

/// Catches a new run that opens in the wrong project, because the reply lost the project of the
/// command.
#[tokio::test]
async fn run_again_replies_with_the_project_of_its_command() {
    use crate::commands::RunActionKind;
    use std::time::Duration;

    let project = Some("billing".to_owned());
    for command in [
        AppCommand::RunAction {
            run_id: "r".into(),
            action: RunActionKind::RunAgain {
                task: "Review".into(),
                agent: "reviewer".into(),
                project: project.clone(),
            },
        },
        AppCommand::RunAgainUnchanged {
            item_key: None,
            run_id: "r".into(),
            project: project.clone(),
            open_on_claim: true,
            loaded: Some(crate::api::types::EditAndRetryRequest {
                task: "Review".into(),
                agent: "reviewer".into(),
            }),
        },
    ] {
        let (url, _reads) = hold_reads().await;
        let sink = Arc::new(RecordingSink::new());
        let (mut actor, mut internal) = test_actor(sink.clone());
        actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
        actor.dispatch_mutation(command);
        let finished = tokio::time::timeout(Duration::from_secs(10), internal.recv()).await;
        assert!(finished.is_ok_and(|event| event.is_some()));
        let events = sink.snapshot();
        assert!(
            events.iter().any(|event| matches!(
                event,
                BackendEvent::RunAgainFinished { project: replied, result: Ok(_), .. }
                    if *replied == project
            )),
            "{events:?}"
        );
    }
}

#[tokio::test]
async fn step_output_download_saves_the_response_and_reports_read_and_write_errors() {
    let (url, _) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("GET", "/api/runs/run-1/outputs/report") => {
            MockResponse::json(200, &json!({"summary":"passed"}))
        }
        _ => MockResponse::json(410, &json!({"message":"Output pruned"})),
    })
    .await;
    let sink = Arc::new(RecordingSink::new());
    let ctx = mutation_context(&url, sink.clone());
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chosen.json");
    let download = |name: &str, destination| {
        ctx.execute_mutation(
            AppCommand::DownloadStepOutput {
                run_id: "run-1".into(),
                name: name.into(),
                destination,
            },
            ActiveView::default(),
        )
    };

    download("report", path.clone()).await;
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        r#"{"summary":"passed"}"#
    );

    download("old", path.clone()).await;
    assert_eq!(
        std::fs::read_to_string(path).unwrap(),
        r#"{"summary":"passed"}"#
    );
    assert!(
        matches!(sink.snapshot().last(), Some(BackendEvent::ActionFinished {
        error: Some(message), ..
    }) if message.contains("Output pruned"))
    );

    download("report", dir.path().to_owned()).await;
    assert!(matches!(
        sink.snapshot().last(),
        Some(BackendEvent::ActionFinished { error: Some(_), .. })
    ));
}

#[tokio::test]
async fn editor_reads_only_the_recent_revisions_of_the_open_entity() {
    let (url, _) = spawn_mock_http(|req| match req.target.as_str() {
        "/api/configuration/entities/loop/main%2Freview" => MockResponse::json(
            200,
            &json!({
                "key": {"kind": "loop", "identifier": "main/review"},
                "value": {}, "text": "review", "number": 17
            }),
        ),
        "/api/configuration/revisions?kind=loop&identifier=main%2Freview&limit=3" => MockResponse::json(
            200,
            &json!({"revisions": [{"number": 12, "actor": "Alex", "time": "2026-12-10T17:48:00Z"}]}),
        ),
        _ => MockResponse::json(404, &json!({})),
    }).await;
    let sink = Arc::new(RecordingSink::new());
    mutation_context(&url, sink.clone())
        .fetch_configuration_entity("loop".into(), "main/review".into())
        .await;

    assert!(sink.snapshot().iter().any(|event| matches!(event,
        BackendEvent::EntityRevisionsLoaded(change)
            if change.head == 17
                && matches!(&change.revisions[..], [latest] if latest.number == 12 && latest.actor.as_deref() == Some("Alex"))
    )));
}

/// Catches a message that loses its place on the way to the instance, which then runs it itself.
#[tokio::test]
async fn a_message_carries_its_place_to_the_instance() {
    let place = PlaceChoice::Computer {
        computer: "laptop".into(),
        brain: BrainSpec {
            harness: "claude".into(),
            model: "opus".into(),
            effort: Effort::new("xhigh"),
        },
    };
    let create = |place| AppCommand::CreateConversation {
        project: None,
        title: None,
        anchor: None,
        body: "Why?".into(),
        uploads: Default::default(),
        place,
        origin: ConversationCreateOrigin::Page,
    };
    let reply = |place| AppCommand::SendConversationMessage {
        review_request: None,
        conversation_id: "c".into(),
        body: "Go on".into(),
        uploads: Default::default(),
        place,
    };
    let again = AppCommand::RunTurnAgain {
        conversation_id: "c".into(),
        turn_id: "t".into(),
        body: json!("Go on"),
        format: "markdown".into(),
        place: place.clone(),
    };
    let on_laptop = json!({
        "_tag": "Computer",
        "computer": "laptop",
        "brain": { "harness": "claude", "model": "opus", "effort": "xhigh" },
    });
    let sent = [
        (create(Some(place.clone())), Some(on_laptop.clone())),
        (reply(Some(place)), Some(on_laptop.clone())),
        (
            reply(Some(PlaceChoice::Instance)),
            Some(json!({ "_tag": "Instance" })),
        ),
        (reply(None), None),
        (again, Some(on_laptop)),
    ];
    for (command, place) in sent {
        let (url, requests) =
            spawn_mock_http(|_| MockResponse::json(500, &json!({ "message": "Not now" }))).await;
        mutation_context(&url, Arc::new(RecordingSink::new()))
            .execute_mutation(command, ActiveView::default())
            .await;
        let requests = requests.lock().expect("requests");
        let mut posts = requests.iter().filter(|request| {
            request.method == "POST" && request.target.starts_with("/api/conversations")
        });
        let post = posts.next().expect("a message");
        let body: serde_json::Value = serde_json::from_str(&post.body).expect("JSON");
        let message = body.get("message").unwrap_or(&body);
        assert_eq!(message.get("place"), place.as_ref(), "{}", post.target);
    }
}

/// Catches an error for a run that someone else approved, whose entry then stays, and another
/// refusal that counts as an approval.
#[tokio::test]
async fn only_an_approval_of_a_run_that_no_longer_waits_counts_as_confirmed() {
    let rejected = "run.operation_rejected";
    let run_action = |action| AppCommand::RunAction {
        run_id: "run-12".into(),
        action,
    };
    let operation = |operation: &str| AppCommand::CallOperation {
        request_id: 7,
        operation: operation.into(),
        parameters: serde_json::Map::from_iter([("runId".to_owned(), json!("run-12"))]),
        repository: None,
        label: "Act".into(),
    };
    for (command, code, confirmed) in [
        (run_action(RunActionKind::Approve), rejected, true),
        (run_action(RunActionKind::Cancel), rejected, false),
        (run_action(RunActionKind::Approve), "access.denied", false),
        (operation("usine.approve"), rejected, true),
        (operation("usine.cancel"), rejected, false),
        (operation("usine.approve"), "access.denied", false),
    ] {
        let (url, _) = spawn_mock_http(move |_| {
            MockResponse::json(409, &json!({ "code": code, "data": {}, "message": "No" }))
        })
        .await;
        let sink = Arc::new(RecordingSink::new());
        let case = format!("{command:?}, {code}");
        let plan = mutation_context(&url, sink.clone())
            .execute_mutation(command, ActiveView::default())
            .await;
        assert_eq!(plan.attention, confirmed, "{case}");
        let errors = sink.snapshot().into_iter().filter_map(|event| match event {
            BackendEvent::RunActionFinished { run_id, error, .. } => {
                assert_eq!(run_id, "run-12", "{case}");
                Some(error)
            }
            BackendEvent::OperationResult { result, .. } => Some(result.err()),
            _ => None,
        });
        let errors: Vec<_> = errors.collect();
        assert_eq!(errors.len(), 1, "{case}");
        assert_eq!(errors[0].is_none(), confirmed, "{case}");
    }
}

/// What the server has when a member saves an edit of the YAML.
#[derive(Clone, Copy)]
struct ServerLoop {
    revision: u64,
    text: &'static str,
    /// Whether revision 12, which stored `agent: old`, can be read.
    has_base: bool,
    /// Whether the save changes more than the formatting.
    changes: bool,
}

/// Saves the YAML of a loop as an edit of `original` at revision `base`, and returns the revisions
/// that the writes expect and the events.
async fn save_loop_text(
    (base, original): (u64, LoopText),
    server: ServerLoop,
) -> (Vec<u64>, Vec<BackendEvent>) {
    let expected = |body: &str| {
        let body: serde_json::Value = serde_json::from_str(body).expect("JSON");
        body["expected"].as_u64().expect("a revision")
    };
    let (url, requests) = spawn_mock_http(move |req| {
        if req.target == "/api/configuration/revisions/12" && server.has_base {
            let change = |identifier: &str, text: &str| {
                json!({ "key": { "kind": "loop", "identifier": identifier }, "afterText": text })
            };
            let changes = [
                change("main/review", "agent: reviewer"),
                change("main/triage", "agent: old"),
            ];
            return MockResponse::json(200, &json!({ "number": 12, "changes": changes }));
        }
        if req.target.starts_with("/api/configuration/revisions/") {
            return MockResponse::json(500, &json!({ "message": "Not now" }));
        }
        if req.method != "PUT" {
            return MockResponse::json(
                200,
                &json!({
                    "key": { "kind": "loop", "identifier": "main/triage" },
                    "value": {},
                    "text": server.text,
                    "number": server.revision,
                }),
            );
        }
        let expected = expected(&req.body);
        if expected == server.revision {
            let change = json!({ "key": { "kind": "loop", "identifier": "main/triage" } });
            let changes = if server.changes { vec![change] } else { vec![] };
            return MockResponse::json(
                200,
                &json!({ "number": server.revision + 1, "changes": changes }),
            );
        }
        MockResponse::json(
            409,
            &json!({
                "code": "configuration.stale_revision",
                "data": { "expected": expected, "current": server.revision },
                "message": "The configuration changed.",
            }),
        )
    })
    .await;
    let sink = Arc::new(RecordingSink::new());
    mutation_context(&url, sink.clone())
        .execute_mutation(loop_text_save(base, original), Default::default())
        .await;
    let requests = requests.lock().expect("requests");
    let writes = requests.iter().filter(|request| request.method == "PUT");
    let writes = writes.map(|request| expected(&request.body)).collect();
    (writes, sink.snapshot())
}

fn loop_text_save(expected: u64, original_text: LoopText) -> AppCommand {
    AppCommand::SaveLoopText {
        request_id: 5,
        project: "main".into(),
        name: "main/triage".into(),
        expected,
        original_text,
        text: "agent: mine".into(),
        message: None,
    }
}

/// Returns the text of the save that made revision 12, which the server formatted.
fn sent_in_12() -> LoopText {
    LoopText::Sent {
        text: "agent:   old".into(),
        saved_in: 12,
    }
}

/// Returns the revisions that an edit can start from, with what the app can know of them: a read, the
/// save that made the revision, or a save before the one that made it and that changed nothing.
fn originals() -> [(u64, LoopText); 3] {
    [
        (12, LoopText::Stored("agent: old".into())),
        (12, sent_in_12()),
        (13, sent_in_12()),
    ]
}

/// Catches a second write that replaces another member's change, and a refusal that the app waits
/// for without an end.
#[tokio::test]
async fn a_loop_text_that_changed_is_refused_after_one_write() {
    for original in originals() {
        let base = original.0;
        let server = ServerLoop {
            revision: 14,
            text: "agent: theirs",
            has_base: true,
            changes: true,
        };
        let (writes, events) = save_loop_text(original.clone(), server).await;
        assert_eq!(writes, [base], "{original:?}");
        assert!(
            events.iter().any(|event| matches!(event,
                BackendEvent::LoopTextSaveFailed {
                    request_id: 5,
                    project,
                    name,
                    failure: EntitySaveFailure::Stale { expected, current: 14, .. },
                } if project == "main" && name == "main/triage" && *expected == base
            )),
            "{original:?}: {events:?}"
        );
    }
}

/// Catches a conflict over a newer revision that has the text that the edit started from, also when
/// the app only knows that text as it was sent.
#[tokio::test]
async fn a_loop_text_that_is_the_same_again_is_saved_over_the_newer_revision() {
    for original in originals() {
        for changes in [true, false] {
            let server = ServerLoop {
                revision: 14,
                text: "agent: old",
                has_base: true,
                changes,
            };
            let (writes, events) = save_loop_text(original.clone(), server).await;
            assert_eq!(writes, [original.0, 14], "{original:?}, {changes}");
            let text = if changes {
                LoopText::Sent {
                    text: "agent: mine".into(),
                    saved_in: 15,
                }
            } else {
                LoopText::Stored("agent: old".into())
            };
            assert_eq!(saved_yaml(&events), Some((15, text)), "{original:?}");
        }
    }
}

/// Returns the revision and the YAML that the reply to the save has.
fn saved_yaml(events: &[BackendEvent]) -> Option<(u64, LoopText)> {
    events.iter().find_map(|event| match event {
        BackendEvent::LoopTextSaved {
            request_id: 5,
            name,
            revision,
            text,
            ..
        } if name == "main/triage" => Some((*revision, text.clone())),
        _ => None,
    })
}

/// Catches a save that changes only the formatting, and after which the app looks for the loop in a
/// revision that has no change of it.
#[tokio::test]
async fn a_loop_text_that_changes_nothing_leaves_the_text_of_its_base() {
    for original in originals() {
        let server = ServerLoop {
            revision: original.0,
            text: "agent: old",
            has_base: true,
            changes: false,
        };
        let (writes, events) = save_loop_text(original.clone(), server).await;
        assert_eq!(writes, [original.0]);
        let (base, text) = original;
        assert_eq!(saved_yaml(&events), Some((base + 1, text)));
    }
}

/// Catches a conflict with another member that the app reports although it couldn't read the
/// revision that the edit started from.
#[tokio::test]
async fn a_loop_text_save_names_the_failed_read_of_its_base() {
    let server = ServerLoop {
        revision: 14,
        text: "agent: old",
        has_base: false,
        changes: true,
    };
    let (writes, events) = save_loop_text((12, sent_in_12()), server).await;
    assert_eq!(writes, [12]);
    assert!(
        events.iter().any(|event| matches!(event,
            BackendEvent::LoopTextSaveFailed {
                request_id: 5,
                failure: EntitySaveFailure::Failed { message },
                ..
            } if message.contains("Not now")
        )),
        "{events:?}"
    );
}

/// Catches a refusal that shows the problems of another loop as those of the saved one, and one that
/// loses its only reason because that is the problem of another loop.
#[tokio::test]
async fn a_refused_loop_text_names_the_problems_of_its_loop() {
    const SAVED: &str = "main/triage";
    const NEIGHBOR: &str = "main/review";
    for (refused, named) in [
        (&[NEIGHBOR, SAVED][..], &[SAVED][..]),
        (&[NEIGHBOR], &[NEIGHBOR]),
    ] {
        let (url, _) = spawn_mock_http(move |_| {
            let problem = |loop_name: &&str| {
                json!({
                    "entity": { "kind": "loop", "identifier": loop_name },
                    "path": ["agent"],
                    "message": format!("{loop_name} has no agent."),
                })
            };
            MockResponse::json(
                422,
                &json!({
                    "code": "configuration.invalid",
                    "data": { "problems": refused.iter().map(problem).collect::<Vec<_>>() },
                    "message": "The configuration is invalid.",
                }),
            )
        })
        .await;
        let sink = Arc::new(RecordingSink::new());
        mutation_context(&url, sink.clone())
            .execute_mutation(
                loop_text_save(12, LoopText::Stored("agent: old".into())),
                Default::default(),
            )
            .await;
        let failures = sink.snapshot().into_iter().filter_map(|event| match event {
            BackendEvent::LoopTextSaveFailed {
                name,
                failure: EntitySaveFailure::Invalid { problems, .. },
                ..
            } => Some((name, problems)),
            _ => None,
        });
        let failures: Vec<_> = failures.collect();
        assert_eq!(failures.len(), 1, "{refused:?}");
        let (name, problems) = &failures[0];
        assert_eq!(name, SAVED);
        let names: Vec<_> = problems
            .iter()
            .map(|problem| &problem.entity.identifier)
            .collect();
        assert_eq!(names, named);
    }
}

/// Catches a save that the app waits for without an end while the local server is stopped.
#[tokio::test]
async fn a_loop_text_save_fails_without_a_server() {
    let sink = Arc::new(RecordingSink::new());
    let (mut offline, _internal) = test_actor(sink.clone());
    offline.dispatch_mutation(loop_text_save(12, LoopText::Stored("agent: old".into())));
    let events = sink.snapshot();
    assert!(
        events.iter().any(|event| matches!(
            event,
            BackendEvent::LoopTextSaveFailed {
                request_id: 5,
                failure: EntitySaveFailure::Failed { .. },
                ..
            }
        )),
        "{events:?}"
    );
}
