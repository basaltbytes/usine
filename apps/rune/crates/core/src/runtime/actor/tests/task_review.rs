use super::mutations::mutation_context;
use super::reads::notice;
use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use serde_json::json;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

#[tokio::test(start_paused = true)]
async fn task_review_notices_find_a_new_thread_then_refresh_only_that_thread_on_files() {
    use crate::api::types::ConversationAnchorPayload;

    let first = AtomicBool::new(true);
    let (url, _) = spawn_mock_http(move |request| {
        let entry = json!({
            "conversation":{"id":"review","title":"Review","scope":{"_tag":"Project","project":"core"},
                "createdBy":"a","createdAt":"2026-01-01T00:00:00Z"},
            "lastActivity":"2026-01-01T00:00:00Z","lastMessage":1,"preview":"","archived":false
        });
        match request.target.as_str() {
            path if path.starts_with("/api/conversations?anchor=") => {
                let conversations = if first.swap(false,Ordering::SeqCst) { vec![] } else { vec![entry] };
                MockResponse::json(200, &json!({"conversations":conversations}))
            },
            "/api/conversations/review" => MockResponse::json(200, &entry),
            _ => MockResponse::json(200, &json!({})),
        }
    }).await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut internal) = test_actor(sink.clone());
    actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
    actor.active_view.enter_task(TaskKey {
        repository: "acme/core".into(),
        number: 142,
    });
    let mut commands = mpsc::unbounded_channel().1;
    actor
        .handle_command(
            AppCommand::LoadTaskReview {
                request: 7,
                project: "core".into(),
                anchor: ConversationAnchorPayload::task_review("acme/core", 142),
                conversation_id: None,
            },
            &mut commands,
        )
        .await;
    finish_reads(&mut actor, &mut internal).await;
    assert!(sink.snapshot().iter().any(|e| matches!(
        e,
        BackendEvent::TaskReviewLoaded {
            request: 7,
            result: Ok(None)
        }
    )));
    let responses = || {
        sink.snapshot()
            .into_iter()
            .filter_map(|event| match event {
                BackendEvent::TaskReviewLoaded {
                    request: 7,
                    result: Ok(Some(view)),
                } => Some(view.conversation.id),
                _ => None,
            })
            .collect::<Vec<_>>()
    };

    tokio::time::advance(Duration::from_secs(1)).await;
    actor.handle_change_notice(notice(1, "conversation", "review"));
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(responses(), ["review"]);

    actor
        .handle_command(
            AppCommand::SetTaskReviewConversation(Some("review".into())),
            &mut commands,
        )
        .await;
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.handle_change_notice(notice(2, "conversation", "unrelated"));
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(responses(), ["review"]);

    tokio::time::advance(Duration::from_secs(1)).await;
    actor.handle_change_notice(notice(3, "conversation", "review"));
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(responses(), ["review", "review"]);

    actor
        .handle_command(AppCommand::CloseTaskReview, &mut commands)
        .await;
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.handle_change_notice(notice(4, "conversation", "review"));
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(responses(), ["review", "review"]);
}

#[tokio::test(start_paused = true)]
async fn switching_or_closing_tasks_stops_review_lookups_on_conversation_changes() {
    use crate::api::types::ConversationAnchorPayload;

    let (url, _) = spawn_mock_http(|request| match request.target.as_str() {
        path if path.starts_with("/api/conversations?anchor=") => {
            MockResponse::json(200, &json!({"conversations": []}))
        }
        "/api/views/tasks/acme/core/143" => MockResponse::json(
            200,
            &json!({
                "repository": "acme/core", "number": 143, "title": "Handle retries",
                "current": "acme/core#143", "lane": {"id": "ready", "name": "Ready"}
            }),
        ),
        _ => MockResponse::json(200, &json!({})),
    })
    .await;
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, mut internal) = test_actor(Arc::new(EventChannel(tx)));
    let mut next_review = || {
        std::iter::from_fn(|| events.try_recv().ok()).find_map(|event| match event {
            BackendEvent::TaskReviewLoaded { request, result } => Some((request, result)),
            _ => None,
        })
    };
    actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
    actor.active_view.enter_task(TaskKey {
        repository: "acme/core".into(),
        number: 142,
    });
    let mut commands = mpsc::unbounded_channel().1;
    let switch = AppCommand::OpenTask {
        repository: "acme/core".into(),
        number: 143,
        validator: None,
    };
    for (request, number, leave) in [(1, 142, switch), (2, 143, AppCommand::CloseTask)] {
        actor
            .handle_command(
                AppCommand::LoadTaskReview {
                    request,
                    project: "core".into(),
                    anchor: ConversationAnchorPayload::task_review("acme/core", number),
                    conversation_id: None,
                },
                &mut commands,
            )
            .await;
        finish_reads(&mut actor, &mut internal).await;
        assert!(matches!(next_review(), Some((id, Ok(None))) if id == request));

        actor.handle_command(leave, &mut commands).await;
        finish_reads(&mut actor, &mut internal).await;
        tokio::time::advance(Duration::from_secs(1)).await;
        actor.handle_change_notice(notice(request, "conversation", "unrelated"));
        finish_reads(&mut actor, &mut internal).await;
        assert!(
            next_review().is_none(),
            "refetched the review for task {number}"
        );
    }
}

#[tokio::test]
async fn creating_a_task_review_leaves_the_selected_conversation_open() {
    use crate::api::types::ConversationAnchorPayload;
    use crate::commands::ConversationCreateOrigin;

    let (url, _) = spawn_mock_http(|request| match (request.method.as_str(), request.target.as_str()) {
        ("POST", "/api/conversations") => MockResponse::json(200, &json!({
            "conversation":{"id":"review","title":"Review","scope":{"_tag":"Project","project":"core"},
                "createdBy":"a","createdAt":"2026-01-01T00:00:00Z"}
        })),
        _ => MockResponse::json(404, &json!({})),
    }).await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut internal) = test_actor(sink.clone());
    actor.active_view.conversation_id = Some("previous".into());
    actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
    let ctx = actor.fetch_ctx().unwrap();
    let plan = ctx
        .execute_mutation(
            AppCommand::CreateConversation {
                project: Some("core".into()),
                title: Some("Review".into()),
                anchor: Some(ConversationAnchorPayload::task_review("acme/core", 142)),
                body: "Why?".into(),
                uploads: Default::default(),
                origin: ConversationCreateOrigin::TaskReview(42),
            },
            actor.active_view.clone(),
        )
        .await;
    let mut commands = mpsc::unbounded_channel().1;
    while let Ok(event) = internal.try_recv() {
        actor.handle_internal(event, &mut commands).await;
    }
    assert!(sink.snapshot().iter().any(|event| matches!(event,
        BackendEvent::ConversationCreated {conversation, origin: ConversationCreateOrigin::TaskReview(42)}
            if conversation.conversation.id == "review"
    )));
    assert_eq!(
        actor.active_view.conversation_id.as_deref(),
        Some("previous")
    );
    assert!(!plan.active_conversation);
}

/// Catches a refusal that leaves the comments on `Sending…`, clears the message field of the run
/// page, or repeats in a toast what the rows show.
#[tokio::test]
async fn a_refused_review_answers_its_comments_and_nothing_else() {
    use crate::api::types::InterventionTarget;
    use crate::commands::InterveneKind;

    let (url, _) =
        spawn_mock_http(|_| MockResponse::json(403, &json!({"message":"Posting denied"}))).await;
    let to_supervisor = AppCommand::SendConversationMessage {
        conversation_id: "review".into(),
        body: "Why?".into(),
        uploads: Default::default(),
        review_request: Some(43),
    };
    let to_run = AppCommand::Intervene {
        run_id: "run-144".into(),
        attempt_id: "att-1".into(),
        target: Some(InterventionTarget::Parent),
        action: InterveneKind::Steer("Why?".into()),
        review_request: Some(43),
    };
    for command in [to_supervisor, to_run] {
        let sink = Arc::new(RecordingSink::new());
        mutation_context(&url, sink.clone())
            .execute_mutation(command, ActiveView::default())
            .await;
        let events = sink.snapshot();
        assert!(
            matches!(&events[..], [BackendEvent::TaskReviewSent { request: 43, result: Err(error) }]
                if error.contains("Posting denied")),
            "{events:?}"
        );
    }
}
