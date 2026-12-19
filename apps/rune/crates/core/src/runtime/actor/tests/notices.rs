use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use crate::api::types::ChangeTarget;
use serde_json::json;
use std::time::Duration;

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

async fn finish_reads(actor: &mut RuntimeActor, rx: &mut mpsc::UnboundedReceiver<InternalEvent>) {
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    while actor.refreshes.in_flight_count() > 0 {
        let event = rx.recv().await.expect("read completion");
        actor.handle_internal(event, &mut cmd_rx).await;
    }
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

    let wake = actor
        .next_refresh_deadline()
        .expect("wake even without another notice");
    sink.hidden.store(false, Ordering::Relaxed);
    tokio::time::sleep_until(wake).await;
    actor.flush_due_refreshes();
    finish_reads(&mut actor, &mut rx).await;
    let mut resumed = targets().split_off(hidden.len());
    resumed.sort();
    assert_eq!(resumed, ["/api/conversations", "/api/views/desk"]);
    assert!(actor.next_refresh_deadline().is_none());
}
