use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use crate::commands::ReadError;
use serde_json::json;
use std::sync::atomic::AtomicUsize;
use std::time::Duration;

#[tokio::test]
async fn project_reads_distinguish_missing_projects_and_retry_the_requested_projection() {
    for full in [false, true] {
        let path = if full {
            "/api/views/projects/core"
        } else {
            "/api/views/projects/core/board"
        };
        let attempts = AtomicUsize::new(0);
        let (url, _) = spawn_mock_http(move |request| {
            if request.target != path {
                return MockResponse::json(200, &json!({}));
            }
            match attempts.fetch_add(1, Ordering::SeqCst) {
                0 => MockResponse::json(404, &json!({"code":"usine.project_not_found"})),
                1 => MockResponse::json(500, &json!({"message":"Project unavailable"})),
                _ => MockResponse::json(
                    200,
                    &json!({
                        "id": "core", "repository": "acme/core",
                        "status": "active", "board": {"lanes": []}
                    }),
                ),
            }
        })
        .await;
        let (tx, mut events) = mpsc::unbounded_channel();
        let (mut actor, mut internal) = test_actor(Arc::new(EventChannel(tx)));
        actor.client = Some(Arc::new(UsineClient::new(&url, "token").unwrap()));
        let mut commands = mpsc::unbounded_channel().1;
        for attempt in 0..3 {
            let cmd = if full {
                AppCommand::SelectProjectFull("core".into())
            } else {
                AppCommand::SelectProject("core".into())
            };
            actor.handle_command(cmd, &mut commands).await;
            let response = tokio::time::timeout(Duration::from_secs(6), async {
                loop {
                    tokio::select! {
                        Some(event) = internal.recv() => {
                            actor.handle_internal(event, &mut commands).await;
                        }
                        Some(event) = events.recv() => match event {
                            BackendEvent::ProjectLoaded(_)
                            | BackendEvent::ProjectFullLoaded(_)
                            | BackendEvent::ProjectLoadFailed { .. } => break event,
                            _ => {}
                        }
                    }
                }
            })
            .await
            .expect("project response");
            match response {
                BackendEvent::ProjectLoadFailed {
                    project,
                    full: requested,
                    error,
                } => {
                    assert_eq!(project, "core");
                    assert_eq!(requested, full);
                    match error {
                        ReadError::NotFound => assert_eq!(attempt, 0),
                        ReadError::Failed(message) => {
                            assert_eq!(attempt, 1);
                            assert!(message.contains("Project unavailable"));
                        }
                    }
                }
                BackendEvent::ProjectLoaded(_) if !full => assert_eq!(attempt, 2),
                BackendEvent::ProjectFullLoaded(_) if full => assert_eq!(attempt, 2),
                other => panic!("unexpected project response {other:?}"),
            }
        }
    }
}

#[tokio::test]
async fn missing_task_and_unavailable_description_report_different_failures() {
    let (url, _) = spawn_mock_http(|request| match request.target.as_str() {
        "/api/views/tasks/acme/core/1" => {
            MockResponse::json(404, &json!({"code":"usine.item_not_found"}))
        }
        "/api/views/tasks/acme/core/2" => MockResponse::json(
            200,
            &json!({
                "repository": "acme/core", "number": 2, "title": "Handle retries",
                "current": "acme/core#2", "lane": {"id": "ready", "name": "Ready"}
            }),
        ),
        "/api/projects/acme/core/items/2" => {
            MockResponse::json(503, &json!({"message":"GitHub unavailable"}))
        }
        _ => MockResponse::json(404, &json!({})),
    })
    .await;
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, _internal) = test_actor(Arc::new(EventChannel(tx)));
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").unwrap()));
    let mut commands = mpsc::unbounded_channel().1;
    tokio::time::timeout(Duration::from_secs(6), async {
        let open = |number| AppCommand::OpenTask {
            etag: None,
            repository: "acme/core".into(),
            number,
        };
        actor.handle_command(open(1), &mut commands).await;
        assert!(matches!(
            events.recv().await,
            Some(BackendEvent::TaskLoadFailed { key, error: ReadError::NotFound })
                if key.number == 1
        ));

        actor.handle_command(open(2), &mut commands).await;
        assert!(matches!(
            events.recv().await,
            Some(BackendEvent::TaskLoaded { task, .. }) if task.number == 2
        ));
        assert!(matches!(
            events.recv().await,
            Some(BackendEvent::TaskDescriptionFailed { key, number: 2, error })
                if key.number == 2 && error.contains("GitHub unavailable")
        ));
    })
    .await
    .expect("task and description responses");
}

#[tokio::test]
async fn run_failure_reaches_the_current_session_but_not_its_replacement() {
    let (url, _) = spawn_mock_http(|request| match request.target.as_str() {
        "/api/views/runs/run-1" => MockResponse::json(503, &json!({"message":"Run unavailable"})),
        _ => MockResponse::json(404, &json!({})),
    })
    .await;
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, _internal) = test_actor(Arc::new(EventChannel(tx)));
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").unwrap()));
    let session = actor.fetch_ctx().unwrap();
    session.fetch_run("run-1", None).await;
    assert!(matches!(
        events.try_recv(),
        Ok(BackendEvent::RunLoadFailed { run_id, error })
            if run_id == "run-1" && error.contains("Run unavailable")
    ));

    actor.bump_gen();
    session.fetch_run("run-1", None).await;
    assert!(events.is_empty());
}

#[tokio::test]
async fn desk_and_settings_failures_report_the_server_message() {
    let (url, _) = spawn_mock_http(|request| match request.target.as_str() {
        "/api/views/desk" => MockResponse::json(503, &json!({"message":"Desk unavailable"})),
        "/api/views/configuration" => {
            MockResponse::json(503, &json!({"message":"Settings unavailable"}))
        }
        _ => MockResponse::json(200, &json!({})),
    })
    .await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, _internal) = test_actor(sink.clone());
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").unwrap()));
    let session = actor.fetch_ctx().unwrap();
    session.fetch_desk().await;
    session.fetch_configuration().await;
    let events = sink.snapshot();
    assert!(events.iter().any(|e| matches!(e,
        BackendEvent::DeskLoadFailed(error) if error.contains("Desk unavailable")
    )));
    assert!(events.iter().any(|e| matches!(e,
        BackendEvent::ConfigurationLoadFailed(error) if error.contains("Settings unavailable")
    )));
}

#[tokio::test]
async fn loops_reports_a_failed_project_read_alongside_the_loaded_revision() {
    let (url, _) = spawn_mock_http(|request| match request.target.as_str() {
        "/api/configuration/head" => MockResponse::json(200, &json!({"number":12})),
        "/api/configuration/entities/project/core" => {
            MockResponse::json(503, &json!({"message":"Project unavailable"}))
        }
        _ => MockResponse::json(200, &json!({})),
    })
    .await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, _internal) = test_actor(sink.clone());
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").unwrap()));
    actor.fetch_ctx().unwrap().fetch_flow_project("core").await;
    assert!(sink.snapshot().iter().any(|e| matches!(e,
        BackendEvent::FlowProjectLoaded { project, head_number: 12, error: Some(error), .. }
            if project == "core" && error.contains("Project unavailable")
    )));
}

#[tokio::test]
async fn unchanged_navigation_emits_no_backend_event() {
    let (url, requests) = spawn_mock_http(|request| {
        let status = if request.headers.contains_key("if-none-match") {
            304
        } else {
            200
        };
        let mut response = MockResponse::json(status, &json!({"_tag":"Ready"}));
        response.headers.push(("etag".into(), "\"nav\"".into()));
        response
    })
    .await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, _) = test_actor(sink.clone());
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    actor.fetch_ctx().unwrap().fetch_overview_shell(false).await;
    assert!(
        sink.snapshot()
            .iter()
            .any(|e| matches!(e, BackendEvent::OverviewShellLoaded(_)))
    );
    sink.events.lock().unwrap().clear();
    actor.fetch_ctx().unwrap().fetch_overview_shell(false).await;
    assert_eq!(
        requests.lock().unwrap()[1].headers["if-none-match"],
        "\"nav\""
    );
    assert!(sink.snapshot().is_empty());
}

async fn finish_reads(
    actor: &mut RuntimeActor,
    internal: &mut mpsc::UnboundedReceiver<InternalEvent>,
) {
    let mut commands = mpsc::unbounded_channel().1;
    tokio::time::timeout(Duration::from_secs(8), async {
        while actor.refreshes.in_flight_count() != 0 {
            actor
                .handle_internal(internal.recv().await.unwrap(), &mut commands)
                .await;
        }
    })
    .await
    .expect("all reads completed");
}

#[tokio::test]
async fn overview_reuses_live_reads_until_an_applicable_notice_or_reconnect() {
    let (url, requests) = spawn_mock_http(|_| {
        MockResponse::json(
            200,
            &json!({"_tag":"Ready","needsYou":[],"dismissedNeeds":[]}),
        )
    })
    .await;
    let (mut actor, mut internal) = test_actor(Arc::new(RecordingSink::new()));
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    let mut commands = mpsc::unbounded_channel().1;
    let generation = actor.current_gen();
    let count = |path: &str| {
        requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.target.ends_with(path))
            .count()
    };
    for (connected, expected) in [
        (Some(true), 1),
        (None, 1),
        (Some(false), 2),
        (Some(true), 3),
    ] {
        if let Some(connected) = connected {
            actor
                .handle_internal(
                    InternalEvent::SseConnected {
                        generation,
                        connected,
                    },
                    &mut commands,
                )
                .await;
        }
        actor
            .handle_command(AppCommand::EnterOverview, &mut commands)
            .await;
        finish_reads(&mut actor, &mut internal).await;
        assert_eq!((count("/desk"), count("/attention")), (expected, expected));
    }
    actor.handle_change_notice(
        serde_json::from_value(
            json!({"revision":2,"reset":false,"changes":[{"kind":"activity","id":""}]}),
        )
        .unwrap(),
    );
    actor.flush_pending_sse_plan();
    finish_reads(&mut actor, &mut internal).await;
    actor
        .handle_command(AppCommand::EnterOverview, &mut commands)
        .await;
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!((count("/desk"), count("/attention")), (4, 3));
}

#[tokio::test]
async fn retained_transcript_reads_only_after_its_cursor_and_reset_forces_a_full_read() {
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(503, &json!({}))).await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut internal) = test_actor(sink.clone());
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    let mut commands = mpsc::unbounded_channel().1;
    actor
        .handle_command(
            AppCommand::OpenRun {
                run_id: "kept".into(),
                after: Some(120),
            },
            &mut commands,
        )
        .await;
    finish_reads(&mut actor, &mut internal).await;
    let reads = || {
        requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| {
                r.target == "/api/views/runs/kept" || r.target.starts_with("/api/views/runs/kept?")
            })
            .map(|r| r.target.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(reads(), ["/api/views/runs/kept?after=120"]);
    actor.handle_change_notice(ChangeNotice {
        revision: 42,
        reset: true,
        changes: vec![],
    });
    finish_reads(&mut actor, &mut internal).await;
    assert!(
        sink.snapshot()
            .iter()
            .any(|e| matches!(e, BackendEvent::DetailsReset))
    );
    assert_eq!(
        reads(),
        ["/api/views/runs/kept?after=120", "/api/views/runs/kept"]
    );
}

#[tokio::test(start_paused = true)]
async fn short_or_hidden_hover_skips_the_read_and_open_joins_a_pending_prefetch() {
    use crate::commands::DetailKey;
    let (url, requests) = spawn_mock_http(|_| {
        MockResponse::json(
            200,
            &json!({
                "repository":"acme/core","number":1,"title":"Read",
                "current":"acme/core#1","lane":{"id":"ready","name":"Ready"}
            }),
        )
    })
    .await;
    let (mut actor, mut internal) = test_actor(Arc::new(RecordingSink::new()));
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    let mut commands = mpsc::unbounded_channel().1;
    let key = TaskKey {
        repository: "acme/core".into(),
        number: 1,
    };
    let hover = |hovered| AppCommand::HoverDetail {
        key: DetailKey::Task(key.clone()),
        hovered,
    };
    actor.handle_command(hover(true), &mut commands).await;
    tokio::time::advance(Duration::from_millis(100)).await;
    actor.prefetch_hovered();
    actor.handle_command(hover(false), &mut commands).await;
    actor
        .handle_command(AppCommand::WindowVisible(false), &mut commands)
        .await;
    actor.handle_command(hover(true), &mut commands).await;
    tokio::time::advance(Duration::from_millis(200)).await;
    actor.prefetch_hovered();
    tokio::time::resume();
    finish_reads(&mut actor, &mut internal).await;
    assert!(requests.lock().unwrap().is_empty());
    tokio::time::pause();
    actor
        .handle_command(AppCommand::WindowVisible(true), &mut commands)
        .await;
    actor.handle_command(hover(true), &mut commands).await;
    tokio::time::advance(Duration::from_millis(150)).await;
    actor.prefetch_hovered();
    tokio::time::resume();
    let count = || {
        requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.target == "/api/views/tasks/acme/core/1")
            .count()
    };
    tokio::time::timeout(Duration::from_secs(8), async {
        while count() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    actor.open_task(key.clone(), None);
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(count(), 1);
    actor
        .handle_command(AppCommand::CloseTask, &mut commands)
        .await;
    actor.handle_change_notice(
        serde_json::from_value(
            json!({"revision":3,"reset":false,"changes":[{"kind":"item","id":"acme/core#1"}]}),
        )
        .unwrap(),
    );
    actor.flush_pending_sse_plan();
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(count(), 1);
    actor.open_task(key, None);
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(count(), 2);
}

#[tokio::test]
async fn board_and_tasks_reuse_their_own_projection_until_an_inactive_project_changes() {
    let (url, requests) = spawn_mock_http(|_| {
        MockResponse::json(
            200,
            &json!({
                "id": "core", "repository": "acme/core", "status": "active", "board": {"lanes": []}
            }),
        )
    })
    .await;
    let (mut actor, mut internal) = test_actor(Arc::new(RecordingSink::new()));
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    let mut commands = mpsc::unbounded_channel().1;
    actor
        .handle_internal(
            InternalEvent::SseConnected {
                generation: actor.current_gen(),
                connected: true,
            },
            &mut commands,
        )
        .await;
    let project_reads = || {
        requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.target.starts_with("/api/views/projects/core"))
            .map(|r| r.target.clone())
            .collect::<Vec<_>>()
    };
    let board = "/api/views/projects/core/board";
    let tasks = "/api/views/projects/core";
    for _ in 0..2 {
        for cmd in [
            AppCommand::SelectProject("core".into()),
            AppCommand::SelectProjectFull("core".into()),
            AppCommand::EnterOverview,
        ] {
            actor.handle_command(cmd, &mut commands).await;
            finish_reads(&mut actor, &mut internal).await;
        }
    }
    assert_eq!(project_reads(), [board, tasks]);
    for (revision, id) in [(1, "other"), (2, "core")] {
        actor.handle_change_notice(
            serde_json::from_value(json!({
                "revision": revision, "reset": false, "changes": [{"kind": "project", "id": id}]
            }))
            .unwrap(),
        );
        actor.flush_pending_sse_plan();
        finish_reads(&mut actor, &mut internal).await;
        assert_eq!(project_reads(), [board, tasks]);
        actor
            .handle_command(AppCommand::SelectProject("core".into()), &mut commands)
            .await;
        finish_reads(&mut actor, &mut internal).await;
        actor
            .handle_command(AppCommand::EnterOverview, &mut commands)
            .await;
        finish_reads(&mut actor, &mut internal).await;
    }
    assert_eq!(project_reads(), [board, tasks, board]);
}
