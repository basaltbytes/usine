use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use crate::api::types::ChangeTarget;
use crate::commands::{MergeOrigin, ReadError};
use serde_json::json;
use std::time::Duration;
use tokio::time::Instant;

fn notice(kinds: &[&str]) -> ChangeNotice {
    ChangeNotice {
        revision: 1,
        reset: false,
        changes: kinds
            .iter()
            .map(|kind| ChangeTarget {
                kind: (*kind).into(),
                id: String::new(),
                repository: None,
            })
            .collect(),
    }
}

/// Reads the preference from a file of its own, because the actors of these tests share a folder.
fn set_menu_bar(actor: &mut RuntimeActor, menu_bar: bool) {
    let tmp = tempfile::TempDir::new().expect("temp dir");
    let file = tmp.path().join("config.json");
    std::fs::write(&file, json!({ "menu_bar": menu_bar }).to_string()).expect("write config");
    actor.config = ConfigFile::open(file);
}

/// Catches a menu with old running runs, and a hidden app that reads the desk for no icon.
#[tokio::test(start_paused = true)]
async fn hidden_window_reads_the_desk_every_ten_seconds_only_for_the_menu_bar_icon() {
    for (menu_bar, expected) in [(true, 2), (false, 0)] {
        let sink = Arc::new(RecordingSink::new());
        let (mut actor, mut rx) = test_actor(sink.clone());
        set_menu_bar(&mut actor, menu_bar);
        let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &json!({}))).await;
        actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
        sink.hidden.store(true, Ordering::Relaxed);

        let first = Instant::now();
        let mut reads = Vec::new();
        while first.elapsed() <= Duration::from_secs(10) {
            actor.handle_change_notice(notice(&["activity"]));
            actor.flush_due_refreshes();
            finish_reads(&mut actor, &mut rx).await;
            let count = requests.lock().expect("requests").len();
            if count > reads.len() {
                reads.push(first.elapsed().as_secs());
            }
            tokio::time::advance(Duration::from_millis(250)).await;
        }
        assert_eq!(reads.len(), expected, "{menu_bar}: {reads:?}");
        assert!(reads.is_empty() || reads == [0, 10], "{reads:?}");
        let requests = requests.lock().expect("requests");
        assert!(requests.iter().all(|r| r.target == "/api/views/desk"));
    }
}

#[tokio::test(start_paused = true)]
async fn live_followup_pending_before_hide_waits_for_a_visibility_check() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    set_menu_bar(&mut actor, false);
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &json!({}))).await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));

    actor.handle_change_notice(notice(&["activity"]));
    tokio::time::advance(Duration::from_millis(250)).await;
    actor.handle_change_notice(notice(&["activity"]));
    sink.hidden.store(true, Ordering::Relaxed);
    finish_reads(&mut actor, &mut rx).await;
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    assert_eq!(requests.lock().expect("requests").len(), 1);
    let wake = actor.next_refresh_deadline().expect("pending desk");
    assert_eq!(wake, Instant::now() + Duration::from_millis(250));

    sink.hidden.store(false, Ordering::Relaxed);
    tokio::time::sleep_until(wake).await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    assert_eq!(requests.lock().expect("requests").len(), 2);
    assert!(actor.next_refresh_deadline().is_none());
}

#[tokio::test(start_paused = true)]
async fn hidden_non_badge_notices_sleep_past_an_expired_batch_deadline() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    set_menu_bar(&mut actor, false);
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &json!({}))).await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    actor.handle_change_notice(notice(&["attention"]));
    finish_reads(&mut actor, &mut rx).await;
    sink.hidden.store(true, Ordering::Relaxed);
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.active_view.run_statistics_active = true;
    actor.handle_change_notice(notice(&["activity"]));
    for _ in 0..2 {
        let wake = actor.next_refresh_deadline().expect("held desk");
        assert_eq!(wake, Instant::now() + Duration::from_millis(250));
        tokio::time::sleep_until(wake).await;
        actor.flush_due_refreshes();
    }
    assert_eq!(requests.lock().expect("requests").len(), 1);
    actor.active_view.enter_project("alpha".into(), false);
    actor.refresh_all_active();
    finish_reads(&mut actor, &mut rx).await;
    assert!(actor.next_refresh_deadline().is_none());
    sink.hidden.store(false, Ordering::Relaxed);
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    assert_eq!(
        requests
            .lock()
            .expect("requests")
            .iter()
            .filter(|r| r.target == "/api/views/desk")
            .count(),
        1
    );
    assert!(actor.next_refresh_deadline().is_none());
}

#[tokio::test(start_paused = true)]
async fn hidden_window_keeps_badges_live_and_replays_each_other_read_once() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    set_menu_bar(&mut actor, false);
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &json!({}))).await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    sink.hidden.store(true, Ordering::Relaxed);

    for _ in 0..10 {
        actor.handle_change_notice(notice(&["attention", "activity", "conversation"]));
        tokio::time::advance(Duration::from_millis(250)).await;
        actor.flush_due_refreshes();
        finish_reads(&mut actor, &mut rx).await;
    }
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    let targets = || {
        requests
            .lock()
            .expect("requests")
            .iter()
            .map(|r| r.target.clone())
            .collect::<Vec<_>>()
    };
    let hidden = targets();
    assert!(hidden.contains(&"/api/views/attention".to_owned()));
    assert!(hidden.contains(&"/api/conversations/unread".to_owned()));
    assert!(hidden.iter().all(|target| matches!(
        target.as_str(),
        "/api/views/attention" | "/api/conversations/unread"
    )));

    actor.handle_change_notice(notice(&["activity"]));
    tokio::time::advance(Duration::from_millis(100)).await;
    actor.handle_change_notice(notice(&["activity"]));
    let wake = actor
        .next_refresh_deadline()
        .expect("wake even without another notice");
    sink.hidden.store(false, Ordering::Relaxed);
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    tokio::time::sleep_until(wake).await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    let mut resumed = targets().split_off(hidden.len());
    resumed.sort();
    assert_eq!(resumed, ["/api/conversations", "/api/views/desk"]);
    assert!(actor.next_refresh_deadline().is_none());

    sink.hidden.store(true, Ordering::Relaxed);
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.handle_change_notice(notice(&["conversation"]));
    finish_reads(&mut actor, &mut rx).await;
    sink.hidden.store(false, Ordering::Relaxed);
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    actor
        .handle_command(AppCommand::RefreshConversations, &mut cmd_rx)
        .await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    assert_eq!(
        targets()
            .iter()
            .filter(|target| *target == "/api/conversations")
            .count(),
        2
    );
}

#[tokio::test(start_paused = true)]
async fn overview_reset_reads_attention_separately_only_while_hidden() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &json!({}))).await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    actor.active_view.enter_overview();
    let reset = || ChangeNotice {
        reset: true,
        ..notice(&[])
    };
    let reads = |path: &str| {
        requests
            .lock()
            .expect("requests")
            .iter()
            .filter(|r| r.target == path)
            .count()
    };

    sink.hidden.store(true, Ordering::Relaxed);
    actor.handle_change_notice(reset());
    finish_reads(&mut actor, &mut rx).await;
    assert_eq!(reads("/api/views/attention"), 1);
    assert_eq!(reads("/api/views/overview"), 0);

    sink.hidden.store(false, Ordering::Relaxed);
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    assert_eq!(reads("/api/views/overview"), 1);
    assert_eq!(reads("/api/views/attention"), 1);

    tokio::time::advance(Duration::from_secs(1)).await;
    actor.handle_change_notice(reset());
    finish_reads(&mut actor, &mut rx).await;
    assert_eq!(reads("/api/views/overview"), 2);
    assert_eq!(reads("/api/views/attention"), 1);
}

#[tokio::test(start_paused = true)]
async fn navigating_during_a_notice_batch_drops_only_the_previous_runs_reads() {
    let (mut actor, mut rx) = test_actor(Arc::new(RecordingSink::new()));
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &json!({}))).await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    actor.active_view.run_id = Some("old".into());
    actor.handle_change_notice(notice(&["activity"]));
    actor.handle_change_notice(notice(&["run", "attention"]));
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    actor
        .handle_command(
            AppCommand::OpenRun {
                after: None,
                run_id: "new".into(),
            },
            &mut cmd_rx,
        )
        .await;
    tokio::time::advance(Duration::from_millis(250)).await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;

    let requests = requests.lock().expect("requests");
    let mut targets: Vec<_> = requests.iter().map(|r| r.target.as_str()).collect();
    targets.sort();
    assert_eq!(
        targets,
        [
            "/api/runs/new/github-changes",
            "/api/views/attention",
            "/api/views/desk",
            "/api/views/runs/new",
        ]
    );
}

#[tokio::test(start_paused = true)]
async fn project_notices_reload_both_unfolded_lanes_and_item_notices_skip_them() {
    let (mut actor, mut rx) = test_actor(Arc::new(RecordingSink::new()));
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &json!({}))).await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    actor.active_view.enter_project("alpha".into(), false);
    for lane in ["review", "closed"] {
        actor
            .active_view
            .unfolded_lanes
            .insert(("alpha".into(), lane.into()));
    }
    actor.handle_change_notice(notice(&["item"]));
    finish_reads(&mut actor, &mut rx).await;
    assert!(requests.lock().expect("requests").is_empty());

    actor.handle_change_notice(notice(&["project"]));
    finish_reads(&mut actor, &mut rx).await;
    let mut lanes: Vec<_> = requests
        .lock()
        .expect("requests")
        .iter()
        .filter(|r| r.target.contains("/lanes/"))
        .map(|r| r.target.clone())
        .collect();
    lanes.sort();
    assert_eq!(
        lanes,
        [
            "/api/projects/alpha/lanes/closed/items?offset=0",
            "/api/projects/alpha/lanes/review/items?offset=0",
        ]
    );
}

#[tokio::test(start_paused = true)]
async fn closing_details_or_leaving_overview_stops_run_statistics() {
    use crate::api::types::StatisticsWindow;

    let (mut actor, mut rx) = test_actor(Arc::new(RecordingSink::new()));
    let (url, requests) = spawn_mock_http(|_| MockResponse::json(200, &json!({}))).await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    for close in [true, false] {
        actor
            .handle_command(
                AppCommand::LoadRunStatistics {
                    window: StatisticsWindow::Days7,
                },
                &mut cmd_rx,
            )
            .await;
        finish_reads(&mut actor, &mut rx).await;
        let before = requests.lock().expect("requests").len();
        actor.handle_change_notice(notice(&["run"]));
        if close {
            actor
                .handle_command(AppCommand::CloseRunStatistics, &mut cmd_rx)
                .await;
        } else {
            actor.active_view.enter_project("alpha".into(), false);
            actor.active_view.enter_overview();
        }
        tokio::time::advance(Duration::from_secs(11)).await;
        actor.flush_due_refreshes();
        actor.handle_change_notice(notice(&["run"]));
        finish_reads(&mut actor, &mut rx).await;
        assert_eq!(requests.lock().expect("requests").len(), before);
    }
}

fn item(number: u64, kind: &str, state: &str) -> serde_json::Value {
    json!({
        "itemKey": format!("acme/core#{number}"), "number": number,
        "repository": "acme/core", "kind": kind, "state": state,
        "title": "Task", "url": "https://github.com/acme/core"
    })
}

pub(super) fn task_with_pull(head: &str, state: &str) -> serde_json::Value {
    let mut pull = item(188, "pr", state);
    pull["pullRequest"] = json!({"base": "main", "head": head});
    json!({
        "repository": "acme/core", "number": 142, "title": "Task",
        "current": "acme/core#188", "lane": {"id":"review", "name":"Review"},
        "items": [item(142, "issue", "issue-open"), pull]
    })
}

#[tokio::test(start_paused = true)]
async fn late_pull_response_cannot_redirect_item_notices_to_the_previous_task() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    let (url, requests) = spawn_mock_http(|request| match request.target.as_str() {
        "/api/views/tasks/acme/core/188" => {
            MockResponse::json(200, &task_with_pull("first", "pr-open"))
        }
        "/api/views/tasks/acme/core/150" => MockResponse::json(
            200,
            &json!({
                "repository": "acme/core", "number": 150, "title": "New task",
                "current": "acme/core#150", "lane": {"id":"ready", "name":"Ready"}
            }),
        ),
        "/api/projects/acme/core/items/150" => {
            MockResponse::json(200, &item(150, "issue", "issue-open"))
        }
        _ => MockResponse::json(404, &json!({})),
    })
    .await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    for number in [188, 150] {
        actor
            .handle_command(
                AppCommand::OpenTask {
                    validator: None,
                    repository: "acme/core".into(),
                    number,
                },
                &mut cmd_rx,
            )
            .await;
    }
    finish_reads(&mut actor, &mut rx).await;
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.handle_change_notice(notice(&["item"]));
    finish_reads(&mut actor, &mut rx).await;

    let mut loaded: Vec<_> = sink
        .snapshot()
        .into_iter()
        .filter_map(|event| match event {
            BackendEvent::TaskLoaded { task, .. } => Some(task.number),
            _ => None,
        })
        .collect();
    loaded.sort();
    // The pull request 188 belongs to the task 142.
    assert_eq!(loaded, [142, 150, 150]);
    let requests = requests.lock().expect("requests");
    let mut targets: Vec<_> = requests.iter().map(|r| r.target.as_str()).collect();
    targets.sort();
    assert_eq!(
        targets,
        [
            "/api/projects/acme/core/items/150",
            "/api/projects/acme/core/items/150",
            "/api/views/tasks/acme/core/150",
            "/api/views/tasks/acme/core/150",
            "/api/views/tasks/acme/core/188",
        ]
    );
}

#[tokio::test(start_paused = true)]
async fn navigating_to_another_task_discards_deferred_pull_reads_and_checks() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    let (url, requests) = spawn_mock_http(|request| match request.target.as_str() {
        "/api/views/tasks/acme/core/142" => {
            MockResponse::json(200, &task_with_pull("first", "pr-open"))
        }
        _ => MockResponse::json(404, &json!({"code": "usine.item_not_found"})),
    })
    .await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    actor.active_view.enter_task(TaskKey {
        repository: "acme/core".into(),
        number: 142,
    });
    actor.handle_change_notice(notice(&["item"]));
    sink.hidden.store(true, Ordering::Relaxed);
    finish_reads(&mut actor, &mut rx).await;
    assert!(actor.next_refresh_deadline().is_some());

    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    actor
        .handle_command(
            AppCommand::OpenTask {
                validator: None,
                repository: "acme/core".into(),
                number: 143,
            },
            &mut cmd_rx,
        )
        .await;
    sink.hidden.store(false, Ordering::Relaxed);
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    let requests = requests.lock().expect("requests");
    assert_eq!(
        requests
            .iter()
            .map(|r| r.target.as_str())
            .collect::<Vec<_>>(),
        [
            "/api/views/tasks/acme/core/142",
            "/api/views/tasks/acme/core/143"
        ]
    );
    assert!(actor.next_refresh_deadline().is_none());
}

#[tokio::test(start_paused = true)]
async fn successful_write_refreshes_the_task_inside_its_live_interval_and_consumes_held_notices() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    let (url, requests) = spawn_mock_http(|request| match request.target.as_str() {
        "/api/attention/dismiss" => MockResponse::json(200, &json!({"ok":true})),
        "/api/views/tasks/acme/core/142" => {
            MockResponse::json(200, &task_with_pull("first", "pr-open"))
        }
        _ => MockResponse::json(200, &json!({})),
    })
    .await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    actor.active_view.enter_task(TaskKey {
        repository: "acme/core".into(),
        number: 142,
    });
    let started = Instant::now();
    actor.handle_change_notice(notice(&["item"]));
    finish_reads(&mut actor, &mut rx).await;
    sink.hidden.store(true, Ordering::Relaxed);
    actor.handle_change_notice(notice(&["item", "activity"]));
    actor.dispatch_mutation(AppCommand::DismissNeed {
        id: "n".into(),
        revision: "v".into(),
    });
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    let event = wait_with_held_clock(rx.recv())
        .await
        .expect("write completed")
        .expect("post-write refresh");
    actor.handle_internal(event, &mut cmd_rx).await;
    finish_reads(&mut actor, &mut rx).await;
    assert!(started.elapsed() < Duration::from_secs(1));
    let task_reads = || {
        requests
            .lock()
            .expect("requests")
            .iter()
            .filter(|r| r.target == "/api/views/tasks/acme/core/142")
            .count()
    };
    assert_eq!(task_reads(), 2);

    sink.hidden.store(false, Ordering::Relaxed);
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    assert_eq!(task_reads(), 2);
    assert!(actor.next_refresh_deadline().is_none());
}

/// Catches an operator's check whose error only reaches the toast, so the page keeps the answer of
/// the earlier check, one that reports its error twice, and an answer to an automatic check that
/// passes for the operator's.
#[tokio::test(start_paused = true)]
async fn operator_check_joining_a_queued_automatic_check_reports_its_error_once() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    let (url, requests) = spawn_mock_http(|request| match request.target.as_str() {
        "/api/projects/acme/core/pulls/188/merge?head=first" => {
            MockResponse::json(200, &json!({"pullRequest": 188, "head": "first"}))
        }
        "/api/projects/acme/core/pulls/188/merge?head=second" => {
            MockResponse::json(500, &json!({"message": "Merge check unavailable"}))
        }
        _ => MockResponse::json(200, &json!({})),
    })
    .await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    let key = TaskKey {
        repository: "acme/core".into(),
        number: 142,
    };
    actor.active_view.enter_task(key.clone());
    for head in ["first", "second"] {
        let task = serde_json::from_value(task_with_pull(head, "pr-open")).expect("task");
        let read = actor.refreshes.task_order.start();
        actor.on_task_fetched(
            key.clone(),
            read,
            Ok(crate::runtime::fetch::TaskRead::Modified(Box::new(
                crate::api::client::Tagged {
                    value: task,
                    etag: None,
                },
            ))),
            RefreshSource::Live,
        );
    }
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    actor
        .handle_command(
            AppCommand::CheckMerge {
                task: key.clone(),
                pull_number: 188,
                head: Some("second".into()),
                request: 7,
            },
            &mut cmd_rx,
        )
        .await;
    finish_reads(&mut actor, &mut rx).await;

    let requests = requests.lock().expect("requests");
    let checks: Vec<_> = requests
        .iter()
        .filter(|r| r.target.contains("/merge?"))
        .map(|r| r.target.as_str())
        .collect();
    assert_eq!(
        checks,
        [
            "/api/projects/acme/core/pulls/188/merge?head=first",
            "/api/projects/acme/core/pulls/188/merge?head=second",
        ]
    );
    let events = sink.snapshot();
    let answers: Vec<_> = events
        .iter()
        .filter(|event| {
            matches!(
                event,
                BackendEvent::MergeCheckLoaded { .. } | BackendEvent::MergeCheckFailed { .. }
            )
        })
        .collect();
    assert!(
        matches!(answers.as_slice(), [
            BackendEvent::MergeCheckLoaded { pull_number: 188, origin: MergeOrigin::Automatic, .. },
            BackendEvent::MergeCheckFailed { task, pull_number: 188, error, origin: MergeOrigin::Operator(7) },
        ] if *task == key && error.contains("Merge check unavailable")),
        "{answers:?}"
    );
    let actions: Vec<_> = events
        .into_iter()
        .filter_map(|event| match event {
            BackendEvent::ActionFinished { label, error } => Some((label, error)),
            _ => None,
        })
        .collect();
    assert!(
        matches!(actions.as_slice(), [(label, Some(error))] if label == "Check merge" && error.contains("Merge check unavailable"))
    );
}

/// Catches a check that fails on opening the task and never reaches the page, which then waits for
/// its answer forever.
#[tokio::test(start_paused = true)]
async fn a_failed_automatic_check_reaches_the_task_page() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    let (url, _) = spawn_mock_http(|request| match request.target.as_str() {
        "/api/views/tasks/acme/core/142" => {
            MockResponse::json(200, &task_with_pull("first", "pr-open"))
        }
        target if target.contains("/merge?") => {
            MockResponse::json(500, &json!({"message": "Merge check unavailable"}))
        }
        _ => MockResponse::json(200, &json!({})),
    })
    .await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    let open = AppCommand::OpenTask {
        validator: None,
        repository: "acme/core".into(),
        number: 142,
    };
    actor.handle_command(open, &mut cmd_rx).await;
    finish_reads(&mut actor, &mut rx).await;

    let events = sink.snapshot();
    let failed = events.iter().filter(|event| {
        matches!(event, BackendEvent::MergeCheckFailed { task, pull_number: 188, error, origin: MergeOrigin::Automatic }
            if task.number == 142 && error.contains("Merge check unavailable"))
    });
    assert_eq!(failed.count(), 1);
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, BackendEvent::ActionFinished { .. }))
    );
}

#[tokio::test(start_paused = true)]
async fn task_notices_only_recheck_changed_open_pulls_and_manual_checks_skip_the_interval() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    let revision = Arc::new(Mutex::new(("first", "pr-open")));
    let response = revision.clone();
    let (url, requests) = spawn_mock_http(move |request| {
        let (head, state) = *response.lock().expect("pull revision");
        let value = match request.target.as_str() {
            "/api/views/tasks/acme/core/188" | "/api/views/tasks/acme/core/142" => {
                task_with_pull(head, state)
            }
            "/api/projects/acme/core/items/142" => item(142, "issue", "issue-open"),
            "/api/projects/acme/core/items/188" => item(188, "pr", state),
            _ => json!({"pullRequest": 188, "head": head}),
        };
        MockResponse::json(200, &value)
    })
    .await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    actor
        .handle_command(
            AppCommand::OpenTask {
                validator: None,
                repository: "acme/core".into(),
                number: 188,
            },
            &mut cmd_rx,
        )
        .await;
    finish_reads(&mut actor, &mut rx).await;
    let initial = sink.snapshot();
    assert!(
        matches!(initial.first(), Some(BackendEvent::TaskLoaded {key, task, ..}) if key.number == 188 && task.number == 142)
    );
    assert!(initial.iter().any(|e| matches!(e, BackendEvent::TaskItemLoaded {key, item} if key.number == 188 && item.number == 142)));
    assert!(initial.iter().any(|e| matches!(e, BackendEvent::TaskPrItemLoaded {key, item, ..} if key.number == 188 && item.number == 188)));
    let checks = || {
        requests
            .lock()
            .expect("requests")
            .iter()
            .filter(|r| r.target.contains("/merge?"))
            .map(|r| r.target.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        checks(),
        ["/api/projects/acme/core/pulls/188/merge?head=first"]
    );

    for (head, state, expected) in [
        ("first", "pr-open", 1),
        ("first", "pr-open", 1),
        ("second", "pr-open", 2),
        ("second", "pr-closed", 2),
        ("second", "pr-open", 3),
    ] {
        *revision.lock().expect("pull revision") = (head, state);
        tokio::time::advance(Duration::from_secs(1)).await;
        actor.handle_change_notice(notice(&["item"]));
        finish_reads(&mut actor, &mut rx).await;
        assert_eq!(checks().len(), expected);
    }
    // The page of the pull request keeps its number.
    let reads = |number: u64| {
        let target = format!("/api/views/tasks/acme/core/{number}");
        let requests = requests.lock().expect("requests");
        requests.iter().filter(|r| r.target == target).count()
    };
    assert_eq!((reads(188), reads(142)), (6, 0));
    assert!(
        !sink
            .snapshot()
            .iter()
            .any(|event| matches!(event, BackendEvent::ActionFinished { .. }))
    );
    for (request, head) in [(1, "second"), (2, "third"), (3, "latest")] {
        actor
            .handle_command(
                AppCommand::CheckMerge {
                    task: TaskKey {
                        repository: "acme/core".into(),
                        number: 188,
                    },
                    pull_number: 188,
                    head: Some(head.into()),
                    request,
                },
                &mut cmd_rx,
            )
            .await;
    }
    finish_reads(&mut actor, &mut rx).await;
    let checks = checks();
    assert_eq!(checks.len(), 5);
    assert!(
        checks[1..4]
            .iter()
            .all(|target| target.ends_with("?head=second"))
    );
    assert!(checks[4].ends_with("?head=latest"));
    let events = sink.snapshot();
    assert!(events.iter().any(|event| matches!(event, BackendEvent::ActionFinished { label, error: None } if label == "Check merge")));
    // The last check answers the latest request of those that waited.
    let answered: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            BackendEvent::MergeCheckLoaded {
                task,
                pull_number: 188,
                origin: MergeOrigin::Operator(request),
                ..
            } if task.number == 188 => Some(*request),
            _ => None,
        })
        .collect();
    assert_eq!(answered, [1, 3]);
}

/// Catches an operator's check that waits behind an automatic one and never ends for the page, after
/// its pull request closed.
#[tokio::test(start_paused = true)]
async fn an_operator_check_that_waits_while_its_pull_closes_ends_without_an_answer() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    let (url, _) = spawn_mock_http(|_| {
        MockResponse::json(500, &json!({"message": "Merge check unavailable"}))
    })
    .await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    let key = TaskKey {
        repository: "acme/core".into(),
        number: 142,
    };
    actor.active_view.enter_task(key.clone());
    let show = |actor: &mut RuntimeActor, state: &str| {
        let value = serde_json::from_value(task_with_pull("first", state)).expect("task");
        let read = actor.refreshes.task_order.start();
        let body = crate::api::client::Tagged { value, etag: None };
        let task = crate::runtime::fetch::TaskRead::Modified(Box::new(body));
        actor.on_task_fetched(key.clone(), read, Ok(task), RefreshSource::Live);
    };
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    let check = |request| AppCommand::CheckMerge {
        task: key.clone(),
        pull_number: 188,
        head: Some("first".into()),
        request,
    };
    let ended = || -> Vec<_> {
        let events = sink.snapshot().into_iter();
        let ended = events.filter_map(|event| match event {
            BackendEvent::MergeCheckDropped {
                task,
                pull_number: 188,
                request,
            } if task == key => Some(("dropped", request)),
            BackendEvent::MergeCheckFailed {
                origin: MergeOrigin::Operator(request),
                ..
            } => Some(("failed", request)),
            _ => None,
        });
        ended.collect()
    };

    show(&mut actor, "pr-open");
    actor.handle_command(check(1), &mut cmd_rx).await;
    show(&mut actor, "pr-closed");
    finish_reads(&mut actor, &mut rx).await;
    assert_eq!(ended(), [("dropped", 1)]);

    show(&mut actor, "pr-open");
    actor.handle_command(check(2), &mut cmd_rx).await;
    finish_reads(&mut actor, &mut rx).await;
    assert_eq!(ended(), [("dropped", 1), ("failed", 2)]);
}

#[tokio::test(start_paused = true)]
async fn failed_task_reports_the_requested_key_and_skips_secondary_reads() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
    let (url, requests) =
        spawn_mock_http(|_| MockResponse::json(500, &json!({"message":"Read failed"}))).await;
    actor.client = Some(Arc::new(UsineClient::new(&url, "token").expect("client")));
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    actor
        .handle_command(
            AppCommand::OpenTask {
                validator: None,
                repository: "acme/core".into(),
                number: 142,
            },
            &mut cmd_rx,
        )
        .await;
    finish_reads(&mut actor, &mut rx).await;
    assert!(
        matches!(sink.snapshot().as_slice(), [BackendEvent::TaskLoadFailed {key, error: ReadError::Failed(error)}]
            if key.number == 142 && error.contains("Read failed"))
    );
    assert_eq!(requests.lock().expect("requests").len(), 1);
}
