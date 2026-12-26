//! Replies that end in another order than their reads started. The server resolves pull request 188
//! to task 142, so a page under either number shows that task.

use super::late_reads::{Held, serve};
use super::notices::task_with_pull;
use super::reads::notice;
use super::*;
use serde_json::{Value, json};
use std::time::Duration;

const ISSUE: &str = "acme/core#142";
const PULL: &str = "acme/core#188";
/// The page of [`ISSUE`], opened in another case.
const ISSUE_IN_CAPITALS: &str = "Acme/Core#142";

type Internal = mpsc::UnboundedReceiver<InternalEvent>;

fn key(page: &str) -> TaskKey {
    let (repository, number) = page.split_once('#').unwrap();
    TaskKey {
        repository: repository.into(),
        number: number.parse().unwrap(),
    }
}

/// The actor beside a server that leaves the reads of two pages to the test.
struct HeldTask {
    actor: RuntimeActor,
    internal: Internal,
    sink: Arc<RecordingSink>,
    reads: mpsc::UnboundedReceiver<Held>,
}

impl HeldTask {
    async fn start() -> Self {
        Self::serving([
            "/api/views/tasks/acme/core/142",
            "/api/views/tasks/acme/core/188",
        ])
        .await
    }

    async fn in_two_cases() -> Self {
        Self::serving([
            "/api/views/tasks/acme/core/142",
            "/api/views/tasks/Acme/Core/142",
        ])
        .await
    }

    async fn serving(views: [&'static str; 2]) -> Self {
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

    async fn open(&mut self, page: &str) -> Held {
        self.open_with(page, None).await
    }

    async fn open_with(&mut self, page: &str, validator: Option<TaskValidator>) -> Held {
        let TaskKey { repository, number } = key(page);
        let open = AppCommand::OpenTask {
            validator,
            repository,
            number,
        };
        let mut commands = mpsc::unbounded_channel().1;
        self.actor.handle_command(open, &mut commands).await;
        self.next_read(page).await
    }

    async fn next_read(&mut self, page: &str) -> Held {
        let read = tokio::time::timeout(Duration::from_secs(8), self.reads.recv());
        let read = read.await.expect("a read in time").expect("a read");
        let TaskKey { repository, number } = key(page);
        let target = format!("/api/views/tasks/{repository}/{number}");
        assert_eq!(read.request.target, target);
        read
    }

    /// Answers the read of `page`, and handles everything until that read has ended.
    async fn answer(&mut self, read: Held, page: &str, (status, body): (u16, Value)) {
        read.reply(status, body).await;
        let slot = RefreshSlot::Task(key(page));
        loop {
            let event = tokio::time::timeout(Duration::from_secs(8), self.internal.recv());
            let event = event.await.unwrap().unwrap();
            let ended = matches!(&event, InternalEvent::RefreshSlotDone { slot: done, .. } if *done == slot);
            let mut commands = mpsc::unbounded_channel().1;
            self.actor.handle_internal(event, &mut commands).await;
            if ended {
                return;
            }
        }
    }

    /// What each page got from the reads of its task: a head, or an error.
    fn shown(&self) -> Vec<String> {
        let events = self.sink.snapshot().into_iter();
        let shown = events.filter_map(|event| {
            let (page, shown) = match event {
                BackendEvent::TaskLoaded { key, task, .. } => {
                    let mut pulls = task.items.into_iter().filter_map(|item| item.pull_request);
                    (key, pulls.next().unwrap().head)
                }
                BackendEvent::TaskLoadFailed { key, error } => (key, format!("{error:?}")),
                _ => return None,
            };
            Some(format!("{}#{} {shown}", page.repository, page.number))
        });
        shown.collect()
    }

    /// Reads the open page again after a change of the task on the server.
    async fn read_after_a_change(&mut self, revision: u64, page: &str) -> Held {
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::time::resume();
        let changed = notice(revision, "item", ISSUE);
        self.actor.handle_change_notice(changed);
        self.next_read(page).await
    }
}

/// The reply with the task, whose pull request has this head. The status is also the `ETag`.
fn at(head: &str) -> (u16, Value) {
    (200, task_with_pull(head, "pr-open"))
}

fn missing() -> (u16, Value) {
    (404, json!({"code": "usine.item_not_found"}))
}

/// Catches an answer that reaches the other page of the task, or that is lost because the other
/// page has a newer one.
#[tokio::test]
async fn each_page_of_a_task_gets_the_answers_to_its_own_reads() {
    for (first, second) in [
        (at("first"), at("second")),
        (at("first"), missing()),
        (missing(), at("second")),
    ] {
        for in_order in [true, false] {
            let mut task = HeldTask::start().await;
            let issue = task.open(ISSUE).await;
            let pull = task.open(PULL).await;
            let (first, second) = (first.clone(), second.clone());
            if in_order {
                task.answer(issue, ISSUE, first.clone()).await;
                task.answer(pull, PULL, second.clone()).await;
            } else {
                task.answer(pull, PULL, second.clone()).await;
                task.answer(issue, ISSUE, first.clone()).await;
            }
            let shows = |page: &str, (status, _): &(u16, Value), head: &str| match status {
                200 => format!("{page} {head}"),
                _ => format!("{page} NotFound"),
            };
            let mut expected = [
                shows(ISSUE, &first, "first"),
                shows(PULL, &second, "second"),
            ];
            if !in_order {
                expected.reverse();
            }
            assert_eq!(task.shown(), expected);

            // The next read of the open page compares with what that page shows.
            let again = task.read_after_a_change(1, PULL).await;
            let compares = again.request.headers.contains_key("if-none-match");
            assert_eq!(compares, second.0 == 200);
        }
    }
}

/// Catches old code that takes the place of a newer "Task not found" of the same page.
#[tokio::test]
async fn an_older_result_leaves_a_newer_not_found() {
    let mut task = HeldTask::in_two_cases().await;
    let older = task.open(ISSUE_IN_CAPITALS).await;
    let newer = task.open(ISSUE).await;
    task.answer(newer, ISSUE, missing()).await;
    task.answer(older, ISSUE_IN_CAPITALS, at("first")).await;
    assert_eq!(task.shown(), ["acme/core#142 NotFound"]);

    let again = task.read_after_a_change(1, ISSUE).await;
    assert!(!again.request.headers.contains_key("if-none-match"));
}

/// Catches a late error that hides a newer result of the same page, or that takes its validator.
#[tokio::test]
async fn an_older_error_leaves_a_newer_result() {
    for error in [missing(), (503, json!({"message": "Busy"}))] {
        let mut task = HeldTask::in_two_cases().await;
        let older = task.open(ISSUE).await;
        let newer = task.open(ISSUE_IN_CAPITALS).await;
        task.answer(newer, ISSUE_IN_CAPITALS, at("second")).await;
        task.answer(older, ISSUE, error).await;
        assert_eq!(task.shown(), ["Acme/Core#142 second"]);

        let again = task.read_after_a_change(1, ISSUE_IN_CAPITALS).await;
        assert_eq!(again.request.headers["if-none-match"], "\"200\"");
    }
}

/// Catches a page that keeps what an earlier read replied, after the task went back to the head
/// that a running read compares with.
#[tokio::test]
async fn an_unchanged_reply_for_another_snapshot_reads_the_task_again() {
    let mut task = HeldTask::in_two_cases().await;
    let first = task.open(ISSUE).await;
    task.answer(first, ISSUE, at("first")).await;
    let validator = task.actor.active_view.task_validator.clone().unwrap();

    let second = task.open(ISSUE_IN_CAPITALS).await;
    let held = TaskValidator {
        etag: "\"first\"".into(),
        ..validator
    };
    let unchanged = task.open_with(ISSUE, Some(held)).await;
    task.answer(second, ISSUE_IN_CAPITALS, at("second")).await;
    task.answer(unchanged, ISSUE, (304, json!({}))).await;
    let again = task.next_read(ISSUE).await;
    task.answer(again, ISSUE, at("first")).await;
    assert_eq!(
        task.shown(),
        [
            "acme/core#142 first",
            "Acme/Core#142 second",
            "acme/core#142 first"
        ]
    );
}

/// Catches a task that goes on missing after the server finds it again, because the read after the
/// error compares with the page from before it.
#[tokio::test]
async fn a_read_after_an_error_asks_for_the_whole_task() {
    let mut task = HeldTask::start().await;
    let first = task.open(ISSUE).await;
    task.answer(first, ISSUE, at("first")).await;
    for (revision, reply) in [(1, missing()), (2, at("first"))] {
        let read = task.read_after_a_change(revision, ISSUE).await;
        let compares = read.request.headers.contains_key("if-none-match");
        assert_eq!(compares, revision == 1);
        task.answer(read, ISSUE, reply).await;
    }
    assert_eq!(
        task.shown(),
        [
            "acme/core#142 first",
            "acme/core#142 NotFound",
            "acme/core#142 first"
        ]
    );
}
