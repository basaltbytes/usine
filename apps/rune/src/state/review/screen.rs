//! What the operator reviews now: the diff on screen, and who can receive comments on it.

use rune_kit::diff::DiffState;
use usine_rune_core::api::types::{
    FileChangesScope, FileChangesView, RunSummaryView, TaskItemView,
};
use usine_rune_core::config::{Destination, ReviewKey};

use crate::state::{AppState, TaskTab};
use crate::ui::run::parts::short_loop_name;
use crate::ui::task_detail::{files, resolve_active_tab};

/// The loaded diff in the **Files** tab.
pub struct ShownDiff<'a> {
    pub pull: u64,
    pub scope: FileChangesScope,
    pub changes: &'a FileChangesView,
    pub diff: &'a DiffState,
}

/// The attempt of `run` that reads a message now.
fn steerable_attempt(run: &RunSummaryView) -> Option<&str> {
    let attempt = run.attempts.last()?;
    let works = run.state.tag == "Running" && attempt.outcome.is_none();
    (works && run.can.intervene.allowed).then_some(&attempt.id)
}

fn run_destination(run: &RunSummaryView) -> Destination {
    let number = run.item_key.rsplit('#').next().unwrap_or_default();
    Destination::Run {
        id: run.id.clone(),
        name: format!("{} #{number}", short_loop_name(&run.loop_name)),
    }
}

/// The name of a destination on screen.
pub fn destination_name(destination: &Destination) -> &str {
    match destination {
        Destination::Supervisor => "Supervisor",
        Destination::Run { name, .. } => name,
    }
}

/// How a command names a destination.
pub fn destination_target(destination: &Destination) -> &str {
    match destination {
        Destination::Supervisor => "supervisor",
        Destination::Run { id, .. } => id,
    }
}

impl AppState {
    /// The pull request whose changes the **Files** tab shows, also while they load.
    pub(super) fn files_on_screen(&self) -> Option<&TaskItemView> {
        let state = self.active_task.as_ref()?;
        let task = state.task.as_ref()?;
        if resolve_active_tab(task, state.active_tab) != TaskTab::Files {
            return None;
        }
        files::shown_pull(task, state)
    }

    /// Where the comments on the pull request on screen are, once the app knows whose they are.
    pub fn pull_on_screen(&self) -> Option<ReviewKey> {
        self.review_key(self.files_on_screen()?.number)
    }

    pub fn diff_on_screen(&self) -> Option<ShownDiff<'_>> {
        let pull = self.files_on_screen()?;
        let state = self.active_task.as_ref()?;
        let (scope, base, head) =
            files::resolve_pr_compare(state, pull.number, pull.pull_request.as_ref()?);
        let cache = state.pr_files.get(&(pull.number, scope, base, head))?;
        if cache.loading || cache.stale_head || cache.error.is_some() {
            return None;
        }
        Some(ShownDiff {
            pull: pull.number,
            scope,
            changes: cache.data.as_ref()?,
            diff: state.pr_diff_states.get(&pull.number)?,
        })
    }

    fn task_runs(&self) -> &[RunSummaryView] {
        let task = self
            .active_task
            .as_ref()
            .and_then(|task| task.task.as_ref());
        task.map_or(&[], |task| &task.runs)
    }

    /// Who can receive a comment now. Nothing else decides this.
    pub fn diff_destinations(&self) -> Vec<Destination> {
        if self.diff_comments.author.is_none() {
            return Vec::new();
        }
        let supervisor = self
            .can_ask_about_lines()
            .then_some(Destination::Supervisor);
        let runs = self.task_runs().iter();
        let runs = runs.filter(|run| steerable_attempt(run).is_some());
        supervisor
            .into_iter()
            .chain(runs.map(run_destination))
            .collect()
    }

    pub(super) fn attempt_to_steer(&self, run_id: &str) -> Option<&str> {
        let mut runs = self.task_runs().iter();
        steerable_attempt(runs.find(|run| run.id == run_id)?)
    }

    /// Where a box starts: the destination of the open one, the one last used on the task, the
    /// newest run that changed this pull request, the supervisor, or any run.
    pub fn default_destination(&self) -> Option<Destination> {
        let key = self.pull_on_screen()?;
        let available = self.diff_destinations();
        let usable = |destination: &&Destination| available.contains(destination);
        let open = self
            .comments_on_screen()
            .and_then(|review| review.draft.as_ref())
            .map(|draft| &draft.destination);
        if let Some(destination) = open
            .or_else(|| self.last_destination(&key.task))
            .filter(usable)
        {
            return Some(destination.clone());
        }
        let task = self.active_task.as_ref()?.task.as_ref()?;
        let changed_pull = |run: &&RunSummaryView| {
            let mut changes = task.attempt_changes.iter();
            changes.any(|change| change.pull_request == key.pull && change.run_id == run.id)
        };
        let author = task
            .runs
            .iter()
            .filter(|run| steerable_attempt(run).is_some())
            .filter(changed_pull)
            .max_by_key(|run| &run.opened_at)
            .map(run_destination);
        author.or_else(|| available.into_iter().next())
    }

    /// Why comments to a run can't go out, once it stopped or stopped taking messages.
    pub(super) fn destination_problem(&self, destination: &Destination) -> Option<String> {
        let Destination::Run { id, name } = destination else {
            return None;
        };
        if self.attempt_to_steer(id).is_some() {
            return None;
        }
        let refusal = self
            .task_runs()
            .iter()
            .find(|run| run.id == *id && run.state.tag == "Running")
            .and_then(|run| run.can.intervene.reason_plain());
        Some(refusal.unwrap_or_else(|| format!("{name} is no longer running")))
    }
}
