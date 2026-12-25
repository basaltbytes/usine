//! Replies that end in another order than their reads started. The server resolves pull request 188
//! to task 142, so both reads are for the same task.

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
