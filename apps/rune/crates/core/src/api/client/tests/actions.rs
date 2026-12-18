use super::*;
use crate::api::types::{CreateIssuePayload, InterventionTarget};
use crate::commands::InterveneKind;

#[tokio::test]
async fn create_issue_posts_the_full_draft_and_omits_an_unselected_lane() {
    let (url, calls) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("POST", "/api/projects/main/issues") => MockResponse::json(
            200,
            &json!({"repository":"acme/web","number":42,"url":"https://github.com/acme/web/issues/42"}),
        ),
        _ => MockResponse::json(404, &json!({})),
    }).await;
    let client = UsineClient::new(&url, "token").expect("client");
    let mut draft = CreateIssuePayload {
        repository: "acme/web".into(),
        title: "Keyboard focus".into(),
        body: "Tab\nShift+Tab".into(),
        to_lane: None,
    };
    let issue = client.create_issue("main", &draft).await.expect("create");
    assert_eq!(issue.number, 42);
    assert_eq!(issue.url, "https://github.com/acme/web/issues/42");
    draft.to_lane = Some("backlog".into());
    client
        .create_issue("main", &draft)
        .await
        .expect("create in lane");
    let calls = calls.lock().expect("calls");
    let mut expected =
        json!({"repository":"acme/web","title":"Keyboard focus","body":"Tab\nShift+Tab"});
    assert_eq!(
        serde_json::from_str::<Value>(&calls[0].body).unwrap(),
        expected
    );
    expected["toLane"] = json!("backlog");
    assert_eq!(
        serde_json::from_str::<Value>(&calls[1].body).unwrap(),
        expected
    );
}

#[tokio::test]
async fn return_answer_intervenes_in_the_waiting_child_session() {
    let (url, calls) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("POST", "/api/runs/r1/intervene") => MockResponse::json(200, &json!({"ok":true})),
        _ => MockResponse::json(404, &json!({})),
    })
    .await;
    let client = UsineClient::new(&url, "token").expect("client");
    client
        .intervene(
            "r1",
            "a1",
            Some(InterventionTarget::Child {
                session_id: "s1".into(),
            }),
            &InterveneKind::ReturnAnswer,
        )
        .await
        .expect("return answer");
    let calls = calls.lock().expect("calls");
    assert_eq!(
        serde_json::from_str::<Value>(&calls[0].body).unwrap(),
        json!({
            "attemptId":"a1","target":{"_tag":"Child","sessionId":"s1"},"action":{"_tag":"ReturnAnswer"}
        })
    );
}

#[tokio::test]
async fn check_upgrade_requests_fresh_registry_status_without_a_payload() {
    let (url, _) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("POST", "/api/upgrade/check") if req.body.is_empty() => MockResponse::json(
            200, &json!({"running":"1.0","available":"1.1","channel":"latest","mode":"manual","supported":true,"phase":"idle"})
        ),
        _ => MockResponse::json(404, &json!({})),
    }).await;
    let client = UsineClient::new(&url, "token").expect("client");
    let status = client.check_upgrade().await.expect("check");
    assert_eq!(status.available.as_deref(), Some("1.1"));
}
