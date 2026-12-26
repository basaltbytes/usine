//! Comments on the lines of a task's pull request diffs, and the answers to them.

pub mod comments;
mod plan;
mod quote;
mod saved;
mod screen;
mod send;

use std::collections::HashMap;

use rune::TextEdit;
use rune_kit::diff::{Annotation, DiffState};
use usine_rune_core::api::types::{ConversationAnchorPayload, ConversationView, TurnStateView};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::config::Destination;
use uuid::Uuid;

use super::{AppState, TaskState, TaskTab};
use comments::PullComments;
pub use plan::ReviewPlan;
pub use quote::{Quote, SelectionProblem};
pub use screen::{ShownDiff, destination_name, destination_target};

/// The keys of the rows under the lines of a diff.
pub const COMMENT_BOX: &str = "review-comment-box";
pub const COMMENT_ROW: &str = "diff-comment-";
pub const DELETED_ROW: &str = "review-comment-deleted";
pub const NOTE_ROW: &str = "review-note-";

/// The message of a note, and the index of its comment there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NoteId {
    pub sequence: u64,
    pub index: usize,
}

impl NoteId {
    pub fn key(self) -> String {
        format!("{NOTE_ROW}{}-{}", self.sequence, self.index)
    }
}

#[derive(Debug)]
pub struct Note {
    pub id: NoteId,
    pub quote: Quote,
    pub question: String,
    /// The ID of the member who wrote it.
    pub author: u64,
    pub time: String,
    pub turn: String,
    pub state: TurnStateView,
    pub answer: String,
}

fn notes(view: &ConversationView) -> Vec<Note> {
    let turns: HashMap<_, _> = view.turns.iter().map(|t| (&t.id, t)).collect();
    let mut answers = HashMap::<_, Vec<_>>::new();
    for message in &view.messages {
        if message.role == "supervisor" {
            answers
                .entry(&message.turn)
                .or_default()
                .push(message.body_text());
        }
    }
    let mut notes: Vec<_> = view
        .messages
        .iter()
        .filter(|m| m.role == "member")
        .filter_map(|m| Some((m, m.markdown_body()?, turns.get(&m.turn)?)))
        .flat_map(|(m, body, turn)| {
            let comments = Quote::parse_all(body).into_iter().enumerate();
            comments.map(move |comment| (m, turn, comment))
        })
        .map(|(m, turn, (index, (quote, question)))| {
            let sequence = m.sequence;
            Note {
                id: NoteId { sequence, index },
                quote,
                question: question.into(),
                author: turn.member.id,
                time: m.created_at.clone(),
                turn: m.turn.clone(),
                state: turn.parsed_state(),
                answer: answers
                    .get(&m.turn)
                    .map(|a| a.join("\n\n"))
                    .unwrap_or_default(),
            }
        })
        .collect();
    notes.sort_by_key(|n| n.id.sequence);
    notes
}

#[derive(Default, Debug)]
enum Lookup {
    #[default]
    Idle,
    Loading(u64),
    Ready(u64),
    Failed(u64),
}

/// The lines that an open box is for, or the comment that it edits.
#[derive(Debug)]
pub enum DraftTarget {
    Lines(Result<Quote, SelectionProblem>),
    Comment(Uuid),
}

/// The open box.
#[derive(Debug)]
pub struct Draft {
    pub target: DraftTarget,
    pub input: TextEdit,
    pub destination: Destination,
}

impl Draft {
    /// Why its lines can't have a comment.
    pub fn problem(&self) -> Option<&'static str> {
        match &self.target {
            DraftTarget::Lines(Err(problem)) => Some(problem.message()),
            _ => None,
        }
    }
}

#[derive(Default, Debug)]
pub struct TaskReview {
    pub conversation: Option<String>,
    pub notes: Vec<Note>,
    pub open: Option<NoteId>,
    lookup: Lookup,
}

impl TaskReview {
    pub(super) fn leave(&mut self) {
        self.open = None;
        self.lookup = Lookup::Idle;
    }

    pub(super) fn needs_lookup(&self) -> bool {
        matches!(self.lookup, Lookup::Idle)
    }

    /// Whether the next message to the supervisor starts the conversation, as far as the app knows.
    fn has_no_conversation(&self) -> bool {
        self.conversation.is_none() && matches!(self.lookup, Lookup::Ready(_))
    }

    fn is_loading(&self) -> bool {
        matches!(self.lookup, Lookup::Loading(_))
    }

    /// Puts under each line its notes, the lines sent to a run, the other comments, and the box.
    fn annotate(&self, pull: u64, review: Option<&PullComments>, diff: &mut DiffState) {
        // A note keeps the lines of its message, which new commits can move.
        let notes = self.notes.iter().filter(|n| n.quote.range.pull == pull);
        let mut annotations: Vec<_> = notes
            .filter_map(|note| {
                let (file, lines) = note.quote.place_in(diff)?;
                Some(Annotation::new(file, lines.last_line(), note.id.key()))
            })
            .collect();
        let mut show = |quote: &Quote, key: String| {
            if quote.range.pull == pull
                && let Some(file) = quote.file_in(diff)
            {
                annotations.push(Annotation::new(file, quote.range.last_line(), key));
            }
        };
        let Some(review) = review else {
            diff.set_annotations(annotations);
            return;
        };
        let row = |id: Uuid| format!("{COMMENT_ROW}{id}");
        for comment in review.comments.iter().filter(|comment| comment.is_sent()) {
            show(&comment.quote, row(comment.id));
        }
        let edited = review.edited().map(|comment| comment.id);
        for index in 0..=review.comments.len() {
            if let Some((at, comment)) = &review.deleted
                && *at.min(&review.comments.len()) == index
            {
                show(&comment.quote, DELETED_ROW.to_owned());
            }
            if let Some(comment) = review.comments.get(index).filter(|c| !c.is_sent()) {
                let key = if edited == Some(comment.id) {
                    COMMENT_BOX.to_owned()
                } else {
                    row(comment.id)
                };
                show(&comment.quote, key);
            }
        }
        match review.draft.as_ref().map(|draft| &draft.target) {
            Some(DraftTarget::Lines(Ok(quote))) => show(quote, COMMENT_BOX.to_owned()),
            Some(DraftTarget::Lines(Err(SelectionProblem { range, .. }))) => {
                if range.pull == pull
                    && let Some(file) = diff.file_index(&range.path)
                {
                    let at = range.last_line();
                    annotations.push(Annotation::new(file, at, COMMENT_BOX));
                }
            }
            Some(DraftTarget::Comment(_)) | None => {}
        }
        diff.set_annotations(annotations);
    }
}

impl TaskState {
    fn anchor(&self) -> ConversationAnchorPayload {
        ConversationAnchorPayload::task_review(&self.key.repository, self.key.number)
    }

    pub fn set_review(&mut self, request: u64, view: Option<&ConversationView>) {
        self.review.lookup = Lookup::Ready(request);
        self.review.conversation = view.map(|v| v.conversation.id.clone());
        self.review.notes = view.map(notes).unwrap_or_default();
    }
}

impl AppState {
    /// Whether the supervisor can receive a comment. Only a conversation that the comment starts
    /// needs a default place, since a reply stays where its conversation is.
    pub fn can_ask_about_lines(&self) -> bool {
        let task = self.active_task.as_ref();
        let starts = task.is_some_and(|task| task.review.has_no_conversation());
        self.route
            .active_project()
            .is_some_and(|p| self.can_converse(Some(p)))
            && self.is_supervisor_ready()
            && (!starts || self.default_place().is_some())
    }

    pub fn load_task_review(&mut self) {
        let Some(project) = self.route.active_project() else {
            return;
        };
        let Some(task) = &mut self.active_task else {
            return;
        };
        if task.active_tab != Some(TaskTab::Files) {
            return;
        }
        let request = u64::from(self.review_requests.next().0);
        task.review.lookup = Lookup::Loading(request);
        let cmd = AppCommand::LoadTaskReview {
            request,
            project: project.into(),
            anchor: task.anchor(),
            conversation_id: task.review.conversation.clone(),
        };
        if !self.cmd_tx.as_ref().is_some_and(|tx| tx.send(cmd).is_ok()) {
            let error = "The desktop app is disconnected.";
            task.review.lookup = Lookup::Failed(request);
            self.review_looked_up(Err(error));
        }
    }

    /// Leaves the **Files** tab of the task on screen.
    pub fn close_task_review(&mut self) {
        self.leave_comments();
        if let Some(task) = &mut self.active_task {
            task.review.leave();
        }
        self.send(AppCommand::CloseTaskReview);
    }

    /// Closes one thing over or in the diff for a press on Escape: a note, the list of comments,
    /// or a box, unless that loses text.
    pub fn dismiss_review(&mut self) -> bool {
        if self.files_on_screen().is_none() {
            return false;
        }
        let note = self.active_task.as_mut().and_then(|t| t.review.open.take());
        if note.is_some() {
            return true;
        }
        if self.diff_comments.list_open {
            self.show_comment_list(false);
            return true;
        }
        self.dismiss_comment()
    }

    pub(super) fn review_loaded(
        &mut self,
        request: u64,
        result: Result<Option<ConversationView>, String>,
    ) {
        let Some(task) = &mut self.active_task else {
            return;
        };
        let pending = match task.review.lookup {
            Lookup::Idle => return,
            Lookup::Loading(id) | Lookup::Ready(id) | Lookup::Failed(id) => id,
        };
        if pending != request {
            return;
        }
        match result {
            Ok(view) => {
                let previous = task.review.conversation.take();
                task.set_review(request, view.as_ref());
                if task.review.conversation != previous {
                    let id = task.review.conversation.clone();
                    self.send(AppCommand::SetTaskReviewConversation(id));
                }
                self.review_looked_up(Ok(()));
            }
            Err(error) => {
                task.review.lookup = Lookup::Failed(request);
                self.review_looked_up(Err(&error));
            }
        }
        self.place_comments();
    }
}
