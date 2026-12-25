//! The comments that the operator writes on the lines of a diff. They wait here until the operator
//! sends them, and outlive the task page, the instance on screen, and the app itself.

use std::collections::HashMap;

use rune::Tx;
use rune_kit::diff::{DiffState, Side};
use usine_rune_core::api::types::FileChangesScope;
use usine_rune_core::commands::{AppCommand, TaskKey};
pub use usine_rune_core::config::{CommentState, Destination, ReviewKey};
use usine_rune_core::config::{
    DiffSide, ReviewComments, SavedComment, SavedDraft, SavedQuote, SavedReview, SavedTarget,
};
use uuid::Uuid;

use super::quote::{Quote, Selection};
use super::send::Batch;
use super::{Draft, DraftTarget};
use crate::state::AppState;
use crate::ui::task_detail::diff::diff_file_key;

#[derive(Clone, Debug)]
pub struct DiffComment {
    pub id: Uuid,
    pub destination: Destination,
    pub quote: Quote,
    pub text: String,
    pub state: CommentState,
}

impl DiffComment {
    pub fn new(destination: Destination, quote: Quote, text: &str) -> Self {
        Self {
            id: Uuid::new_v4(),
            destination,
            quote,
            text: text.to_owned(),
            state: CommentState::Pending,
        }
    }

    pub fn first_line(&self) -> &str {
        self.text.lines().next().unwrap_or_default()
    }

    /// Whether a run has it. The row of such a comment only says so.
    pub fn is_sent(&self) -> bool {
        matches!(self.state, CommentState::Sent(_))
    }

    /// Whether the operator can edit, delete, or send it.
    pub fn is_open(&self) -> bool {
        !self.is_sent() && self.state != CommentState::Sending
    }

    /// Whether a send of all comments includes it. An unconfirmed comment can have arrived, so
    /// only the operator sends it again.
    pub(super) fn waits(&self) -> bool {
        matches!(self.state, CommentState::Pending | CommentState::Failed(_))
    }

    /// Whether the quote has to stay as the server got it, so that the comment can be found in the
    /// supervisor's conversation. `loaded` says that the conversation was read since.
    fn in_doubt(&self, loaded: bool) -> bool {
        match self.state {
            CommentState::Sending => true,
            CommentState::Unconfirmed => self.destination == Destination::Supervisor && !loaded,
            _ => false,
        }
    }
}

/// The comments on one pull request of a task, in the order the operator added them.
#[derive(Debug, Default)]
pub struct PullComments {
    pub comments: Vec<DiffComment>,
    pub draft: Option<Draft>,
    /// The last deleted comment, and its index before the delete.
    pub deleted: Option<(usize, DiffComment)>,
}

/// One row of the list of comments.
#[derive(Clone, Copy, Debug)]
pub struct Listed<'a> {
    pub comment: &'a DiffComment,
    /// Its lines aren't in the diff.
    pub outdated: bool,
    /// The operator deleted it, and can bring it back.
    pub deleted: bool,
}

impl PullComments {
    pub fn get(&self, id: Uuid) -> Option<&DiffComment> {
        self.comments.iter().find(|comment| comment.id == id)
    }

    pub(super) fn get_mut(&mut self, id: Uuid) -> Option<&mut DiffComment> {
        self.comments.iter_mut().find(|comment| comment.id == id)
    }

    /// The comment that the open box edits.
    pub fn edited(&self) -> Option<&DiffComment> {
        match self.draft.as_ref()?.target {
            DraftTarget::Comment(id) => self.get(id),
            DraftTarget::Lines(_) => None,
        }
    }

    /// The comments that aren't sent, and the deleted one: files in the order of the diff, then
    /// lines by the last one. A comment whose lines are gone comes after those of its file, and
    /// one whose file is gone at the end.
    pub fn listed(&self, diff: &DiffState) -> Vec<Listed<'_>> {
        let deleted = self.deleted.iter().map(|(_, comment)| (comment, true));
        let mut listed: Vec<_> = self
            .comments
            .iter()
            .filter(|comment| !comment.is_sent())
            .map(|comment| (comment, false))
            .chain(deleted)
            .map(|(comment, deleted)| Listed {
                comment,
                outdated: comment.quote.file_in(diff).is_none(),
                deleted,
            })
            .collect();
        listed.sort_by_key(|row| {
            let range = &row.comment.quote.range;
            let file = diff.file_index(&range.path).unwrap_or(usize::MAX);
            (file, row.outdated, range.to)
        });
        listed
    }

    /// Moves the comments to where their lines are in `diff`, whose head commit is `head`. A line
    /// sent to a run goes when the `whole` pull request no longer has its lines. Returns whether
    /// anything changed.
    fn follow(&mut self, diff: &DiffState, head: &str, whole: bool, loaded: bool) -> bool {
        let now = rune::time::system_now();
        let mut changed = false;
        self.comments.retain_mut(|comment| {
            if comment.in_doubt(loaded) {
                return true;
            }
            let before = comment.quote.clone();
            let found = comment.quote.follow(diff, head);
            changed |= comment.quote != before;
            let keep = !comment.is_sent() || (comment.state.fresh(now) && (found || !whole));
            changed |= !keep;
            keep
        });
        if let Some((_, comment)) = &mut self.deleted {
            comment.quote.follow(diff, head);
        }
        if let Some(Draft {
            target: DraftTarget::Lines(Ok(quote)),
            ..
        }) = &mut self.draft
        {
            quote.follow(diff, head);
        }
        changed
    }
}

/// When the text of the open box is written to disk.
#[derive(Debug, Default)]
enum Typed {
    #[default]
    Saved,
    Changed,
    Due(f64),
}

#[derive(Debug, Default)]
pub struct DiffComments {
    pub(super) reviews: HashMap<ReviewKey, PullComments>,
    pub(super) batches: Vec<Batch>,
    /// The destination last used on each task since the app opened.
    pub(super) last_used: HashMap<(String, TaskKey), Destination>,
    pub list_open: bool,
    pub destinations_open: bool,
    typed: Typed,
    save_failed: bool,
    /// The connection that the operator asked to remove.
    removing: Option<String>,
}

fn on_task(key: &ReviewKey, connection: &str, task: &TaskKey) -> bool {
    key.connection == connection && key.repository == task.repository && key.task == task.number
}

fn save_quote(quote: &Quote) -> SavedQuote {
    let range = &quote.range;
    SavedQuote {
        path: range.path.clone(),
        side: match range.side {
            Side::Old => DiffSide::Old,
            Side::New => DiffSide::New,
        },
        from: range.from,
        to: range.to,
        commit: quote.commit.clone(),
        text: quote.text.clone(),
    }
}

fn load_quote(saved: SavedQuote, pull: u64) -> Quote {
    Quote {
        range: Selection {
            path: saved.path,
            side: match saved.side {
                DiffSide::Old => Side::Old,
                DiffSide::New => Side::New,
            },
            from: saved.from,
            to: saved.to,
            pull,
        },
        commit: saved.commit,
        text: saved.text,
    }
}

impl DiffComments {
    pub fn load(saved: ReviewComments) -> Self {
        let review = |saved: SavedReview| {
            let pull = saved.key.pull;
            let comments = saved.comments.into_iter().map(|saved| DiffComment {
                id: saved.id,
                destination: saved.destination,
                quote: load_quote(saved.quote, pull),
                text: saved.text,
                state: saved.state,
            });
            let draft = saved.draft.map(|saved| Draft {
                target: match saved.target {
                    SavedTarget::Comment(id) => DraftTarget::Comment(id),
                    SavedTarget::Lines(quote) => DraftTarget::Lines(Ok(load_quote(quote, pull))),
                },
                input: rune::TextEdit::new(saved.text),
                destination: saved.destination,
            });
            let review = PullComments {
                comments: comments.collect(),
                draft,
                deleted: None,
            };
            (saved.key, review)
        };
        Self {
            reviews: saved.0.into_iter().map(review).collect(),
            ..Self::default()
        }
    }

    pub fn saved(&self) -> ReviewComments {
        let draft = |draft: &Draft| SavedDraft {
            target: match &draft.target {
                DraftTarget::Comment(id) => SavedTarget::Comment(*id),
                DraftTarget::Lines(Ok(quote)) => SavedTarget::Lines(save_quote(quote)),
                // The text comes back with the next box: no diff has these lines without a text.
                DraftTarget::Lines(Err(problem)) => SavedTarget::Lines(save_quote(&Quote {
                    range: problem.range.clone(),
                    commit: String::new(),
                    text: String::new(),
                })),
            },
            text: draft.input.text.clone(),
            destination: draft.destination.clone(),
        };
        let review = |(key, review): (&ReviewKey, &PullComments)| SavedReview {
            key: key.clone(),
            comments: review
                .comments
                .iter()
                .map(|comment| SavedComment {
                    id: comment.id,
                    destination: comment.destination.clone(),
                    quote: save_quote(&comment.quote),
                    text: comment.text.clone(),
                    state: comment.state.clone(),
                })
                .collect(),
            draft: review
                .draft
                .as_ref()
                .filter(|draft| !draft.input.text.trim().is_empty())
                .map(draft),
        };
        let reviews = self.reviews.iter().map(review);
        ReviewComments(
            reviews
                .filter(|review| !review.comments.is_empty() || review.draft.is_some())
                .collect(),
        )
    }

    pub fn get(&self, key: &ReviewKey) -> Option<&PullComments> {
        self.reviews.get(key)
    }

    pub(super) fn of_task<'a>(
        &'a mut self,
        connection: &'a str,
        task: &'a TaskKey,
    ) -> impl Iterator<Item = &'a mut PullComments> {
        let reviews = self.reviews.iter_mut();
        reviews
            .filter(move |(key, _)| on_task(key, connection, task))
            .map(|(_, review)| review)
    }

    pub(super) fn close_page(&mut self) {
        self.list_open = false;
        self.destinations_open = false;
        for review in self.reviews.values_mut() {
            review.deleted = None;
        }
    }

    /// Takes the open box of the task, whichever of its pull requests has it.
    fn take_draft(&mut self, key: &ReviewKey) -> Option<Draft> {
        let task = TaskKey {
            repository: key.repository.clone(),
            number: key.task,
        };
        self.of_task(&key.connection, &task)
            .find_map(|review| review.draft.take())
    }
}

impl AppState {
    fn connection_key(&self) -> String {
        self.effective_connection_id().unwrap_or_default().into()
    }

    pub(super) fn review_key(&self, pull: u64) -> Option<ReviewKey> {
        Some(ReviewKey {
            connection: self.connection_key(),
            project: self.route.active_project()?.to_owned(),
            repository: self.active_task.as_ref()?.key.repository.clone(),
            task: self.active_task.as_ref()?.key.number,
            pull,
        })
    }

    /// Takes the comments that were saved, at the start of the app.
    pub(in crate::state) fn load_comments(&mut self, saved: Option<ReviewComments>) {
        if let Some(saved) = saved {
            self.diff_comments = DiffComments::load(saved);
            self.place_comments();
        }
    }

    pub fn save_comments(&mut self) {
        self.diff_comments.typed = Typed::Saved;
        self.send(AppCommand::SaveReviewComments(self.diff_comments.saved()));
    }

    /// Notes that the text of the open box changed, for [`Self::poll_comments`].
    pub fn comment_typed(&mut self) {
        if matches!(self.diff_comments.typed, Typed::Saved) {
            self.diff_comments.typed = Typed::Changed;
        }
    }

    /// Saves the text of the open box a second after its first change since the last save. Returns
    /// when to look again.
    pub fn poll_comments(&mut self, now: f64) -> Option<f64> {
        match self.diff_comments.typed {
            Typed::Changed => {
                self.diff_comments.typed = Typed::Due(now + 1.0);
                Some(now + 1.0)
            }
            Typed::Due(due) if now >= due => {
                self.save_comments();
                None
            }
            Typed::Saved | Typed::Due(_) => None,
        }
    }

    /// Saves the text of the open box now, if it changed since the last save.
    pub fn flush_comments(&mut self) {
        if !matches!(self.diff_comments.typed, Typed::Saved) {
            self.save_comments();
        }
    }

    pub(in crate::state) fn comments_saved(&mut self, result: Result<(), String>) {
        let failed_before = std::mem::replace(&mut self.diff_comments.save_failed, result.is_err());
        if let Err(error) = result
            && !failed_before
        {
            self.push_toast(format!("Couldn't save your comments: {error}"), true);
        }
    }

    pub(in crate::state) fn removing_connection(&mut self, id: String) {
        self.diff_comments.removing = Some(id);
    }

    /// Drops the comments of a connection once the list of connections shows that it's gone.
    pub(in crate::state) fn forget_removed_connection(&mut self) {
        let Some(id) = self.diff_comments.removing.take() else {
            return;
        };
        if self
            .connections
            .iter()
            .all(|connection| connection.id != id)
        {
            let reviews = &mut self.diff_comments.reviews;
            reviews.retain(|key, _| key.connection != id);
            self.save_comments();
        }
    }

    /// Finds the lines of the comments in the diff on screen again, and shows the notes, the
    /// comments, and the open box under them.
    pub fn place_comments(&mut self) {
        let Some(shown) = self.diff_on_screen() else {
            return;
        };
        let key = shown.key.clone();
        let head = shown.changes.head.clone();
        let whole = shown.scope == FileChangesScope::PullRequestFiles;
        let Some(task) = &mut self.active_task else {
            return;
        };
        let Some(diff) = task.pr_diff_states.get_mut(&key.pull) else {
            return;
        };
        let review = self.diff_comments.reviews.get_mut(&key);
        let changed =
            review.is_some_and(|review| review.follow(diff, &head, whole, task.review.is_ready()));
        let review = self.diff_comments.reviews.get(&key);
        task.review.annotate(key.pull, review, diff);
        if changed {
            self.save_comments();
        }
    }

    /// The comments on the pull request on screen.
    pub fn comments_on_screen(&self) -> Option<&PullComments> {
        self.diff_comments.get(&self.pull_on_screen()?)
    }

    pub(super) fn last_destination(&self, key: &ReviewKey) -> Option<&Destination> {
        let task = TaskKey {
            repository: key.repository.clone(),
            number: key.task,
        };
        let used = &self.diff_comments.last_used;
        used.get(&(key.connection.clone(), task))
    }

    pub(crate) fn review_mut(&mut self) -> Option<&mut PullComments> {
        let key = self.pull_on_screen()?;
        Some(self.diff_comments.reviews.entry(key).or_default())
    }

    /// The text field of the open box.
    pub fn comment_input(&mut self) -> Option<&mut rune::TextEdit> {
        Some(&mut self.review_mut()?.draft.as_mut()?.input)
    }

    /// Opens the box under the selected lines for a comment to `destination`, or moves the open
    /// one there with its text. Without other lines selected, the open box stays where it is and
    /// only gets the destination.
    pub fn open_comment_box(&mut self, destination: Destination) -> bool {
        let Some(shown) = self.diff_on_screen() else {
            return false;
        };
        let key = shown.key.clone();
        let selected = shown.diff.selection().and_then(|range| {
            let lines = Selection::from_diff(shown.diff, range, key.pull)?;
            let head = &shown.changes.head;
            Some(Quote::selected(shown.diff, range.file, lines, head))
        });
        let review = self.diff_comments.reviews.entry(key.clone()).or_default();
        let there = review.box_range().cloned();
        let elsewhere = selected.filter(|lines| {
            let range = match lines {
                Ok(quote) => &quote.range,
                Err(problem) => &problem.range,
            };
            there.as_ref() != Some(range)
        });
        match (elsewhere, &mut review.draft) {
            (None, Some(draft)) => draft.destination = destination,
            (None, None) => return false,
            (Some(lines), _) => {
                // The text of an edit that changed nothing belongs to the comment.
                let unchanged = review.box_is_unchanged();
                let draft = self.diff_comments.take_draft(&key);
                let input = draft.filter(|_| !unchanged).map(|draft| draft.input);
                let review = self.diff_comments.reviews.entry(key).or_default();
                review.draft = Some(Draft {
                    target: DraftTarget::Lines(lines),
                    input: input.unwrap_or_default(),
                    destination,
                });
            }
        }
        if let Some(task) = &mut self.active_task {
            task.review.open = None;
        }
        self.place_comments();
        self.save_comments();
        true
    }

    /// Selects the lines of the open box, or none while the diff doesn't have them, so that
    /// [`Self::open_comment_box`] leaves it in its place.
    pub fn select_box_lines(&mut self) {
        let Some(key) = self.pull_on_screen() else {
            return;
        };
        let review = self.diff_comments.reviews.get(&key);
        let range = review.and_then(PullComments::box_range);
        if let Some(task) = &mut self.active_task
            && let Some(diff) = task.pr_diff_states.get_mut(&key.pull)
        {
            let file = |range: &Selection| Some(range.lines_in(diff.file_index(&range.path)?));
            let lines = range.and_then(file);
            diff.set_selection(lines);
        }
    }

    /// Opens the box in the place of a comment, and selects its lines.
    pub fn edit_comment(&mut self, id: Uuid) -> bool {
        let Some(key) = self.pull_on_screen() else {
            return false;
        };
        let Some(review) = self.diff_comments.reviews.get(&key) else {
            return false;
        };
        let Some(comment) = review.get(id).filter(|comment| comment.is_open()) else {
            return false;
        };
        if !self.can_edit_comment() {
            return false;
        }
        let draft = Draft {
            target: DraftTarget::Comment(id),
            input: rune::TextEdit::new(comment.text.clone()),
            destination: comment.destination.clone(),
        };
        let quote = comment.quote.clone();
        // The lines of an outdated comment are only in the list, so its box opens there.
        self.diff_comments.list_open &= self
            .diff_on_screen()
            .is_some_and(|shown| quote.file_in(shown.diff).is_none());
        self.diff_comments.take_draft(&key);
        let pull = key.pull;
        self.diff_comments.reviews.entry(key).or_default().draft = Some(draft);
        if let Some(task) = &mut self.active_task
            && let Some(diff) = task.pr_diff_states.get_mut(&pull)
        {
            let lines = quote.file_in(diff).map(|file| quote.range.lines_in(file));
            diff.set_selection(lines);
        }
        self.open_file_of(&quote);
        self.place_comments();
        self.save_comments();
        true
    }

    pub fn can_add_comment(&self) -> bool {
        self.comments_on_screen().is_some_and(PullComments::can_add)
    }

    /// Adds the comment of the open box, or saves the one that it edits.
    pub fn add_comment(&mut self) -> bool {
        let Some(review) = self.review_mut().filter(|review| review.can_add()) else {
            return false;
        };
        let Some(draft) = review.draft.take() else {
            return false;
        };
        let text = draft.input.text.trim();
        let destination = draft.destination.clone();
        match draft.target {
            DraftTarget::Lines(Ok(quote)) => {
                let comment = DiffComment::new(draft.destination, quote, text);
                review.comments.push(comment);
            }
            DraftTarget::Lines(Err(_)) => {}
            DraftTarget::Comment(id) => {
                if let Some(comment) = review.get_mut(id) {
                    text.clone_into(&mut comment.text);
                    comment.destination = draft.destination;
                    comment.state = CommentState::Pending;
                }
            }
        }
        if let Some(task) = &self.active_task {
            let task = (self.connection_key(), task.key.clone());
            self.diff_comments.last_used.insert(task, destination);
        }
        self.comments_changed();
        true
    }

    /// Closes the open box, whatever its text.
    pub fn cancel_comment(&mut self) -> bool {
        let closed = self
            .review_mut()
            .and_then(|review| review.draft.take())
            .is_some();
        if closed {
            self.comments_changed();
        }
        closed
    }

    /// Closes the open box if that loses no text.
    pub fn dismiss_comment(&mut self) -> bool {
        self.comments_on_screen()
            .is_some_and(PullComments::box_is_unchanged)
            && self.cancel_comment()
    }

    /// Deletes a comment and keeps it for [`Self::undo_delete`], or takes away a sent line.
    pub fn delete_comment(&mut self, id: Uuid) -> bool {
        let Some(review) = self.review_mut() else {
            return false;
        };
        let deletes =
            |comment: &DiffComment| comment.id == id && (comment.is_open() || comment.is_sent());
        let Some(index) = review.comments.iter().position(deletes) else {
            return false;
        };
        if review.edited().is_some_and(|comment| comment.id == id) {
            review.draft = None;
        }
        let comment = review.comments.remove(index);
        if !comment.is_sent() {
            review.deleted = Some((index, comment));
        }
        self.comments_changed();
        true
    }

    pub fn undo_delete(&mut self) -> bool {
        let Some(review) = self.review_mut() else {
            return false;
        };
        let Some((index, comment)) = review.deleted.take() else {
            return false;
        };
        let index = index.min(review.comments.len());
        review.comments.insert(index, comment);
        self.comments_changed();
        true
    }

    /// Whether the box can open for another comment. It would replace text that the operator typed.
    pub fn can_edit_comment(&self) -> bool {
        self.comments_on_screen()
            .is_some_and(|review| review.draft.is_none() || review.box_is_unchanged())
    }

    pub fn show_comment_list(&mut self, open: bool) {
        self.diff_comments.list_open = open;
        self.diff_comments.destinations_open = false;
    }

    /// Scrolls to the lines of a comment, opens their file, and closes the list.
    pub fn show_comment(&mut self, id: Uuid, tx: &mut Tx) -> bool {
        let Some(shown) = self.diff_on_screen() else {
            return false;
        };
        let comment = self.comments_on_screen().and_then(|review| review.get(id));
        let Some((quote, file)) =
            comment.and_then(|comment| Some((&comment.quote, comment.quote.file_in(shown.diff)?)))
        else {
            return false;
        };
        let (pull, quote) = (shown.key.pull, quote.clone());
        self.open_file_of(&quote);
        let Some(task) = &mut self.active_task else {
            return false;
        };
        let Some(diff) = task.pr_diff_states.get_mut(&pull) else {
            return false;
        };
        diff.scroll_to_line(file, quote.range.first_line(), tx);
        self.show_comment_list(false);
        true
    }

    /// Expands the file of a comment. The diff keeps it open when it loads again.
    fn open_file_of(&mut self, quote: &Quote) {
        let Some(shown) = self.diff_on_screen() else {
            return;
        };
        let pull = shown.key.pull;
        let Some(file) = quote
            .file_in(shown.diff)
            .filter(|file| shown.diff.collapsed(*file))
        else {
            return;
        };
        let changes = shown.changes;
        let toggle = diff_file_key(pull, &changes.base, &changes.head, &quote.range.path);
        let Some(task) = &mut self.active_task else {
            return;
        };
        if !task.expanded_diff_files.remove(&toggle) {
            task.expanded_diff_files.insert(toggle);
        }
        if let Some(diff) = task.pr_diff_states.get_mut(&pull) {
            diff.set_collapsed(file, false);
        }
    }

    /// Shows a change of the comments, and saves it.
    pub(super) fn comments_changed(&mut self) {
        self.diff_comments.destinations_open = false;
        self.diff_comments.list_open &= self.comments_on_screen().is_some_and(|review| {
            review.deleted.is_some() || review.comments.iter().any(|c| !c.is_sent())
        });
        self.place_comments();
        self.save_comments();
    }
}

impl PullComments {
    /// The lines that the open box is under.
    fn box_range(&self) -> Option<&Selection> {
        Some(match &self.draft.as_ref()?.target {
            DraftTarget::Lines(Ok(quote)) => &quote.range,
            DraftTarget::Lines(Err(problem)) => &problem.range,
            DraftTarget::Comment(id) => &self.get(*id)?.quote.range,
        })
    }

    /// Whether a box is open that loses no text when it closes.
    pub(super) fn box_is_unchanged(&self) -> bool {
        self.draft.as_ref().is_some_and(|draft| {
            let text = &draft.input.text;
            text.trim().is_empty() || self.edited().is_some_and(|comment| comment.text == *text)
        })
    }

    fn can_add(&self) -> bool {
        self.draft.as_ref().is_some_and(|draft| {
            !draft.input.text.trim().is_empty()
                && !matches!(draft.target, DraftTarget::Lines(Err(_)))
        })
    }
}
