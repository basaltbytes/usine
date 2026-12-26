//! Sends comments: one message for each destination, and one message at a time to each.

use usine_rune_core::api::types::{ConversationView, InterventionTarget};
use usine_rune_core::commands::{
    AppCommand, ConversationCreateOrigin, InterveneKind, ReviewOutcome, ReviewSend, TaskKey,
};
use usine_rune_core::config::{Destination, ReviewKey};
use uuid::Uuid;

use super::comments::{CommentState, DiffComment};
use super::{Lookup, Quote};
use crate::state::{AppState, TaskTab};

const DISCONNECTED: &str = "The desktop app is disconnected.";
const COMPUTER_NOT_READY: &str = "This computer can't take the message yet.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    /// Whether the task has a conversation isn't known yet.
    Lookup,
    Sent,
    /// The server has it. The rows wait for the notes that replace them.
    Accepted,
}

/// The state of a comment after a send, from the quote in the message and the state before it.
type Settle<'a> = dyn Fn(&Quote, &CommentState) -> CommentState + 'a;

/// The state of a comment whose message can have arrived, with this quote.
fn unconfirmed(quote: &Quote, before: &CommentState) -> CommentState {
    before.unconfirmed(quote)
}

/// The comments of one message on its way.
#[derive(Debug)]
pub(super) struct Batch {
    request: u64,
    key: ReviewKey,
    destination: Destination,
    /// Each comment, and its state before this send.
    comments: Vec<(Uuid, CommentState)>,
    phase: Phase,
}

impl Batch {
    fn before(&self, id: Uuid) -> Option<&CommentState> {
        let mut comments = self.comments.iter();
        let (_, before) = comments.find(|(comment, _)| *comment == id)?;
        Some(before)
    }

    /// The state of a comment whose message waits for the lookup, so that no server has it.
    pub(super) fn undispatched(&self, key: &ReviewKey, id: Uuid) -> Option<&CommentState> {
        let waits = self.phase == Phase::Lookup && self.is_from(key);
        self.before(id).filter(|_| waits)
    }

    fn task(&self) -> TaskKey {
        TaskKey {
            repository: self.key.task.repository.clone(),
            number: self.key.task.number,
        }
    }

    /// Whether `destination` is busy for the task of `key`, whose pull requests share the
    /// supervisor's conversation.
    pub(super) fn occupies(&self, key: &ReviewKey, destination: &Destination) -> bool {
        self.destination == *destination && self.key.task == key.task
    }

    pub(super) fn is_from(&self, key: &ReviewKey) -> bool {
        self.key == *key
    }
}

impl AppState {
    pub fn send_comments(&mut self) -> bool {
        let plan = self.review_plan();
        let messages = plan.messages().cloned();
        let messages: Vec<_> = messages
            .map(|message| (message.destination, message.comments))
            .collect();
        let sends = !messages.is_empty();
        self.send_messages(messages);
        sends
    }

    /// Sends one comment, also one that failed or that the server didn't confirm.
    pub fn send_comment(&mut self, id: Uuid) -> bool {
        if !self.review_plan().can_send(id) {
            return false;
        }
        let comment = self.comments_on_screen().and_then(|review| review.get(id));
        let Some(destination) = comment.map(|comment| comment.destination.clone()) else {
            return false;
        };
        self.send_messages(vec![(destination, vec![id])]);
        true
    }

    fn send_messages(&mut self, messages: Vec<(Destination, Vec<Uuid>)>) {
        if messages.is_empty() {
            return;
        }
        let Some(key) = self.pull_on_screen() else {
            return;
        };
        let Some(review) = self.diff_comments.reviews.get_mut(&key) else {
            return;
        };
        review.deleted = None;
        self.show_changed_comments();
        let has_conversation = self.active_task.as_ref().is_some_and(|task| {
            task.review.conversation.is_some() || matches!(task.review.lookup, Lookup::Ready(_))
        });
        for (destination, comments) in messages {
            if has_conversation || destination != Destination::Supervisor {
                self.dispatch(key.clone(), destination, &comments);
                continue;
            }
            self.start_batch(key.clone(), destination, &comments, Phase::Lookup);
            if !self
                .active_task
                .as_ref()
                .is_some_and(|task| task.review.is_loading())
            {
                self.load_task_review();
            }
        }
    }

    /// Shows the comments as on their way. Returns the request of their message, or `None` if none
    /// of them is left.
    fn start_batch(
        &mut self,
        key: ReviewKey,
        destination: Destination,
        comments: &[Uuid],
        phase: Phase,
    ) -> Option<u64> {
        let review = self.diff_comments.reviews.get_mut(&key)?;
        let start = |id: &Uuid| {
            let comment = review.get_mut(*id)?;
            let going = comment.state.sending();
            let before = std::mem::replace(&mut comment.state, going);
            Some((*id, before))
        };
        let comments: Vec<_> = comments.iter().filter_map(start).collect();
        if comments.is_empty() {
            return None;
        }
        let request = u64::from(self.review_requests.next().0);
        self.diff_comments.batches.push(Batch {
            request,
            key,
            destination,
            comments,
            phase,
        });
        Some(request)
    }

    fn dispatch(&mut self, key: ReviewKey, destination: Destination, comments: &[Uuid]) {
        if let Some(request) = self.start_batch(key, destination, comments, Phase::Sent) {
            self.send_batch(request);
        }
    }

    fn send_batch(&mut self, request: u64) {
        if let Err(error) = self.try_send_batch(request) {
            tracing::warn!(request, %error, "Can't send comments on diff lines");
            self.review_sent(request, ReviewOutcome::Refused(error));
        }
    }

    /// Hands the actor the message with the comments as they are now, which it saves first.
    fn try_send_batch(&self, request: u64) -> Result<(), String> {
        let message = self.message_command(request)?;
        let comments = self
            .diff_comments
            .saved()
            .map_err(|error| format!("Couldn't save your comments: {error}"))?;
        let send = AppCommand::SendReview(Box::new(ReviewSend {
            request,
            comments,
            message,
        }));
        let tx = self.cmd_tx.as_ref().ok_or(DISCONNECTED)?;
        tx.send(send).map_err(|_| DISCONNECTED.to_owned())
    }

    fn message_command(&self, request: u64) -> Result<AppCommand, &'static str> {
        let batch = self
            .diff_comments
            .batches
            .iter()
            .find(|b| b.request == request)
            .ok_or(DISCONNECTED)?;
        let review = self.diff_comments.get(&batch.key).ok_or(DISCONNECTED)?;
        let blocks: Vec<_> = batch
            .comments
            .iter()
            .filter_map(|(id, _)| review.get(*id))
            .map(|comment| comment.quote.message(&comment.text))
            .collect();
        let body = blocks.join("\n\n");
        let task = self.active_task.as_ref().ok_or(DISCONNECTED)?;
        Ok(match &batch.destination {
            Destination::Run { id, .. } => AppCommand::Intervene {
                run_id: id.clone(),
                attempt_id: self.attempt_to_steer(id).ok_or(DISCONNECTED)?.to_owned(),
                target: Some(InterventionTarget::Parent),
                action: InterveneKind::Steer(body),
                review_request: Some(request),
            },
            Destination::Supervisor => match &task.review.conversation {
                Some(id) => AppCommand::SendConversationMessage {
                    conversation_id: id.clone(),
                    body,
                    uploads: Default::default(),
                    review_request: Some(request),
                    place: None,
                },
                None => {
                    // The computer can have changed since the send, during the lookup.
                    if self.default_place().is_none() {
                        return Err(COMPUTER_NOT_READY);
                    }
                    let view = task.task.as_ref().ok_or(DISCONNECTED)?;
                    let title = format!("Review: {}", view.title);
                    AppCommand::CreateConversation {
                        project: Some(batch.key.task.project.clone()),
                        title: Some(title.chars().take(200).collect()),
                        anchor: Some(task.anchor()),
                        body,
                        uploads: Default::default(),
                        place: self.default_place_to_start(),
                        origin: ConversationCreateOrigin::TaskReview(request),
                    }
                }
            },
        })
    }

    fn take_batch(&mut self, request: u64) -> Option<Batch> {
        let batches = &mut self.diff_comments.batches;
        let index = batches.iter().position(|b| b.request == request)?;
        Some(batches.remove(index))
    }

    pub(in crate::state) fn review_sent(&mut self, request: u64, outcome: ReviewOutcome) {
        let Some(batch) = self.take_batch(request) else {
            return;
        };
        let on_page = self.pull_on_screen().as_ref() == Some(&batch.key);
        let to_supervisor = batch.destination == Destination::Supervisor;
        let shown = self.shows_files_of(&batch.task());
        match outcome {
            ReviewOutcome::Refused(error) => self.fail_batch(&batch, &error, on_page),
            ReviewOutcome::Unconfirmed(error) => {
                if !on_page {
                    let text = format!("Couldn't confirm that your comments were sent: {error}");
                    self.push_toast(text, true);
                }
                if to_supervisor && shown {
                    self.load_task_review();
                }
                self.finish_batch(&batch, Some(&unconfirmed));
            }
            ReviewOutcome::Accepted if !to_supervisor => {
                let now = rune::time::system_now();
                self.finish_batch(&batch, Some(&|_, _| CommentState::Sent(now)));
            }
            ReviewOutcome::Accepted if shown => {
                let phase = Phase::Accepted;
                self.diff_comments.batches.push(Batch { phase, ..batch });
                self.load_task_review();
            }
            ReviewOutcome::Accepted => self.finish_batch(&batch, None),
        }
    }

    /// The supervisor has the comments, in a conversation that they started.
    pub(in crate::state) fn review_started(&mut self, request: u64, view: &ConversationView) {
        let Some(batch) = self.take_batch(request) else {
            return;
        };
        let shown = self.shows_files_of(&batch.task());
        if let Some(task) = self.task_for_update(&batch.task()) {
            task.set_review(request, Some(view));
            if !shown {
                task.review.leave();
            }
        }
        self.finish_batch(&batch, None);
        if shown {
            self.load_task_review();
        }
    }

    /// Gives the comments of a refused message the error. One that an earlier message can have
    /// brought there stays in doubt, and its row has no place for the error.
    fn fail_batch(&mut self, batch: &Batch, error: &str, on_page: bool) {
        let in_doubt = |state: &CommentState| matches!(state, CommentState::Unconfirmed(_));
        if !on_page || batch.comments.iter().any(|(_, before)| in_doubt(before)) {
            self.push_toast(format!("Couldn't send your comments: {error}"), true);
        }
        let failed = |_: &Quote, before: &CommentState| {
            if in_doubt(before) {
                before.clone()
            } else {
                CommentState::Failed(error.to_owned())
            }
        };
        self.finish_batch(batch, Some(&failed));
    }

    fn shows_files_of(&self, key: &TaskKey) -> bool {
        self.active_task
            .as_ref()
            .is_some_and(|task| task.key.same_as(key) && task.active_tab == Some(TaskTab::Files))
    }

    /// Gives the comments of a batch their new state, or drops those that the supervisor's
    /// conversation holds.
    fn finish_batch(&mut self, batch: &Batch, state: Option<&Settle<'_>>) {
        if let Some(review) = self.diff_comments.reviews.get_mut(&batch.key) {
            match state {
                Some(state) => {
                    for comment in &mut review.comments {
                        if let Some(before) = batch.before(comment.id) {
                            comment.state = state(&comment.quote, before);
                        }
                    }
                }
                None => {
                    review.drop_arrived(|comment| batch.before(comment.id).is_some());
                }
            }
        }
        // The conversation can have loaded while the message was on its way.
        self.confirm_comments();
        self.place_comments();
        self.save_comments();
    }

    /// Goes on with the messages to the supervisor, once the conversation of the task on screen is
    /// known or couldn't be read.
    pub(super) fn review_looked_up(&mut self, result: Result<(), &str>) {
        let Some(task) = self.active_task.as_ref().map(|task| task.key.clone()) else {
            return;
        };
        let batches = &mut self.diff_comments.batches;
        let accepted =
            |batch: &mut Batch| batch.phase == Phase::Accepted && batch.task().same_as(&task);
        for batch in batches.extract_if(.., accepted).collect::<Vec<_>>() {
            self.finish_batch(&batch, None);
        }
        let batches = &mut self.diff_comments.batches;
        let waiting =
            |batch: &mut Batch| batch.phase == Phase::Lookup && batch.task().same_as(&task);
        let waiting: Vec<_> = batches.extract_if(.., waiting).collect();
        if let Err(error) = result {
            for batch in waiting {
                let on_page = self.pull_on_screen().as_ref() == Some(&batch.key);
                self.fail_batch(&batch, error, on_page);
            }
            return;
        }
        for batch in &waiting {
            self.take_back(batch);
        }
        // The conversation can hold a comment that the operator sends again.
        self.confirm_comments();
        for batch in waiting {
            let comments: Vec<_> = batch.comments.iter().map(|(id, _)| *id).collect();
            self.dispatch(batch.key, batch.destination, &comments);
        }
    }

    /// Gives the comments of a message that didn't go out their states before the send.
    fn take_back(&mut self, batch: &Batch) {
        if let Some(review) = self.diff_comments.reviews.get_mut(&batch.key) {
            for (id, before) in &batch.comments {
                if let Some(comment) = review.get_mut(*id) {
                    comment.state = before.clone();
                }
            }
        }
    }

    /// Turns the unconfirmed comments that the conversation holds into its notes.
    pub(super) fn confirm_comments(&mut self) {
        let Some((task, state)) = self.reviewed_task().zip(self.active_task.as_ref()) else {
            return;
        };
        let notes = &state.review.notes;
        let arrived = |comment: &DiffComment| {
            let CommentState::Unconfirmed(quotes) = &comment.state else {
                return false;
            };
            comment.destination == Destination::Supervisor
                && notes.iter().any(|note| {
                    note.author == task.member
                        && quotes.iter().any(|quote| note.quote.same_as(quote))
                        && note.question == comment.text
                })
        };
        let mut confirmed = false;
        for review in self.diff_comments.of_task(&task) {
            confirmed |= review.drop_arrived(arrived);
        }
        if confirmed {
            self.save_comments();
        }
    }

    /// The connection closed: what the server didn't answer is in doubt. A message that waits for
    /// the lookup didn't go out.
    pub(in crate::state) fn interrupt_comments(&mut self) {
        while let Some(batch) = self.diff_comments.batches.pop() {
            match batch.phase {
                Phase::Accepted => self.finish_batch(&batch, None),
                Phase::Lookup => self.finish_batch(&batch, Some(&|_, before| before.clone())),
                Phase::Sent => self.finish_batch(&batch, Some(&unconfirmed)),
            }
        }
    }

    /// Settles what can't go on without the **Files** tab of the task.
    fn leave_batches(&mut self) {
        let Some(task) = self.active_task.as_ref().map(|task| task.key.clone()) else {
            return;
        };
        let stays = |batch: &mut Batch| batch.phase != Phase::Sent && batch.task().same_as(&task);
        let batches = &mut self.diff_comments.batches;
        for batch in batches.extract_if(.., stays).collect::<Vec<_>>() {
            if batch.phase == Phase::Accepted {
                self.finish_batch(&batch, None);
            } else {
                self.fail_batch(&batch, "The conversation didn't load in time.", false);
            }
        }
    }

    /// Closes what the page of a task opened. The operator can't undo a delete after that.
    pub(in crate::state) fn leave_comments(&mut self) {
        self.leave_batches();
        self.diff_comments.close_page();
        self.flush_comments();
    }
}
