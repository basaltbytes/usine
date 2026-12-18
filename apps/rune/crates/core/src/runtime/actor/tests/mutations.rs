use serde_json::json;

use super::*;
use crate::api::client::mock_http::{MockResponse, spawn_mock_http};
use crate::api::types::CreateIssuePayload;

fn mutation_context(url: &str, sink: Arc<RecordingSink>) -> FetchCtx {
    FetchCtx {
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
async fn creating_an_issue_refreshes_the_project_board_and_overview() {
    let (url, _) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("POST", "/api/projects/main/issues") => MockResponse::json(
            200,
            &json!({"repository":"acme/web","number":42,"url":"https://github.com/acme/web/issues/42"}),
        ),
        ("GET", "/api/views/projects/main/board") => MockResponse::json(
            200,
            &json!({"id":"main","repository":"acme/web","status":"active","board":{"lanes":[]}}),
        ),
        ("GET", "/api/views/overview") => MockResponse::json(200, &json!({"_tag":"Ready","webPages":"essential"})),
        _ => MockResponse::json(404, &json!({})),
    }).await;
    let sink = Arc::new(RecordingSink::new());
    mutation_context(&url, sink.clone())
        .execute_mutation(create_issue(), ActiveView::default())
        .await;

    let events = sink.snapshot();
    assert!(events.iter().any(|event| matches!(event,
        BackendEvent::IssueCreated { project, result: Ok(issue) }
            if project == "main" && issue.number == 42
    )));
    assert!(events.iter().any(|event| matches!(event,
        BackendEvent::ProjectLoaded(board) if board.id.as_deref() == Some("main")
    )));
    assert!(
        events
            .iter()
            .any(|event| matches!(event, BackendEvent::OverviewLoaded(_)))
    );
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
    mutation_context(&url, sink.clone())
        .execute_mutation(create_issue(), ActiveView::default())
        .await;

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
