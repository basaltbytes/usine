use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use crate::api::types::ChangeTarget;
use crate::commands::ReadError;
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

#[tokio::test(start_paused = true)]
async fn live_followup_pending_before_hide_waits_for_a_visibility_check() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut rx) = test_actor(sink.clone());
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

fn task_with_pull(head: &str, state: &str) -> serde_json::Value {
    let mut pull = item(188, "pr", state);
    pull["pullRequest"] = json!({"base": "main", "head": head});
    json!({
        "repository": "acme/core", "number": 142, "title": "Task",
        "current": "acme/core#188", "lane": {"id":"review", "name":"Review"},
        "items": [item(142, "issue", "issue-open"), pull]
    })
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
    let event = tokio::time::timeout(Duration::from_secs(5), rx.recv())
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
    assert!(initial.iter().any(|e| matches!(e, BackendEvent::TaskItemLoaded {key, item} if key.number == 142 && item.number == 142)));
    assert!(initial.iter().any(|e| matches!(e, BackendEvent::TaskPrItemLoaded {key, item, ..} if key.number == 142 && item.number == 188)));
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
    assert_eq!(
        requests
            .lock()
            .expect("requests")
            .iter()
            .filter(|r| r.target == "/api/views/tasks/acme/core/142")
            .count(),
        5
    );
    for head in ["second", "third", "latest"] {
        actor
            .handle_command(
                AppCommand::CheckMerge {
                    repository: "acme/core".into(),
                    pull_number: 188,
                    head: Some(head.into()),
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
    assert!(sink.snapshot().iter().any(|event| matches!(event, BackendEvent::ActionFinished { label, error: None } if label == "Check merge")));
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
