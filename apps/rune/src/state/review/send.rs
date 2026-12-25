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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    /// Whether the task has a conversation isn't known yet.
    Lookup,
    Sent,
    /// The server has it. The rows wait for the notes that replace them.
    Accepted,
}

/// The state of a comment whose message can have arrived, with this quote.
fn unconfirmed(quote: &Quote) -> CommentState {
    CommentState::Unconfirmed(quote.clone())
}

/// The comments of one message on its way.
#[derive(Debug)]
pub(super) struct Batch {
    request: u64,
    key: ReviewKey,
    destination: Destination,
    comments: Vec<Uuid>,
    phase: Phase,
}

impl Batch {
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
        for id in messages.iter().flat_map(|(_, comments)| comments) {
            if let Some(comment) = review.get_mut(*id) {
                comment.state = CommentState::Sending;
            }
        }
        self.show_changed_comments();
        let has_conversation = self.active_task.as_ref().is_some_and(|task| {
            task.review.conversation.is_some() || matches!(task.review.lookup, Lookup::Ready(_))
        });
        for (destination, comments) in messages {
            let request = u64::from(self.review_requests.next().0);
            let known = has_conversation || destination != Destination::Supervisor;
            self.diff_comments.batches.push(Batch {
                request,
                key: key.clone(),
                destination,
                comments,
                phase: if known { Phase::Sent } else { Phase::Lookup },
            });
            if known {
                self.send_batch(request);
            } else if !self
                .active_task
                .as_ref()
                .is_some_and(|task| task.review.is_loading())
            {
                self.load_task_review();
            }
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
        let message = self.message_command(request).ok_or(DISCONNECTED)?;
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

    fn message_command(&self, request: u64) -> Option<AppCommand> {
        let batch = self
            .diff_comments
            .batches
            .iter()
            .find(|b| b.request == request)?;
        let review = self.diff_comments.get(&batch.key)?;
        let blocks: Vec<_> = batch
            .comments
            .iter()
            .filter_map(|id| review.get(*id))
            .map(|comment| comment.quote.message(&comment.text))
            .collect();
        let body = blocks.join("\n\n");
        let task = self.active_task.as_ref()?;
        Some(match &batch.destination {
            Destination::Run { id, .. } => AppCommand::Intervene {
                run_id: id.clone(),
                attempt_id: self.attempt_to_steer(id)?.to_owned(),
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
                },
                None => AppCommand::CreateConversation {
                    project: Some(batch.key.task.project.clone()),
                    title: Some(
                        format!("Review: {}", task.task.as_ref()?.title)
                            .chars()
                            .take(200)
                            .collect(),
                    ),
                    anchor: Some(task.anchor()),
                    body,
                    uploads: Default::default(),
                    origin: ConversationCreateOrigin::TaskReview(request),
                },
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
                self.finish_batch(&batch, Some(&|_| CommentState::Sent(now)));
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

    fn fail_batch(&mut self, batch: &Batch, error: &str, on_page: bool) {
        if !on_page {
            self.push_toast(format!("Couldn't send your comments: {error}"), true);
        }
        let failed = |_: &Quote| CommentState::Failed(error.to_owned());
        self.finish_batch(batch, Some(&failed));
    }

    fn shows_files_of(&self, key: &TaskKey) -> bool {
        self.active_task
            .as_ref()
            .is_some_and(|task| task.key == *key && task.active_tab == Some(TaskTab::Files))
    }

    /// Gives the comments of a batch the state that `state` makes of the quote in the message, or
    /// drops those that the supervisor's conversation holds.
    fn finish_batch(&mut self, batch: &Batch, state: Option<&dyn Fn(&Quote) -> CommentState>) {
        if let Some(review) = self.diff_comments.reviews.get_mut(&batch.key) {
            match state {
                Some(state) => {
                    for comment in &mut review.comments {
                        if batch.comments.contains(&comment.id) {
                            comment.state = state(&comment.quote);
                        }
                    }
                }
                None => {
                    review.drop_arrived(|comment| batch.comments.contains(&comment.id));
                }
            }
        }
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
        let accepted = |batch: &mut Batch| batch.phase == Phase::Accepted && batch.task() == task;
        for batch in batches.extract_if(.., accepted).collect::<Vec<_>>() {
            self.finish_batch(&batch, None);
        }
        let waiting: Vec<_> = self
            .diff_comments
            .batches
            .iter_mut()
            .filter(|batch| batch.phase == Phase::Lookup && batch.task() == task)
            .map(|batch| {
                batch.phase = Phase::Sent;
                batch.request
            })
            .collect();
        for request in waiting {
            match result {
                Ok(()) => self.send_batch(request),
                Err(error) => self.review_sent(request, ReviewOutcome::Refused(error.to_owned())),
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
            let CommentState::Unconfirmed(sent) = &comment.state else {
                return false;
            };
            comment.destination == Destination::Supervisor
                && notes.iter().any(|note| {
                    note.author == task.member
                        && note.quote.same_as(sent)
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

    /// The connection closed: what the server didn't answer is in doubt.
    pub(in crate::state) fn interrupt_comments(&mut self) {
        for batch in std::mem::take(&mut self.diff_comments.batches) {
            match batch.phase {
                Phase::Accepted => self.finish_batch(&batch, None),
                Phase::Lookup | Phase::Sent => self.finish_batch(&batch, Some(&unconfirmed)),
            }
        }
    }

    /// Settles what can't go on without the **Files** tab of the task.
    fn leave_batches(&mut self) {
        let Some(task) = self.active_task.as_ref().map(|task| task.key.clone()) else {
            return;
        };
        let stays = |batch: &mut Batch| batch.phase != Phase::Sent && batch.task() == task;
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
