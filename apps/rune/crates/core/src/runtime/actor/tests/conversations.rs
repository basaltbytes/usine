use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use crate::commands::ReadError;
use serde_json::json;
use std::time::Duration;

#[tokio::test]
async fn conversation_panel_creation_preserves_active_view_and_guards_stale_fetches() {
    use crate::api::types::{ConversationRecord, ConversationView};
    use crate::commands::ConversationCreateOrigin;

    let sink = Arc::new(RecordingSink::new());
    let (mut actor, _internal_rx) = test_actor(sink.clone());
    let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
    let gen0 = actor.current_gen();

    // Start on a project board.
    actor.record_view_intent(&AppCommand::SelectProject("core".to_owned()));
    assert!(actor.active_view.board_or_tasks_open);
    assert!(!actor.active_view.conversations_open);

    // ConversationSelected (from slide-over panel creation) must preserve board_or_tasks_open.
    actor
        .handle_internal(
            InternalEvent::ConversationSelected {
                generation: gen0,
                conversation_id: "conv-b".to_owned(),
            },
            &mut cmd_rx,
        )
        .await;
    assert!(
        actor.active_view.board_or_tasks_open,
        "selecting/creating from panel must not clobber underlying route flags"
    );
    assert!(!actor.active_view.conversations_open);
    assert_eq!(actor.active_view.conversation_id.as_deref(), Some("conv-b"));

    // Reference preload slots (Project & Configuration) stay relevant while conversation is open.
    assert!(
        actor
            .active_view
            .is_slot_relevant(&RefreshSlot::Project("other-proj".to_owned()))
    );
    assert!(
        actor
            .active_view
            .is_slot_relevant(&RefreshSlot::Configuration)
    );

    // Stale ConversationFetched for conv-a must be dropped without emitting or advancing cursor.
    let make_conv = |id: &str| ConversationView {
        conversation: ConversationRecord {
            id: id.to_owned(),
            title: format!("Title {id}"),
            scope: serde_json::json!({ "_tag": "Instance" }),
            anchor: None,
            created_by: "operator".to_owned(),
            created_at: "2026-12-10T10:00:00Z".to_owned(),
        },
        messages: Vec::new(),
        turns: Vec::new(),
        requests: Vec::new(),
    };
    actor
        .handle_internal(
            InternalEvent::ConversationFetched {
                generation: gen0,
                conversation_id: "conv-a".to_owned(),
                detail: Ok(Box::new(make_conv("conv-a"))),
                events: Some((Vec::new(), 99)),
            },
            &mut cmd_rx,
        )
        .await;
    assert!(sink.snapshot().is_empty());
    assert_eq!(actor.active_view.conversation_next_event, 0);

    // Matching ConversationFetched for conv-b emits and advances conversation_next_event.
    actor
        .handle_internal(
            InternalEvent::ConversationFetched {
                generation: gen0,
                conversation_id: "conv-b".to_owned(),
                detail: Ok(Box::new(make_conv("conv-b"))),
                events: Some((Vec::new(), 42)),
            },
            &mut cmd_rx,
        )
        .await;
    assert_eq!(actor.active_view.conversation_next_event, 42);
    let events = sink.snapshot();
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::ConversationLoaded(c) if c.conversation.id == "conv-b"
    )));
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::ConversationEventsLoaded { conversation_id, next: 42, .. }
            if conversation_id == "conv-b"
    )));

    // Offline CreateConversation routes errors strictly by origin without cross-surface leakage.
    actor
        .handle_command(
            AppCommand::CreateConversation {
                uploads: Default::default(),
                project: None,
                title: None,
                anchor: None,
                body: "hi".to_owned(),
                origin: ConversationCreateOrigin::Panel,
            },
            &mut cmd_rx,
        )
        .await;
    let after_panel = sink.snapshot();
    assert!(
        after_panel
            .iter()
            .any(|ev| matches!(ev, BackendEvent::ConversationStartFailed { .. })),
        "Panel origin failure must emit ConversationStartFailed"
    );
    assert!(
        !after_panel
            .iter()
            .any(|ev| matches!(ev, BackendEvent::ConversationCreateFailed { .. })),
        "Panel origin failure must NOT leak ConversationCreateFailed into RunDrawer"
    );

    let before_drawer_len = after_panel.len();
    actor
        .handle_command(
            AppCommand::CreateConversation {
                uploads: Default::default(),
                project: Some("core".to_owned()),
                title: None,
                anchor: None,
                body: "steer".to_owned(),
                origin: ConversationCreateOrigin::RunDrawer,
            },
            &mut cmd_rx,
        )
        .await;
    let drawer_events = &sink.snapshot()[before_drawer_len..];
    assert!(
        drawer_events
            .iter()
            .any(|ev| matches!(ev, BackendEvent::ConversationCreateFailed { .. })),
        "RunDrawer origin failure must emit ConversationCreateFailed"
    );
    assert!(
        !drawer_events
            .iter()
            .any(|ev| matches!(ev, BackendEvent::ConversationStartFailed { .. })),
        "RunDrawer origin failure must NOT leak ConversationStartFailed into composer"
    );
}

#[tokio::test]
async fn local_attachment_read_completes_across_a_server_restart() {
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, _internal_rx) = test_actor(Arc::new(EventChannel(tx)));
    actor.client = Some(Arc::new(
        UsineClient::new("http://127.0.0.1:1", "tok").unwrap(),
    ));
    let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("log.txt");
    std::fs::write(&path, "log").unwrap();
    actor
        .handle_command(
            AppCommand::ReadAttachments {
                request: 7,
                paths: vec![path],
            },
            &mut cmd_rx,
        )
        .await;
    actor.bump_gen();

    let result = tokio::time::timeout(Duration::from_secs(6), events.recv())
        .await
        .unwrap();
    assert!(
        matches!(result, Some(BackendEvent::AttachmentsRead { request: 7, result: Ok(files) })
        if files.len() == 1 && &*files[0].data == b"log")
    );
}

#[tokio::test]
async fn local_attachment_read_during_boot_returns_files_without_interrupting_startup() {
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, _internal_rx) = test_actor(Arc::new(EventChannel(tx)));
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("trace.txt");
    std::fs::write(&path, "trace").unwrap();

    let outcome = actor
        .handle_boot_interrupt(Some(AppCommand::ReadAttachments {
            request: 9,
            paths: vec![path],
        }))
        .await;
    assert!(outcome.is_none());
    let result = tokio::time::timeout(Duration::from_secs(6), events.recv())
        .await
        .expect("attachment read should complete while the server is booting");
    assert!(
        matches!(result, Some(BackendEvent::AttachmentsRead { request: 9, result: Ok(files) })
        if files.len() == 1 && &*files[0].data == b"trace")
    );
}

#[tokio::test]
async fn conversation_refresh_and_mark_read_load_the_server_unread_count() {
    let unread = AtomicU32::new(3);
    let (url, _) = spawn_mock_http(move |req| {
        let body = match (req.method.as_str(), req.target.as_str()) {
            ("GET", "/api/conversations/status") => json!({"state": "ready"}),
            ("GET", "/api/conversations") => json!({"conversations": []}),
            ("GET", "/api/conversations/unread") => json!({"count": unread.load(Ordering::SeqCst)}),
            ("POST", "/api/conversations/c/read") => {
                unread.store(2, Ordering::SeqCst);
                json!({})
            }
            _ => return MockResponse::json(404, &json!({})),
        };
        MockResponse::json(200, &body)
    })
    .await;
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, mut internal) = test_actor(Arc::new(EventChannel(tx)));
    actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
    let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
    for (command, expected) in [
        (AppCommand::RefreshConversations, 3),
        (
            AppCommand::MarkConversationRead {
                conversation_id: "c".into(),
                through: 2,
            },
            2,
        ),
    ] {
        actor.handle_command(command, &mut cmd_rx).await;
        tokio::time::timeout(Duration::from_secs(6), async {
            let mut list_loaded = false;
            let mut count_loaded = false;
            while !list_loaded || !count_loaded {
                tokio::select! {
                    Some(event) = internal.recv() => {
                        actor.handle_internal(event, &mut cmd_rx).await;
                    }
                    Some(event) = events.recv() => match event {
                        BackendEvent::ConversationsLoaded(_) => list_loaded = true,
                        BackendEvent::UnreadConversationsLoaded(count) => {
                            assert_eq!(count, expected);
                            count_loaded = true;
                        }
                        _ => {}
                    }
                }
            }
        })
        .await
        .expect("conversation list and unread count");
    }
}

#[tokio::test]
async fn an_archive_reports_its_success_or_its_error() {
    let (url, _) = spawn_mock_http(|req| match (req.method.as_str(), req.target.as_str()) {
        ("POST" | "DELETE", "/api/conversations/c/archive") => MockResponse::no_content(),
        _ => MockResponse::json(404, &json!({"message": "Conversation gone"})),
    })
    .await;
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, _internal) = test_actor(Arc::new(EventChannel(tx)));
    actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
    let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
    for (id, archived) in [("c", true), ("c", false), ("gone", true)] {
        let command = AppCommand::SetConversationArchived {
            conversation_id: id.into(),
            archived,
        };
        actor.handle_command(command, &mut cmd_rx).await;
        let event = tokio::time::timeout(Duration::from_secs(6), async {
            loop {
                match events.recv().await.expect("event") {
                    BackendEvent::ConversationArchiveChanged {
                        conversation_id,
                        archived,
                    } => return Ok((conversation_id, archived)),
                    BackendEvent::ActionFinished { label, error } => return Err((label, error)),
                    _ => {}
                }
            }
        })
        .await
        .expect("result");
        match event {
            Ok(changed) => assert_eq!(changed, ("c".to_owned(), archived)),
            Err((label, error)) => {
                assert_eq!(id, "gone");
                assert_eq!(label, "Archive");
                assert!(error.is_some_and(|error| error.contains("Conversation gone")));
            }
        }
    }
}

#[tokio::test]
async fn failed_conversation_reads_reach_the_page_and_the_inbox() {
    let (url, _) = spawn_mock_http(|req| match req.target.as_str() {
        "/api/conversations/gone" => MockResponse::json(
            404,
            &json!({"code": "conversation.not_found", "message": "Conversation gone"}),
        ),
        _ => MockResponse::json(503, &json!({"message": "Service unavailable"})),
    })
    .await;
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, mut internal) = test_actor(Arc::new(EventChannel(tx)));
    let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
    let client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
    // The last round has no server at all.
    for (id, missing) in [("gone", true), ("busy", false), ("offline", false)] {
        actor.client = if id == "offline" {
            None
        } else {
            client.clone()
        };
        for command in [
            AppCommand::SelectConversation(id.into()),
            AppCommand::RefreshConversations,
        ] {
            actor.handle_command(command, &mut cmd_rx).await;
        }
        tokio::time::timeout(Duration::from_secs(30), async {
            let (mut thread, mut inbox) = (false, false);
            while !thread || !inbox {
                tokio::select! {
                    Some(event) = internal.recv() => {
                        actor.handle_internal(event, &mut cmd_rx).await;
                    }
                    Some(event) = events.recv() => match event {
                        BackendEvent::ConversationLoadFailed { conversation_id, error } => {
                            assert_eq!(conversation_id, id);
                            assert_eq!(matches!(error, ReadError::NotFound), missing, "{id}");
                            thread = true;
                        }
                        BackendEvent::ConversationsLoadFailed(_) => inbox = true,
                        _ => {}
                    }
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{id}: both failures"));
    }
}
