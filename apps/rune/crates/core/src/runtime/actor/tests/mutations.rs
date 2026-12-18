use serde_json::json;

use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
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
