use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use tokio::sync::{Notify, mpsc};

use super::*;
use crate::keychain::MemorySecretStore;
use crate::test_clock::wait_with_held_clock;
use crate::version_gate::CLIENT_VERSION;

struct RecordingSink {
    hidden: std::sync::atomic::AtomicBool,
    events: Mutex<Vec<BackendEvent>>,
}

impl RecordingSink {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
            hidden: Default::default(),
        }
    }

    fn snapshot(&self) -> Vec<BackendEvent> {
        self.events.lock().expect("lock").clone()
    }
}

impl EventSink for RecordingSink {
    fn is_visible(&self) -> bool {
        !self.hidden.load(Ordering::Relaxed)
    }

    fn emit(&self, event: BackendEvent) {
        self.events.lock().expect("lock").push(event);
    }
}

fn review_state_with_stamp(stamp: &str) -> WalkthroughReviewState {
    WalkthroughReviewState {
        version: 1,
        walkthrough: "walkthroughs/pr.md".to_owned(),
        pr: Some(42),
        stamp: stamp.to_owned(),
        sections: BTreeMap::new(),
        files: BTreeMap::new(),
    }
}

#[tokio::test]
async fn serializes_and_coalesces_walkthrough_review_saves_per_key_in_order() {
    let generation = Arc::new(AtomicU64::new(1));
    let sink = Arc::new(RecordingSink::new());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let (internal_tx, mut internal_rx) = mpsc::unbounded_channel();

    let started_order: Arc<Mutex<Vec<(String, String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let active_per_key: Arc<Mutex<HashMap<(String, String), usize>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let max_concurrency_per_key: Arc<Mutex<HashMap<(String, String), usize>>> =
        Arc::new(Mutex::new(HashMap::new()));

    let gate_first = Arc::new(Notify::new());
    let first_entered = Arc::new(Notify::new());
    let gate_second_key = Arc::new(Notify::new());
    let second_key_entered = Arc::new(Notify::new());

    let mut queue = ReviewSaveQueue::default();

    let dispatch = |run_id: String,
                    name: String,
                    seq: u64,
                    state: WalkthroughReviewState,
                    gate: Option<Arc<Notify>>,
                    entered: Option<Arc<Notify>>| {
        let started_order = Arc::clone(&started_order);
        let active_per_key = Arc::clone(&active_per_key);
        let max_concurrency_per_key = Arc::clone(&max_concurrency_per_key);
        spawn_review_save_task(
            Arc::clone(&generation),
            1,
            Arc::clone(&sink_dyn),
            internal_tx.clone(),
            run_id,
            name,
            seq,
            state,
            move |rid, out_name, st| async move {
                let key = (rid.clone(), out_name.clone());
                {
                    let mut active = active_per_key.lock().expect("lock");
                    let count = active.entry(key.clone()).or_insert(0);
                    *count += 1;
                    let mut max_map = max_concurrency_per_key.lock().expect("lock");
                    let max_seen = max_map.entry(key.clone()).or_insert(0);
                    *max_seen = (*max_seen).max(*count);
                }
                started_order
                    .lock()
                    .expect("lock")
                    .push((rid, out_name, st.stamp));
                if let Some(entered) = entered {
                    entered.notify_one();
                }
                if let Some(gate) = gate {
                    gate.notified().await;
                }
                {
                    let mut active = active_per_key.lock().expect("lock");
                    if let Some(count) = active.get_mut(&key) {
                        *count = count.saturating_sub(1);
                    }
                }
                None
            },
        );
    };

    // 1. Rapid burst for ("run-1", "wt"): seq 1 starts immediately; seq 2, 3, 4 coalesce to 4.
    let first = queue
        .enqueue("run-1", "wt", 1, review_state_with_stamp("stamp-1"))
        .expect("seq 1 dispatches immediately");
    dispatch(
        "run-1".to_owned(),
        "wt".to_owned(),
        first.0,
        first.1,
        Some(Arc::clone(&gate_first)),
        Some(Arc::clone(&first_entered)),
    );
    first_entered.notified().await;

    assert!(
        queue
            .enqueue("run-1", "wt", 2, review_state_with_stamp("stamp-2"))
            .is_none()
    );
    assert!(
        queue
            .enqueue("run-1", "wt", 3, review_state_with_stamp("stamp-3"))
            .is_none()
    );
    assert!(
        queue
            .enqueue("run-1", "wt", 4, review_state_with_stamp("stamp-4"))
            .is_none()
    );
    // Out-of-order stale seq 2 must NOT overwrite queued seq 4.
    assert!(
        queue
            .enqueue("run-1", "wt", 2, review_state_with_stamp("stamp-stale"))
            .is_none()
    );

    // 2. Different key ("run-2", "wt") runs concurrently while ("run-1", "wt") is paused.
    let other = queue
        .enqueue("run-2", "wt", 1, review_state_with_stamp("other-1"))
        .expect("different key dispatches concurrently");
    dispatch(
        "run-2".to_owned(),
        "wt".to_owned(),
        other.0,
        other.1,
        Some(Arc::clone(&gate_second_key)),
        Some(Arc::clone(&second_key_entered)),
    );
    second_key_entered.notified().await;

    // Release run-1 seq 1 and run-2 seq 1.
    gate_first.notify_one();
    gate_second_key.notify_one();

    // Drain completion signals just like RuntimeActor::handle_internal.
    let mut completed_count = 0usize;
    while completed_count < 3 {
        let ev = internal_rx.recv().await.expect("internal event");
        let InternalEvent::WalkthroughReviewSaveDone {
            generation: g,
            run_id,
            name,
        } = ev
        else {
            panic!("unexpected internal event: {ev:?}");
        };
        assert_eq!(g, 1);
        completed_count += 1;
        if let Some((next_seq, next_state)) = queue.complete(&run_id, &name) {
            dispatch(run_id, name, next_seq, next_state, None, None);
        }
    }

    // Verify per-key max concurrency was strictly 1 (never overlapping saves for same key).
    let max_map = max_concurrency_per_key.lock().expect("lock");
    assert_eq!(
        max_map.get(&("run-1".to_owned(), "wt".to_owned())),
        Some(&1)
    );
    assert_eq!(
        max_map.get(&("run-2".to_owned(), "wt".to_owned())),
        Some(&1)
    );

    // Verify run-1 executed ONLY seq 1 then seq 4 (2 and 3 were coalesced, stale 2 ignored).
    let run1_stamps: Vec<String> = started_order
        .lock()
        .expect("lock")
        .iter()
        .filter(|(rid, _, _)| rid == "run-1")
        .map(|(_, _, stamp)| stamp.clone())
        .collect();
    assert_eq!(run1_stamps, vec!["stamp-1", "stamp-4"]);

    // Verify BackendEvent::WalkthroughReviewSaved emitted monotonic seqs 1 then 4 for run-1.
    let run1_saved_seqs: Vec<u64> = sink
        .snapshot()
        .into_iter()
        .filter_map(|ev| match ev {
            BackendEvent::WalkthroughReviewSaved {
                run_id, seq, error, ..
            } if run_id == "run-1" => {
                assert!(error.is_none());
                Some(seq)
            }
            _ => None,
        })
        .collect();
    assert_eq!(run1_saved_seqs, vec![1, 4]);

    // After completion, a subsequent save dispatches immediately again.
    let next = queue.enqueue("run-1", "wt", 5, review_state_with_stamp("stamp-5"));
    assert!(matches!(next, Some((5, _))));
    assert!(
        queue
            .enqueue("run-1", "wt", 6, review_state_with_stamp("stamp-6"))
            .is_none()
    );
    // Clearing on restart reports latest pending seq 6 and unblocks the key.
    let drained = queue.clear_and_drain();
    assert_eq!(drained, vec![("run-1".to_owned(), "wt".to_owned(), 6)]);
    assert!(
        queue
            .enqueue("run-1", "wt", 7, review_state_with_stamp("stamp-7"))
            .is_some()
    );
}

#[tokio::test(start_paused = true)]
async fn first_notice_dispatches_immediately_and_next_notice_waits_for_window_end() {
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, _internal_rx) = test_actor(sink);
    actor.client = Some(Arc::new(
        UsineClient::new("http://127.0.0.1:1", "tok").expect("client"),
    ));
    actor.seen_initial_sse_reset = false;
    actor.overview_loaded = false;

    // Initial reset frame is consumed without arming a refresh.
    actor.handle_change_notice(ChangeNotice {
        revision: 1,
        reset: true,
        changes: Vec::new(),
    });
    assert!(actor.seen_initial_sse_reset);
    assert!(actor.next_refresh_deadline().is_none());

    // Irrelevant run notice on Overview does not arm a flush deadline.
    actor.handle_change_notice(ChangeNotice {
        revision: 2,
        reset: false,
        changes: vec![crate::api::types::ChangeTarget {
            kind: "run".to_owned(),
            id: "run-99".to_owned(),
            repository: None,
        }],
    });
    assert!(actor.next_refresh_deadline().is_none());

    tokio::time::advance(std::time::Duration::from_secs(1)).await;
    let start = tokio::time::Instant::now();
    actor.handle_change_notice(ChangeNotice {
        revision: 3,
        reset: false,
        changes: vec![crate::api::types::ChangeTarget {
            kind: "attention".to_owned(),
            id: "instance".to_owned(),
            repository: None,
        }],
    });
    assert_eq!(actor.refreshes.in_flight_count(), 1);
    tokio::time::advance(std::time::Duration::from_millis(100)).await;

    actor.handle_change_notice(ChangeNotice {
        revision: 4,
        reset: false,
        changes: vec![crate::api::types::ChangeTarget {
            kind: "activity".to_owned(),
            id: "instance".to_owned(),
            repository: None,
        }],
    });
    let deadline = actor.next_refresh_deadline().expect("pending activity");
    assert_eq!(deadline, start + std::time::Duration::from_millis(250));
    tokio::time::advance(std::time::Duration::from_millis(149)).await;
    actor.flush_due_refreshes();
    assert_eq!(actor.refreshes.in_flight_count(), 1);
    tokio::time::advance(std::time::Duration::from_millis(1)).await;
    actor.flush_due_refreshes();
    assert_eq!(actor.refreshes.in_flight_count(), 2);

    // Route intent tracking across Board -> TaskDetail -> Overview.
    actor.record_view_intent(&AppCommand::SelectProject("alpha".to_owned()));
    assert!(!actor.active_view.overview_open);
    assert!(actor.active_view.board_or_tasks_open);
    assert!(!actor.active_view.project_full);

    actor.record_view_intent(&AppCommand::OpenTask {
        validator: None,
        repository: "acme/alpha".to_owned(),
        number: 7,
    });
    assert!(!actor.active_view.overview_open);
    assert!(!actor.active_view.board_or_tasks_open);
    assert!(!actor.active_view.project_full);
    assert_eq!(
        actor.active_view.task,
        Some(TaskKey {
            repository: "acme/alpha".to_owned(),
            number: 7,
        })
    );

    // OpenRun stays neutral on route flags (shared by RunDrawer and RunDetail).
    actor.record_view_intent(&AppCommand::SelectProject("alpha".to_owned()));
    actor.record_view_intent(&AppCommand::OpenRun {
        after: None,
        run_id: "run-1".to_owned(),
    });
    assert!(actor.active_view.board_or_tasks_open);
    assert_eq!(actor.active_view.run_id.as_deref(), Some("run-1"));

    actor.record_view_intent(&AppCommand::EnterOverview);
    assert!(actor.active_view.overview_open);
    assert!(!actor.active_view.board_or_tasks_open);

    // Tasks (project_full = true) -> TaskDetail resets project_full while keeping Project slot relevant.
    actor.record_view_intent(&AppCommand::SelectProjectFull("alpha".to_owned()));
    assert!(actor.active_view.board_or_tasks_open);
    assert!(actor.active_view.project_full);
    assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Desk));

    actor.record_view_intent(&AppCommand::OpenTask {
        validator: None,
        repository: "acme/alpha".to_owned(),
        number: 9,
    });
    assert!(!actor.active_view.board_or_tasks_open);
    assert!(!actor.active_view.project_full);
    assert!(
        actor
            .active_view
            .is_slot_relevant(&RefreshSlot::Project("alpha".to_owned()))
    );
    assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Desk));

    // Early shell-only OverviewFetched must NOT mark overview_loaded so full overview still fetches.
    let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
    let gen0 = actor.current_gen();
    assert!(!actor.overview_loaded);
    assert!(
        actor
            .handle_internal(
                InternalEvent::OverviewFetched {
                    generation: gen0,
                    needs_setup: false,
                    full: false,
                },
                &mut cmd_rx,
            )
            .await
    );
    assert!(
        !actor.overview_loaded,
        "shell-only OverviewFetched must not set overview_loaded"
    );
    assert!(
        actor
            .handle_internal(
                InternalEvent::OverviewFetched {
                    generation: gen0,
                    needs_setup: false,
                    full: true,
                },
                &mut cmd_rx,
            )
            .await
    );
    assert!(actor.overview_loaded);
}

fn test_actor(sink: Arc<dyn EventSink>) -> (RuntimeActor, mpsc::UnboundedReceiver<InternalEvent>) {
    let root = std::env::temp_dir().join("usine-rune-actor-test");
    let paths = DesktopPaths::from_roots(
        root.join("config"),
        root.join("cache"),
        root.join("data"),
        root.join("instance"),
    );
    test_actor_at(paths, sink)
}

/// Returns an actor with the configuration file of `paths`, on a local connection.
pub(in crate::runtime) fn test_actor_at(
    paths: DesktopPaths,
    sink: Arc<dyn EventSink>,
) -> (RuntimeActor, mpsc::UnboundedReceiver<InternalEvent>) {
    let (internal_tx, internal_rx) = mpsc::unbounded_channel();
    let instance_dir = paths.default_instance_dir.clone();

    let actor = RuntimeActor {
        computers: Computers::new(&paths),
        options: LaunchOptions::default(),
        config: ConfigFile::open(paths.config_file.clone()),
        review_comments: ReviewCommentsFile::new(&paths.data_dir),
        paths,
        secret_store: Arc::new(MemorySecretStore::persistent()),
        client_version: CLIENT_VERSION.to_owned(),
        client_contract: None,
        supported_api_major: None,
        active_target: ActiveTarget::Local {
            connection_id: None,
            instance_dir: instance_dir.clone(),
        },
        instance_dir: instance_dir.clone(),
        sink,
        active_pid: Arc::new(AtomicU32::new(0)),
        handover_skip: HandoverSkip::default(),
        generation: Arc::new(AtomicU64::new(1)),
        server: None,
        client: None,
        snapshot: ServerSnapshot::idle(instance_dir),
        crash_window: CrashWindow::default(),
        reconnect: None,
        instance_upgrade: None,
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
        pending_sse_plan: Default::default(),
        sse_flush_deadline: None,
        overview_loaded: true,
        initial_reads: None,
        avatar_client: None,
        in_flight_avatars: HashSet::new(),
        config_save_in_flight: 0,
        deferred_commands: VecDeque::new(),
        headless: true,
        updater: None,
        plugins: None,
        plugin_http: Arc::default(),
        blocked_plugin: None,
        plugin_approvals: None,
        preconnected_local: None,
        updater_override: None,
    };
    (actor, internal_rx)
}

/// Handles the internal events until no read is in flight. A paused clock stands still meanwhile.
async fn finish_reads(actor: &mut RuntimeActor, rx: &mut mpsc::UnboundedReceiver<InternalEvent>) {
    let (_, mut cmd_rx) = mpsc::unbounded_channel();
    wait_with_held_clock(async {
        while actor.refreshes.in_flight_count() > 0 {
            let event = rx.recv().await.expect("read completion");
            actor.handle_internal(event, &mut cmd_rx).await;
        }
    })
    .await
    .expect("reads completed");
}

struct EventChannel(mpsc::UnboundedSender<BackendEvent>);

impl EventSink for EventChannel {
    fn emit(&self, event: BackendEvent) {
        self.0.send(event).unwrap();
    }
}

mod conversations;
mod late_reads;
mod mutations;
mod notices;
mod plugins;
mod reads;
mod task_order;
mod task_review;
mod transcript;

#[tokio::test]
async fn full_mode_sections_offline_errors_and_sse_reconnect_session_refresh_work() {
    use crate::api::types::{
        ConfigurationReplacement, ConfigurationWrite, CreateTokenRequest, StatisticsWindow,
    };

    let sink = Arc::new(RecordingSink::new());
    let (internal_tx, _internal_rx) = mpsc::unbounded_channel();
    let root = std::env::temp_dir().join("usine-rune-actor-fullmode-test");
    let paths = DesktopPaths::from_roots(
        root.join("config"),
        root.join("cache"),
        root.join("data"),
        root.join("instance"),
    );

    let mut actor = RuntimeActor {
        computers: Computers::new(&paths),
        options: LaunchOptions::default(),
        config: ConfigFile::open(paths.config_file.clone()),
        review_comments: ReviewCommentsFile::new(&paths.data_dir),
        paths,
        secret_store: Arc::new(MemorySecretStore::persistent()),
        client_version: CLIENT_VERSION.to_owned(),
        client_contract: None,
        supported_api_major: None,
        active_target: ActiveTarget::Local {
            connection_id: None,
            instance_dir: root.join("instance"),
        },
        instance_dir: root.join("instance"),
        sink: sink.clone(),
        active_pid: Arc::new(AtomicU32::new(0)),
        handover_skip: HandoverSkip::default(),
        generation: Arc::new(AtomicU64::new(1)),
        server: None,
        client: None,
        snapshot: ServerSnapshot::idle(root.join("instance")),
        crash_window: CrashWindow::default(),
        reconnect: None,
        instance_upgrade: None,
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
        pending_sse_plan: Default::default(),
        sse_flush_deadline: None,
        overview_loaded: true,
        initial_reads: None,
        avatar_client: None,
        in_flight_avatars: HashSet::new(),
        config_save_in_flight: 0,
        deferred_commands: VecDeque::new(),
        headless: true,
        updater: None,
        plugins: None,
        plugin_http: Arc::default(),
        blocked_plugin: None,
        plugin_approvals: None,
        preconnected_local: None,
        updater_override: None,
    };
    let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
    let gen0 = actor.current_gen();

    // Full-mode section tracking and slot relevance.
    actor.record_view_intent(&AppCommand::EnterConfigSection {
        section: ConfigSection::Workers,
    });
    assert!(actor.active_view.is_workers_active());
    assert!(actor.active_view.is_configuration_active());
    assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Workers));
    assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Members));
    assert!(!actor.active_view.is_slot_relevant(&RefreshSlot::Tokens));

    actor.record_view_intent(&AppCommand::EnterConfigSection {
        section: ConfigSection::History {
            project: Some("core".to_owned()),
            kind: Some("loop".to_owned()),
            identifier: None,
        },
    });
    assert!(actor.active_view.is_history_active());
    assert_eq!(
        actor.active_view.revisions_filter.project.as_deref(),
        Some("core")
    );
    assert_eq!(
        actor.active_view.revisions_filter.kind.as_deref(),
        Some("loop")
    );
    assert!(
        actor
            .active_view
            .is_slot_relevant(&RefreshSlot::ConfigRevisions)
    );

    actor.record_view_intent(&AppCommand::EnterOverview);
    assert!(actor.active_view.overview_open);
    assert!(actor.active_view.config_section.is_none());
    actor.record_view_intent(&AppCommand::LoadStatistics {
        window: StatisticsWindow::Days7,
    });
    assert!(actor.active_view.statistics_active);
    assert_eq!(actor.active_view.statistics_window, StatisticsWindow::Days7);
    assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Statistics));

    // Offline commands emit typed error events instead of hanging.
    actor
        .handle_command(
            AppCommand::SaveConfigurationEntity {
                kind: "agent".to_owned(),
                identifier: "dev".to_owned(),
                replacement: ConfigurationReplacement {
                    expected: 1,
                    value: Some(serde_json::json!({})),
                    text: None,
                    message: None,
                    save: Some("save-1".to_owned()),
                    position: None,
                },
            },
            &mut cmd_rx,
        )
        .await;
    actor
        .handle_command(
            AppCommand::DeleteConfigurationEntity {
                kind: "agent".to_owned(),
                identifier: "dev".to_owned(),
                write: ConfigurationWrite {
                    expected: 1,
                    message: None,
                    save: Some("save-2".to_owned()),
                },
            },
            &mut cmd_rx,
        )
        .await;
    actor
        .handle_command(
            AppCommand::RevertConfigurationRevision {
                number: 3,
                write: ConfigurationWrite {
                    expected: 4,
                    message: None,
                    save: None,
                },
            },
            &mut cmd_rx,
        )
        .await;
    actor
        .handle_command(
            AppCommand::CreateToken(CreateTokenRequest {
                name: "cli".to_owned(),
                scopes: Vec::new(),
                operations: None,
                plugin_operations: None,
                expires_at: None,
            }),
            &mut cmd_rx,
        )
        .await;
    actor
        .handle_command(AppCommand::LoadPlugins, &mut cmd_rx)
        .await;
    actor
        .handle_command(AppCommand::LoadPluginOperations, &mut cmd_rx)
        .await;
    actor
        .handle_command(
            AppCommand::RunPluginPreflight {
                name: "linear".to_owned(),
            },
            &mut cmd_rx,
        )
        .await;
    actor
        .handle_command(
            AppCommand::CallOperation {
                request_id: 7,
                operation: "linear.sync".to_owned(),
                parameters: serde_json::Map::new(),
                repository: None,
                label: "Sync Linear".to_owned(),
            },
            &mut cmd_rx,
        )
        .await;
    actor
        .handle_command(
            AppCommand::SignOut {
                revoke_remote: false,
            },
            &mut cmd_rx,
        )
        .await;

    let events = sink.snapshot();
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::ConfigurationEntitySaved {
            kind,
            identifier,
            save: Some(save),
            result: Err(ConfigurationWriteError::Other { .. }),
        } if kind == "agent" && identifier == "dev" && save == "save-1"
    )));
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::ConfigurationEntityDeleted {
            kind,
            identifier,
            save: Some(save),
            result: Err(ConfigurationWriteError::Other { .. }),
        } if kind == "agent" && identifier == "dev" && save == "save-2"
    )));
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::ConfigurationRevisionReverted {
            number: 3,
            result: Err(ConfigurationWriteError::Other { .. }),
        }
    )));
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::TokenCreated { name, result: Err(_) } if name == "cli"
    )));
    assert!(
        events
            .iter()
            .any(|ev| matches!(ev, BackendEvent::PluginsLoaded(Err(_))))
    );
    assert!(
        events
            .iter()
            .any(|ev| matches!(ev, BackendEvent::PluginOperationsLoaded(Err(_))))
    );
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::PluginPreflightLoaded { name, result: Err(_) } if name == "linear"
    )));
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::OperationResult {
            request_id: 7,
            operation,
            label,
            result: Err(_),
        } if operation == "linear.sync" && label == "Sync Linear"
    )));
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::SignedOut {
            error: None,
            disconnected: true
        }
    )));

    // SSE disconnect followed by reconnect tracks `had_sse_disconnect` and clears it on reconnect.
    actor
        .handle_internal(
            InternalEvent::SseConnected {
                generation: gen0,
                connected: false,
            },
            &mut cmd_rx,
        )
        .await;
    assert!(actor.had_sse_disconnect);

    actor
        .handle_internal(
            InternalEvent::SseConnected {
                generation: gen0,
                connected: true,
            },
            &mut cmd_rx,
        )
        .await;
    assert!(!actor.had_sse_disconnect);
}

#[tokio::test]
async fn sign_out_error_preserves_client_and_providers_and_config_write_tracking() {
    let sink = Arc::new(RecordingSink::new());
    let (internal_tx, _internal_rx) = mpsc::unbounded_channel();
    let root = std::env::temp_dir().join("usine-rune-actor-signout-test");
    let paths = DesktopPaths::from_roots(
        root.join("config"),
        root.join("cache"),
        root.join("data"),
        root.join("instance"),
    );
    let options = LaunchOptions {
        origin: Some("http://127.0.0.1:4190".to_owned()),
        ..LaunchOptions::default()
    };
    let client = Arc::new(
        UsineClient::new_remote("http://127.0.0.1:4190", "test-device-token")
            .expect("valid remote loopback client"),
    );
    let mut actor = RuntimeActor {
        computers: Computers::new(&paths),
        options,
        config: ConfigFile::open(paths.config_file.clone()),
        review_comments: ReviewCommentsFile::new(&paths.data_dir),
        paths,
        secret_store: Arc::new(MemorySecretStore::persistent()),
        client_version: CLIENT_VERSION.to_owned(),
        client_contract: None,
        supported_api_major: None,
        active_target: ActiveTarget::Remote {
            connection_id: None,
            origin: "http://127.0.0.1:4190".to_owned(),
            cli_token: None,
            cli_token_error: None,
        },
        instance_dir: root.join("instance"),
        sink: sink.clone(),
        active_pid: Arc::new(AtomicU32::new(0)),
        handover_skip: HandoverSkip::default(),
        generation: Arc::new(AtomicU64::new(1)),
        server: None,
        client: Some(client),
        snapshot: ServerSnapshot {
            phase: ServerPhase::Ready,
            instance_dir: root.join("instance"),
            remote_origin: Some("http://127.0.0.1:4190".to_owned()),
            url: Some("http://127.0.0.1:4190".to_owned()),
            port: Some(4190),
            version: Some("0.9.0".to_owned()),
            pid: None,
            log_file: None,
            error: None,
            restart_attempt: 0,
            member_login: Some("operator".to_owned()),
        },
        crash_window: CrashWindow::default(),
        reconnect: None,
        instance_upgrade: None,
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
        pending_sse_plan: Default::default(),
        sse_flush_deadline: None,
        overview_loaded: true,
        initial_reads: None,
        avatar_client: None,
        in_flight_avatars: HashSet::new(),
        config_save_in_flight: 2,
        deferred_commands: VecDeque::new(),
        headless: true,
        updater: None,
        plugins: None,
        plugin_http: Arc::default(),
        blocked_plugin: None,
        plugin_approvals: None,
        preconnected_local: None,
        updater_override: None,
    };
    let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();

    // m3: ConfigWriteDone decrements `config_save_in_flight` saturating at 0.
    actor
        .handle_internal(
            InternalEvent::ConfigWriteDone { generation: 1 },
            &mut cmd_rx,
        )
        .await;
    assert_eq!(actor.config_save_in_flight, 1);
    actor
        .handle_internal(
            InternalEvent::ConfigWriteDone { generation: 1 },
            &mut cmd_rx,
        )
        .await;
    assert_eq!(actor.config_save_in_flight, 0);
    actor
        .handle_internal(
            InternalEvent::ConfigWriteDone { generation: 1 },
            &mut cmd_rx,
        )
        .await;
    assert_eq!(actor.config_save_in_flight, 0);

    // C1: Failed remote sign-out MUST NOT disconnect the client or drop ServerPhase::Ready.
    actor
        .handle_internal(
            InternalEvent::SignedOutComplete {
                generation: 1,
                error: Some("HTTP 500 server unreachable".to_owned()),
                disconnect_remote: false,
                disconnected: false,
            },
            &mut cmd_rx,
        )
        .await;
    assert!(actor.client.is_some());
    assert_eq!(actor.snapshot.phase, ServerPhase::Ready);
    assert_eq!(actor.snapshot.member_login.as_deref(), Some("operator"));

    // C1: Successful remote sign-out disconnects client and transitions to Idle.
    actor
        .handle_internal(
            InternalEvent::SignedOutComplete {
                generation: 1,
                error: None,
                disconnect_remote: true,
                disconnected: true,
            },
            &mut cmd_rx,
        )
        .await;
    assert!(actor.client.is_none());
    assert_eq!(actor.snapshot.phase, ServerPhase::Idle);
    assert_eq!(actor.snapshot.member_login, None);

    // C2: LoadProviders works independently and emits ProvidersLoaded(Err) when offline.
    actor.record_view_intent(&AppCommand::EnterConfigSection {
        section: ConfigSection::InstanceSettings,
    });
    assert!(actor.active_view.is_providers_active());
    assert!(actor.active_view.is_upgrades_active());
    assert!(actor.active_view.is_configuration_active());
    assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Providers));
    actor
        .handle_command(AppCommand::LoadProviders, &mut cmd_rx)
        .await;

    let events = sink.snapshot();
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::SignedOut {
            error: Some(_),
            disconnected: false
        }
    )));
    assert!(events.iter().any(|ev| matches!(
        ev,
        BackendEvent::SignedOut {
            error: None,
            disconnected: true
        }
    )));
    assert!(
        events
            .iter()
            .any(|ev| matches!(ev, BackendEvent::ProvidersLoaded(Err(_))))
    );
}
