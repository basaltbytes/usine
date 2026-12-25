//! Questions attached to the task's pull request diffs.

mod quote;

use std::collections::HashMap;

use rune::TextEdit;
use rune_kit::diff::{Annotation, DiffState, LineRange};
use usine_rune_core::api::types::{ConversationAnchorPayload, ConversationView, TurnStateView};
use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin};

use super::{AppState, TaskState, TaskTab};
use quote::{Quote, Selection, SelectionProblem};

pub const QUESTION: &str = "review-question";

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
    Loading(u64),
    Ready(u64),
    Failed(u64, String),
}

#[derive(Default, Debug)]
enum Draft {
    #[default]
    None,
    Editing {
        selection: Result<Quote, SelectionProblem>,
        input: TextEdit,
        error: Option<String>,
    },
    Sending {
        quote: Quote,
        input: TextEdit,
        request: u64,
    },
}

impl Draft {
    fn edit(&mut self, selection: Result<Quote, SelectionProblem>) -> bool {
        let input = match self {
            Self::None => TextEdit::default(),
            Self::Editing { input, .. } => std::mem::take(input),
            Self::Sending { .. } => return false,
        };
        *self = Self::Editing {
            selection,
            input,
            error: None,
        };
        true
    }

    fn cancel(&mut self) -> bool {
        if !matches!(self, Self::Editing { .. }) {
            return false;
        }
        *self = Self::None;
        true
    }

    fn can_send(&self) -> bool {
        matches!(self, Self::Editing { selection: Ok(_), input, .. } if !input.text.trim().is_empty())
    }

    fn send(&mut self, request: u64) -> Option<String> {
        match std::mem::take(self) {
            Self::Editing {
                selection: Ok(quote),
                input,
                ..
            } if !input.text.trim().is_empty() => {
                let body = quote.message(input.text.trim());
                *self = Self::Sending {
                    quote,
                    input,
                    request,
                };
                Some(body)
            }
            other => {
                *self = other;
                None
            }
        }
    }

    fn fail(&mut self, message: &str) {
        *self = match std::mem::take(self) {
            Self::Sending { quote, input, .. } => Self::Editing {
                selection: Ok(quote),
                input,
                error: Some(message.into()),
            },
            other => other,
        };
    }
}

#[derive(Default, Debug)]
pub struct TaskReview {
    pub conversation: Option<String>,
    pub notes: Vec<Note>,
    pub open: Option<u64>,
    draft: Draft,
    lookup: Lookup,
}

impl TaskReview {
    pub(super) fn leave(&mut self) {
        self.open = None;
        self.lookup = Lookup::Idle;
    }

    /// Takes the question of a page that closes, unless this page has one.
    pub(super) fn take_draft(&mut self, closed: Self) {
        if matches!(self.draft, Draft::None) {
            self.draft = closed.draft;
        }
    }

    pub(super) fn needs_lookup(&self) -> bool {
        matches!(self.lookup, Lookup::Idle)
    }

    pub(super) fn interrupt(&mut self) {
        self.leave();
        self.draft
            .fail("The connection closed before the server confirmed your question.");
    }

    pub fn sending(&self) -> Option<u64> {
        match self.draft {
            Draft::Sending { request, .. } => Some(request),
            _ => None,
        }
    }

    pub fn input(&self) -> Option<&TextEdit> {
        match &self.draft {
            Draft::None => None,
            Draft::Editing { input, .. } | Draft::Sending { input, .. } => Some(input),
        }
    }

    pub fn edit_input(&mut self) -> Option<&mut TextEdit> {
        match &mut self.draft {
            Draft::Editing { input, .. } => Some(input),
            _ => None,
        }
    }

    pub fn selection(&self) -> Option<Result<&Quote, &SelectionProblem>> {
        match &self.draft {
            Draft::None => None,
            Draft::Editing { selection, .. } => Some(selection.as_ref()),
            Draft::Sending { quote, .. } => Some(Ok(quote)),
        }
    }

    pub(super) fn annotate(&self, pull: u64, diff: &mut DiffState) {
        let mut annotations = Vec::new();
        for note in &self.notes {
            let range = &note.quote.range;
            if range.pull == pull
                && let Some(file) = diff.file_index(&range.path)
                && note.quote.matches(diff, file)
            {
                annotations.push(Annotation::new(file, range.last_line(), note.key()));
            }
        }
        if let Some(selection) = self.selection() {
            let range = match selection {
                Ok(q) => &q.range,
                Err(problem) => &problem.range,
            };
            if range.pull == pull
                && let Some(file) = diff.file_index(&range.path)
                && selection.ok().is_none_or(|q| q.matches(diff, file))
            {
                annotations.push(Annotation::new(file, range.last_line(), QUESTION));
            }
        }
        diff.set_annotations(annotations);
    }

    pub fn problem(&self) -> Option<&str> {
        match &self.draft {
            Draft::Editing {
                selection: Err(problem),
                ..
            } => Some(problem.message),
            Draft::Editing {
                error: Some(error), ..
            } => Some(error),
            Draft::Editing { .. } => match &self.lookup {
                Lookup::Failed(_, error) => Some(error),
                _ => None,
            },
            _ => None,
        }
    }

    pub fn can_send(&self) -> bool {
        self.draft.can_send()
            && (self.conversation.is_some() || !matches!(self.lookup, Lookup::Loading(_)))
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
        let Some(diff) = self.pr_diff_states.get_mut(&pull) else {
            return;
        };
        let Some(selection) = Selection::from_diff(diff, range, pull) else {
            return;
        };
        if !self
            .review
            .draft
            .edit(Quote::selected(diff, range.file, selection, head))
        {
            return;
        }
        diff.set_selection(Some(range));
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
        self.review
            .input()
            .is_some_and(|input| input.text.is_empty())
            && self.cancel_question()
    }

    pub fn cancel_question(&mut self) -> bool {
        if !self.review.draft.cancel() {
            return false;
        }
        self.annotate_reviews();
        true
    }

    pub fn set_review(&mut self, request: u64, view: Option<&ConversationView>) {
        self.review.lookup = Lookup::Ready(request);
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
        let request = u64::from(self.review_requests.next().0);
        task.review.lookup = Lookup::Loading(request);
        let cmd = AppCommand::LoadTaskReview {
            request,
            project: project.into(),
            anchor: task.anchor(),
            conversation_id: task.review.conversation.clone(),
        };
        if !self.cmd_tx.as_ref().is_some_and(|tx| tx.send(cmd).is_ok()) {
            task.review.lookup = Lookup::Failed(request, "The desktop app is disconnected.".into());
        }
    }

    pub fn close_task_review(&mut self) {
        if let Some(task) = &mut self.active_task {
            task.review.leave();
        }
        self.send(AppCommand::CloseTaskReview);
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
            Lookup::Loading(id) | Lookup::Ready(id) | Lookup::Failed(id, _) => id,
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
            }
            Err(error) => task.review.lookup = Lookup::Failed(request, error),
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
        if task.review.conversation.is_none() && !matches!(task.review.lookup, Lookup::Ready(_)) {
            self.load_task_review();
            return;
        }
        let Some(view) = &task.task else { return };
        let request = u64::from(self.review_requests.next().0);
        let Some(body) = task.review.draft.send(request) else {
            return;
        };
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
        if !self.cmd_tx.as_ref().is_some_and(|tx| tx.send(cmd).is_ok()) {
            task.review.draft.fail("The desktop app is disconnected.");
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
            .is_some_and(|t| t.review.sending() == Some(request));
        let Some(task) = self.task_for_question(request) else {
            return;
        };
        match result {
            Ok(created) => {
                task.review.draft = Draft::None;
                task.annotate_reviews();
                if let Some(view) = created {
                    task.set_review(request, Some(&view));
                }
                if active {
                    self.load_task_review();
                } else {
                    task.review.leave();
                }
            }
            Err(error) => task.review.draft.fail(&error),
        }
    }
}
