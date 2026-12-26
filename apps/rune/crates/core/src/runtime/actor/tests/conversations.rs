use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use crate::commands::ReadError;
use serde_json::json;
use std::sync::atomic::AtomicBool;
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
            place: Default::default(),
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
                place: None,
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
                place: None,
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
async fn an_archive_changes_the_server_and_refreshes_the_list_and_count_or_reports_its_error() {
    const ARCHIVE: &str = "/api/conversations/c/archive";
    let (archived, unread) = (AtomicBool::new(false), AtomicBool::new(true));
    let (url, requests) = spawn_mock_http(move |req| {
        let body = match (req.method.as_str(), req.target.as_str()) {
            ("POST", ARCHIVE) => {
                archived.store(true, Ordering::SeqCst);
                unread.store(false, Ordering::SeqCst);
                json!({"conversation": "c", "through": 1, "at": "2026-12-10T10:00:00.000Z"})
            }
            ("DELETE", ARCHIVE) => {
                archived.store(false, Ordering::SeqCst);
                return MockResponse::no_content();
            }
            ("GET", "/api/conversations/status") => json!({"state": "ready"}),
            ("GET", "/api/conversations/unread") => {
                json!({"count": u32::from(unread.load(Ordering::SeqCst))})
            }
            ("GET", "/api/conversations") => json!({"conversations": [{
                "conversation": {
                    "id": "c",
                    "title": "Why?",
                    "scope": {"_tag": "Instance"},
                    "createdBy": "operator",
                    "createdAt": "2026-12-10T10:00:00.000Z",
                },
                "lastMessage": 1,
                "lastActivity": "2026-12-10T10:00:00.000Z",
                "preview": "",
                "unread": unread.load(Ordering::SeqCst),
                "archived": archived.load(Ordering::SeqCst),
            }]}),
            _ => return MockResponse::json(404, &json!({"message": "Conversation gone"})),
        };
        MockResponse::json(200, &body)
    })
    .await;
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, mut internal) = test_actor(Arc::new(EventChannel(tx)));
    actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
    let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
    for (method, archived) in [("POST", true), ("DELETE", false)] {
        requests.lock().unwrap().clear();
        let command = AppCommand::SetConversationArchived {
            conversation_id: "c".into(),
            archived,
        };
        actor.handle_command(command, &mut cmd_rx).await;
        let (mut changed, mut listed, mut counted) = (None, None, None);
        tokio::time::timeout(Duration::from_secs(6), async {
            while changed.is_none() || listed.is_none() || counted.is_none() {
                tokio::select! {
                    Some(event) = internal.recv() => {
                        actor.handle_internal(event, &mut cmd_rx).await;
                    }
                    Some(event) = events.recv() => match event {
                        BackendEvent::ConversationArchiveChanged { conversation_id, archived } => {
                            changed = Some((conversation_id, archived));
                        }
                        BackendEvent::ConversationsLoaded(list) => listed = Some(list[0].archived),
                        BackendEvent::UnreadConversationsLoaded(count) => counted = Some(count),
                        BackendEvent::ActionFinished { label, error } => panic!("{label}: {error:?}"),
                        _ => {}
                    }
                }
            }
        })
        .await
        .expect("the change, then the list and the unread count that follow it");
        assert_eq!(changed, Some(("c".to_owned(), archived)));
        assert_eq!(listed, Some(Some(archived)));
        assert_eq!(counted, Some(0));
        let requests = requests.lock().unwrap();
        let sent = requests.iter().filter(|req| req.target == ARCHIVE);
        assert_eq!(
            sent.map(|req| req.method.as_str()).collect::<Vec<_>>(),
            [method]
        );
    }

    let command = AppCommand::SetConversationArchived {
        conversation_id: "gone".into(),
        archived: true,
    };
    actor.handle_command(command, &mut cmd_rx).await;
    let (label, error) = tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            match events.recv().await.expect("event") {
                BackendEvent::ActionFinished { label, error } => return (label, error),
                BackendEvent::ConversationArchiveChanged { .. } => panic!("nothing was archived"),
                _ => {}
            }
        }
    })
    .await
    .expect("error");
    assert_eq!(label, "Archive");
    assert!(error.is_some_and(|error| error.contains("Conversation gone")));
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
