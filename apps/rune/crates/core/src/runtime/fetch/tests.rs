use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};

use tokio::sync::{Barrier, Notify, mpsc};

use super::*;
use crate::api::types::{
    AgentBrain, Can, MergeCan, RunCan, RunDurationView, RunStateView, RunUsageView, RunView,
    TaskItemView, TaskLaneRef, TaskPullRequestMeta, TranscriptEventView,
};
use std::collections::VecDeque;

struct RecordingSink {
    events: Mutex<Vec<BackendEvent>>,
    notify: Notify,
}

impl RecordingSink {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
            notify: Notify::new(),
        }
    }

    fn snapshot(&self) -> Vec<BackendEvent> {
        self.events.lock().expect("lock").clone()
    }

    async fn wait_for_len(&self, expected: usize) -> Vec<BackendEvent> {
        loop {
            let current = self.snapshot();
            if current.len() >= expected {
                return current;
            }
            self.notify.notified().await;
        }
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: BackendEvent) {
        self.events.lock().expect("lock").push(event);
        self.notify.notify_waiters();
    }
}

struct FakeTaskFetcher {
    task_result: Result<TaskView, String>,
    parallel_barrier: Option<Arc<Barrier>>,
    release_secondary: Arc<Notify>,
    secondary_calls: AtomicUsize,
}

impl TaskFetcher for FakeTaskFetcher {
    async fn fetch_task_view(
        &self,
        _repository: String,
        _number: u64,
        _etag: Option<&str>,
    ) -> Result<Conditional<TaskView>, ApiError> {
        match &self.task_result {
            Ok(task) => Ok(Conditional::Modified(crate::api::client::Tagged {
                value: task.clone(),
                etag: None,
            })),
            Err(msg) => Err(ApiError::Http {
                status: 500,
                code: Some("TaskReadFailed".to_owned()),
                message: msg.clone(),
            }),
        }
    }

    async fn fetch_item_view(&self, repository: String, number: u64) -> Result<ItemView, ApiError> {
        self.secondary_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(barrier) = &self.parallel_barrier {
            barrier.wait().await;
        }
        self.release_secondary.notified().await;
        Ok(ItemView {
            item_key: format!("{repository}#{number}"),
            repository,
            kind: if number == 188 {
                "pr".to_owned()
            } else {
                "issue".to_owned()
            },
            number,
            title: format!("Item #{number}"),
            url: format!("https://github.com/acme/core/issues/{number}"),
            state: "open".to_owned(),
            labels: Vec::new(),
            author: Some("operator".to_owned()),
            entries: Vec::new(),
            entries_total: 0,
            omitted: 0,
            next: None,
        })
    }

    async fn fetch_merge_check(
        &self,
        _repository: String,
        pull_number: u64,
        head: Option<String>,
    ) -> Result<PullRequestMergeCheckView, ApiError> {
        self.secondary_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(barrier) = &self.parallel_barrier {
            barrier.wait().await;
        }
        self.release_secondary.notified().await;
        Ok(PullRequestMergeCheckView {
            pull_request: pull_number,
            head: Some(head.unwrap_or_else(|| "deadbeef".to_owned())),
            method: Some("squash".to_owned()),
            can: MergeCan {
                merge: Can::allowed(),
            },
        })
    }
}

fn sample_task_with_pr() -> TaskView {
    TaskView {
        repository: "acme/core".to_owned(),
        number: 142,
        title: "Coalesce SSE refreshes".to_owned(),
        current: "acme/core#188".to_owned(),
        lane: TaskLaneRef {
            id: "reviewing".to_owned(),
            name: "Reviewing".to_owned(),
        },
        needs_you: false,
        items: vec![
            TaskItemView {
                item_key: "acme/core#142".to_owned(),
                kind: "issue".to_owned(),
                number: 142,
                title: "Issue #142".to_owned(),
                url: "https://github.com/acme/core/issues/142".to_owned(),
                state: "issue-open".to_owned(),
                labels: Vec::new(),
                conflicting: false,
                pull_request: None,
            },
            TaskItemView {
                item_key: "acme/core#188".to_owned(),
                kind: "pr".to_owned(),
                number: 188,
                title: "PR #188".to_owned(),
                url: "https://github.com/acme/core/pull/188".to_owned(),
                state: "pr-open".to_owned(),
                labels: Vec::new(),
                conflicting: false,
                pull_request: Some(TaskPullRequestMeta {
                    base: "main".to_owned(),
                    head: "a91f4c82".to_owned(),
                    checks: Some("SUCCESS".to_owned()),
                    review: None,
                }),
            },
        ],
        runs: Vec::new(),
        runs_total: Some(0),
        comment_runs: Vec::new(),
        opened_by: None,
        issues: Vec::new(),
        comments: Vec::new(),
        attempt_changes: Vec::new(),
        run_lanes: Vec::new(),
        outputs: Vec::new(),
        merges: Vec::new(),
    }
}

#[tokio::test]
async fn fetch_task_emits_task_loaded_immediately_before_parallel_secondary_reads() {
    // 4 parties: issue item + PR item + merge check + test coordinator.
    // Reaching the barrier proves all 3 secondary reads started concurrently in parallel!
    let barrier = Arc::new(Barrier::new(4));
    let release = Arc::new(Notify::new());
    let fetcher = Arc::new(FakeTaskFetcher {
        task_result: Ok(sample_task_with_pr()),
        parallel_barrier: Some(Arc::clone(&barrier)),
        release_secondary: Arc::clone(&release),
        secondary_calls: AtomicUsize::new(0),
    });
    let sink = Arc::new(RecordingSink::new());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let generation = Arc::new(AtomicU64::new(1));
    let (internal_tx, mut internal_rx) = mpsc::unbounded_channel();

    // Request via PR #188 so canonicalization to issue #142 is also verified.
    let requested_key = TaskKey {
        repository: "acme/core".to_owned(),
        number: 188,
    };
    fetch_task_with(
        Arc::clone(&fetcher),
        sink_dyn,
        generation,
        1,
        internal_tx,
        requested_key.clone(),
        None,
    )
    .await;

    // TaskLoaded MUST already be emitted even though all secondary reads are still blocked!
    let initial_events = sink.snapshot();
    assert_eq!(initial_events.len(), 1);
    assert!(matches!(
        &initial_events[0],
        BackendEvent::TaskLoaded {
            key,
            task,
            item: None,
            merge: None,
         ..} if *key == requested_key && task.number == 142
    ));

    // TaskCanonicalized must have been dispatched to the actor.
    let canonical_ev = internal_rx.try_recv().expect("TaskCanonicalized expected");
    assert!(matches!(
        canonical_ev,
        InternalEvent::TaskCanonicalized {
            generation: 1,
            requested,
            canonical, ..
        } if requested.number == 188 && canonical.number == 142
    ));

    // Wait for all 3 secondary fetches to enter simultaneously, then release them.
    barrier.wait().await;
    assert_eq!(fetcher.secondary_calls.load(Ordering::SeqCst), 3);
    release.notify_waiters();

    let all_events = sink.wait_for_len(4).await;
    assert!(all_events.iter().any(|ev| matches!(
        ev,
        BackendEvent::TaskItemLoaded { key, item } if key.number == 142 && item.number == 142
    )));
    assert!(all_events.iter().any(|ev| matches!(
        ev,
        BackendEvent::TaskPrItemLoaded {
            key,
            pull_number: 188,
            item,
        } if key.number == 142 && item.number == 188
    )));
    assert!(all_events.iter().any(|ev| matches!(
        ev,
        BackendEvent::MergeCheckLoaded {
            repository,
            pull_number: 188,
            merge,
        } if repository == "acme/core" && merge.head.as_deref() == Some("a91f4c82")
    )));
}

#[tokio::test]
async fn fetch_task_emits_task_load_failed_on_error_without_secondary_reads() {
    let fetcher = Arc::new(FakeTaskFetcher {
        task_result: Err("backend timed out".to_owned()),
        parallel_barrier: None,
        release_secondary: Arc::new(Notify::new()),
        secondary_calls: AtomicUsize::new(0),
    });
    let sink = Arc::new(RecordingSink::new());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let generation = Arc::new(AtomicU64::new(1));
    let (internal_tx, _internal_rx) = mpsc::unbounded_channel();

    let key = TaskKey {
        repository: "acme/core".to_owned(),
        number: 142,
    };
    fetch_task_with(
        Arc::clone(&fetcher),
        sink_dyn,
        generation,
        1,
        internal_tx,
        key.clone(),
        None,
    )
    .await;

    let events = sink.snapshot();
    assert_eq!(events.len(), 1);
    assert!(matches!(
        &events[0],
        BackendEvent::TaskLoadFailed { key: failed_key, error: ReadError::Failed(error) }
            if *failed_key == key && error.contains("backend timed out")
    ));
    assert_eq!(fetcher.secondary_calls.load(Ordering::SeqCst), 0);
}

fn sample_transcript_event(seq: u64) -> TranscriptEventView {
    TranscriptEventView {
        sequence: seq,
        attempt_id: "att-1".to_owned(),
        received_at: "2026-12-10T10:00:00Z".to_owned(),
        direction: "outbound".to_owned(),
        target: None,
        operator: None,
        payload: serde_json::json!({ "_tag": "Text", "text": format!("event-{seq}") }),
    }
}

fn sample_run_detail(
    can_cancel: bool,
    transcript_seqs: &[u64],
    session_state_seqs: &[u64],
    tokens: u64,
    ended_millis: u64,
) -> RunDetailView {
    RunDetailView {
        run: RunView {
            id: "run-1".to_owned(),
            item_key: "acme/core#1".to_owned(),
            item: None,
            issues: Vec::new(),
            loop_name: "core/work".to_owned(),
            repository: "acme/core".to_owned(),
            agent: "builder".to_owned(),
            agent_brain: AgentBrain::default(),
            state: if can_cancel {
                RunStateView::from("Running")
            } else {
                RunStateView::from("Succeeded")
            },
            ci_wait: None,
            handoff: None,
            upgrade_wait: None,
            provider_retry: None,
            machine_wait: None,
            loop_paused: false,
            opened_at: "2026-12-10T10:00:00Z".to_owned(),
            closed_at: (!can_cancel).then(|| "2026-12-10T10:05:00Z".to_owned()),
            task: "Implement feature".to_owned(),
            attempts: Vec::new(),
            approval: None,
            approval_reason: None,
            run_again: None,
            result_message: None,
            pull_request_url: None,
            failure_unresolved: false,
            can: RunCan {
                cancel: if can_cancel {
                    Can::allowed()
                } else {
                    Can::denied()
                },
                run_again: if !can_cancel {
                    Can::allowed()
                } else {
                    Can::denied()
                },
                ..RunCan::default()
            },
            pickable_outcomes: None,
            incomplete_workflow_run_ids: None,
        },
        agent_definition_changed: false,
        event_dedup_key: String::new(),
        event_payload: Value::Null,
        transcript: transcript_seqs
            .iter()
            .map(|&s| sample_transcript_event(s))
            .collect(),
        session_state: session_state_seqs
            .iter()
            .map(|&s| sample_transcript_event(s))
            .collect(),
        earlier_transcript: Vec::new(),
        worker: Some("local".to_owned()),
        settled_item_state: None,
        duration: RunDurationView {
            ended_millis,
            running_since: None,
            unmeasured: 0,
        },
        usage: RunUsageView {
            tokens,
            pools: Vec::new(),
            sessions: Vec::new(),
        },
        unconfirmed_stop: None,
        machine: None,
        personal_token: None,
    }
}

struct FakeRunFetcher {
    detail_pages: Mutex<VecDeque<Result<RunDetailView, String>>>,
    tail_pages: Mutex<VecDeque<Result<RunDetailView, String>>>,
    tail_cursors: Mutex<Vec<u64>>,
}

impl FakeRunFetcher {
    fn new(
        detail_pages: Vec<Result<RunDetailView, String>>,
        tail_pages: Vec<Result<RunDetailView, String>>,
    ) -> Self {
        Self {
            detail_pages: Mutex::new(detail_pages.into()),
            tail_pages: Mutex::new(tail_pages.into()),
            tail_cursors: Mutex::new(Vec::new()),
        }
    }
}

impl RunFetcher for FakeRunFetcher {
    async fn fetch_run_detail(&self, _run_id: &str) -> Result<RunDetailView, ApiError> {
        let next = self
            .detail_pages
            .lock()
            .expect("lock")
            .pop_front()
            .expect("unexpected fetch_run_detail call");
        next.map_err(|message| ApiError::Http {
            status: 500,
            code: None,
            message,
        })
    }

    async fn fetch_run_tail(&self, _run_id: &str, after: u64) -> Result<RunDetailView, ApiError> {
        self.tail_cursors.lock().expect("lock").push(after);
        let next = self
            .tail_pages
            .lock()
            .expect("lock")
            .pop_front()
            .expect("unexpected fetch_run_tail call");
        next.map_err(|message| ApiError::Http {
            status: 500,
            code: None,
            message,
        })
    }
}

#[test]
fn max_transcript_seq_ignores_higher_session_state_sequence() {
    let detail = sample_run_detail(true, &[10, 25, 50], &[900, 950], 100, 1_000);
    assert_eq!(max_transcript_seq(&detail), 50);

    let empty_transcript = sample_run_detail(true, &[], &[900], 100, 1_000);
    assert_eq!(max_transcript_seq(&empty_transcript), 0);
}

#[tokio::test]
async fn fetch_run_drains_trailing_pages_when_run_ends_and_updates_metadata() {
    let page1 = sample_run_detail(false, &[101, 102], &[500], 1_000, 10_000);
    let page2 = sample_run_detail(false, &[103, 104], &[500], 2_500, 25_000);
    let page3 = sample_run_detail(false, &[], &[500], 2_600, 26_000);

    let fetcher = Arc::new(FakeRunFetcher::new(
        Vec::new(),
        vec![Ok(page1), Ok(page2), Ok(page3)],
    ));
    let sink = Arc::new(RecordingSink::new());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();
    let generation = Arc::new(AtomicU64::new(1));
    let (internal_tx, mut internal_rx) = mpsc::unbounded_channel();

    fetch_run_with(
        Arc::clone(&fetcher),
        sink_dyn,
        generation,
        1,
        internal_tx,
        "run-1",
        Some(100),
    )
    .await;

    assert_eq!(
        *fetcher.tail_cursors.lock().expect("lock"),
        vec![100, 102, 104],
        "drain loop must advance cursor using transcript max, not session_state 500"
    );

    let events = sink.snapshot();
    assert_eq!(events.len(), 1);
    let BackendEvent::RunLoaded {
        detail,
        append_tail,
        prepend_earlier,
        ..
    } = &events[0]
    else {
        panic!("expected RunLoaded");
    };
    assert!(*append_tail);
    assert!(!*prepend_earlier);
    let seqs: Vec<u64> = detail.transcript.iter().map(|ev| ev.sequence).collect();
    assert_eq!(seqs, vec![101, 102, 103, 104]);
    assert_eq!(detail.usage.tokens, 2_600);
    assert_eq!(detail.duration.ended_millis, 26_000);

    let observed = internal_rx.try_recv().expect("RunSeqObserved");
    assert!(matches!(
        observed,
        InternalEvent::RunSeqObserved {
            generation: 1,
            ref run_id,
            max_seq: 104,
        } if run_id == "run-1"
    ));
}

#[tokio::test]
async fn fetch_run_does_not_drain_while_running_or_on_cold_open_and_survives_drain_error() {
    // 1. Live running tail (`can_cancel == true`): single page, no drain.
    let live_page = sample_run_detail(true, &[11, 12], &[900], 500, 0);
    let fetcher = Arc::new(FakeRunFetcher::new(Vec::new(), vec![Ok(live_page)]));
    let sink = Arc::new(RecordingSink::new());
    let (internal_tx, mut internal_rx) = mpsc::unbounded_channel();

    fetch_run_with(
        Arc::clone(&fetcher),
        sink.clone(),
        Arc::new(AtomicU64::new(1)),
        1,
        internal_tx,
        "run-1",
        Some(10),
    )
    .await;
    assert_eq!(*fetcher.tail_cursors.lock().expect("lock"), vec![10]);
    assert!(matches!(
        internal_rx.try_recv().expect("RunSeqObserved"),
        InternalEvent::RunSeqObserved { max_seq: 12, .. }
    ));

    // 2. Cold open (`tail_after == None`) on finished run: single `fetch_run_detail`, no drain.
    let cold_page = sample_run_detail(false, &[499, 500], &[500], 900, 5_000);
    let cold_fetcher = Arc::new(FakeRunFetcher::new(vec![Ok(cold_page)], Vec::new()));
    let cold_sink = Arc::new(RecordingSink::new());
    let (cold_tx, _cold_rx) = mpsc::unbounded_channel();
    fetch_run_with(
        Arc::clone(&cold_fetcher),
        cold_sink.clone(),
        Arc::new(AtomicU64::new(1)),
        1,
        cold_tx,
        "run-1",
        None,
    )
    .await;
    assert!(cold_fetcher.tail_cursors.lock().expect("lock").is_empty());
    assert_eq!(cold_sink.snapshot().len(), 1);

    // 3. Error on drain page 2 still emits page 1 without losing collected events.
    let page1 = sample_run_detail(false, &[201, 202], &[500], 1_000, 10_000);
    let err_fetcher = Arc::new(FakeRunFetcher::new(
        Vec::new(),
        vec![Ok(page1), Err("transient timeout".to_owned())],
    ));
    let err_sink = Arc::new(RecordingSink::new());
    let (err_tx, mut err_rx) = mpsc::unbounded_channel();
    fetch_run_with(
        Arc::clone(&err_fetcher),
        err_sink.clone(),
        Arc::new(AtomicU64::new(1)),
        1,
        err_tx,
        "run-1",
        Some(200),
    )
    .await;
    assert_eq!(
        *err_fetcher.tail_cursors.lock().expect("lock"),
        vec![200, 202]
    );
    assert!(matches!(
        err_rx.try_recv().expect("RunSeqObserved"),
        InternalEvent::RunSeqObserved { max_seq: 202, .. }
    ));
    let emitted = err_sink.snapshot();
    assert_eq!(emitted.len(), 1);
    assert!(matches!(
        &emitted[0],
        BackendEvent::RunLoaded { detail, .. } if detail.transcript.len() == 2
    ));
}

#[tokio::test]
async fn fetch_run_does_not_block_on_slow_github_changes() {
    // Simulate a slow `github-changes` fetch blocked forever on `slow_gh_gate` while `fetch_run`
    // completes immediately and emits `RunLoaded`.
    let slow_gh_gate = Arc::new(Notify::new());
    let slow_gh_started = Arc::new(Notify::new());
    let gate_clone = Arc::clone(&slow_gh_gate);
    let started_clone = Arc::clone(&slow_gh_started);
    let gh_task = tokio::spawn(async move {
        started_clone.notify_one();
        gate_clone.notified().await;
    });
    slow_gh_started.notified().await;

    let page = sample_run_detail(true, &[2, 3], &[3], 100, 0);
    let fetcher = Arc::new(FakeRunFetcher::new(Vec::new(), vec![Ok(page)]));
    let sink = Arc::new(RecordingSink::new());
    let (tx, _rx) = mpsc::unbounded_channel();

    // Completes immediately without waiting for `gh_task`.
    tokio::time::timeout(
        std::time::Duration::from_secs(1),
        fetch_run_with(
            fetcher,
            sink.clone(),
            Arc::new(AtomicU64::new(1)),
            1,
            tx,
            "run-1",
            Some(1),
        ),
    )
    .await
    .expect("fetch_run must not block on slow github-changes");

    assert_eq!(sink.snapshot().len(), 1);
    assert!(matches!(
        &sink.snapshot()[0],
        BackendEvent::RunLoaded { .. }
    ));
    assert!(!gh_task.is_finished());
    slow_gh_gate.notify_one();
    gh_task.await.expect("gh task join");
}

struct FakeConvEventsFetcher {
    pages: Mutex<VecDeque<Result<ConversationEventsResponse, String>>>,
    cursors: Mutex<Vec<u64>>,
}

impl FakeConvEventsFetcher {
    fn new(pages: Vec<Result<ConversationEventsResponse, String>>) -> Self {
        Self {
            pages: Mutex::new(pages.into()),
            cursors: Mutex::new(Vec::new()),
        }
    }
}

impl ConversationEventsFetcher for FakeConvEventsFetcher {
    async fn fetch_conversation_events_page(
        &self,
        _id: &str,
        after: u64,
    ) -> Result<ConversationEventsResponse, ApiError> {
        self.cursors.lock().expect("lock").push(after);
        let next = self
            .pages
            .lock()
            .expect("lock")
            .pop_front()
            .expect("unexpected conversation events page request");
        next.map_err(|message| ApiError::Http {
            status: 500,
            code: None,
            message,
        })
    }
}

fn conv_event_range(start: u64, count: usize) -> Vec<ConversationEventEntry> {
    (start..start + count as u64)
        .map(|seq| ConversationEventEntry {
            conversation: "c-1".to_owned(),
            sequence: seq,
            turn: "t-1".to_owned(),
            event: serde_json::json!({ "_tag": "TextOutput", "text": format!("ev-{seq}") }),
        })
        .collect()
}

#[tokio::test]
async fn conversation_events_drain_multiple_full_pages_and_guard_against_loops() {
    // 1. Drains 450 events across 3 pages (200 + 200 + 50).
    let fetcher = FakeConvEventsFetcher::new(vec![
        Ok(ConversationEventsResponse {
            events: conv_event_range(1, 200),
            next: 200,
        }),
        Ok(ConversationEventsResponse {
            events: conv_event_range(201, 200),
            next: 400,
        }),
        Ok(ConversationEventsResponse {
            events: conv_event_range(401, 50),
            next: 450,
        }),
    ]);
    let (events, final_next) = drain_conversation_events_with(&fetcher, "c-1", 0)
        .await
        .expect("drained 3 pages");
    assert_eq!(events.len(), 450);
    assert_eq!(final_next, 450);
    assert_eq!(*fetcher.cursors.lock().expect("lock"), vec![0, 200, 400]);

    // 2. Stops immediately if a broken server returns `next <= after` on a full 200-event page.
    let stuck_fetcher = FakeConvEventsFetcher::new(vec![Ok(ConversationEventsResponse {
        events: conv_event_range(11, 200),
        next: 10,
    })]);
    let (stuck_events, stuck_next) = drain_conversation_events_with(&stuck_fetcher, "c-1", 10)
        .await
        .expect("stops on non-advancing cursor");
    assert_eq!(stuck_events.len(), 200);
    assert_eq!(stuck_next, 10);
    assert_eq!(*stuck_fetcher.cursors.lock().expect("lock"), vec![10]);

    // 3. Respects MAX_CONVERSATION_EVENT_PAGES safety ceiling on an infinite stream.
    struct InfiniteEventsFetcher {
        calls: AtomicUsize,
    }
    impl ConversationEventsFetcher for InfiniteEventsFetcher {
        async fn fetch_conversation_events_page(
            &self,
            _id: &str,
            after: u64,
        ) -> Result<ConversationEventsResponse, ApiError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let next = after + CONVERSATION_EVENTS_PAGE_SIZE as u64;
            Ok(ConversationEventsResponse {
                events: conv_event_range(after + 1, CONVERSATION_EVENTS_PAGE_SIZE),
                next,
            })
        }
    }
    let inf = InfiniteEventsFetcher {
        calls: AtomicUsize::new(0),
    };
    let (capped, capped_next) = drain_conversation_events_with(&inf, "c-1", 0)
        .await
        .expect("capped drain");
    assert_eq!(
        inf.calls.load(Ordering::SeqCst),
        MAX_CONVERSATION_EVENT_PAGES
    );
    assert_eq!(
        capped.len(),
        MAX_CONVERSATION_EVENT_PAGES * CONVERSATION_EVENTS_PAGE_SIZE
    );
    assert_eq!(
        capped_next,
        (MAX_CONVERSATION_EVENT_PAGES * CONVERSATION_EVENTS_PAGE_SIZE) as u64
    );

    // 4. Error on page 2 preserves page 1 events instead of failing the entire read.
    let partial_fetcher = FakeConvEventsFetcher::new(vec![
        Ok(ConversationEventsResponse {
            events: conv_event_range(1, 200),
            next: 200,
        }),
        Err("transient network error".to_owned()),
    ]);
    let (partial_events, partial_next) = drain_conversation_events_with(&partial_fetcher, "c-1", 0)
        .await
        .expect("page 1 preserved");
    assert_eq!(partial_events.len(), 200);
    assert_eq!(partial_next, 200);
}

#[test]
fn validates_github_owner_handles_and_avatar_payloads() {
    for valid in [
        "a",
        "octocat",
        "basaltbytes",
        "Acme-Org-42",
        &"a".repeat(39),
    ] {
        assert!(is_valid_github_owner(valid), "expected `{valid}` valid");
    }
    for invalid in [
        "",
        "-leading",
        "trailing-",
        "owner/repo",
        "../etc",
        "user?size=64",
        "user#frag",
        "user.name",
        "user_name",
        "user name",
        &"a".repeat(40),
    ] {
        assert!(
            !is_valid_github_owner(invalid),
            "expected `{invalid}` invalid"
        );
    }

    let png = b"\x89PNG\r\n\x1a\nfake-png-body";
    assert!(has_image_magic(png));
    assert!(is_valid_avatar_payload(None, png));
    assert!(is_valid_avatar_payload(Some("image/png"), png));

    let jpeg = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
    assert!(is_valid_avatar_payload(None, &jpeg));

    let webp = b"RIFF\x10\x00\x00\x00WEBPVP8 ";
    assert!(is_valid_avatar_payload(None, webp));

    // Rejects empty, SVG, spoofed MIME headers without raster magic, HTML, and oversized payloads.
    assert!(!is_valid_avatar_payload(Some("image/png"), &[]));
    assert!(!is_valid_avatar_payload(Some("image/svg+xml"), b"<svg/>"));
    assert!(!is_valid_avatar_payload(
        Some("image/png"),
        b"<svg xmlns='http://www.w3.org/2000/svg'/>"
    ));
    assert!(!is_valid_avatar_payload(Some("image/svg+xml"), png));
    assert!(!is_valid_avatar_payload(
        Some("text/html"),
        b"<html>404</html>"
    ));
    let too_big = vec![0x89u8; MAX_AVATAR_BYTES + 1];
    assert!(!is_valid_avatar_payload(Some("image/png"), &too_big));

    // Avatar redirect host allowlist accepts ONLY github.com and *.githubusercontent.com.
    for allowed in [
        "github.com",
        "GITHUB.COM",
        "github.com.",
        "avatars.githubusercontent.com",
        "avatars0.githubusercontent.com",
        "objects.githubusercontent.com.",
    ] {
        assert!(
            is_allowed_avatar_redirect_host(allowed),
            "expected redirect host `{allowed}` allowed"
        );
    }
    for blocked in [
        "",
        "githubusercontent.com",
        ".githubusercontent.com",
        "evilgithub.com",
        "evilgithubusercontent.com",
        "github.com.evil.example",
        "127.0.0.1",
        "169.254.169.254",
        "localhost",
    ] {
        assert!(
            !is_allowed_avatar_redirect_host(blocked),
            "expected redirect host `{blocked}` blocked"
        );
    }
}
