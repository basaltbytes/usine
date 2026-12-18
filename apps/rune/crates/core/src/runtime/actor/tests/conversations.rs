use super::*;
use crate::api::client::tests::{MockResponse, spawn_mock_http};
use serde_json::json;
use std::time::Duration;

fn conversation_actor(
    sink: Arc<dyn EventSink>,
) -> (RuntimeActor, mpsc::UnboundedReceiver<InternalEvent>) {
    let (internal_tx, internal_rx) = mpsc::unbounded_channel();
    let root = std::env::temp_dir().join("usine-rune-actor-conv-test");
    let paths = DesktopPaths::from_roots(
        root.join("config"),
        root.join("cache"),
        root.join("data"),
        root.join("instance"),
    );

    let actor = RuntimeActor {
        options: LaunchOptions::default(),
        paths,
        persisted: PersistedConfig::default(),
        secret_store: Arc::new(MemorySecretStore::persistent()),
        client_version: CLIENT_VERSION.to_owned(),
        client_contract: None,
        supported_api_major: None,
        active_target: ActiveTarget::Local {
            connection_id: None,
            instance_dir: root.join("instance"),
        },
        instance_dir: root.join("instance"),
        sink,
        active_pid: Arc::new(AtomicU32::new(0)),
        generation: Arc::new(AtomicU64::new(1)),
        server: None,
        client: None,
        snapshot: ServerSnapshot::idle(root.join("instance")),
        crash_window: CrashWindow::default(),
        sse_shutdown: None,
        sse_task: None,
        seen_initial_sse_reset: true,
        had_sse_disconnect: false,
        active_view: ActiveView::default(),
        internal_tx,
        allow_volatile_fallback: true,
        bootstrap_member_absent: false,
        provider_login_polling: false,
        url_scheme_registered: false,
        verified_version: None,
        remote_pool: Default::default(),
        browser_auth_seq: 0,
        pending_browser_auth: None,
        setup_manifest_seq: 0,
        pending_setup_manifest: None,
        setup_needs_installation: false,
        last_setup_tag: None,
        pending_loop_checks: HashMap::new(),
        review_saves: ReviewSaveQueue::default(),
        refreshes: RefreshCoordinator::default(),
        pending_sse_plan: None,
        sse_flush_deadline: None,
        overview_loaded: true,
        initial_load_pending: false,
        avatar_client: None,
        in_flight_avatars: HashSet::new(),
        config_save_in_flight: 0,
        deferred_commands: VecDeque::new(),
        headless: true,
        updater: None,
        preconnected_local: None,
        updater_override: None,
    };
    (actor, internal_rx)
}

#[tokio::test]
async fn conversation_panel_creation_preserves_active_view_and_guards_stale_fetches() {
    use crate::api::types::{ConversationRecord, ConversationView};
    use crate::commands::ConversationCreateOrigin;

    let sink = Arc::new(RecordingSink::new());
    let (mut actor, _internal_rx) = conversation_actor(sink.clone());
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
                detail: Some(Box::new(make_conv("conv-a"))),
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
                detail: Some(Box::new(make_conv("conv-b"))),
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

struct EventChannel(mpsc::UnboundedSender<BackendEvent>);

impl EventSink for EventChannel {
    fn emit(&self, event: BackendEvent) {
        self.0.send(event).unwrap();
    }
}

#[tokio::test]
async fn local_attachment_read_completes_across_a_server_restart() {
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, _internal_rx) = conversation_actor(Arc::new(EventChannel(tx)));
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
    let (mut actor, _internal_rx) = conversation_actor(Arc::new(EventChannel(tx)));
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
    let (mut actor, mut internal) = conversation_actor(Arc::new(EventChannel(tx)));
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
