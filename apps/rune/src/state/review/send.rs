//! Sends comments: one message for each destination, and one message at a time to each.

use usine_rune_core::api::types::{ConversationView, InterventionTarget};
use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin, InterveneKind, TaskKey};
use usine_rune_core::config::{CommentState, Destination, ReviewKey};
use uuid::Uuid;

use super::comments::{DiffComment, PullComments};
use super::{Lookup, Note};
use crate::state::{AppState, TaskState, TaskTab};

const DISCONNECTED: &str = "The desktop app is disconnected.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    /// Whether the task has a conversation isn't known yet.
    Lookup,
    Sent,
    /// The server has it. The rows wait for the notes that replace them.
    Accepted,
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
            repository: self.key.repository.clone(),
            number: self.key.task,
        }
    }

    /// Whether `destination` is busy for the task of `key`, whose pull requests share the
    /// supervisor's conversation.
    fn occupies(&self, key: &ReviewKey, destination: &Destination) -> bool {
        self.destination == *destination
            && self.key.connection == key.connection
            && self.key.repository == key.repository
            && self.key.task == key.task
    }
}

/// The comments that a send would put in one message.
#[derive(Debug)]
pub struct Outgoing {
    pub destination: Destination,
    pub comments: Vec<Uuid>,
}

impl AppState {
    /// The messages that a send of all comments on screen would make, in the order of the diff.
    pub fn outgoing(&self) -> Vec<Outgoing> {
        let Some(shown) = self.diff_on_screen() else {
            return Vec::new();
        };
        let Some(review) = self.diff_comments.get(&shown.key) else {
            return Vec::new();
        };
        let available = self.diff_destinations();
        let edited = review.edited().map(|comment| comment.id);
        let mut messages: Vec<Outgoing> = Vec::new();
        for row in review.listed(shown.diff) {
            let DiffComment {
                id, destination, ..
            } = row.comment;
            // A comment under edit would go out with its old text.
            if row.deleted
                || !row.comment.waits()
                || edited == Some(*id)
                || !available.contains(destination)
            {
                continue;
            }
            match messages.iter_mut().find(|m| m.destination == *destination) {
                Some(message) => message.comments.push(*id),
                None => messages.push(Outgoing {
                    destination: destination.clone(),
                    comments: vec![*id],
                }),
            }
        }
        messages
    }

    /// Whether comments on the pull request on screen are on their way.
    pub fn sends_comments(&self) -> bool {
        self.pull_on_screen()
            .is_some_and(|key| self.diff_comments.batches.iter().any(|b| b.key == key))
    }

    pub fn takes_message(&self, destination: &Destination) -> bool {
        let Some(key) = self.pull_on_screen() else {
            return false;
        };
        let mut batches = self.diff_comments.batches.iter();
        self.diff_destinations().contains(destination)
            && !batches.any(|batch| batch.occupies(&key, destination))
    }

    pub fn can_send_comments(&self) -> bool {
        !self.sends_comments()
            && self
                .outgoing()
                .iter()
                .any(|message| self.takes_message(&message.destination))
    }

    pub fn can_send_comment(&self, id: Uuid) -> bool {
        self.comments_on_screen()
            .and_then(|review| review.get(id))
            .is_some_and(|comment| comment.is_open() && self.takes_message(&comment.destination))
    }

    pub fn send_comments(&mut self) -> bool {
        if !self.can_send_comments() {
            return false;
        }
        let mut messages = self.outgoing();
        messages.retain(|message| self.takes_message(&message.destination));
        self.send_messages(messages);
        true
    }

    /// Sends one comment, also one that failed or that the server didn't confirm.
    pub fn send_comment(&mut self, id: Uuid) -> bool {
        if !self.can_send_comment(id) {
            return false;
        }
        let comment = self.comments_on_screen().and_then(|review| review.get(id));
        let Some(destination) = comment.map(|comment| comment.destination.clone()) else {
            return false;
        };
        self.send_messages(vec![Outgoing {
            destination,
            comments: vec![id],
        }]);
        true
    }

    fn send_messages(&mut self, messages: Vec<Outgoing>) {
        let Some(key) = self.pull_on_screen() else {
            return;
        };
        let Some(review) = self.diff_comments.reviews.get_mut(&key) else {
            return;
        };
        review.deleted = None;
        for id in messages.iter().flat_map(|message| &message.comments) {
            if let Some(comment) = review.get_mut(*id) {
                comment.state = CommentState::Sending;
            }
        }
        // On disk before the messages go out: after a crash the app then doesn't send them again.
        self.comments_changed();
        let has_conversation = self.active_task.as_ref().is_some_and(|task| {
            task.review.conversation.is_some() || matches!(task.review.lookup, Lookup::Ready(_))
        });
        for Outgoing {
            destination,
            comments,
        } in messages
        {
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
        let sent = self.message_command(request).is_some_and(|command| {
            self.cmd_tx
                .as_ref()
                .is_some_and(|tx| tx.send(command).is_ok())
        });
        if !sent {
            self.review_sent(request, Err(DISCONNECTED.into()));
        }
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
                    project: Some(batch.key.project.clone()),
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

    pub(in crate::state) fn review_sent(
        &mut self,
        request: u64,
        result: Result<Option<ConversationView>, String>,
    ) {
        let batches = &mut self.diff_comments.batches;
        let Some(index) = batches.iter().position(|b| b.request == request) else {
            return;
        };
        let batch = batches.remove(index);
        match result {
            Err(error) => {
                let on_page = self.pull_on_screen().as_ref() == Some(&batch.key);
                self.fail_batch(&batch, &error, on_page);
            }
            Ok(_) if batch.destination != Destination::Supervisor => {
                let sent = CommentState::Sent(rune::time::system_now());
                self.finish_batch(&batch, Some(&sent));
            }
            Ok(created) => {
                let shown = self.shows_files_of(&batch.task());
                if let Some(view) = created {
                    if let Some(task) = self.task_for_update(&batch.task()) {
                        task.set_review(request, Some(&view));
                        if !shown {
                            task.review.leave();
                        }
                    }
                    self.finish_batch(&batch, None);
                } else if shown {
                    let phase = Phase::Accepted;
                    self.diff_comments.batches.push(Batch { phase, ..batch });
                } else {
                    self.finish_batch(&batch, None);
                }
                if shown {
                    self.load_task_review();
                }
            }
        }
    }

    fn fail_batch(&mut self, batch: &Batch, error: &str, on_page: bool) {
        if !on_page {
            self.push_toast(format!("Couldn't send your comments: {error}"), true);
        }
        self.finish_batch(batch, Some(&CommentState::Failed(error.to_owned())));
    }

    fn shows_files_of(&self, key: &TaskKey) -> bool {
        self.active_task
            .as_ref()
            .is_some_and(|task| task.key == *key && task.active_tab == Some(TaskTab::Files))
    }

    /// Gives the comments of a batch their state, or drops those that the supervisor's
    /// conversation holds.
    fn finish_batch(&mut self, batch: &Batch, state: Option<&CommentState>) {
        if let Some(review) = self.diff_comments.reviews.get_mut(&batch.key) {
            match state {
                Some(state) => {
                    for comment in &mut review.comments {
                        if batch.comments.contains(&comment.id) {
                            comment.state = state.clone();
                        }
                    }
                }
                None => review.comments.retain(|c| !batch.comments.contains(&c.id)),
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
                Err(error) => self.review_sent(request, Err(error.to_owned())),
            }
        }
    }

    /// Turns the unconfirmed comments that the conversation holds into its notes.
    pub(super) fn confirm_comments(&mut self) {
        let connection = self
            .effective_connection_id()
            .unwrap_or_default()
            .to_owned();
        let Some(TaskState { key, review, .. }) = &self.active_task else {
            return;
        };
        let arrived = |comment: &DiffComment| {
            comment.state == CommentState::Unconfirmed
                && comment.destination == Destination::Supervisor
                && review.notes.iter().any(|note: &Note| {
                    note.quote.same_as(&comment.quote) && note.question == comment.text
                })
        };
        let mut confirmed = false;
        for PullComments { comments, .. } in self.diff_comments.of_task(&connection, key) {
            let before = comments.len();
            comments.retain(|comment| !arrived(comment));
            confirmed |= comments.len() != before;
        }
        if confirmed {
            self.save_comments();
        }
    }

    /// The connection closed: what the server didn't answer is in doubt.
    pub(in crate::state) fn interrupt_comments(&mut self) {
        for batch in std::mem::take(&mut self.diff_comments.batches) {
            let state = match batch.phase {
                Phase::Accepted => None,
                Phase::Lookup | Phase::Sent => Some(CommentState::Unconfirmed),
            };
            self.finish_batch(&batch, state.as_ref());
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
