use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use serde_json::json;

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

#[tokio::test]
async fn earlier_transcript_requests_report_failure_before_the_server_is_ready() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, _) = test_actor(sink.clone());
    let mut commands = mpsc::unbounded_channel().1;
    let request = |before| AppCommand::LoadEarlierTranscript {
        run_id: "run".into(),
        attempt_id: "attempt".into(),
        before,
    };

    actor.handle_command(request(201), &mut commands).await;
    actor.handle_boot_interrupt(Some(request(161))).await;

    for cursor in [201, 161] {
        assert!(sink.snapshot().iter().any(|event| matches!(
            event,
            BackendEvent::EarlierTranscriptFailed { run_id, attempt_id, before, .. }
                if run_id == "run" && attempt_id == "attempt" && *before == cursor
        )));
    }
}
