//! Reads that started before the operator acted on an entry, and answer after it.

use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;

use super::*;
use crate::api::client::tests::{RecordedRequest, read_http_request};
use crate::commands::{InterveneKind, RunActionKind};

const ATTENTION: &str = "/api/views/attention";
const OVERVIEW: &str = "/api/views/overview";
const DESK: &str = "/api/views/desk";
const MARKS: &str = "/api/runs/run-142/outputs/walkthrough/review";

pub(super) struct Held {
    pub request: RecordedRequest,
    socket: TcpStream,
}

impl Held {
    pub async fn reply(mut self, status: u16, body: Value) {
        let body = body.to_string();
        let response = format!(
            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nETag: \"{status}\"\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        self.socket.write_all(response.as_bytes()).await.unwrap();
    }
}

/// Answers each write with `write`, and leaves the reads of `held` to the test.
pub(super) async fn serve(
    write: u16,
    held: [&'static str; 2],
) -> (String, mpsc::UnboundedReceiver<Held>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let Some(request) = read_http_request(&mut socket).await else {
                continue;
            };
            let target = request.target.clone();
            let request = Held { request, socket };
            if request.request.method != "GET" {
                request.reply(write, json!({ "ok": true })).await;
            } else if !held.contains(&target.as_str()) {
                request.reply(404, json!({})).await;
            } else if tx.send(request).is_err() {
                break;
            }
        }
    });
    (url, rx)
}

fn approve() -> AppCommand {
    AppCommand::RunAction {
        run_id: "run-12".into(),
        action: RunActionKind::Approve,
    }
}

fn lists(sink: &RecordingSink) -> usize {
    let events = sink.snapshot().into_iter();
    let lists = events.filter(|event| {
        matches!(
            event,
            BackendEvent::AttentionLoaded { .. }
                | BackendEvent::OverviewLoaded(_)
                | BackendEvent::DeskLoaded(_)
        )
    });
    lists.count()
}

fn finished(sink: &RecordingSink) -> bool {
    let mut events = sink.snapshot().into_iter();
    events.any(|event| {
        matches!(
            event,
            BackendEvent::RunActionFinished { .. }
                | BackendEvent::AttentionActionFinished { .. }
                | BackendEvent::OperationResult { .. }
        )
    })
}

/// Starts a full read of `slot`, and returns it once the server has the request.
async fn start_read(
    actor: &mut RuntimeActor,
    reads: &mut mpsc::UnboundedReceiver<Held>,
    slot: RefreshSlot,
) -> Held {
    let options = SlotOptions {
        overview_full: slot == RefreshSlot::Overview,
        ..SlotOptions::default()
    };
    actor.dispatch_refresh_slot(slot, options);
    reads.recv().await.expect("read")
}

/// Catches an answer with the review marks that has the number of another read of the same output,
/// so that the app takes marks from before a reset for those after it.
#[tokio::test]
async fn an_answer_with_review_marks_has_the_number_of_its_read() {
    let (url, mut reads) = serve(200, [MARKS; 2]).await;
    let (tx, mut events) = mpsc::unbounded_channel();
    let (mut actor, _internal) = test_actor(Arc::new(EventChannel(tx)));
    actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
    let mut commands = mpsc::unbounded_channel().1;
    let mut held = Vec::new();
    for request_id in [7, 8] {
        let read = AppCommand::LoadWalkthroughReview {
            request_id,
            run_id: "run-142".into(),
            name: "walkthrough".into(),
        };
        actor.handle_command(read, &mut commands).await;
        held.push((request_id, reads.recv().await.expect("read")));
    }
    for (read, held) in held.into_iter().rev() {
        let stamp = format!("read {read}");
        let marks = serde_json::to_value(review_state_with_stamp(&stamp)).unwrap();
        held.reply(200, marks).await;
        let answer = loop {
            if let BackendEvent::WalkthroughReviewLoaded {
                request_id, result, ..
            } = events.recv().await.expect("answer")
            {
                break (request_id, result.unwrap().unwrap().stamp);
            }
        };
        assert_eq!(answer, (read, stamp));
    }
}

/// Catches an entry that an old read brings back after its action succeeded, also when the read
/// that follows fails or the app has no Overview yet, and an old answer that makes the server call
/// the next one unchanged.
#[tokio::test]
async fn a_read_from_before_a_successful_action_is_replaced_and_never_shown() {
    let reset = AppCommand::CallOperation {
        request_id: 1,
        operation: "usine.reset_cycle_budget".into(),
        parameters: serde_json::Map::from_iter([("askId".to_owned(), json!("ask"))]),
        repository: None,
        label: "Reset cycle budget".into(),
    };
    let answer = AppCommand::Intervene {
        run_id: "run-12".into(),
        attempt_id: "att".into(),
        target: None,
        action: InterveneKind::ReturnAnswer,
        review_request: None,
    };
    for command in [approve(), reset, answer] {
        for (slot, old, next) in [
            (RefreshSlot::Attention, ATTENTION, ATTENTION),
            (RefreshSlot::Overview, OVERVIEW, ATTENTION),
            (RefreshSlot::Desk, DESK, DESK),
        ] {
            let case = format!("{command:?}, {slot:?}");
            let (url, mut reads) = serve(200, [old, next]).await;
            let sink = Arc::new(RecordingSink::new());
            let (mut actor, mut internal) = test_actor(sink.clone());
            actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
            let late = start_read(&mut actor, &mut reads, slot.clone()).await;
            assert_eq!(late.request.target, old, "{case}");

            actor.dispatch_mutation(command.clone());
            let mut commands = mpsc::unbounded_channel().1;
            loop {
                let event = internal.recv().await.expect("end of the write");
                let written = matches!(event, InternalEvent::RefreshAfterWrite { .. });
                actor.handle_internal(event, &mut commands).await;
                if written {
                    break;
                }
            }
            assert!(finished(&sink), "{case}: the write waits for the read");

            let need = json!({ "_tag": "ApprovalNeed", "id": "need-12", "runId": "run-12" });
            let old = json!({ "_tag": "Ready", "needsYou": [need], "dismissedNeeds": [need] });
            late.reply(200, old).await;
            let fresh = tokio::select! {
                fresh = reads.recv() => fresh.expect("read after the write"),
                () = async {
                    while let Some(event) = internal.recv().await {
                        actor.handle_internal(event, &mut commands).await;
                    }
                } => unreachable!("the actor keeps its sender"),
            };
            assert_eq!(fresh.request.target, next, "{case}");
            assert!(
                !fresh.request.headers.contains_key("if-none-match"),
                "{case}"
            );
            fresh.reply(503, json!({})).await;
            finish_reads(&mut actor, &mut internal).await;
            assert_eq!(lists(&sink), 0, "{case}: {:?}", sink.snapshot());
            let events = sink.snapshot();
            let without_attention = events.iter().filter_map(|event| match event {
                BackendEvent::OverviewLoadedWithoutAttention(rest) => {
                    Some(rest.needs_you().len() + rest.dismissed_needs().len())
                }
                _ => None,
            });
            let expected = (slot == RefreshSlot::Overview).then_some(0);
            assert_eq!(
                without_attention.collect::<Vec<_>>(),
                Vec::from_iter(expected),
                "{case}"
            );

            let slot = if next == DESK {
                RefreshSlot::Desk
            } else {
                RefreshSlot::Attention
            };
            let retry = start_read(&mut actor, &mut reads, slot).await;
            retry.reply(200, json!({})).await;
            finish_reads(&mut actor, &mut internal).await;
            assert_eq!(lists(&sink), 1, "{case}: {:?}", sink.snapshot());
        }
    }
}

/// Catches a refused action that discards a read, which no refresh would replace.
#[tokio::test]
async fn a_read_from_before_a_refused_action_is_shown() {
    let (url, mut reads) = serve(403, [ATTENTION; 2]).await;
    let sink = Arc::new(RecordingSink::new());
    let (mut actor, mut internal) = test_actor(sink.clone());
    actor.client = Some(Arc::new(UsineClient::new_remote(url, "device").unwrap()));
    let read = start_read(&mut actor, &mut reads, RefreshSlot::Attention).await;
    let ctx = actor.fetch_ctx().unwrap();
    let plan = ctx.execute_mutation(approve(), ActiveView::default()).await;
    assert!(plan.is_empty() && finished(&sink));
    read.reply(200, json!({})).await;
    finish_reads(&mut actor, &mut internal).await;
    assert_eq!(lists(&sink), 1);
}
