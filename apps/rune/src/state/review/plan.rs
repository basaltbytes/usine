//! What can be done with the comments on screen.

use usine_rune_core::config::Destination;
use uuid::Uuid;

use super::DraftTarget;
use super::comments::{CommentState, DiffComment, PullComments};
use super::screen::ShownDiff;
use crate::state::AppState;

/// One row of the list of comments.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Row {
    pub id: Uuid,
    /// Its lines aren't in the diff.
    pub outdated: bool,
    /// The operator deleted it, and can bring it back.
    pub deleted: bool,
}

/// The comments that a send of all of them would put in one message.
#[derive(Clone, Debug)]
pub struct Outgoing {
    pub destination: Destination,
    pub comments: Vec<Uuid>,
    /// Another message is on its way there.
    busy: bool,
}

/// What the rows, the box, the toolbar, and the list show, and what a send does. It is worked out
/// once for each build of the page, and once for each command.
#[derive(Debug, Default)]
pub struct ReviewPlan {
    pub destinations: Vec<Destination>,
    /// The comments that no run has, in the order of the list.
    pub rows: Vec<Row>,
    /// The box holds a new comment, and its lines aren't in the diff.
    pub box_in_list: bool,
    /// The comments that a send of all of them includes, in the order of the diff.
    pub outgoing: Vec<Outgoing>,
    /// Whether comments on the pull request on screen are on their way.
    pub sending: bool,
    pub can_edit: bool,
    /// The comment whose text the open box changes. A delete would lose the change.
    changed: Option<Uuid>,
    /// The comments that can go out now on their own.
    sendable: Vec<Uuid>,
    /// Why the comments to a run can't go out.
    problems: Vec<(Destination, String)>,
}

impl ReviewPlan {
    /// The messages that a send of all comments makes now.
    pub fn messages(&self) -> impl Iterator<Item = &Outgoing> {
        let sends = |message: &&Outgoing| !self.sending && !message.busy;
        self.outgoing.iter().filter(sends)
    }

    pub fn can_send_all(&self) -> bool {
        self.messages().next().is_some()
    }

    pub fn can_delete(&self, id: Uuid) -> bool {
        self.changed != Some(id)
    }

    pub fn can_send(&self, id: Uuid) -> bool {
        self.sendable.contains(&id)
    }

    pub fn problem(&self, destination: &Destination) -> Option<&str> {
        let mut problems = self.problems.iter();
        let (_, problem) = problems.find(|(to, _)| to == destination)?;
        Some(problem)
    }

    fn add(&mut self, comment: &DiffComment, busy: bool) {
        let mut messages = self.outgoing.iter_mut();
        match messages.find(|message| message.destination == comment.destination) {
            Some(message) => message.comments.push(comment.id),
            None => self.outgoing.push(Outgoing {
                destination: comment.destination.clone(),
                comments: vec![comment.id],
                busy,
            }),
        }
    }
}

/// The comments that aren't sent, and the deleted one: files in the order of the diff, then lines
/// by the last one. A comment whose lines are gone comes after those of its file, and one whose
/// file is gone at the end.
fn listed<'a>(review: &'a PullComments, shown: &ShownDiff<'_>) -> Vec<(&'a DiffComment, Row)> {
    let waiting = review.comments.iter().filter(|comment| !comment.is_sent());
    let deleted = review.deleted.iter().map(|(_, comment)| (comment, true));
    let mut listed: Vec<_> = waiting
        .map(|comment| (comment, false))
        .chain(deleted)
        .map(|(comment, deleted)| {
            let row = Row {
                id: comment.id,
                outdated: comment.quote.file_in(shown.diff).is_none(),
                deleted,
            };
            (comment, row)
        })
        .collect();
    listed.sort_by_cached_key(|(comment, row)| {
        let range = &comment.quote.range;
        let file = shown.diff.file_index(&range.path).unwrap_or(usize::MAX);
        (file, row.outdated, range.to)
    });
    listed
}

impl AppState {
    pub fn review_plan(&self) -> ReviewPlan {
        let mut plan = ReviewPlan {
            destinations: self.diff_destinations(),
            can_edit: self.can_edit_comment(),
            ..ReviewPlan::default()
        };
        let Some((key, shown)) = self.pull_on_screen().zip(self.diff_on_screen()) else {
            return plan;
        };
        plan.sending = self.diff_comments.batches.iter().any(|b| b.is_from(&key));
        let Some(review) = self.diff_comments.get(&key) else {
            return plan;
        };
        plan.changed = review.changed_comment();
        plan.box_in_list = matches!(&review.draft, Some(draft) if matches!(draft.target, DraftTarget::Lines(_)))
            && review.box_is_displaced(shown.diff);
        let edited = review.edited().map(|comment| comment.id);
        for (comment, row) in listed(review, &shown) {
            plan.rows.push(row);
            let to = &comment.destination;
            if row.deleted || !comment.is_open() {
                continue;
            }
            if !plan.destinations.contains(to) {
                if plan.problem(to).is_none()
                    && let Some(problem) = self.destination_problem(to)
                {
                    plan.problems.push((to.clone(), problem));
                }
                continue;
            }
            // A comment under edit would go out with its old text.
            if edited == Some(comment.id) {
                continue;
            }
            let mut batches = self.diff_comments.batches.iter();
            let busy = batches.any(|batch| batch.occupies(&key, to));
            if !busy && !self.is_being_confirmed(comment) {
                plan.sendable.push(comment.id);
            }
            if comment.waits() {
                plan.add(comment, busy);
            }
        }
        plan
    }

    /// Whether the conversation that can hold an unconfirmed comment is on its way. A retry before
    /// it arrives can send the comment twice.
    fn is_being_confirmed(&self, comment: &DiffComment) -> bool {
        let task = self.active_task.as_ref();
        matches!(comment.state, CommentState::Unconfirmed(_))
            && comment.destination == Destination::Supervisor
            && task.is_some_and(|task| task.review.is_loading())
    }
}
