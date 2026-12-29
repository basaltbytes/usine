//! The comments that the operator writes on the lines of a diff. They wait here until the operator
//! sends them, and outlive the task page, the instance on screen, and the app itself. Each belongs
//! to an instance and to the member who wrote it there.

use std::collections::HashMap;

use rune::Tx;
use rune_kit::diff::DiffState;
use usine_rune_core::api::types::FileChangesScope;
use usine_rune_core::commands::{AppCommand, TaskKey};
pub use usine_rune_core::config::{Destination, ReviewKey};
use usine_rune_core::config::{InstanceRef, ReviewComments, ReviewedTask, SavedConnection};
use uuid::Uuid;

use super::quote::{Quote, Selection};
use super::send::Batch;
use super::{Draft, DraftTarget, SelectionProblem};
use crate::state::AppState;
use crate::ui::task_detail::diff::diff_file_key;

pub type CommentState = usine_rune_core::config::CommentState<Quote>;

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

    fn is_sending(&self) -> bool {
        matches!(self.state, CommentState::Sending(_))
    }

    /// Whether the operator can edit, delete, or send it.
    pub fn is_open(&self) -> bool {
        !self.is_sent() && !self.is_sending()
    }

    /// Whether a send of all comments includes it. An unconfirmed comment can have arrived, so
    /// only the operator sends it again.
    pub(super) fn waits(&self) -> bool {
        matches!(self.state, CommentState::Pending | CommentState::Failed(_))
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

    /// Moves the comments to where their lines are in `diff`, whose head commit is `head`, except
    /// those on their way, which keep the quote that the message has. A line sent to a run goes when
    /// the `whole` pull request no longer has its lines. Returns whether anything changed.
    fn follow(&mut self, diff: &DiffState, head: &str, whole: bool) -> bool {
        let now = rune::time::system_now();
        let mut changed = false;
        let before = self.comments.len();
        self.comments.retain_mut(|comment| {
            if comment.is_sending() {
                return true;
            }
            let before = comment.quote.clone();
            let found = comment.quote.follow(diff, head);
            changed |= comment.quote != before;
            !comment.is_sent() || (comment.state.fresh(now) && (found || !whole))
        });
        let dropped = before - self.comments.len();
        if dropped > 0 {
            changed = true;
            tracing::info!(dropped, "Dropped lines sent to runs that are old or gone");
        }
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

/// The member who signed in to an instance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Author {
    pub(super) instance: InstanceRef,
    pub(super) member: u64,
}

/// A connection that the operator asked to remove.
#[derive(Debug)]
struct Removal {
    connection: String,
    instance: InstanceRef,
}

#[derive(Debug, Default)]
pub struct DiffComments {
    /// Whose comments the app shows and sends: none until the session is known.
    pub(super) author: Option<Author>,
    pub(super) reviews: HashMap<ReviewKey, PullComments>,
    pub(super) batches: Vec<Batch>,
    /// The destination last used on each task since the app opened.
    pub(super) last_used: HashMap<ReviewedTask, Destination>,
    pub list_open: bool,
    pub destinations_open: bool,
    typed: Typed,
    save_failed: bool,
    removing: Option<Removal>,
}

impl DiffComments {
    pub fn get(&self, key: &ReviewKey) -> Option<&PullComments> {
        self.reviews.get(key)
    }

    /// Whether a box that is open on the task of the page `key` has text that no comment has.
    pub(in crate::state) fn has_typed_box(&self, key: &TaskKey) -> bool {
        self.typed_boxes(key).next().is_some()
    }

    /// The texts of the boxes that are open on the task of the page `key`, without those that a
    /// comment has.
    pub(in crate::state) fn typed_boxes(&self, key: &TaskKey) -> impl Iterator<Item = &str> {
        let author = self.author.as_ref();
        let reviews = self
            .reviews
            .iter()
            .filter(move |(ReviewKey { task, .. }, review)| {
                task.number == key.number
                    && task.repository.eq_ignore_ascii_case(&key.repository)
                    && author.is_some_and(|author| {
                        task.member == author.member && task.instance == author.instance
                    })
                    && !review.box_is_unchanged()
            });
        reviews.filter_map(|(_, review)| Some(review.draft.as_ref()?.input.text.as_str()))
    }

    pub(super) fn of_task<'a>(
        &'a mut self,
        task: &'a ReviewedTask,
    ) -> impl Iterator<Item = &'a mut PullComments> {
        let reviews = self.reviews.iter_mut();
        reviews
            .filter(move |(key, _)| key.task == *task)
            .map(|(_, review)| review)
    }

    pub(super) fn close_page(&mut self) {
        self.list_open = false;
        self.destinations_open = false;
        for review in self.reviews.values_mut() {
            review.deleted = None;
        }
    }
}

impl AppState {
    /// The task on screen, once the app knows who reviews it and where.
    pub(super) fn reviewed_task(&self) -> Option<ReviewedTask> {
        let Author { instance, member } = self.diff_comments.author.clone()?;
        let page = self.active_task.as_ref()?;
        // The server's spelling, so that a page opened in another case has the same comments.
        let spelled = page.task.as_ref().map(|task| &task.repository);
        let spelled = spelled.filter(|name| name.eq_ignore_ascii_case(&page.key.repository));
        Some(ReviewedTask {
            instance,
            member,
            project: self.route.active_project()?.to_owned(),
            repository: spelled.unwrap_or(&page.key.repository).clone(),
            number: page.key.number,
        })
    }

    pub(super) fn review_key(&self, pull: u64) -> Option<ReviewKey> {
        let task = self.reviewed_task()?;
        Some(ReviewKey { task, pull })
    }

    /// Shows the comments of the member who signed in, and hides those of anybody else.
    pub(crate) fn identify_author(&mut self, member: Option<u64>) {
        let instance = self.server.instance();
        let author = instance
            .zip(member)
            .map(|(instance, member)| Author { instance, member });
        if self.diff_comments.author == author {
            return;
        }
        if self.diff_comments.author.is_some() {
            self.interrupt_comments();
            self.leave_comments();
        }
        self.diff_comments.author = author;
        self.confirm_comments();
        self.place_comments();
    }

    /// Takes the comments that were saved, at the start of the app.
    pub(in crate::state) fn load_comments(&mut self, saved: Option<ReviewComments>) {
        if let Some(saved) = saved {
            self.diff_comments.load(saved);
            self.place_comments();
        }
    }

    /// Saves the comments of every review. The file on disk stays as it is if one of them can't be
    /// saved.
    pub fn save_comments(&mut self) {
        self.diff_comments.typed = Typed::Saved;
        match self.diff_comments.saved() {
            Ok(saved) => self.send(AppCommand::SaveReviewComments(saved)),
            Err(error) => {
                tracing::error!(%error, "Can't save the comments on diff lines");
                self.comments_saved(Err(error.to_string()));
            }
        }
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

    pub(in crate::state) fn removing_connection(&mut self, id: &str) {
        let mut connections = self.connections.iter();
        let instance = connections
            .find(|connection| connection.id == id)
            .and_then(SavedConnection::instance);
        self.diff_comments.removing = instance.map(|instance| Removal {
            connection: id.to_owned(),
            instance,
        });
    }

    /// Drops the comments on the instance of a removed connection, once the list of connections
    /// shows that none leads there.
    pub(in crate::state) fn forget_removed_connection(&mut self) {
        let Some(Removal {
            connection,
            instance,
        }) = self.diff_comments.removing.take()
        else {
            return;
        };
        let leads_there = |saved: &SavedConnection| {
            saved.id == connection || saved.instance().as_ref() == Some(&instance)
        };
        if self.connections.iter().any(leads_there) {
            tracing::info!(%connection, "Kept the comments of a connection: one still leads there");
            return;
        }
        let reviews = &mut self.diff_comments.reviews;
        let before = reviews.len();
        reviews.retain(|key, _| key.task.instance != instance);
        let reviews = before - reviews.len();
        tracing::info!(%connection, reviews, "Dropped the comments of a removed connection");
        self.save_comments();
    }

    /// Finds the lines of the comments in the diff on screen again, and shows the notes, the
    /// comments, and the open box under them.
    pub fn place_comments(&mut self) {
        let Some(shown) = self.diff_on_screen() else {
            return;
        };
        let pull = shown.pull;
        let head = shown.changes.head.clone();
        let whole = shown.scope == FileChangesScope::PullRequestFiles;
        let key = self.review_key(pull);
        let Some(task) = &mut self.active_task else {
            return;
        };
        let Some(diff) = task.pr_diff_states.get_mut(&pull) else {
            return;
        };
        let mut review = key.and_then(|key| self.diff_comments.reviews.get_mut(&key));
        let changed = review
            .as_mut()
            .is_some_and(|review| review.follow(diff, &head, whole));
        task.review.annotate(pull, review.as_deref(), diff);
        if changed {
            self.save_comments();
        }
    }

    /// The comments on the pull request on screen.
    pub fn comments_on_screen(&self) -> Option<&PullComments> {
        self.diff_comments.get(&self.pull_on_screen()?)
    }

    pub(super) fn last_destination(&self, task: &ReviewedTask) -> Option<&Destination> {
        self.diff_comments.last_used.get(task)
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
        let Some((key, shown)) = self.pull_on_screen().zip(self.diff_on_screen()) else {
            return false;
        };
        let selected = shown.diff.selection().and_then(|range| {
            let lines = Selection::from_diff(shown.diff, range, key.pull)?;
            let head = &shown.changes.head;
            Some(Quote::selected(shown.diff, range.file, lines, head))
        });
        let review = self.diff_comments.reviews.entry(key).or_default();
        let elsewhere = selected.filter(|lines| !review.box_is_on(lines));
        match (elsewhere, &mut review.draft) {
            (None, Some(draft)) => draft.destination = destination,
            (None, None) => return false,
            (Some(lines), _) => {
                // The text of an edit that changed nothing belongs to the comment.
                let unchanged = review.box_is_unchanged();
                let draft = review.draft.take();
                let input = draft.filter(|_| !unchanged).map(|draft| draft.input);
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

    /// Selects the lines of the open box, or none while the diff doesn't show the box, so that
    /// [`Self::open_comment_box`] leaves it in its place.
    pub fn select_box_lines(&mut self) {
        let Some(key) = self.pull_on_screen() else {
            return;
        };
        let review = self.diff_comments.reviews.get(&key);
        if let Some(task) = &mut self.active_task
            && let Some(diff) = task.pr_diff_states.get_mut(&key.pull)
        {
            let shown = review.filter(|review| !review.box_is_displaced(diff));
            let range = shown.and_then(PullComments::box_range);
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

    /// Adds the comment of the open box, or saves the one that it edits. An edit that changes
    /// nothing leaves the state of the comment, so that one in doubt still waits for **Retry**.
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
                if let Some(comment) = review.get_mut(id)
                    && (comment.text != text || comment.destination != draft.destination)
                {
                    text.clone_into(&mut comment.text);
                    comment.destination = draft.destination;
                    comment.state = CommentState::Pending;
                }
            }
        }
        if let Some(task) = self.reviewed_task() {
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

    /// Deletes a comment and keeps it for [`Self::undo_delete`], or takes away a sent line. A
    /// comment stays while the box holds a change of its text, which an undo wouldn't bring back.
    pub fn delete_comment(&mut self, id: Uuid) -> bool {
        let Some(review) = self.review_mut() else {
            return false;
        };
        let changed = review.changed_comment() == Some(id);
        let deletes =
            |comment: &DiffComment| comment.id == id && (comment.is_open() || comment.is_sent());
        let index = review.comments.iter().position(deletes);
        let Some(index) = index.filter(|_| !changed) else {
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

    /// Brings back the comment that was deleted last, unless the supervisor's conversation has it.
    pub fn undo_delete(&mut self) -> bool {
        let Some(review) = self.review_mut() else {
            return false;
        };
        let Some((index, comment)) = review.deleted.take() else {
            return false;
        };
        let index = index.min(review.comments.len());
        review.comments.insert(index, comment);
        // The conversation can have loaded while the comment was deleted.
        self.confirm_comments();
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
        let (pull, quote) = (shown.pull, quote.clone());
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
        let shown = self.diff_on_screen();
        if shown.is_some_and(|shown| quote.file_in(shown.diff).is_some()) {
            self.open_file(&quote.range.path);
        }
    }

    fn open_file(&mut self, path: &str) {
        let Some(shown) = self.diff_on_screen() else {
            return;
        };
        let pull = shown.pull;
        let file = shown.diff.file_index(path);
        let Some(file) = file.filter(|file| shown.diff.collapsed(*file)) else {
            return;
        };
        let changes = shown.changes;
        let toggle = diff_file_key(pull, &changes.base, &changes.head, path);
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

    /// Whether the list has something to show.
    pub fn has_listed(&self) -> bool {
        let shown = self.comments_on_screen().zip(self.diff_on_screen());
        shown.is_some_and(|(review, shown)| {
            review.deleted.is_some()
                || review.comments.iter().any(|comment| !comment.is_sent())
                || review.draft.is_some() && review.box_is_displaced(shown.diff)
        })
    }

    /// Brings the open box on screen: in the list if the diff doesn't have its lines, else under
    /// them, in an open file.
    pub fn reveal_box(&mut self, tx: &mut Tx) -> bool {
        let shown = self.comments_on_screen().zip(self.diff_on_screen());
        let Some((review, shown)) = shown.filter(|(review, _)| review.draft.is_some()) else {
            return false;
        };
        if review.box_is_displaced(shown.diff) {
            self.show_comment_list(true);
            return true;
        }
        let pull = shown.pull;
        let Some(range) = review.box_range().cloned() else {
            return false;
        };
        self.open_file(&range.path);
        let task = self.active_task.as_mut();
        if let Some(diff) = task.and_then(|task| task.pr_diff_states.get_mut(&pull))
            && let Some(file) = diff.file_index(&range.path)
        {
            diff.scroll_to_line(file, range.last_line(), tx);
        }
        true
    }

    /// Shows a change of the comments, and saves it.
    pub(super) fn comments_changed(&mut self) {
        self.show_changed_comments();
        self.save_comments();
    }

    pub(super) fn show_changed_comments(&mut self) {
        self.diff_comments.destinations_open = false;
        self.diff_comments.list_open &= self.has_listed();
        self.place_comments();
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

    /// Whether the open box is for `lines`, with the same text. Other lines can get their numbers.
    fn box_is_on(&self, lines: &Result<Quote, SelectionProblem>) -> bool {
        let quote = match (self.draft.as_ref().map(|draft| &draft.target), lines) {
            (Some(DraftTarget::Lines(Ok(quote))), Ok(_)) => Some(quote),
            (Some(DraftTarget::Comment(id)), Ok(_)) => self.get(*id).map(|comment| &comment.quote),
            (Some(DraftTarget::Lines(Err(old))), Err(new)) => {
                return old.range == new.range && old.problem == new.problem;
            }
            _ => None,
        };
        let (Some(old), Ok(new)) = (quote, lines) else {
            return false;
        };
        old.range == new.range && old.text == new.text
    }

    /// The comment whose text the open box changes.
    pub(super) fn changed_comment(&self) -> Option<Uuid> {
        let edited = self.edited().filter(|_| !self.box_is_unchanged())?;
        Some(edited.id)
    }

    /// Whether the diff has no line to show the open box under. The list shows it then.
    pub fn box_is_displaced(&self, diff: &DiffState) -> bool {
        let quote = match self.draft.as_ref().map(|draft| &draft.target) {
            None => return false,
            Some(DraftTarget::Lines(Err(refused))) => {
                let range = &refused.range;
                let file = diff.file_index(&range.path);
                return file
                    .and_then(|file| diff.line_text(file, range.last_line()))
                    .is_none();
            }
            Some(DraftTarget::Lines(Ok(quote))) => Some(quote),
            Some(DraftTarget::Comment(id)) => self.get(*id).map(|comment| &comment.quote),
        };
        quote.and_then(|quote| quote.file_in(diff)).is_none()
    }

    /// Drops the comments that `arrived` in the supervisor's conversation. A box that edits one of them keeps text that isn't in it
    /// for a new comment on the same lines.
    pub(super) fn drop_arrived(&mut self, arrived: impl Fn(&DiffComment) -> bool) -> bool {
        let edited = self.edited().filter(|comment| arrived(comment));
        if let Some(quote) = edited.map(|comment| comment.quote.clone()) {
            if self.box_is_unchanged() {
                self.draft = None;
            } else if let Some(draft) = &mut self.draft {
                draft.target = DraftTarget::Lines(Ok(quote));
            }
        }
        let before = self.comments.len();
        self.comments.retain(|comment| !arrived(comment));
        let confirmed = before - self.comments.len();
        if confirmed > 0 {
            tracing::info!(confirmed, "Dropped comments that the supervisor has");
        }
        confirmed > 0
    }

    /// Whether a box is open that loses no text when it closes.
    pub(super) fn box_is_unchanged(&self) -> bool {
        self.draft.as_ref().is_some_and(|draft| {
            let text = draft.input.text.trim();
            text.is_empty() || self.edited().is_some_and(|comment| comment.text == text)
        })
    }

    fn can_add(&self) -> bool {
        self.draft.as_ref().is_some_and(|draft| {
            !draft.input.text.trim().is_empty()
                && !matches!(draft.target, DraftTarget::Lines(Err(_)))
        })
    }
}
