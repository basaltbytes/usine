//! Active page reads and the two deadlines that can change refresh status while idle.

use std::collections::HashMap;

use chrono::{DateTime, Local};
use rune::{Tx, WakeKey};
use usine_rune_core::api::types::{OperatorView, TaskView};
use usine_rune_core::commands::{AppCommand, BackendEvent, ReadError, ServerPhase, TaskKey};

use super::{AppState, EditorSlot, Route};

const REFRESH_WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_5246);
const MINUTE: f64 = 60.0;

#[derive(Debug, PartialEq)]
enum Source {
    Overview,
    Desk,
    Attention,
    Project,
    Lane(String),
    Task,
    Description(u64),
    Run,
    Changes,
    Statistics,
    RunStatistics,
    Flow,
    Configuration,
    Entity,
    Capabilities,
    Agents,
    Plugins,
    Providers,
    Revisions,
    Workers,
    Members,
    Identity,
    Upgrade,
    Grants,
    Actions,
    Tokens,
}

#[derive(Debug)]
struct Failure {
    source: Source,
    message: String,
    warn_at: f64,
    visible: bool,
}

/// The failed reads of a page, most recent last. A successful sibling read doesn't end another
/// read's outage.
#[derive(Debug, Default)]
struct Failures(Vec<Failure>);

impl Failures {
    fn record(&mut self, source: Source, error: Option<&str>, now: f64) {
        let previous = self
            .0
            .iter()
            .position(|f| f.source == source)
            .map(|i| self.0.remove(i));
        if let Some(message) = error {
            let warn_at = previous.map_or(now + MINUTE, |f| f.warn_at);
            self.0.push(Failure {
                source,
                message: message.to_owned(),
                warn_at,
                visible: now >= warn_at,
            });
        }
    }

    /// A full overview includes the attention list. A navigation shell doesn't.
    fn observe_overview(&mut self) {
        self.0.retain(|f| f.source != Source::Attention);
    }
}

/// The failed reads of a page whose tab isn't selected.
#[derive(Debug, Default)]
pub(super) struct PageReads {
    failures: Failures,
    pub(super) project_error: Option<ReadError>,
}

#[derive(Default)]
pub struct RefreshStatus {
    pub last_updated: Option<String>,
    // Overview seeds projects before the first board read. Only a successful read of
    // the corresponding projection gives its cached data a timestamp.
    pub board_updated: HashMap<String, String>,
    pub tasks_updated: HashMap<String, String>,
    overview_updated: Option<String>,
    configuration_updated: Option<String>,
    /// Of the page on screen.
    failures: Failures,
    next_poll: Option<f64>,
}

pub(super) fn shows_configuration(route: &Route) -> bool {
    matches!(
        route.operator_view(),
        Some(
            OperatorView::Configuration | OperatorView::ProjectConfiguration | OperatorView::Loops
        )
    )
}

impl RefreshStatus {
    pub(super) fn stop_polling(&mut self, reason: &'static str) {
        if self.next_poll.take().is_some() {
            tracing::info!(reason, "Stopped fallback polling");
        }
    }

    pub(super) fn change_page(&mut self, route: &Route) {
        self.last_updated = match route {
            Route::Board { project } => self.board_updated.get(project).cloned(),
            Route::Tasks { project } => self.tasks_updated.get(project).cloned(),
            Route::Overview => self.overview_updated.clone(),
            _ if shows_configuration(route) => self.configuration_updated.clone(),
            _ => None,
        };
        self.failures = Failures::default();
    }

    pub fn warning(&self) -> Option<&str> {
        self.failures
            .0
            .iter()
            .rev()
            .find(|f| f.visible)
            .map(|f| f.message.as_str())
    }

    pub(super) fn schedule(&self, tx: &mut Tx) {
        let deadline = self
            .failures
            .0
            .iter()
            .filter(|f| !f.visible)
            .map(|f| f.warn_at)
            .chain(self.next_poll)
            .min_by(f64::total_cmp);
        match deadline {
            Some(at) => tx.wake_at_key(REFRESH_WAKE, at),
            None => tx.cancel_wake(REFRESH_WAKE),
        }
    }
}

impl AppState {
    pub(super) fn sync_refresh_wake(&mut self, tx: &mut Tx) {
        if self.sse_live {
            self.refresh.stop_polling("live updates connected");
        } else if self.server.phase != ServerPhase::Ready {
            self.refresh.stop_polling("server unavailable");
        } else if self.signed_out {
            self.refresh.stop_polling("signed out");
        } else if self.cmd_tx.is_none() {
            self.refresh.stop_polling("backend unavailable");
        } else if self.refresh.next_poll.is_none() {
            self.refresh.next_poll = Some(tx.clock() + MINUTE);
            tracing::info!(
                interval_seconds = MINUTE,
                "Live updates disconnected, starting fallback polling"
            );
        }
        self.refresh.schedule(tx);
    }

    pub fn poll_refresh(&mut self, now: f64, tx: &mut Tx) -> bool {
        let mut changed = false;
        for failure in &mut self.refresh.failures.0 {
            if !failure.visible && now >= failure.warn_at {
                failure.visible = true;
                changed = true;
            }
        }
        let poll_due = self.refresh.next_poll.is_some_and(|at| now >= at);
        if poll_due {
            self.refresh.next_poll = Some(now + MINUTE);
            tracing::info!(route = ?self.route, "Fallback poll requested a refresh");
            self.send(AppCommand::RefreshAll);
        }
        if changed || poll_due {
            self.refresh.schedule(tx);
        }
        changed
    }

    pub(super) fn observe_refresh(&mut self, event: &BackendEvent, tx: &Tx) {
        let time = std::cell::LazyCell::new(local_time);
        match event {
            BackendEvent::ProjectLoaded(project) => {
                self.refresh
                    .board_updated
                    .insert(project.project_id().into_owned(), time.clone());
            }
            BackendEvent::ProjectFullLoaded(project) => {
                self.refresh
                    .tasks_updated
                    .insert(project.project_id().into_owned(), time.clone());
            }
            BackendEvent::ConfigurationLoaded(_)
            | BackendEvent::CapabilitiesLoaded(_)
            | BackendEvent::AgentsLoaded(_) => {
                self.refresh.configuration_updated = Some(time.clone());
            }
            BackendEvent::OverviewLoaded(_) => {
                self.refresh.overview_updated = Some(time.clone());
                self.refresh.failures.observe_overview();
                self.workspace
                    .parked_reads()
                    .for_each(|reads| reads.failures.observe_overview());
            }
            _ => {}
        }
        let tabs: Vec<_> = self.workspace.parked_pages().collect();
        for (id, route) in tabs {
            if let Some((source, error)) = self.page_read(&route, event)
                && let Some(reads) = self.workspace.reads_of(id)
            {
                reads.failures.record(source, error, tx.clock());
            }
        }
        if let Some((source, error)) = self.page_read(&self.route, event) {
            self.refresh.failures.record(source, error, tx.clock());
            if error.is_none() {
                self.refresh.last_updated = Some(time.clone());
            }
        }
    }

    /// Takes the failed reads of the page on screen, for its tab to keep.
    pub(super) fn take_page_reads(&mut self) -> PageReads {
        PageReads {
            failures: std::mem::take(&mut self.refresh.failures),
            project_error: self.project_error.take(),
        }
    }

    /// Shows the failed reads that the tab of the page on screen kept.
    pub(super) fn show_page_reads(&mut self, reads: PageReads) {
        self.refresh.failures = reads.failures;
        self.project_error = reads.project_error;
    }

    /// The read of the page `route` that `event` finishes, and its error.
    fn page_read<'a>(
        &self,
        route: &Route,
        event: &'a BackendEvent,
    ) -> Option<(Source, Option<&'a str>)> {
        use BackendEvent as Event;
        let config = shows_configuration(route);
        let is_task = |of: &str, task: u64| {
            matches!(route, Route::TaskDetail { repository, number, .. }
                if repository == of && *number == task)
        };
        let task = |key: &TaskKey| {
            let page = self.address_of(key);
            is_task(&key.repository, key.number) || is_task(&page.repository, page.number)
        };
        let shows = |read: &TaskView| {
            matches!(route, Route::TaskDetail { repository, number, .. }
                if *repository == read.repository && read.goes_by(*number))
        };
        let run = |id: &str| matches!(route, Route::RunDetail { run_id, .. } if run_id == id);
        let overview = *route == Route::Overview;
        let desk = overview || matches!(route, Route::Board { .. } | Route::Tasks { .. });
        let project_read = |project: &str, full: bool| {
            route.shows_project_read(project, full)
                || (!full
                    && matches!(route, Route::TaskDetail { project: id, .. } if id == project))
        };
        let access = matches!(route, Route::ProjectAccess { .. } | Route::InstanceAccess);
        let editor = self.editor(match route {
            Route::Loops { .. } => EditorSlot::LoopSource,
            _ => EditorSlot::Settings,
        });
        let result = match event {
            Event::OverviewLoaded(_)
            | Event::OverviewShellLoaded(_)
            | Event::OverviewLoadedWithoutAttention(_)
                if overview =>
            {
                (Source::Overview, None)
            }
            Event::ErrorBanner(Some(error)) if overview => (Source::Overview, Some(error.as_str())),
            Event::AttentionLoaded { .. } if overview => (Source::Attention, None),
            Event::AttentionLoadFailed(error) if overview => {
                (Source::Attention, Some(error.as_str()))
            }
            Event::DeskLoaded(_) if desk => (Source::Desk, None),
            Event::DeskLoadFailed(error) if desk => (Source::Desk, Some(error.as_str())),
            Event::ProjectLoaded(project) if project_read(&project.project_id(), false) => {
                (Source::Project, None)
            }
            Event::ProjectFullLoaded(project)
                if route.shows_project_read(&project.project_id(), true) =>
            {
                (Source::Project, None)
            }
            Event::ProjectLoadFailed {
                project,
                full,
                error,
            } if project_read(project, *full) => (
                Source::Project,
                Some(read_message(error, "Project not found")),
            ),
            Event::FoldedLaneLoaded { project, lane, .. }
                if route.shows_project_read(project, false) =>
            {
                (Source::Lane(lane.clone()), None)
            }
            Event::FoldedLaneLoadFailed {
                project,
                lane,
                error,
                ..
            } if route.shows_project_read(project, false) => {
                (Source::Lane(lane.clone()), Some(error.as_str()))
            }
            Event::TaskLoaded {
                key, task: read, ..
            } if task(key) || shows(read) => (Source::Task, None),
            Event::TaskLoadFailed { key, error } if task(key) => {
                (Source::Task, Some(read_message(error, "Task not found")))
            }
            Event::TaskDescriptionFailed { key, number, error } if task(key) => {
                (Source::Description(*number), Some(error.as_str()))
            }
            Event::TaskItemLoaded { key, item } | Event::TaskPrItemLoaded { key, item, .. }
                if task(key) =>
            {
                (Source::Description(item.number), None)
            }
            Event::RunLoaded {
                detail,
                prepend_earlier: false,
                ..
            } if run(&detail.run.id) => (Source::Run, None),
            Event::RunLoadFailed { run_id, error } if run(run_id) => {
                (Source::Run, Some(error.as_str()))
            }
            Event::RunGitHubChangesLoaded { run_id, result } if run(run_id) => {
                (Source::Changes, failure(result))
            }
            Event::StatisticsLoaded { window, result }
                if (overview && *window == self.statistics.window)
                    || (matches!(route, Route::AgentDetail { .. })
                        && *window == self.statistics.agent_window) =>
            {
                (Source::Statistics, failure(result))
            }
            Event::RunStatisticsLoaded { window, result }
                if overview && *window == self.statistics.window =>
            {
                (Source::RunStatistics, failure(result))
            }
            Event::FlowProjectLoaded { project, error, .. } if matches!(route, Route::Loops { project: id } if id == project) => {
                (Source::Flow, error.as_deref())
            }
            Event::ConfigurationLoaded(_) if config => (Source::Configuration, None),
            Event::ConfigurationLoadFailed(error) if config => {
                (Source::Configuration, Some(error.as_str()))
            }
            Event::CapabilitiesLoaded(_) if config => (Source::Capabilities, None),
            Event::CapabilitiesLoadFailed(error) if config => {
                (Source::Capabilities, Some(error.as_str()))
            }
            Event::AgentsLoaded(_) if config => (Source::Agents, None),
            Event::AgentsLoadFailed(error) if config => (Source::Agents, Some(error.as_str())),
            Event::ConfigurationEntityLoaded {
                kind,
                identifier,
                result,
            } if config && *kind == editor.kind && *identifier == editor.identifier => {
                (Source::Entity, failure(result))
            }
            Event::PluginsLoaded(result)
                if matches!(route, Route::Plugins | Route::PluginDetail { .. }) =>
            {
                (Source::Plugins, failure(result))
            }
            Event::ProvidersLoaded(result) if *route == Route::InstanceSettings => {
                (Source::Providers, failure(result))
            }
            Event::ConfigurationRevisionsLoaded {
                project, result, ..
            } if matches!(route, Route::InstanceHistory | Route::ProjectHistory { .. })
                && route.active_project() == project.as_deref() =>
            {
                (Source::Revisions, failure(result))
            }
            Event::WorkersLoaded(result)
                if matches!(route, Route::Workers | Route::WorkerDetail { .. }) =>
            {
                (Source::Workers, failure(result))
            }
            Event::MembersLoaded(result) if *route == Route::Members || access => {
                (Source::Members, failure(result))
            }
            Event::GitHubIdentityLoaded(result) if *route == Route::Members => {
                (Source::Identity, failure(result))
            }
            Event::UpgradeLoaded(result) if *route == Route::InstanceSettings => {
                (Source::Upgrade, failure(result))
            }
            Event::SupervisorGrantsLoaded(result) if access => (Source::Grants, failure(result)),
            Event::SupervisorActionsLoaded(result) if access => (Source::Actions, failure(result)),
            Event::TokensLoaded(result) if *route == Route::Tokens => {
                (Source::Tokens, failure(result))
            }
            _ => return None,
        };
        Some(result)
    }
}

pub(super) fn local_time() -> String {
    DateTime::<Local>::from(rune::time::system_now())
        .format("%H:%M:%S")
        .to_string()
}

fn failure<T>(result: &Result<T, String>) -> Option<&str> {
    result.as_ref().err().map(String::as_str)
}

fn read_message<'a>(error: &'a ReadError, missing: &'static str) -> &'a str {
    match error {
        ReadError::NotFound => missing,
        ReadError::Failed(message) => message,
    }
}
