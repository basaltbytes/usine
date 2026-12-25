use rune_kit::diff::{LineRange, LineRef, Side};
use serde_json::json;
use usine_rune_core::api::types::{
    AuthMember, ConversationMessageView, ConversationRecord, ConversationStatusView,
    ConversationView, TurnView,
};

use super::{AppState, detail::files_at};

const HEAD: &str = "a91f4c82d1b20e31";

const TIME: &str = "2026-12-08T21:27:00Z";
const QUESTION: &str = "Why do we sort the events before removing duplicates?";
const ANSWER: &str = "The two batches can overlap. Sorting by **sequence and attempt ID** puts duplicates next to each other so that `dedup_by` can remove them.";

pub(super) fn question_box(state: &mut AppState) {
    files_at(state, HEAD);
    state.conversation_status = Some(ConversationStatusView {
        state: "ready".into(),
        reason: None,
        placement: None,
        tools: None,
        refusal: None,
    });
    if let Some(task) = &mut state.active_task {
        task.set_review(0, None);
        task.ask_about_lines(
            188,
            HEAD,
            LineRange {
                file: 0,
                start: LineRef::new(Side::New, 115),
                end: LineRef::new(Side::New, 117),
            },
        );
    }
}

pub(super) fn note(state: &mut AppState) {
    question_box(state);
    let Some(task) = &mut state.active_task else {
        return;
    };
    let Some(Ok(quote)) = task.review.selection() else {
        return;
    };
    let body = quote.message(QUESTION);
    task.cancel_question();
    task.set_review(0, Some(&conversation(&body)));
}

pub(super) fn popover(state: &mut AppState) {
    note(state);
    if let Some(task) = &mut state.active_task {
        task.review.open = Some(1);
    }
}

pub(crate) fn conversation(body: &str) -> ConversationView {
    let message = |sequence, role: &str, body: &str| ConversationMessageView {
        conversation: "review-142".into(),
        sequence,
        role: role.into(),
        body: json!(body),
        format: "markdown".into(),
        created_at: TIME.into(),
        turn: "turn-1".into(),
        automatic: None,
        author: None,
        sources: Vec::new(),
        reports: None,
    };
    ConversationView {
        conversation: ConversationRecord {
            id: "review-142".into(),
            title: "Review: Stream SSE delta updates directly into active transcript".into(),
            scope: json!({"_tag":"Project","project":"core"}),
            anchor: Some(json!({"kind":"task-review","reference":"acme/core#142"})),
            created_by: "operator".into(),
            created_at: TIME.into(),
            place: Default::default(),
        },
        turns: vec![TurnView {
            id: "turn-1".into(),
            conversation: "review-142".into(),
            member: AuthMember {
                id: 1,
                login: "operator".into(),
            },
            message: 1,
            reply: "markdown".into(),
            queued_at: TIME.into(),
            state: json!({"_tag":"Succeeded","startedAt":TIME,"endedAt":TIME}),
            notice: None,
            place: Default::default(),
            ran_on: None,
        }],
        messages: vec![message(1, "member", body), message(2, "supervisor", ANSWER)],
        requests: Vec::new(),
    }
}
