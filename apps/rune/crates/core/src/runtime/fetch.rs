//! Async HTTP read helpers and shared actor/fetch context.

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use futures_util::future::join_all;
use serde_json::Value;
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

use crate::api::client::{ApiError, Conditional, UsineClient};
use crate::api::types::{
    ChangeNotice, ConfigProblem, ConversationEventEntry, ConversationEventsResponse,
    ConversationView, FileChangesScope, LoopDraftRequest, LoopPreviewRequest, RunDetailView,
    StatisticsWindow, TaskView,
};
use crate::auth_flow::LoopbackCallbackServer;
use crate::commands::{
    BackendEvent, ConfigSection, ConfigurationEntityProbe, EventSink, ReadError, TaskKey,
    TaskLinks, TaskValidator,
};
use crate::runtime::browser_auth::{
    BrowserAuthExchangedEvent, BrowserAuthPreparedEvent, RedactedUrl,
};
use crate::runtime::refresh::{RefreshSlot, RefreshSource};

/// A reset can invalidate a detail after its response has entered the actor queue.
#[derive(Debug)]
pub(crate) struct ReadGeneration {
    pub started: u64,
    pub current: Arc<AtomicU64>,
}

impl ReadGeneration {
    pub fn is_current(&self, connection: u64) -> bool {
        self.started == connection && self.current.load(Ordering::Acquire) == self.started
    }
}

/// Internal notifications sent from async fetch/SSE/timer tasks back to the runtime actor.
#[derive(Debug)]
pub(crate) enum InternalEvent {
    /// Independent of the server, so it belongs to no generation.
    Computer(crate::runtime::computer::ComputerEvent),
    SseNotice {
        generation: u64,
        notice: ChangeNotice,
    },
    SseConnected {
        generation: u64,
        connected: bool,
    },
    RestartDue {
        generation: u64,
    },
    RunSeqObserved {
        generation: ReadGeneration,
        run_id: String,
        max_seq: u64,
    },
    ConversationFetched {
        generation: u64,
        conversation_id: String,
        detail: Result<Box<ConversationView>, ReadError>,
        events: Option<(Vec<ConversationEventEntry>, u64)>,
    },
    RefreshAfterWrite {
        family: &'static str,
        plan: crate::runtime::invalidation::RefreshPlan,
        generation: u64,
    },
    ConversationSelected {
        generation: u64,
        conversation_id: String,
    },
    MemberUpgraded {
        generation: u64,
        login: String,
    },
    SetupActivated {
        generation: u64,
    },
    BootstrapMemberAbsent {
        generation: u64,
    },
    ProviderLoginsActive {
        generation: u64,
        active: bool,
    },
    TaskFetched {
        generation: ReadGeneration,
        requested: TaskKey,
        task: TaskRead,
        source: RefreshSource,
    },
    WalkthroughReviewSaveDone {
        generation: u64,
        run_id: String,
        name: String,
    },
    RefreshSlotDone {
        success: bool,
        generation: ReadGeneration,
        slot: RefreshSlot,
    },
    OverviewFetched {
        generation: u64,
        needs_setup: bool,
        full: bool,
    },
    OwnerAvatarDone {
        owner_key: String,
    },
    SignedOutComplete {
        generation: u64,
        error: Option<String>,
        disconnect_remote: bool,
        disconnected: bool,
    },
    ConfigWriteDone {
        generation: u64,
    },
    RemoteUnauthorized {
        generation: u64,
        message: String,
    },
    VersionMismatch {
        generation: u64,
        server: String,
        client: String,
    },
    IncomingCallbackUrl {
        generation: u64,
        url: RedactedUrl,
    },
    BrowserAuthPrepared {
        generation: u64,
        seq: u64,
        prepared: Box<BrowserAuthPreparedEvent>,
    },
    BrowserAuthExchanged {
        generation: u64,
        seq: u64,
        exchanged: Box<BrowserAuthExchangedEvent>,
    },
    SetupManifestPrepared {
        generation: u64,
        seq: u64,
        result: Result<(String, Option<LoopbackCallbackServer>), String>,
    },
    SetupStateObserved {
        generation: u64,
        can_activate: bool,
        runtime_running: Option<bool>,
        tag: String,
    },
}

/// Active filter for configuration revision history refreshes.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct RevisionsFilter {
    pub project: Option<String>,
    pub kind: Option<String>,
    pub identifier: Option<String>,
}

#[derive(Debug)]
pub(crate) enum TaskRead {
    Modified(Box<crate::api::client::Tagged<TaskView>>),
    Unchanged(TaskValidator),
}

#[derive(Clone, Debug)]
pub(crate) struct TaskReviewRead {
    pub request: u64,
    pub project: String,
    pub anchor: crate::api::types::ConversationAnchorPayload,
    pub conversation_id: Option<String>,
}

/// Snapshot of active route selections used by SSE invalidation and post-mutation refreshes.
#[derive(Clone, Debug)]
pub(crate) struct ActiveView {
    pub overview_open: bool,
    pub board_or_tasks_open: bool,
    pub project: Option<String>,
    pub project_full: bool,
    pub unfolded_lanes: HashSet<(String, String)>,
    pub task: Option<TaskKey>,
    pub task_review: Option<TaskReviewRead>,
    pub task_links: TaskLinks,
    pub run_id: Option<String>,
    pub run_last_seq: Option<u64>,
    pub task_validator: Option<TaskValidator>,
    pub conversation_id: Option<String>,
    pub conversation_next_event: u64,
    pub loops_open: bool,
    pub conversations_open: bool,
    pub setup_open: bool,
    pub config_section: Option<ConfigSection>,
    pub statistics_window: StatisticsWindow,
    pub statistics_active: bool,
    pub run_statistics_window: StatisticsWindow,
    pub run_statistics_active: bool,
    pub revisions_filter: RevisionsFilter,
}

impl Default for ActiveView {
    fn default() -> Self {
        Self {
            overview_open: true,
            board_or_tasks_open: false,
            project: None,
            project_full: false,
            unfolded_lanes: HashSet::new(),
            task: None,
            task_review: None,
            task_links: TaskLinks::default(),
            run_id: None,
            run_last_seq: None,
            task_validator: None,
            conversation_id: None,
            conversation_next_event: 0,
            loops_open: false,
            conversations_open: false,
            setup_open: false,
            config_section: None,
            statistics_window: StatisticsWindow::Days30,
            statistics_active: false,
            run_statistics_window: StatisticsWindow::Days30,
            run_statistics_active: false,
            revisions_filter: RevisionsFilter::default(),
        }
    }
}

impl ActiveView {
    fn leave_overview(&mut self) {
        self.overview_open = false;
        self.run_statistics_active = false;
    }

    pub fn enter_overview(&mut self) {
        self.overview_open = true;
        self.board_or_tasks_open = false;
        self.loops_open = false;
        self.conversations_open = false;
        self.setup_open = false;
        self.config_section = None;
    }

    pub fn enter_project(&mut self, project: String, full: bool) {
        self.project = Some(project);
        self.project_full = full;
        self.leave_overview();
        self.board_or_tasks_open = true;
        self.loops_open = false;
        self.conversations_open = false;
        self.setup_open = false;
        self.config_section = None;
    }

    pub fn clear_task_pulls(&mut self) {
        self.task_links = TaskLinks::default();
        self.task_review = None;
    }

    pub fn enter_task(&mut self, key: TaskKey) {
        if self.task.as_ref() != Some(&key) {
            self.clear_task_pulls();
        }
        self.task = Some(key);
        self.project_full = false;
        self.leave_overview();
        self.board_or_tasks_open = false;
        self.loops_open = false;
        self.conversations_open = false;
        self.setup_open = false;
        self.config_section = None;
    }

    pub fn enter_loops(&mut self, project: Option<String>) {
        if let Some(p) = project {
            self.project = Some(p);
        }
        self.leave_overview();
        self.board_or_tasks_open = false;
        self.loops_open = true;
        self.conversations_open = false;
        self.setup_open = false;
        self.config_section = None;
    }

    pub fn enter_conversations(&mut self) {
        self.leave_overview();
        self.board_or_tasks_open = false;
        self.loops_open = false;
        self.conversations_open = true;
        self.setup_open = false;
        self.config_section = None;
    }

    pub fn enter_setup(&mut self) {
        self.leave_overview();
        self.board_or_tasks_open = false;
        self.loops_open = false;
        self.conversations_open = false;
        self.setup_open = true;
        self.config_section = None;
    }

    pub fn enter_config_section(&mut self, section: ConfigSection) {
        self.leave_overview();
        self.board_or_tasks_open = false;
        self.loops_open = false;
        self.conversations_open = false;
        self.setup_open = false;
        match &section {
            ConfigSection::ProjectConfiguration { project: Some(p) } => {
                self.project = Some(p.clone());
            }
            ConfigSection::History {
                project,
                kind,
                identifier,
            } => {
                if let Some(p) = project {
                    self.project = Some(p.clone());
                }
                self.revisions_filter = RevisionsFilter {
                    project: project.clone(),
                    kind: kind.clone(),
                    identifier: identifier.clone(),
                };
            }
            _ => {}
        }
        self.config_section = Some(section);
    }

    pub fn is_configuration_active(&self) -> bool {
        matches!(
            self.config_section,
            Some(
                ConfigSection::Configuration
                    | ConfigSection::InstanceSettings
                    | ConfigSection::ProjectConfiguration { .. }
                    | ConfigSection::Workers
                    | ConfigSection::SupervisorPermissions
                    | ConfigSection::History { .. }
            )
        )
    }

    pub fn is_workers_active(&self) -> bool {
        matches!(self.config_section, Some(ConfigSection::Workers))
    }

    pub fn is_upgrades_active(&self) -> bool {
        matches!(
            self.config_section,
            Some(ConfigSection::Upgrades | ConfigSection::InstanceSettings)
        )
    }

    pub fn is_members_active(&self) -> bool {
        matches!(self.config_section, Some(ConfigSection::Members))
    }

    pub fn is_tokens_active(&self) -> bool {
        matches!(self.config_section, Some(ConfigSection::Tokens))
    }

    pub fn is_supervisor_permissions_active(&self) -> bool {
        matches!(
            self.config_section,
            Some(ConfigSection::SupervisorPermissions)
        )
    }

    pub fn is_history_active(&self) -> bool {
        matches!(self.config_section, Some(ConfigSection::History { .. }))
    }

    pub fn is_providers_active(&self) -> bool {
        matches!(
            self.config_section,
            Some(ConfigSection::Providers | ConfigSection::InstanceSettings)
        )
    }

    pub fn has_unfolded_lanes_for(&self, project: &str) -> bool {
        self.unfolded_lanes.iter().any(|(p, _)| p == project)
    }

    pub fn unfolded_lanes_for(&self, project: &str) -> Vec<String> {
        let mut lanes: Vec<String> = self
            .unfolded_lanes
            .iter()
            .filter(|(p, _)| p == project)
            .map(|(_, lane)| lane.clone())
            .collect();
        lanes.sort_unstable();
        lanes
    }

    /// Returns `true` if a queued trailing follow-up for `slot` is still relevant to the active
    /// route selection.
    pub fn is_slot_relevant(&self, slot: &RefreshSlot) -> bool {
        match slot {
            RefreshSlot::Session
            | RefreshSlot::Overview
            | RefreshSlot::Attention
            | RefreshSlot::Desk
            | RefreshSlot::Capabilities
            | RefreshSlot::Agents
            | RefreshSlot::PluginOperations => true,
            RefreshSlot::Plugins => true,
            RefreshSlot::Project(project) => {
                self.conversations_open
                    || self.conversation_id.is_some()
                    || ((self.board_or_tasks_open || self.task.is_some())
                        && self.project.as_deref() == Some(project.as_str()))
            }
            RefreshSlot::UnfoldedLane(project, lane) => {
                self.board_or_tasks_open
                    && !self.project_full
                    && self.project.as_deref() == Some(project.as_str())
                    && self
                        .unfolded_lanes
                        .contains(&(project.clone(), lane.clone()))
            }
            RefreshSlot::TaskReview(request) => self
                .task_review
                .as_ref()
                .is_some_and(|read| read.request == *request),
            RefreshSlot::Task(key) | RefreshSlot::TaskItem(key) => self.task.as_ref() == Some(key),
            RefreshSlot::TaskPrItem { task, pull } => {
                self.task.as_ref() == Some(task) && self.task_links.newest_pr_number == Some(*pull)
            }
            RefreshSlot::MergeCheck(pull) => self.task.as_ref().is_some_and(|task| {
                task.repository == pull.repository
                    && self.task_links.open_prs.contains_key(&pull.number)
            }),
            RefreshSlot::Run(run_id) | RefreshSlot::RunGitHubChanges(run_id) => {
                self.run_id.as_deref() == Some(run_id.as_str())
            }
            RefreshSlot::Configuration => {
                self.loops_open
                    || self.is_configuration_active()
                    || self.conversations_open
                    || self.conversation_id.is_some()
            }
            RefreshSlot::FlowProject(project) => {
                self.loops_open && self.project.as_deref() == Some(project.as_str())
            }
            RefreshSlot::Computers
            | RefreshSlot::ConversationStatus
            | RefreshSlot::Conversations
            | RefreshSlot::UnreadConversations => true,
            RefreshSlot::ActiveConversation => self.conversation_id.is_some(),
            RefreshSlot::Setup => self.setup_open,
            RefreshSlot::Providers => {
                self.setup_open || self.is_providers_active() || self.is_workers_active()
            }
            RefreshSlot::Statistics => {
                (self.overview_open || self.is_configuration_active()) && self.statistics_active
            }
            RefreshSlot::RunStatistics => self.overview_open && self.run_statistics_active,
            RefreshSlot::Workers => self.is_workers_active(),
            RefreshSlot::Members => {
                self.is_members_active()
                    || self.is_supervisor_permissions_active()
                    || self.is_configuration_active()
            }
            RefreshSlot::GitHubIdentity => {
                self.is_members_active()
                    || matches!(self.config_section, Some(ConfigSection::InstanceSettings))
            }
            RefreshSlot::Upgrade => self.is_upgrades_active(),
            RefreshSlot::SupervisorGrants | RefreshSlot::SupervisorActions => {
                self.is_supervisor_permissions_active()
            }
            RefreshSlot::Tokens => self.is_tokens_active(),
            RefreshSlot::ConfigRevisions => self.is_history_active(),
            RefreshSlot::ConfigRepositories | RefreshSlot::RepoLabels(_) => {
                self.is_configuration_active() || self.loops_open
            }
        }
    }
}

/// Shared execution context for generation-scoped HTTP tasks.
#[derive(Clone)]
pub(crate) struct FetchCtx {
    pub(super) reads: Arc<super::reads::Reads>,
    pub client: Arc<UsineClient>,
    pub sink: Arc<dyn EventSink>,
    pub generation: Arc<AtomicU64>,
    pub my_gen: u64,
    pub internal_tx: mpsc::UnboundedSender<InternalEvent>,
    pub allow_member_upgrade: bool,
}

impl FetchCtx {
    pub fn is_current(&self) -> bool {
        self.generation.load(Ordering::Acquire) == self.my_gen
    }

    pub fn emit(&self, event: BackendEvent) {
        if self.is_current() {
            self.sink.emit(event);
        }
    }

    pub(crate) fn send_internal(&self, event: InternalEvent) {
        if self.is_current() && self.internal_tx.send(event).is_err() {
            debug!("Runtime actor internal channel closed");
        }
    }

    /// Surfaces terminal HTTP `401` (remote) and `426 api.version_mismatch` errors to the actor so
    /// stale tokens are purged and incompatible connections stop immediately.
    pub(crate) fn observe_api_error(&self, err: &ApiError) {
        notify_terminal_api_error(
            err,
            self.client.is_remote(),
            &self.generation,
            self.my_gen,
            &self.internal_tx,
        );
    }

    pub async fn ensure_member_session(&self) -> bool {
        if self.client.member_login().is_some() {
            return true;
        }
        if !self.allow_member_upgrade {
            return false;
        }
        match self.client.upgrade_to_member_session().await {
            Ok(Some(login)) => {
                self.send_internal(InternalEvent::MemberUpgraded {
                    generation: self.my_gen,
                    login,
                });
                true
            }
            Ok(None) => {
                self.send_internal(InternalEvent::BootstrapMemberAbsent {
                    generation: self.my_gen,
                });
                false
            }
            Err(err) => {
                warn!(error = %err, "Failed to upgrade to member session");
                false
            }
        }
    }

    pub async fn fetch_plugins(&self) {
        let _ = self.ensure_member_session().await;
        let result = match self.client.configuration_plugins().await {
            Ok(plugins) => Ok(plugins),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/configuration/plugins");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::PluginsLoaded(result));
    }

    pub async fn fetch_plugin_operations(&self) {
        match self.client.plugin_operations().await {
            Ok(ops) => self.emit(BackendEvent::PluginOperationsLoaded(ops)),
            Err(err) => {
                self.observe_api_error(&err);
                debug!(error = %err, "Failed to fetch /api/operations");
            }
        }
    }

    pub async fn fetch_conversation_status(&self) -> bool {
        match self.client.conversation_status().await {
            Ok(status) => self.emit(BackendEvent::ConversationStatusLoaded(status)),
            Err(err) => {
                self.observe_api_error(&err);
                debug!(error = %err, "Failed to fetch /api/conversations/status");
                return false;
            }
        }
        true
    }

    pub async fn fetch_computers(&self) -> bool {
        let result = self.client.computers().await;
        if let Err(err) = &result {
            self.observe_api_error(err);
            debug!(error = %err, "Failed to fetch /api/computers");
        }
        let loaded = result.is_ok();
        self.emit(BackendEvent::ComputersLoaded(result.map_err(|err| {
            // An instance from before computers has no such operation.
            ReadError::from_status(&err, 404)
        })));
        loaded
    }

    pub async fn fetch_unread(&self) -> bool {
        match self.client.unread_conversations().await {
            Ok(count) => self.emit(BackendEvent::UnreadConversationsLoaded(count)),
            Err(err) => {
                self.observe_api_error(&err);
                debug!(error = %err, "Failed to fetch /api/conversations/unread");
                return false;
            }
        }
        true
    }

    pub async fn fetch_conversations(&self) -> bool {
        match self
            .reads
            .conversations
            .refresh(async |tag| self.client.conversations_conditional(tag).await)
            .await
        {
            Ok(None) => info!(slot = "Conversations", status = 304, "Read unchanged"),
            Ok(Some(list)) => self.emit(BackendEvent::ConversationsLoaded(list.conversations)),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/conversations");
                self.emit(BackendEvent::ConversationsLoadFailed(err.to_string()));
                return false;
            }
        }
        true
    }

    pub async fn fetch_task_review(&self, read: TaskReviewRead) -> bool {
        let result = self
            .client
            .anchored_conversation(&read.project, &read.anchor)
            .await
            .map_err(|err| {
                self.observe_api_error(&err);
                warn!(%err, project = %read.project, "Failed to fetch task review");
                err.to_string()
            });
        let success = result.is_ok();
        self.emit(BackendEvent::TaskReviewLoaded {
            request: read.request,
            result,
        });
        success
    }

    pub async fn fetch_conversation(&self, id: &str, events_after: u64) -> bool {
        let (detail_res, events_res) = tokio::join!(
            self.client.conversation(id),
            drain_conversation_events_with(&*self.client, id, events_after),
        );
        let detail = detail_res.map(Box::new).map_err(|err| {
            self.observe_api_error(&err);
            warn!(conversation_id = %id, error = %err, "Failed to fetch conversation");
            ReadError::from_api(&err, "conversation.not_found")
        });
        let success = detail.is_ok();
        let events = match events_res {
            Ok(pair) => Some(pair),
            Err(err) => {
                debug!(
                    conversation_id = %id,
                    error = %err,
                    "Failed to fetch conversation events"
                );
                None
            }
        };
        self.send_internal(InternalEvent::ConversationFetched {
            generation: self.my_gen,
            conversation_id: id.to_owned(),
            detail,
            events,
        });
        success
    }
}

pub(crate) fn notify_terminal_api_error(
    err: &ApiError,
    is_remote: bool,
    generation: &AtomicU64,
    my_gen: u64,
    internal_tx: &mpsc::UnboundedSender<InternalEvent>,
) {
    if generation.load(Ordering::Acquire) != my_gen {
        return;
    }
    let event = match err {
        ApiError::VersionMismatch { server, client, .. } => Some(InternalEvent::VersionMismatch {
            generation: my_gen,
            server: server.clone(),
            client: client.clone(),
        }),
        ApiError::Http {
            status: 401,
            message,
            ..
        } if is_remote => Some(InternalEvent::RemoteUnauthorized {
            generation: my_gen,
            message: message.clone(),
        }),
        _ => None,
    };
    if let Some(ev) = event
        && internal_tx.send(ev).is_err()
    {
        debug!("Runtime actor internal channel closed before terminal API error notice");
    }
}

const MAX_DRAIN_PAGES: usize = 20;
pub(crate) const CONVERSATION_EVENTS_PAGE_SIZE: usize = 200;
pub(crate) const MAX_CONVERSATION_EVENT_PAGES: usize = 100;
mod avatars;
pub use avatars::*;
mod overview;
mod projects;
mod settings;
trait ConversationEventsFetcher: Send + Sync {
    fn fetch_conversation_events_page(
        &self,
        id: &str,
        after: u64,
    ) -> impl std::future::Future<Output = Result<ConversationEventsResponse, ApiError>> + Send;
}

impl ConversationEventsFetcher for UsineClient {
    async fn fetch_conversation_events_page(
        &self,
        id: &str,
        after: u64,
    ) -> Result<ConversationEventsResponse, ApiError> {
        self.conversation_events(id, after).await
    }
}

/// Drains all available pages from `/api/conversations/:id/events?after=<seq>` while each page is
/// full (`events.len() == 200`), stopping early if `page.next <= after` or after
/// `MAX_CONVERSATION_EVENT_PAGES` pages.
async fn drain_conversation_events_with<F: ConversationEventsFetcher>(
    fetcher: &F,
    id: &str,
    start_after: u64,
) -> Result<(Vec<ConversationEventEntry>, u64), ApiError> {
    let mut after = start_after;
    let mut final_next = start_after;
    let mut drained: Vec<ConversationEventEntry> = Vec::new();

    for page_idx in 0..MAX_CONVERSATION_EVENT_PAGES {
        let page = match fetcher.fetch_conversation_events_page(id, after).await {
            Ok(page) => page,
            Err(err) if page_idx == 0 => return Err(err),
            Err(err) => {
                warn!(
                    conversation_id = %id,
                    after,
                    page = page_idx,
                    error = %err,
                    "Failed to drain subsequent conversation events page; keeping earlier pages"
                );
                break;
            }
        };
        let page_len = page.events.len();
        let page_next = page.next;
        drained.extend(page.events);
        final_next = final_next.max(page_next);
        if page_len < CONVERSATION_EVENTS_PAGE_SIZE || page_next <= after {
            break;
        }
        after = page_next;
    }

    drained.sort_by_key(|ev| ev.sequence);
    drained.dedup_by_key(|ev| ev.sequence);
    Ok((drained, final_next))
}

mod detail;
use detail::*;
#[cfg(test)]
mod tests;
