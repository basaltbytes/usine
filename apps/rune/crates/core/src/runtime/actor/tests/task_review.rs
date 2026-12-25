use super::mutations::mutation_context;
use super::reads::notice;
use super::*;
use crate::api::client::tests::{MockResponse, read_http_request, spawn_mock_http};
use crate::api::types::{ConversationAnchorPayload, InterventionTarget};
use crate::commands::{ConversationCreateOrigin, InterveneKind, ReviewOutcome, ReviewSend};
use crate::config::{
    CommentState, Destination, DiffSide, InstanceRef, ReviewComments, ReviewKey, ReviewedTask,
    SavedComment, SavedLines, SavedQuote, SavedReview,
};
use serde_json::json;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

#[tokio::test(start_paused = true)]
async fn task_review_notices_find_a_new_thread_then_refresh_only_that_thread_on_files() {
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
                place: None,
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
    // Any other event would show a toast beside the note.
    let events = sink.snapshot();
    assert!(
        matches!(&events[..], [BackendEvent::ConversationCreated {
            conversation, origin: ConversationCreateOrigin::TaskReview(42)
        }] if conversation.conversation.id == "review"),
        "{events:?}"
    );
    assert_eq!(
        actor.active_view.conversation_id.as_deref(),
        Some("previous")
    );
    assert!(!plan.active_conversation);
}

/// The three messages with comments on diff lines, all for the request 43.
fn review_messages() -> [AppCommand; 3] {
    [
        AppCommand::SendConversationMessage {
            conversation_id: "review".into(),
            body: "Why?".into(),
            uploads: Default::default(),
            review_request: Some(43),
            place: None,
        },
        AppCommand::CreateConversation {
            project: Some("core".into()),
            title: Some("Review".into()),
            anchor: Some(ConversationAnchorPayload::task_review("acme/core", 142)),
            body: "Why?".into(),
            uploads: Default::default(),
            place: None,
            origin: ConversationCreateOrigin::TaskReview(43),
        },
        AppCommand::Intervene {
            run_id: "run-144".into(),
            attempt_id: "att-1".into(),
            target: Some(InterventionTarget::Parent),
            action: InterveneKind::Steer("Why?".into()),
            review_request: Some(43),
        },
    ]
}

/// The only answer to a review message in `events`. Another event would clear the message field of
/// the run page, or repeat in a toast what the rows show.
fn only_answer(events: &[BackendEvent]) -> &ReviewOutcome {
    match events {
        [
            BackendEvent::TaskReviewSent {
                request: 43,
                outcome,
            },
        ] => outcome,
        _ => panic!("{events:?}"),
    }
}

/// Catches a refusal that leaves the comments on `Sending…`.
#[tokio::test]
async fn a_refused_review_answers_its_comments_and_nothing_else() {
    let (url, _) =
        spawn_mock_http(|_| MockResponse::json(403, &json!({"message":"Posting denied"}))).await;
    for command in review_messages() {
        let sink = Arc::new(RecordingSink::new());
        mutation_context(&url, sink.clone())
            .execute_mutation(command, ActiveView::default())
            .await;
        let events = sink.snapshot();
        assert!(
            matches!(only_answer(&events), ReviewOutcome::Refused(error) if error.contains("Posting denied")),
            "{events:?}"
        );
    }
}

/// Catches comments that wait for the operator to retry by hand although the server says that it did
/// nothing.
#[tokio::test]
async fn a_server_that_did_not_handle_a_review_refuses_it() {
    for body in [
        json!({"error": "Starting", "message": "Startup is in progress."}),
        json!({"code": "usine.unavailable", "message": "GitHub isn't connected."}),
    ] {
        let (url, _) = spawn_mock_http(move |_| MockResponse::json(503, &body)).await;
        for command in review_messages() {
            let sink = Arc::new(RecordingSink::new());
            mutation_context(&url, sink.clone())
                .execute_mutation(command, ActiveView::default())
                .await;
            let events = sink.snapshot();
            assert!(
                matches!(only_answer(&events), ReviewOutcome::Refused(_)),
                "{events:?}"
            );
        }
    }
}

/// Catches a server that signed the member out while the app goes on as if they were signed in.
#[tokio::test]
async fn a_review_that_a_signed_out_member_sends_asks_for_a_sign_in() {
    let (url, _) =
        spawn_mock_http(|_| MockResponse::json(401, &json!({"message": "Sign in"}))).await;
    for command in review_messages() {
        let sink = Arc::new(RecordingSink::new());
        let (mut actor, mut internal) = test_actor(sink.clone());
        actor.client = Some(Arc::new(
            UsineClient::new_remote(url.clone(), "device").unwrap(),
        ));
        let ctx = actor.fetch_ctx().unwrap();
        ctx.execute_mutation(command, ActiveView::default()).await;
        let events = sink.snapshot();
        assert!(
            matches!(only_answer(&events), ReviewOutcome::Refused(_)),
            "{events:?}"
        );
        let asked = std::iter::from_fn(|| internal.try_recv().ok())
            .any(|event| matches!(event, InternalEvent::RemoteUnauthorized { .. }));
        assert!(asked);
    }
}

/// Catches a message without a server that stays on `Sending…`, or that the run page or the
/// conversation answers.
#[tokio::test]
async fn a_review_without_a_server_is_refused() {
    for command in review_messages() {
        let sink = Arc::new(RecordingSink::new());
        let (mut actor, _internal) = test_actor(sink.clone());
        let mut commands = mpsc::unbounded_channel().1;
        actor.handle_command(command, &mut commands).await;
        let events = sink.snapshot();
        assert!(
            matches!(only_answer(&events), ReviewOutcome::Refused(_)),
            "{events:?}"
        );
    }
}

/// Catches a message that the server read but that the app reports as refused, so that a send of
/// all comments sends it twice.
#[tokio::test]
async fn a_review_whose_answer_is_lost_is_unconfirmed() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let silent = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            read_http_request(&mut socket).await;
        }
    });
    let (crashed, _) = spawn_mock_http(|_| MockResponse::json(502, &json!({}))).await;
    // A proxy answers with its own text, and a store can fail after it wrote the message.
    let (gateway, _) =
        spawn_mock_http(|_| MockResponse::json(502, &json!({"error": "Bad Gateway"}))).await;
    let (busy, _) =
        spawn_mock_http(|_| MockResponse::json(503, &json!({"error": "Overloaded"}))).await;
    let failed = json!({"code": "usine.store_failed", "message": "Try again"});
    let (failed, _) = spawn_mock_http(move |_| MockResponse::json(500, &failed)).await;
    let (garbled, _) = spawn_mock_http(|_| MockResponse::json(200, &json!("?"))).await;
    let answer = async |url: &str, command| {
        let sink = Arc::new(RecordingSink::new());
        mutation_context(url, sink.clone())
            .execute_mutation(command, ActiveView::default())
            .await;
        only_answer(&sink.snapshot()).clone()
    };
    for command in review_messages() {
        for url in [&url, &crashed, &gateway, &busy, &failed] {
            let outcome = answer(url, command.clone()).await;
            assert!(
                matches!(outcome, ReviewOutcome::Unconfirmed(_)),
                "{url} {command:?}: {outcome:?}"
            );
        }
    }
    let [message, ..] = review_messages();
    let outcome = answer(&garbled, message.clone()).await;
    assert!(
        matches!(outcome, ReviewOutcome::Unconfirmed(_)),
        "{outcome:?}"
    );

    silent.abort();
    assert!(silent.await.is_err());
    let outcome = answer(&url, message).await;
    assert!(
        matches!(outcome, ReviewOutcome::Refused(_)),
        "nothing listens there: {outcome:?}"
    );
}

fn saved_review(instance: &str) -> SavedReview {
    let lines = SavedLines::new("src/a.rs".into(), DiffSide::New, 1, 1).unwrap();
    SavedReview {
        key: ReviewKey {
            task: ReviewedTask {
                instance: InstanceRef::remote(instance).unwrap(),
                member: 1,
                project: "core".into(),
                repository: "acme/core".into(),
                number: 142,
            },
            pull: 188,
        },
        comments: vec![SavedComment {
            id: uuid::Uuid::new_v4(),
            destination: Destination::Supervisor,
            quote: SavedQuote::new(lines, "a91f4c82d1b2".into(), "one".into()).unwrap(),
            text: format!("Why {instance}?"),
            state: CommentState::Pending,
        }],
        draft: None,
    }
}

type Loaded = Option<ReviewComments>;

/// An actor that starts with the comments in `dir`, and what it loaded from there.
fn start_in(
    dir: &std::path::Path,
) -> (
    RuntimeActor,
    mpsc::UnboundedReceiver<InternalEvent>,
    Arc<RecordingSink>,
    Loaded,
) {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, internal) = test_actor(sink.clone());
    actor.review_comments = ReviewCommentsFile::new(dir);
    actor.emit_saved_state();
    let loaded = sink.snapshot().into_iter().find_map(|event| match event {
        BackendEvent::PreferencesLoaded {
            review_comments, ..
        } => review_comments,
        _ => None,
    });
    (actor, internal, sink, loaded)
}

/// Catches a save that never reaches the disk, and one that keeps only the instance on screen.
#[tokio::test]
async fn comments_of_every_instance_come_back_after_a_restart_of_the_actor() {
    let dir = tempfile::tempdir().unwrap();
    let (mut actor, _internal, sink, loaded) = start_in(dir.path());
    assert_eq!(loaded, Some(ReviewComments::default()));
    let comments = ReviewComments(vec![
        saved_review("https://one.example"),
        saved_review("https://two.example"),
    ]);
    let mut commands = mpsc::unbounded_channel().1;
    let save = AppCommand::SaveReviewComments(comments.clone());
    actor.handle_command(save, &mut commands).await;
    let events = sink.snapshot();
    assert!(matches!(
        events.last(),
        Some(BackendEvent::ReviewCommentsSaved(Ok(())))
    ));
    drop(actor);
    assert_eq!(start_in(dir.path()).3, Some(comments));
}

/// Catches a message that goes out although the disk still has its comments as unsent, so that the
/// app sends them a second time after a restart.
#[tokio::test]
async fn a_review_goes_out_only_once_the_disk_has_it_as_on_its_way() {
    for message in review_messages() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("review-comments.json");
        let at_post = file.clone();
        let (url, requests) = spawn_mock_http(move |_| {
            let saved = std::fs::read_to_string(&at_post).unwrap();
            let status = if saved.contains("Sending") { 403 } else { 500 };
            MockResponse::json(status, &json!({"message": "Posting denied"}))
        })
        .await;
        let (mut actor, _internal, sink, _) = start_in(dir.path());
        actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
        let mut commands = mpsc::unbounded_channel().1;
        let pending = ReviewComments(vec![saved_review("https://one.example")]);
        let save = AppCommand::SaveReviewComments(pending.clone());
        actor.handle_command(save, &mut commands).await;

        let mut going = pending.clone();
        going.0[0].comments[0].state = CommentState::Sending(Vec::new());
        let send = AppCommand::SendReview(Box::new(ReviewSend {
            request: 43,
            comments: going,
            message,
        }));
        let outcomes = || {
            let events = sink.snapshot().into_iter();
            let outcomes = events.filter_map(|event| match event {
                BackendEvent::TaskReviewSent { outcome, .. } => Some(outcome),
                _ => None,
            });
            outcomes.collect::<Vec<_>>()
        };
        // A folder in the place of the file refuses the write, also to the superuser.
        let aside = dir.path().join("aside");
        std::fs::rename(&file, &aside).unwrap();
        std::fs::create_dir(&file).unwrap();
        actor.handle_command(send.clone(), &mut commands).await;
        assert!(
            matches!(&outcomes()[..], [ReviewOutcome::Refused(error)]
                if error.starts_with("Couldn't save your comments")),
            "{:?}",
            outcomes()
        );
        std::fs::remove_dir(&file).unwrap();
        std::fs::rename(&aside, &file).unwrap();
        assert_eq!(start_in(dir.path()).3, Some(pending));

        actor.handle_command(send, &mut commands).await;
        tokio::time::timeout(Duration::from_secs(20), async {
            while outcomes().len() < 2 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert!(
            matches!(&outcomes()[1], ReviewOutcome::Refused(error) if error.contains("Posting denied")),
            "{:?}",
            outcomes()
        );
        assert_eq!(requests.lock().unwrap().len(), 1);
        let restarted = start_in(dir.path()).3.unwrap();
        let state = &restarted.0[0].comments[0].state;
        assert!(matches!(state, CommentState::Unconfirmed(_)), "{state:?}");
    }
}
