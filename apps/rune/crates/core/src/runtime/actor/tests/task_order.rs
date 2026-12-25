//! Replies that end in another order than their reads started. The server resolves pull request 188
//! to task 142, so both reads are for the same task.

use super::late_reads::{Held, serve};
use super::notices::task_with_pull;
use super::reads::notice;
use super::*;
use crate::api::client::tests::{MockResponse, RecordedRequest, spawn_mock_http};
use serde_json::json;
use std::time::Duration;

const ISSUE: u64 = 142;
const PULL: u64 = 188;

type Internal = mpsc::UnboundedReceiver<InternalEvent>;

struct Server {
    /// The head of the pull request, which is also the `ETag` of the task.
    head: Arc<Mutex<&'static str>>,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
}

impl Server {
    fn move_to(&self, head: &'static str) {
        *self.head.lock().unwrap() = head;
    }

    /// The `If-None-Match` of each read of the task under `number`.
    fn validators(&self, number: u64) -> Vec<Option<String>> {
        let target = format!("/api/views/tasks/acme/core/{number}");
        let requests = self.requests.lock().unwrap();
        let reads = requests.iter().filter(|request| request.target == target);
        reads
            .map(|read| read.headers.get("if-none-match").cloned())
            .collect()
    }
}

async fn start() -> (RuntimeActor, Internal, Arc<RecordingSink>, Server) {
    let head = Arc::new(Mutex::new("first"));
    let current = head.clone();
    let (url, requests) = spawn_mock_http(move |request| {
        if !request.target.starts_with("/api/views/tasks/") {
            return MockResponse::json(404, &json!({}));
        }
        let head = *current.lock().unwrap();
        let etag = format!("\"{head}\"");
        if request.headers.get("if-none-match") == Some(&etag) {
            return MockResponse::json(304, &json!({}));
        }
        let mut response = MockResponse::json(200, &task_with_pull(head, "pr-open"));
        response.headers.push(("etag".into(), etag));
        response
    })
    .await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, internal) = test_actor(sink.clone());
    actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
    (actor, internal, sink, Server { head, requests })
}

fn key(number: u64) -> TaskKey {
    TaskKey {
        repository: "acme/core".into(),
        number,
    }
}

/// Holds back the reply to the read of `number`, and handles what comes before it.
async fn hold_reply(
    actor: &mut RuntimeActor,
    internal: &mut Internal,
    number: u64,
) -> InternalEvent {
    loop {
        let event = tokio::time::timeout(Duration::from_secs(8), internal.recv());
        let event = event.await.unwrap().unwrap();
        if matches!(&event, InternalEvent::TaskFetched { requested, .. } if requested.number == number)
        {
            return event;
        }
        deliver(actor, event).await;
    }
}

async fn deliver(actor: &mut RuntimeActor, event: InternalEvent) {
    let mut commands = mpsc::unbounded_channel().1;
    actor.handle_internal(event, &mut commands).await;
}

/// The heads that the page of the task got, in order.
fn shown_heads(sink: &RecordingSink) -> Vec<String> {
    let events = sink.snapshot().into_iter();
    let heads = events.filter_map(|event| match event {
        BackendEvent::TaskLoaded { task, .. } => {
            let mut pulls = task.items.into_iter().filter_map(|item| item.pull_request);
            Some(pulls.next().unwrap().head)
        }
        _ => None,
    });
    heads.collect()
}

fn renames(sink: &RecordingSink) -> usize {
    let events = sink.snapshot().into_iter();
    let renames = events.filter(|event| {
        matches!(event, BackendEvent::TaskRenamed { key, canonical }
            if key.number == PULL && canonical.number == ISSUE)
    });
    renames.count()
}

/// Catches a slow reply for a pull request that puts its task back to an older head, which the next
/// `304 Not Modified` then leaves there.
#[tokio::test]
async fn an_older_reply_for_a_pull_request_leaves_the_newer_task() {
    let (mut actor, mut internal, sink, server) = start().await;
    actor.open_task(key(PULL), None);
    let older = hold_reply(&mut actor, &mut internal, PULL).await;
    server.move_to("second");
    actor.open_task(key(ISSUE), None);
    finish_reads(&mut actor, &mut internal).await;

    deliver(&mut actor, older).await;
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(shown_heads(&sink), ["second"]);
    assert_eq!(renames(&sink), 1);

    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(1)).await;
    actor.handle_change_notice(notice(1, "item", "acme/core#142"));
    finish_reads(&mut actor, &mut internal).await;
    let second = Some("\"second\"".to_owned());
    assert_eq!(server.validators(ISSUE), [None, second]);
    assert_eq!(shown_heads(&sink), ["second"]);
}

/// Catches a page that was opened for the pull request and goes on loading, because its only reply
/// is older than one for the task in a tab that has closed.
#[tokio::test]
async fn a_page_whose_reply_is_too_old_reads_its_task_again() {
    let (mut actor, mut internal, sink, server) = start().await;
    actor.open_task(key(PULL), None);
    let older = hold_reply(&mut actor, &mut internal, PULL).await;
    server.move_to("second");
    actor.open_task(key(ISSUE), None);
    let newer = hold_reply(&mut actor, &mut internal, ISSUE).await;
    deliver(&mut actor, newer).await;

    actor.active_view.enter_task(key(PULL));
    deliver(&mut actor, older).await;
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(renames(&sink), 1);
    assert_eq!(actor.active_view.task, Some(key(ISSUE)));
    assert_eq!(server.validators(ISSUE), [None, None]);
    assert_eq!(shown_heads(&sink), ["second", "second"]);
}

/// Catches a page that keeps what its pull request replied, after the task went back to the head
/// that a running read of it compares with.
#[tokio::test]
async fn an_unchanged_reply_for_another_snapshot_reads_the_task_again() {
    let (mut actor, mut internal, sink, server) = start().await;
    actor.open_task(key(ISSUE), None);
    finish_reads(&mut actor, &mut internal).await;
    let first = actor.active_view.task_validator.clone();

    server.move_to("second");
    actor.open_task(key(PULL), None);
    let pull = hold_reply(&mut actor, &mut internal, PULL).await;
    server.move_to("first");
    actor.open_task(key(ISSUE), first);
    let unchanged = hold_reply(&mut actor, &mut internal, ISSUE).await;

    deliver(&mut actor, pull).await;
    assert_eq!(shown_heads(&sink), ["first", "second"]);
    deliver(&mut actor, unchanged).await;
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(shown_heads(&sink), ["first", "second", "first"]);
}

/// The actor beside a server that leaves the reads of the task and of its pull request to the test.
struct HeldTask {
    actor: RuntimeActor,
    internal: Internal,
    sink: Arc<RecordingSink>,
    reads: mpsc::UnboundedReceiver<Held>,
}

impl HeldTask {
    async fn start() -> Self {
        let views = [
            "/api/views/tasks/acme/core/142",
            "/api/views/tasks/acme/core/188",
        ];
        let (url, reads) = serve(200, views).await;
        let sink = Arc::new(RecordingSink::new());
        let (mut actor, internal) = test_actor(sink.clone());
        actor.client = Some(Arc::new(UsineClient::new(url, "token").unwrap()));
        Self {
            actor,
            internal,
            sink,
            reads,
        }
    }

    async fn open(&mut self, number: u64) -> Held {
        let open = AppCommand::OpenTask {
            validator: None,
            repository: "acme/core".into(),
            number,
        };
        let mut commands = mpsc::unbounded_channel().1;
        self.actor.handle_command(open, &mut commands).await;
        self.next_read(number).await
    }

    async fn next_read(&mut self, number: u64) -> Held {
        let read = tokio::time::timeout(Duration::from_secs(8), self.reads.recv());
        let read = read.await.expect("a read in time").expect("a read");
        assert!(read.request.target.ends_with(&format!("/{number}")));
        read
    }

    /// Answers the read of `number`, and handles everything until that read has ended.
    async fn answer(&mut self, read: Held, number: u64, status: u16, body: serde_json::Value) {
        read.reply(status, body).await;
        loop {
            let event = tokio::time::timeout(Duration::from_secs(8), self.internal.recv());
            let event = event.await.unwrap().unwrap();
            let ended = matches!(&event, InternalEvent::RefreshSlotDone { slot, .. }
                if *slot == RefreshSlot::Task(key(number)));
            deliver(&mut self.actor, event).await;
            if ended {
                return;
            }
        }
    }

    /// What the app got for the page of the task: heads, and the numbers of failed reads.
    fn shown(&self) -> Vec<String> {
        let events = self.sink.snapshot().into_iter();
        let shown = events.filter_map(|event| match event {
            BackendEvent::TaskLoaded { task, .. } => {
                let mut pulls = task.items.into_iter().filter_map(|item| item.pull_request);
                Some(pulls.next().unwrap().head)
            }
            BackendEvent::TaskLoadFailed { key, error } => {
                Some(format!("{} {error:?}", key.number))
            }
            _ => None,
        });
        shown.collect()
    }
}

fn missing() -> serde_json::Value {
    json!({"code": "usine.item_not_found"})
}

/// Catches old code that takes the place of a newer "Task not found".
#[tokio::test]
async fn an_older_result_leaves_a_newer_not_found() {
    let mut task = HeldTask::start().await;
    let older = task.open(PULL).await;
    let newer = task.open(ISSUE).await;
    task.answer(newer, ISSUE, 404, missing()).await;
    task.answer(older, PULL, 200, task_with_pull("first", "pr-open"))
        .await;
    assert_eq!(task.shown(), ["142 NotFound"]);
    assert_eq!(renames(&task.sink), 1);

    let again = task.open(ISSUE).await;
    assert!(!again.request.headers.contains_key("if-none-match"));
    task.answer(again, ISSUE, 200, task_with_pull("second", "pr-open"))
        .await;
    assert_eq!(task.shown(), ["142 NotFound", "second"]);
}

/// Catches a late error that hides a newer result, or that takes the validator of that result.
#[tokio::test]
async fn an_older_error_leaves_a_newer_result() {
    for (status, body) in [(404, missing()), (503, json!({"message": "Busy"}))] {
        let mut task = HeldTask::start().await;
        let older = task.open(ISSUE).await;
        let newer = task.open(PULL).await;
        task.answer(newer, PULL, 200, task_with_pull("second", "pr-open"))
            .await;
        task.answer(older, ISSUE, status, body).await;
        assert_eq!(task.shown(), ["second"]);

        let again = task.next_read(ISSUE).await;
        assert_eq!(again.request.headers["if-none-match"], "\"200\"");
        task.answer(again, ISSUE, 304, json!({})).await;
        assert_eq!(task.shown(), ["second"]);
    }
}

/// Catches an error for the number of a pull request that is shown although its task, which lists
/// it, has a newer result.
#[tokio::test]
async fn an_older_error_for_a_pull_request_leaves_the_newer_task() {
    let mut task = HeldTask::start().await;
    let older = task.open(PULL).await;
    let newer = task.open(ISSUE).await;
    task.answer(newer, ISSUE, 200, task_with_pull("second", "pr-open"))
        .await;
    task.answer(older, PULL, 404, missing()).await;
    assert_eq!(task.shown(), ["second"]);
    assert_eq!(renames(&task.sink), 1);
}

/// Catches an older result that is shown although a later read of the task, under the number of
/// its pull request, failed. The page asks again.
#[tokio::test]
async fn an_older_result_waits_after_a_newer_error_for_its_pull_request() {
    let mut task = HeldTask::start().await;
    let older = task.open(ISSUE).await;
    let newer = task.open(PULL).await;
    let joined = AppCommand::OpenTask {
        validator: None,
        repository: "acme/core".into(),
        number: ISSUE,
    };
    let mut commands = mpsc::unbounded_channel().1;
    task.actor.handle_command(joined, &mut commands).await;
    task.answer(newer, PULL, 404, missing()).await;
    task.answer(older, ISSUE, 200, task_with_pull("first", "pr-open"))
        .await;
    assert_eq!(task.shown(), ["188 NotFound"]);

    let again = task.next_read(ISSUE).await;
    task.answer(again, ISSUE, 200, task_with_pull("second", "pr-open"))
        .await;
    assert_eq!(task.shown(), ["188 NotFound", "second"]);
}

/// Catches a task that goes on missing after the server finds it again, because the read after the
/// error compares with the page from before it.
#[tokio::test]
async fn a_read_after_an_error_asks_for_the_whole_task() {
    let mut task = HeldTask::start().await;
    let first = task.open(ISSUE).await;
    task.answer(first, ISSUE, 200, task_with_pull("first", "pr-open"))
        .await;
    for (revision, status, body) in [
        (1, 404, missing()),
        (2, 200, task_with_pull("first", "pr-open")),
    ] {
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::time::resume();
        let changed = notice(revision, "item", "acme/core#142");
        task.actor.handle_change_notice(changed);
        let read = task.next_read(ISSUE).await;
        let compares = read.request.headers.contains_key("if-none-match");
        assert_eq!(compares, status == 404);
        task.answer(read, ISSUE, status, body).await;
    }
    assert_eq!(task.shown(), ["first", "142 NotFound", "first"]);
}

/// Pull request 188 before it had an issue.
fn only_pull(head: &str) -> serde_json::Value {
    let mut task = task_with_pull(head, "pr-open");
    task["number"] = json!(PULL);
    task["items"].as_array_mut().unwrap().remove(0);
    task
}

impl HeldTask {
    /// Reads the open task again after a change on the server.
    async fn read_after_a_change(&mut self, number: u64) -> Held {
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::time::resume();
        let changed = notice(1, "item", &format!("acme/core#{number}"));
        self.actor.handle_change_notice(changed);
        self.next_read(number).await
    }
}

/// Catches a task that keeps the validator of old code after a newer "Task not found", which came
/// for the number of its pull request.
#[tokio::test]
async fn a_newer_error_for_a_pull_request_ends_the_validator_of_its_task() {
    let mut task = HeldTask::start().await;
    let older = task.open(ISSUE).await;
    let newer = task.open(PULL).await;
    let joined = AppCommand::OpenTask {
        validator: None,
        repository: "acme/core".into(),
        number: ISSUE,
    };
    let mut commands = mpsc::unbounded_channel().1;
    task.actor.handle_command(joined, &mut commands).await;
    task.answer(older, ISSUE, 200, task_with_pull("first", "pr-open"))
        .await;
    task.answer(newer, PULL, 404, missing()).await;
    assert_eq!(task.shown(), ["first", "188 NotFound"]);

    let again = task.read_after_a_change(ISSUE).await;
    assert!(!again.request.headers.contains_key("if-none-match"));
}

/// Catches an open pull request that the runtime goes on reading under its old number, after a
/// prefetch of its new issue answered for both.
#[tokio::test]
async fn a_prefetch_of_the_task_moves_the_reads_of_an_open_pull_request() {
    for loaded in [false, true] {
        let mut task = HeldTask::start().await;
        let pull = task.open(PULL).await;
        let mut waiting = Some(pull);
        if loaded {
            let pull = waiting.take().unwrap();
            task.answer(pull, PULL, 200, only_pull("first")).await;
        }
        let hover = AppCommand::HoverDetail {
            key: crate::commands::DetailKey::Task(key(ISSUE)),
            hovered: true,
        };
        let mut commands = mpsc::unbounded_channel().1;
        task.actor.handle_command(hover, &mut commands).await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_millis(220)).await;
        task.actor.prefetch_hovered();
        tokio::time::resume();
        let prefetch = task.next_read(ISSUE).await;
        task.answer(prefetch, ISSUE, 200, task_with_pull("second", "pr-open"))
            .await;
        assert_eq!(task.actor.active_view.task, Some(key(ISSUE)));

        if let Some(pull) = waiting {
            task.answer(pull, PULL, 200, only_pull("first")).await;
        }
        assert_eq!(task.shown().last().unwrap(), "second");
        let again = task.read_after_a_change(ISSUE).await;
        assert_eq!(again.request.headers["if-none-match"], "\"200\"");
    }
}
