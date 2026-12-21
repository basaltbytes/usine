//! Questions attached to the task's pull request diffs.

mod quote;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use rune::TextEdit;
use rune_kit::diff::{Annotation, DiffState, LineRange};
use usine_rune_core::api::types::{ConversationAnchorPayload, ConversationView, TurnStateView};
use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin};

use super::{AppState, TaskState, TaskTab};
use quote::Quote;

pub const QUESTION: &str = "review-question";

fn request_id() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug)]
pub struct Note {
    pub sequence: u64,
    pub quote: Quote,
    pub question: String,
    pub time: String,
    pub turn: String,
    pub state: TurnStateView,
    pub answer: String,
}

impl Note {
    pub fn key(&self) -> String {
        format!("review-note-{}", self.sequence)
    }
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
        .filter_map(|m| {
            let (quote, question) = Quote::parse(m.markdown_body()?)?;
            let turn = turns.get(&m.turn)?;
            Some(Note {
                sequence: m.sequence,
                quote,
                question: question.into(),
                time: m.created_at.clone(),
                turn: m.turn.clone(),
                state: turn.parsed_state(),
                answer: answers
                    .get(&m.turn)
                    .map(|a| a.join("\n\n"))
                    .unwrap_or_default(),
            })
        })
        .collect();
    notes.sort_by_key(|n| n.sequence);
    notes
}

#[derive(Default, Debug)]
enum Lookup {
    #[default]
    Idle,
    Loading {
        request: u64,
        again: bool,
    },
    Ready,
    Failed(String),
}

#[derive(Default, Debug)]
pub struct TaskReview {
    pub conversation: Option<String>,
    pub notes: Vec<Note>,
    pub open: Option<u64>,
    pub draft: Option<Quote>,
    pub input: TextEdit,
    pub error: Option<String>,
    pub sending: Option<u64>,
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

    pub(super) fn annotate(&self, pull: u64, diff: &mut DiffState) {
        let mut annotations = Vec::new();
        for note in &self.notes {
            let q = &note.quote;
            if q.pull == pull
                && let Some(file) = diff.file_index(&q.path)
                && q.matches(diff, file)
            {
                annotations.push(Annotation::new(file, q.last_line(), note.key()));
            }
        }
        if let Some(q) = &self.draft
            && q.pull == pull
            && let Some(file) = diff.file_index(&q.path)
            && (q.problem().is_some() || q.matches(diff, file))
        {
            annotations.push(Annotation::new(file, q.last_line(), QUESTION));
        }
        diff.set_annotations(annotations);
    }

    pub fn problem(&self) -> Option<&str> {
        if let Some(problem) = self.draft.as_ref().and_then(Quote::problem) {
            Some(problem)
        } else if let Some(error) = self.error.as_deref() {
            Some(error)
        } else if let Lookup::Failed(error) = &self.lookup {
            Some(error)
        } else {
            None
        }
    }

    pub fn can_send(&self) -> bool {
        self.sending.is_none()
            && self.draft.as_ref().is_some_and(|q| q.problem().is_none())
            && !self.input.text.trim().is_empty()
            && (self.conversation.is_some() || !matches!(self.lookup, Lookup::Loading { .. }))
    }
}

impl TaskState {
    fn anchor(&self) -> ConversationAnchorPayload {
        ConversationAnchorPayload::task_review(&self.key.repository, self.key.number)
    }

    fn annotate_reviews(&mut self) {
        for (pull, diff) in &mut self.pr_diff_states {
            self.review.annotate(*pull, diff);
        }
    }

    pub fn ask_about_lines(&mut self, pull: u64, head: &str, range: LineRange) {
        if self.review.sending.is_some() {
            return;
        }
        let Some(diff) = self.pr_diff_states.get_mut(&pull) else {
            return;
        };
        let Some(quote) = Quote::selected(diff, range, pull, head) else {
            return;
        };
        diff.set_selection(Some(range));
        self.review.draft = Some(quote);
        self.review.error = None;
        self.review.open = None;
        self.annotate_reviews();
    }

    pub fn dismiss_review(&mut self) -> bool {
        if self.active_tab != Some(TaskTab::Files) {
            return false;
        }
        if self.review.open.take().is_some() {
            return true;
        }
        if self.review.draft.is_some()
            && self.review.input.text.is_empty()
            && self.review.sending.is_none()
        {
            self.cancel_question();
            return true;
        }
        false
    }

    pub fn cancel_question(&mut self) {
        self.review.draft = None;
        self.review.input = TextEdit::default();
        self.review.error = None;
        self.review.sending = None;
        self.annotate_reviews();
    }

    pub fn set_review(&mut self, view: Option<&ConversationView>) {
        self.review.lookup = Lookup::Ready;
        self.review.conversation = view.map(|v| v.conversation.id.clone());
        self.review.notes = view.map(notes).unwrap_or_default();
        self.annotate_reviews();
    }
}

impl AppState {
    pub fn can_ask_about_lines(&self) -> bool {
        self.route
            .active_project()
            .is_some_and(|p| self.can_converse(Some(p)))
            && self.is_supervisor_ready()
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
        if let Lookup::Loading { again, .. } = &mut task.review.lookup {
            *again = true;
            return;
        }
        let request = request_id();
        task.review.lookup = Lookup::Loading {
            request,
            again: false,
        };
        let cmd = AppCommand::LoadTaskReview {
            request,
            project: project.into(),
            anchor: task.anchor(),
        };
        if !self.cmd_tx.as_ref().is_some_and(|tx| tx.send(cmd).is_ok()) {
            task.review.lookup = Lookup::Failed("The desktop app is disconnected.".into());
        }
    }

    pub(super) fn review_changed(&mut self, id: &str) {
        if self.active_task.as_ref().is_some_and(|task| {
            id.is_empty()
                || task
                    .review
                    .conversation
                    .as_deref()
                    .is_none_or(|cid| cid == id)
        }) {
            self.load_task_review();
        }
    }

    pub(super) fn review_loaded(
        &mut self,
        request: u64,
        result: Result<Option<ConversationView>, String>,
    ) {
        let Some(task) = &mut self.active_task else {
            return;
        };
        let Lookup::Loading {
            request: pending,
            again,
        } = task.review.lookup
        else {
            return;
        };
        if pending != request {
            return;
        }
        match result {
            Ok(view) => task.set_review(view.as_ref()),
            Err(error) => task.review.lookup = Lookup::Failed(error),
        }
        if again {
            self.load_task_review();
        }
    }

    pub fn send_question(&mut self) {
        if !self.can_ask_about_lines() {
            return;
        }
        let Some(project) = self.route.active_project() else {
            return;
        };
        let Some(task) = &mut self.active_task else {
            return;
        };
        if !task.review.can_send() {
            return;
        }
        if task.review.conversation.is_none() && !matches!(task.review.lookup, Lookup::Ready) {
            self.load_task_review();
            return;
        }
        let Some(quote) = &task.review.draft else {
            return;
        };
        let Some(view) = &task.task else { return };
        let Some(body) = quote.message(task.review.input.text.trim()) else {
            return;
        };
        let request = request_id();
        let cmd = if let Some(id) = &task.review.conversation {
            AppCommand::SendConversationMessage {
                conversation_id: id.clone(),
                body,
                uploads: Default::default(),
                review_request: Some(request),
            }
        } else {
            AppCommand::CreateConversation {
                project: Some(project.into()),
                title: Some(
                    format!("Review: {}", view.title)
                        .chars()
                        .take(200)
                        .collect(),
                ),
                anchor: Some(task.anchor()),
                body,
                uploads: Default::default(),
                origin: ConversationCreateOrigin::TaskReview(request),
            }
        };
        if self.cmd_tx.as_ref().is_some_and(|tx| tx.send(cmd).is_ok()) {
            task.review.error = None;
            task.review.sending = Some(request);
        } else {
            task.review.error = Some("The desktop app is disconnected.".into());
        }
    }

    pub(super) fn review_sent(
        &mut self,
        request: u64,
        result: Result<Option<ConversationView>, String>,
    ) {
        let active = self
            .active_task
            .as_ref()
            .is_some_and(|t| t.review.sending == Some(request));
        let Some(task) = self.task_for_question(request) else {
            return;
        };
        match result {
            Ok(created) => {
                task.cancel_question();
                if let Some(view) = created {
                    task.set_review(Some(&view));
                }
                if active {
                    self.load_task_review();
                } else {
                    task.review.leave();
                }
            }
            Err(error) => {
                task.review.sending = None;
                task.review.error = Some(error);
            }
        }
    }
}
