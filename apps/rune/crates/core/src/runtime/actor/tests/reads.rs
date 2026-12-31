use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use crate::commands::{MergeOrigin, ReadError};
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicUsize};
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
    let (mut actor, mut internal) = test_actor(Arc::new(EventChannel(tx)));
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").unwrap()));
    let mut commands = mpsc::unbounded_channel().1;
    tokio::time::timeout(Duration::from_secs(6), async {
        let open = |number| AppCommand::OpenTask {
            validator: None,
            repository: "acme/core".into(),
            number,
        };
        actor.handle_command(open(1), &mut commands).await;
        finish_reads(&mut actor, &mut internal).await;
        assert!(matches!(
            events.recv().await,
            Some(BackendEvent::TaskLoadFailed { key, error: ReadError::NotFound })
                if key.number == 1
        ));

        actor.handle_command(open(2), &mut commands).await;
        finish_reads(&mut actor, &mut internal).await;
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
        "/api/operations" => MockResponse::json(503, &json!({"message":"Plugins unavailable"})),
        _ => MockResponse::json(200, &json!({})),
    })
    .await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut internal) = test_actor(sink.clone());
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").unwrap()));
    let session = actor.fetch_ctx().unwrap();
    session.fetch_desk().await;
    session.fetch_configuration().await;
    let mut commands = mpsc::unbounded_channel().1;
    actor
        .handle_command(AppCommand::LoadPluginOperations, &mut commands)
        .await;
    tokio::time::timeout(
        Duration::from_secs(6),
        finish_reads(&mut actor, &mut internal),
    )
    .await
    .expect("the read of the operations");
    let events = sink.snapshot();
    assert!(events.iter().any(|e| matches!(e,
        BackendEvent::DeskLoadFailed(error) if error.contains("Desk unavailable")
    )));
    assert!(events.iter().any(|e| matches!(e,
        BackendEvent::ConfigurationLoadFailed(error) if error.contains("Settings unavailable")
    )));
    assert!(events.iter().any(|e| matches!(e,
        BackendEvent::PluginOperationsLoaded(Err(error)) if error.contains("Plugins unavailable")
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

/// Catches a failed reload that the Loops page can't tell from the failure of any other action.
#[tokio::test]
async fn a_failed_flow_reload_names_its_project_and_entity() {
    let (url, _) = spawn_mock_http(|request| match request.target.as_str() {
        "/api/configuration/entities/project/core" => {
            MockResponse::json(503, &json!({"message":"Project unavailable"}))
        }
        _ => MockResponse::json(404, &json!({"message":"Not the project"})),
    })
    .await;
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, _internal) = test_actor(Arc::new(EventChannel(tx)));
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").unwrap()));
    let reload = AppCommand::ReloadFlowEntity {
        project: "core".into(),
        kind: "project".into(),
        identifier: "core".into(),
    };
    let mut commands = mpsc::unbounded_channel().1;
    actor.handle_command(reload, &mut commands).await;
    let failure = tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            if let Some(BackendEvent::FlowEntityReloadFailed {
                project,
                key,
                error,
            }) = events.recv().await
            {
                break (project, key, error);
            }
        }
    });
    let (project, key, error) = failure.await.expect("the failure of the reload");
    assert_eq!(project, "core");
    assert_eq!(
        (key.kind.as_str(), key.identifier.as_str()),
        ("project", "core")
    );
    assert!(error.contains("Project unavailable"));
}

#[tokio::test]
async fn unchanged_navigation_emits_no_event_and_a_new_generation_drops_its_validator() {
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

    actor.bump_gen();
    actor.fetch_ctx().unwrap().fetch_overview_shell(false).await;
    assert!(
        !requests
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .headers
            .contains_key("if-none-match")
    );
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
        (None, 3),
        (Some(true), 4),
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
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.handle_change_notice(notice(2, "activity", ""));
    finish_reads(&mut actor, &mut internal).await;
    actor
        .handle_command(AppCommand::EnterOverview, &mut commands)
        .await;
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!((count("/desk"), count("/attention")), (5, 4));

    let before = count("/overview");
    actor.refresh_all_active();
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!((count("/overview"), count("/attention")), (before + 1, 4));
}

#[tokio::test(start_paused = true)]
async fn short_or_hidden_hover_skips_the_read_and_open_joins_a_pending_prefetch() {
    use crate::commands::DetailKey;
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &task_body())).await;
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
    tokio::time::pause();
    actor.handle_command(hover(true), &mut commands).await;
    tokio::time::advance(Duration::from_millis(150)).await;
    actor.prefetch_hovered();
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(count(), 1, "hovering the open task should skip prefetch");
    actor
        .handle_command(AppCommand::CloseTask, &mut commands)
        .await;
    actor.handle_change_notice(notice(3, "item", "acme/core#1"));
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
    connect(&mut actor).await;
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
        actor.handle_change_notice(notice(revision, "project", id));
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

    // The board already includes revision 2. A replay of that revision is harmless.
    actor.handle_change_notice(notice(2, "project", "core"));
    actor
        .handle_command(AppCommand::SelectProject("core".into()), &mut commands)
        .await;
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(project_reads(), [board, tasks, board]);

    actor
        .handle_command(AppCommand::EnterOverview, &mut commands)
        .await;
    finish_reads(&mut actor, &mut internal).await;
    actor.handle_change_notice(ChangeNotice {
        revision: 3,
        reset: true,
        changes: vec![],
    });
    finish_reads(&mut actor, &mut internal).await;
    actor
        .handle_command(AppCommand::SelectProject("core".into()), &mut commands)
        .await;
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(project_reads(), [board, tasks, board, board]);
}

fn task_body() -> serde_json::Value {
    json!({
        "repository":"acme/core","number":1,"title":"Read",
        "current":"acme/core#1","lane":{"id":"ready","name":"Ready"}
    })
}

pub(super) fn notice(revision: u64, kind: &str, id: &str) -> ChangeNotice {
    serde_json::from_value(json!({
        "revision": revision, "reset": false, "changes": [{"kind": kind, "id": id}]
    }))
    .unwrap()
}

async fn connect(actor: &mut RuntimeActor) {
    actor
        .handle_internal(
            InternalEvent::SseConnected {
                generation: actor.current_gen(),
                connected: true,
            },
            &mut mpsc::unbounded_channel().1,
        )
        .await;
}

#[tokio::test]
async fn unchanged_task_refreshes_both_descriptions_without_rechecking_the_same_pull_head() {
    let (url, requests) = spawn_mock_http(|request| {
        if request.target == "/api/views/tasks/acme/core/1" {
            if request.headers.contains_key("if-none-match") {
                return MockResponse::json(304, &json!({}));
            }
            let mut response = MockResponse::json(
                200,
                &json!({
                    "repository":"acme/core","number":1,"title":"Read",
                    "current":"acme/core#2","lane":{"id":"ready","name":"Ready"},
                    "items":[{"kind":"pr","number":2,"title":"Fix","state":"pr-open",
                        "url":"https://github.com/acme/core/pull/2","itemKey":"acme/core#2",
                        "pullRequest":{"head":"abc","base":"main"}}]
                }),
            );
            response.headers.push(("etag".into(), "\"task\"".into()));
            return response;
        }
        MockResponse::json(404, &json!({}))
    })
    .await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut internal) = test_actor(sink.clone());
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    actor.open_task(
        TaskKey {
            repository: "acme/core".into(),
            number: 1,
        },
        None,
    );
    finish_reads(&mut actor, &mut internal).await;
    tokio::time::pause();
    sink.hidden.store(true, Ordering::Relaxed);
    actor.handle_change_notice(notice(1, "item", "acme/core#1"));
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(requests.lock().unwrap().len(), 4);
    sink.hidden.store(false, Ordering::Relaxed);
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut internal).await;

    let loaded = sink
        .snapshot()
        .iter()
        .filter(|event| matches!(event, BackendEvent::TaskLoaded { .. }))
        .count();
    assert_eq!(loaded, 1);
    let requests = requests.lock().unwrap();
    let task_reads: Vec<_> = requests
        .iter()
        .filter(|r| r.target.starts_with("/api/views/tasks/"))
        .collect();
    assert_eq!(task_reads.len(), 2);
    assert_eq!(task_reads[1].headers["if-none-match"], "\"task\"");
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.target.contains("/merge?"))
            .count(),
        1
    );
    for path in [
        "/api/projects/acme/core/items/1",
        "/api/projects/acme/core/items/2",
    ] {
        assert_eq!(
            requests.iter().filter(|r| r.target == path).count(),
            2,
            "{path}"
        );
    }
}

#[tokio::test]
async fn a_click_reloads_a_prefetch_invalidated_by_a_notice_or_eviction() {
    use crate::commands::DetailKey;
    for evicted in [false, true] {
        let (url, requests) = spawn_mock_http(|_| MockResponse::json(503, &json!({}))).await;
        let (mut actor, mut internal) = test_actor(Arc::new(RecordingSink::new()));
        actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
        connect(&mut actor).await;
        let key = TaskKey {
            repository: "acme/core".into(),
            number: 1,
        };
        actor.read_detail(RefreshSlot::Task(key.clone()));
        if evicted {
            actor
                .handle_command(
                    AppCommand::ForgetDetail(DetailKey::Task(key.clone())),
                    &mut mpsc::unbounded_channel().1,
                )
                .await;
        } else {
            actor.handle_change_notice(notice(2, "item", "acme/core#1"));
        }
        actor.open_task(key, None);
        finish_reads(&mut actor, &mut internal).await;
        assert_eq!(requests.lock().unwrap().len(), 2, "evicted={evicted}");
    }
}

#[tokio::test]
async fn opening_a_pull_reloads_when_prefetch_saved_the_result_under_its_parent_issue() {
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &task_body())).await;
    let (mut actor, mut internal) = test_actor(Arc::new(RecordingSink::new()));
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    connect(&mut actor).await;
    let pull = TaskKey {
        repository: "acme/core".into(),
        number: 2,
    };
    actor.read_detail(RefreshSlot::Task(pull.clone()));
    // The prefetch resolved the pull to issue 1 before the actor released the pull's slot.
    let resolved = tokio::time::timeout(Duration::from_secs(8), internal.recv())
        .await
        .unwrap()
        .unwrap();
    actor
        .handle_internal(resolved, &mut mpsc::unbounded_channel().1)
        .await;
    actor.open_task(pull, None);
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(
        requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.target == "/api/views/tasks/acme/core/2")
            .count(),
        2
    );
}

#[tokio::test]
async fn prefetch_never_sends_the_open_task_validator_or_run_cursor_to_a_different_detail() {
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(503, &json!({}))).await;
    let (mut actor, mut internal) = test_actor(Arc::new(RecordingSink::new()));
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    let task = serde_json::from_value(task_body()).unwrap();
    let key = |number| TaskKey {
        repository: "acme/core".into(),
        number,
    };
    actor.open_task(key(1), Some(TaskValidator::new("\"first\"".into(), &task)));
    actor.read_detail(RefreshSlot::Task(key(2)));
    actor
        .handle_command(
            AppCommand::OpenRun {
                run_id: "first".into(),
                after: Some(84),
            },
            &mut mpsc::unbounded_channel().1,
        )
        .await;
    actor.read_detail(RefreshSlot::Run("second".into()));
    finish_reads(&mut actor, &mut internal).await;
    let requests = requests.lock().unwrap();
    let second = requests
        .iter()
        .find(|r| r.target == "/api/views/tasks/acme/core/2")
        .unwrap();
    assert!(!second.headers.contains_key("if-none-match"));
    assert!(
        requests
            .iter()
            .any(|r| r.target == "/api/views/runs/second")
    );
}

/// Catches a read that is lost because the operator selected another tab before the reply, and
/// linked reads for a task that is not open.
#[tokio::test]
async fn a_task_reply_reaches_its_tab_after_another_one_was_selected() {
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &task_body())).await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut internal) = test_actor(sink.clone());
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    let mut commands = mpsc::unbounded_channel().1;
    let open = AppCommand::OpenTask {
        repository: "acme/core".into(),
        number: 1,
        validator: None,
    };
    actor.handle_command(open, &mut commands).await;
    actor
        .handle_command(AppCommand::CloseTask, &mut commands)
        .await;
    finish_reads(&mut actor, &mut internal).await;

    let loaded: Vec<_> = sink
        .snapshot()
        .into_iter()
        .filter_map(|event| match event {
            BackendEvent::TaskLoaded { key, .. } => Some(key.number),
            _ => None,
        })
        .collect();
    assert_eq!(loaded, [1]);
    assert_eq!(actor.active_view.task, None);
    let requests = requests.lock().unwrap();
    let targets: Vec<_> = requests.iter().map(|r| r.target.as_str()).collect();
    assert_eq!(targets, ["/api/views/tasks/acme/core/1"]);
}

/// Catches a task without its description, because it opened again between its reply and the end
/// of that read.
#[tokio::test]
async fn a_task_that_opens_again_as_its_read_ends_loads_its_description() {
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &task_body())).await;
    let (mut actor, mut internal) = test_actor(Arc::new(RecordingSink::new()));
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    connect(&mut actor).await;
    let mut commands = mpsc::unbounded_channel().1;
    let key = TaskKey {
        repository: "acme/core".into(),
        number: 1,
    };
    actor.open_task(key.clone(), None);
    actor
        .handle_command(AppCommand::CloseTask, &mut commands)
        .await;
    let reply = tokio::time::timeout(Duration::from_secs(8), internal.recv())
        .await
        .unwrap()
        .unwrap();
    actor.handle_internal(reply, &mut commands).await;
    actor.open_task(key, None);
    finish_reads(&mut actor, &mut internal).await;
    let requests = requests.lock().unwrap();
    let mut targets = requests.iter().map(|r| r.target.as_str());
    assert!(targets.any(|target| target == "/api/projects/acme/core/items/1"));
}

#[tokio::test]
async fn a_prefetch_that_completes_after_reset_cannot_repopulate_the_cache() {
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &task_body())).await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut internal) = test_actor(sink.clone());
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    actor.read_detail(RefreshSlot::Task(TaskKey {
        repository: "acme/core".into(),
        number: 1,
    }));
    let response = tokio::time::timeout(Duration::from_secs(8), internal.recv())
        .await
        .unwrap()
        .unwrap();
    sink.hidden.store(true, Ordering::Relaxed);
    actor.handle_change_notice(ChangeNotice {
        revision: 2,
        reset: true,
        changes: vec![],
    });
    actor
        .handle_internal(response, &mut mpsc::unbounded_channel().1)
        .await;
    finish_reads(&mut actor, &mut internal).await;
    assert!(
        requests
            .lock()
            .unwrap()
            .iter()
            .any(|r| r.target == "/api/views/tasks/acme/core/1")
    );
    assert!(
        !sink
            .snapshot()
            .iter()
            .any(|e| matches!(e, BackendEvent::TaskLoaded { .. }))
    );
}

#[tokio::test]
async fn statistics_reuse_is_per_window_and_ends_on_a_write_while_the_page_is_closed() {
    use crate::api::types::StatisticsWindow::{Days7, Days30};
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &json!({}))).await;
    let (mut actor, mut internal) = test_actor(Arc::new(RecordingSink::new()));
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    connect(&mut actor).await;
    let mut commands = mpsc::unbounded_channel().1;
    let stats = || {
        requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.target.starts_with("/api/statistics"))
            .map(|r| r.target.clone())
            .collect::<Vec<_>>()
    };
    for window in [Days7, Days30, Days7] {
        for cmd in [
            AppCommand::LoadStatistics { window },
            AppCommand::LoadRunStatistics { window },
        ] {
            actor.handle_command(cmd, &mut commands).await;
            finish_reads(&mut actor, &mut internal).await;
        }
    }
    assert_eq!(
        stats(),
        [
            "/api/statistics?window=7d",
            "/api/statistics/runs?window=7d",
            "/api/statistics?window=30d",
            "/api/statistics/runs?window=30d"
        ]
    );
    actor
        .handle_command(AppCommand::SelectProject("core".into()), &mut commands)
        .await;
    finish_reads(&mut actor, &mut internal).await;
    actor
        .handle_internal(
            InternalEvent::RefreshAfterWrite {
                generation: actor.current_gen(),
                family: "run",
                plan: RefreshPlan {
                    statistics: true,
                    ..Default::default()
                },
            },
            &mut commands,
        )
        .await;
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(stats().len(), 4);
    actor
        .handle_command(AppCommand::EnterOverview, &mut commands)
        .await;
    actor
        .handle_command(AppCommand::LoadStatistics { window: Days7 }, &mut commands)
        .await;
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(stats().len(), 5);

    actor
        .handle_command(AppCommand::SelectProject("core".into()), &mut commands)
        .await;
    finish_reads(&mut actor, &mut internal).await;
    actor.handle_change_notice(notice(3, "future-kind", ""));
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(stats().len(), 5);
    actor
        .handle_command(AppCommand::EnterOverview, &mut commands)
        .await;
    actor
        .handle_command(AppCommand::LoadStatistics { window: Days7 }, &mut commands)
        .await;
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(
        stats().len(),
        6,
        "unknown notices invalidate saved statistics"
    );
}

#[tokio::test]
async fn failed_revalidation_retries_without_the_previous_validator() {
    use crate::api::types::StatisticsWindow::Days7;
    let attempts = AtomicUsize::new(0);
    let (url, requests) = spawn_mock_http(move |_| {
        if attempts.fetch_add(1, Ordering::SeqCst) == 1 {
            return MockResponse::json(500, &json!({"message":"unavailable"}));
        }
        let mut response = MockResponse::json(200, &json!({}));
        response.headers.push(("etag".into(), "\"stats\"".into()));
        response
    })
    .await;
    let (mut actor, mut internal) = test_actor(Arc::new(RecordingSink::new()));
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    connect(&mut actor).await;
    let mut commands = mpsc::unbounded_channel().1;
    let load = AppCommand::LoadStatistics { window: Days7 };
    actor.handle_command(load.clone(), &mut commands).await;
    finish_reads(&mut actor, &mut internal).await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(10)).await;
    actor.handle_change_notice(notice(2, "run", "updated"));
    finish_reads(&mut actor, &mut internal).await;
    actor.handle_command(load, &mut commands).await;
    finish_reads(&mut actor, &mut internal).await;
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[1].headers["if-none-match"], "\"stats\"");
    assert!(!requests[2].headers.contains_key("if-none-match"));
}

#[tokio::test]
async fn full_overview_replaces_both_navigation_and_attention_validators() {
    let (url, requests) = spawn_mock_http(|_| {
        let mut response = MockResponse::json(
            200,
            &json!({"_tag":"Ready","needsYou":[],"dismissedNeeds":[]}),
        );
        response.headers.push(("etag".into(), "\"old\"".into()));
        response
    })
    .await;
    let (mut actor, _) = test_actor(Arc::new(RecordingSink::new()));
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    let ctx = actor.fetch_ctx().unwrap();
    for _ in 0..2 {
        ctx.fetch_overview_shell(false).await;
        ctx.fetch_attention().await;
    }
    ctx.fetch_overview(false).await;
    ctx.fetch_overview_shell(false).await;
    ctx.fetch_attention().await;
    let requests = requests.lock().unwrap();
    for path in ["/navigation", "/attention"] {
        let conditional = requests
            .iter()
            .filter(|r| r.target.ends_with(path))
            .map(|r| r.headers.contains_key("if-none-match"))
            .collect::<Vec<_>>();
        assert_eq!(conditional, [false, true, false], "{path}");
    }
}

#[tokio::test]
async fn setup_navigation_retries_failed_runtime_reads_and_manual_checks_bypass_fresh_reads() {
    let first_runtime_read = AtomicBool::new(true);
    let running = Arc::new(AtomicBool::new(false));
    let runtime = running.clone();
    let (url, requests) = spawn_mock_http(move |request| match request.target.as_str() {
        "/api/setup" => MockResponse::json(
            200,
            &json!({
                "_tag": "Ready", "problems": [{"_tag":"AppCredentialsRejected"}]
            }),
        ),
        "/api/setup/runtime" if first_runtime_read.swap(false, Ordering::SeqCst) => {
            MockResponse::json(503, &json!({"message":"Runtime unavailable"}))
        }
        "/api/setup/runtime" => {
            MockResponse::json(200, &json!({"ready":runtime.load(Ordering::SeqCst)}))
        }
        "/api/providers" => MockResponse::json(200, &json!({"targets":[], "logins":[]})),
        "/api/conversations/status" => MockResponse::json(200, &json!({"state":"ready"})),
        _ => MockResponse::json(404, &json!({})),
    })
    .await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut internal) = test_actor(sink.clone());
    let mut commands = mpsc::unbounded_channel().1;
    actor
        .handle_command(AppCommand::CheckSetup, &mut commands)
        .await;
    assert!(matches!(
        sink.snapshot().last(),
        Some(BackendEvent::SetupLoadFailed(_))
    ));

    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    actor
        .handle_internal(
            InternalEvent::SseConnected {
                generation: actor.current_gen(),
                connected: true,
            },
            &mut commands,
        )
        .await;
    actor.handle_change_notice(ChangeNotice {
        revision: 1,
        reset: false,
        changes: vec![],
    });
    let count = |path: &str| {
        requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.method == "GET" && r.target == path)
            .count()
    };
    for expected_reads in [1, 2, 2] {
        actor
            .handle_command(AppCommand::OpenSetup, &mut commands)
            .await;
        finish_reads(&mut actor, &mut internal).await;
        assert_eq!(count("/api/setup"), expected_reads);
    }
    assert_eq!(count("/api/conversations/status"), 0);

    for active in [true, false] {
        running.store(active, Ordering::SeqCst);
        actor
            .handle_command(AppCommand::CheckSetup, &mut commands)
            .await;
        finish_reads(&mut actor, &mut internal).await;
    }
    assert_eq!(count("/api/setup"), 4);
    assert_eq!(count("/api/conversations/status"), 1);
    let observations: Vec<_> = sink
        .snapshot()
        .into_iter()
        .filter_map(|event| match event {
            BackendEvent::SetupLoaded {
                setup,
                runtime_running,
                ..
            } => {
                assert!(setup.problems()[0].allows_replacement());
                Some(runtime_running)
            }
            _ => None,
        })
        .collect();
    assert_eq!(observations, [None, Some(false), Some(true), Some(false)]);
}

/// Catches a check without a server that never answers, so that the card keeps showing progress.
#[tokio::test]
async fn a_merge_check_without_a_server_fails_for_its_pull_request() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, _rx) = test_actor(sink.clone());
    let page = TaskKey {
        repository: "acme/core".to_owned(),
        number: 142,
    };
    let (_, mut commands) = mpsc::unbounded_channel();
    let check = AppCommand::CheckMerge {
        task: page.clone(),
        pull_number: 188,
        head: None,
        request: 7,
    };
    actor.handle_command(check, &mut commands).await;
    let events = sink.snapshot();
    assert!(
        events.iter().any(|event| matches!(event,
            BackendEvent::MergeCheckFailed { task, pull_number: 188, error, origin: MergeOrigin::Operator(7) }
                if *task == page && error.contains("server is not running")
        )),
        "{events:?}"
    );
}

/// Catches a page without a Refresh button of its own that the refresh in the toolbar doesn't read
/// again, or a history that it reads without the filter that the member applied last.
#[tokio::test]
async fn refresh_all_reads_the_open_settings_page_again() {
    use crate::commands::ConfigSection;
    let history = ConfigSection::History {
        project: Some("core".into()),
        kind: None,
        identifier: Some("implement".into()),
    };
    let apply_filter = AppCommand::LoadConfigurationRevisions {
        project: Some("core".into()),
        kind: Some("loop".into()),
        identifier: Some("review".into()),
        before: None,
    };
    for (section, then, pages) in [
        (
            ConfigSection::Configuration,
            None,
            &["/api/configuration/plugins"][..],
        ),
        (
            ConfigSection::Tokens,
            None,
            &["/api/tokens", "/api/operations"],
        ),
        (
            ConfigSection::Members,
            None,
            &["/api/members", "/api/github", "/api/views/configuration"],
        ),
        (
            history,
            Some(apply_filter),
            &["/api/configuration/revisions?project=core&kind=loop&identifier=review"],
        ),
    ] {
        let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &json!({}))).await;
        let (mut actor, mut internal) = test_actor(Arc::new(RecordingSink::new()));
        let mut commands = mpsc::unbounded_channel().1;
        actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
        let enter = AppCommand::EnterConfigSection {
            section: section.clone(),
        };
        for command in [Some(enter), then].into_iter().flatten() {
            actor.handle_command(command, &mut commands).await;
            finish_reads(&mut actor, &mut internal).await;
        }
        requests.lock().unwrap().clear();

        actor
            .handle_command(AppCommand::RefreshAll, &mut commands)
            .await;
        finish_reads(&mut actor, &mut internal).await;

        let requests = requests.lock().unwrap();
        let targets: Vec<_> = requests.iter().map(|r| r.target.as_str()).collect();
        for page in pages {
            let read = targets.iter().any(|target| target.starts_with(page));
            assert!(read, "{section:?}: {targets:?}");
        }
    }
}
