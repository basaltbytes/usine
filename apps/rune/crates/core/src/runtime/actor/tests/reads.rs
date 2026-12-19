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
                _ => MockResponse::json(200, &json!({"id":"core","repository":"acme/core","status":"active","board":{"lanes":[]}})),
            }
        }).await;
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
                        Some(event) = internal.recv() => { actor.handle_internal(event, &mut commands).await; }
                        Some(event) = events.recv() => if matches!(event, BackendEvent::ProjectLoaded(_) | BackendEvent::ProjectFullLoaded(_) | BackendEvent::ProjectLoadFailed { .. }) { break event; }
                    }
                }
            }).await.expect("project response");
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
