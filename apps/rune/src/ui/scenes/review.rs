use rune::TextEdit;
use rune_kit::diff::{LineRange, LineRef, Side};
use serde_json::json;
use usine_rune_core::api::types::{
    AuthMember, ConversationMessageView, ConversationRecord, ConversationStatusView,
    ConversationView, FileChangesScope, FilePatchView, TurnView,
};
use usine_rune_core::config::Destination;

use super::{AppState, sample_run_summary, scene_task_files};
use crate::state::review::comments::CommentState;

/// The member who writes the comments.
pub(crate) const MEMBER: u64 = 1;

const TIME: &str = "2026-12-08T21:27:00Z";
const QUESTION: &str = "Why do we sort the events before removing duplicates?";
const ANSWER: &str = "The two batches can overlap. Sorting by **sequence and attempt ID** puts duplicates next to each other so that `dedup_by` can remove them.";

/// The file of a comment in these scenes, by its index in the diff.
const REDUCER: usize = 0;
const TEST: usize = 1;

const WHY_SORT: &str = "Why do we sort here? The events arrive in order.";
const LONG: &str = "The three calls walk the whole list on every update. A session with ten thousand events gets slow. Insert each incoming event at its place instead: find it with a binary search on the sequence number, and skip the event when one with the same sequence and attempt is there. Keep the order for events that share a sequence number, because the transcript groups them by attempt.";
const COVER: &str = "Also cover two attempts that share a sequence number.";

fn supervisor() -> Destination {
    Destination::Supervisor
}

fn run_144() -> Destination {
    Destination::Run {
        id: "run-144".into(),
        name: "implement #142".into(),
    }
}

/// [`files_before_session`] with a member who signed in.
pub(crate) fn files(state: &mut AppState) {
    files_before_session(state);
    state.identify_author(Some(MEMBER));
}

/// The loaded diff, a supervisor that is ready, and a run that works on the task.
pub(crate) fn files_before_session(state: &mut AppState) {
    scene_task_files(state);
    state.conversation_status = Some(ConversationStatusView {
        state: "ready".into(),
        reason: None,
        placement: None,
        tools: None,
        refusal: None,
    });
    if let Some(task) = &mut state.active_task {
        task.set_review(0, None);
        if let Some(view) = &mut task.task {
            let run = sample_run_summary("run-144", "core/implement", "Running");
            view.runs.insert(0, run);
        }
    }
}

pub(crate) fn select(state: &mut AppState, file: usize, from: u32, to: u32) {
    let task = state.active_task.as_mut();
    if let Some(diff) = task.and_then(|task| task.pr_diff_states.get_mut(&188)) {
        diff.set_selection(Some(LineRange {
            file,
            start: LineRef::new(Side::New, from),
            end: LineRef::new(Side::New, to),
        }));
    }
}

/// Writes a comment as the operator does, and leaves no lines selected.
pub(crate) fn comment(
    state: &mut AppState,
    (file, from, to): (usize, u32, u32),
    destination: Destination,
    text: &str,
) {
    select(state, file, from, to);
    state.open_comment_box(destination);
    if let Some(input) = state.comment_input() {
        *input = TextEdit::new(text);
    }
    state.add_comment();
    let task = state.active_task.as_mut();
    if let Some(diff) = task.and_then(|task| task.pr_diff_states.get_mut(&188)) {
        diff.set_selection(None);
    }
}

/// Loads the files again after `edit` of the patch of the first one.
pub(crate) fn push(state: &mut AppState, edit: impl Fn(&str) -> String) {
    if let Some(task) = &mut state.active_task
        && let Some(changes) = task.pr_files.values_mut().find_map(|c| c.data.as_mut())
    {
        if let FilePatchView::Text { text, .. } = &mut changes.files[REDUCER].patch {
            *text = edit(text);
        }
        let changes = changes.clone();
        let whole = FileChangesScope::PullRequestFiles;
        let key = (188, whole, changes.base.clone(), changes.head.clone());
        task.sync_pr_diff_state(key, &changes);
    }
    state.place_comments();
}

pub(super) fn line_hover(state: &mut AppState) {
    files(state);
    select(state, REDUCER, 115, 117);
    rune::scene_hover("df0.n116");
}

pub(super) fn comment_box(state: &mut AppState) {
    files(state);
    select(state, REDUCER, 115, 117);
    state.open_comment_box(run_144());
}

/// The box is higher than in [`comment_box`], so that a low window has room for its menu.
pub(super) fn comment_destination(state: &mut AppState) {
    files(state);
    select(state, REDUCER, 114, 114);
    state.open_comment_box(run_144());
    state.diff_comments.destinations_open = true;
}

pub(super) fn comments_pending(state: &mut AppState) {
    files(state);
    comment(state, (REDUCER, 115, 115), run_144(), WHY_SORT);
    comment(state, (REDUCER, 115, 117), run_144(), LONG);
    comment(state, (TEST, 6, 6), run_144(), COVER);
}

pub(super) fn comments_mixed(state: &mut AppState) {
    files(state);
    comment(state, (REDUCER, 115, 115), supervisor(), WHY_SORT);
    comment(state, (REDUCER, 115, 117), run_144(), LONG);
    comment(state, (TEST, 6, 6), run_144(), COVER);
}

pub(super) fn comments_list(state: &mut AppState) {
    comments_mixed(state);
    push(state, |patch| patch.replace("dedup_by(", "dedup_by_key("));
    comment(
        state,
        (REDUCER, 114, 114),
        supervisor(),
        "Say in a comment that this keeps the order.",
    );
    state.show_comment_list(true);
}

pub(super) fn comment_deleted(state: &mut AppState) {
    comments_pending(state);
    let first = state.comments_on_screen().map(|r| r.comments[0].id);
    if let Some(id) = first {
        state.delete_comment(id);
    }
}

pub(super) fn comments_failed(state: &mut AppState) {
    files(state);
    comment(state, (REDUCER, 115, 115), run_144(), WHY_SORT);
    let review = Destination::Run {
        id: "run-145".into(),
        name: "review #142".into(),
    };
    comment(state, (TEST, 6, 6), review, COVER);
    if let Some(review) = state.review_mut() {
        review.comments[0].state = CommentState::Failed("The run can't take a message now.".into());
    }
    if let Some(view) = state.active_task.as_mut().and_then(|t| t.task.as_mut()) {
        let run = sample_run_summary("run-145", "core/review", "Succeeded");
        view.runs.insert(0, run);
    }
}

pub(super) fn comments_sent(state: &mut AppState) {
    note(state);
    comment(state, (REDUCER, 115, 115), run_144(), LONG);
    if let Some(review) = state.review_mut() {
        review.comments[0].state = CommentState::Sent(rune::time::system_now());
    }
    state.place_comments();
}

pub(crate) fn note(state: &mut AppState) {
    files(state);
    comment(state, (REDUCER, 115, 117), supervisor(), QUESTION);
    let Some(comment) = state.review_mut().and_then(|review| review.comments.pop()) else {
        return;
    };
    let body = comment.quote.message(&comment.text);
    if let Some(task) = &mut state.active_task {
        task.set_review(0, Some(&conversation(&body)));
    }
    state.place_comments();
}

pub(super) fn popover(state: &mut AppState) {
    note(state);
    if let Some(task) = &mut state.active_task {
        task.review.open = task.review.notes.first().map(|note| note.id);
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
                id: MEMBER,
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
