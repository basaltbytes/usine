//! Async HTTP read helpers and shared actor/fetch context.

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use futures_util::future::join_all;
use serde_json::Value;
use tokio::sync::mpsc;
use tracing::{debug, warn};

use crate::api::client::{ApiError, UsineClient};
use crate::api::types::{
    ChangeNotice, ConfigProblem, ConversationEventEntry, ConversationEventsResponse,
    ConversationView, FactoryOverview, FileChangesScope, ItemView, LoopDraftRequest,
    LoopPreviewRequest, PullRequestMergeCheckView, RunDetailView, StatisticsWindow, TaskView,
    is_open_item_state, is_pr_kind,
};
use crate::auth_flow::LoopbackCallbackServer;
use crate::commands::{
    BackendEvent, ConfigSection, ConfigurationEntityProbe, EventSink, TaskKey,
};
use crate::runtime::browser_auth::{
    BrowserAuthExchangedEvent, BrowserAuthPreparedEvent, RedactedUrl,
};
use crate::runtime::refresh::RefreshSlot;
use crate::version_gate::UpdateChannel;

/// Internal notifications sent from async fetch/SSE/timer tasks back to the runtime actor.
#[derive(Debug)]
pub(crate) enum InternalEvent {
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
        generation: u64,
        run_id: String,
        max_seq: u64,
    },
    ConversationFetched {
        generation: u64,
        conversation_id: String,
        detail: Option<Box<ConversationView>>,
        events: Option<(Vec<ConversationEventEntry>, u64)>,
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
    TaskCanonicalized {
        generation: u64,
        requested: TaskKey,
        canonical: TaskKey,
    },
    WalkthroughReviewSaveDone {
        generation: u64,
        run_id: String,
        name: String,
    },
    RefreshSlotDone {
        generation: u64,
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
    UpdateChannelPersisted(UpdateChannel),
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

/// Snapshot of active route selections used by SSE invalidation and post-mutation refreshes.
#[derive(Clone, Debug)]
pub(crate) struct ActiveView {
    pub overview_open: bool,
    pub board_or_tasks_open: bool,
    pub project: Option<String>,
    pub project_full: bool,
    pub unfolded_lanes: HashSet<(String, String)>,
    pub task: Option<TaskKey>,
    pub run_id: Option<String>,
    pub run_last_seq: u64,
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
            run_id: None,
            run_last_seq: 0,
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
        self.overview_open = false;
        self.board_or_tasks_open = true;
        self.loops_open = false;
        self.conversations_open = false;
        self.setup_open = false;
        self.config_section = None;
    }

    pub fn enter_task(&mut self, key: TaskKey) {
        self.task = Some(key);
        self.project_full = false;
        self.overview_open = false;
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
        self.overview_open = false;
        self.board_or_tasks_open = false;
        self.loops_open = true;
        self.conversations_open = false;
        self.setup_open = false;
        self.config_section = None;
    }

    pub fn enter_conversations(&mut self) {
        self.overview_open = false;
        self.board_or_tasks_open = false;
        self.loops_open = false;
        self.conversations_open = true;
        self.setup_open = false;
        self.config_section = None;
    }

    pub fn enter_setup(&mut self) {
        self.overview_open = false;
        self.board_or_tasks_open = false;
        self.loops_open = false;
        self.conversations_open = false;
        self.setup_open = true;
        self.config_section = None;
    }

    pub fn enter_config_section(&mut self, section: ConfigSection) {
        self.overview_open = false;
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
            RefreshSlot::Task(key) => self.task.as_ref() == Some(key),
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
            RefreshSlot::ConversationStatus | RefreshSlot::Conversations => true,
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

    pub async fn fetch_overview(&self, upgrade_member_if_ready: bool) -> Option<FactoryOverview> {
        match self.client.overview().await {
            Ok(overview) => {
                let is_ready = !overview.is_needs_setup();
                self.emit(BackendEvent::ErrorBanner(None));
                self.emit(BackendEvent::OverviewLoaded(overview.clone()));
                if is_ready && upgrade_member_if_ready {
                    let _ = self.ensure_member_session().await;
                }
                Some(overview)
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/views/overview");
                self.emit(BackendEvent::ErrorBanner(Some(err.to_string())));
                None
            }
        }
    }

    pub async fn fetch_overview_shell(
        &self,
        upgrade_member_if_ready: bool,
    ) -> Option<FactoryOverview> {
        match self.client.overview_shell().await {
            Ok(overview) => {
                let is_ready = !overview.is_needs_setup();
                self.emit(BackendEvent::ErrorBanner(None));
                self.emit(BackendEvent::OverviewShellLoaded(overview.clone()));
                if is_ready && upgrade_member_if_ready {
                    let _ = self.ensure_member_session().await;
                }
                Some(overview)
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/views/navigation");
                self.emit(BackendEvent::ErrorBanner(Some(err.to_string())));
                None
            }
        }
    }

    pub async fn fetch_attention(&self) {
        match self.client.overview_attention().await {
            Ok(attention) => {
                self.emit(BackendEvent::AttentionLoaded {
                    needs_you: attention.needs_you,
                    dismissed_needs: attention.dismissed_needs,
                });
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/views/attention");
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

    pub async fn fetch_desk(&self) {
        match self.client.desk().await {
            Ok(desk) => self.emit(BackendEvent::DeskLoaded(desk)),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/desk");
            }
        }
    }

    pub async fn fetch_project(&self, project: &str) {
        match self.client.project(project).await {
            Ok(view) => self.emit(BackendEvent::ProjectLoaded(view)),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(project = %project, error = %err, "Failed to fetch project board");
            }
        }
    }

    pub async fn fetch_project_full(&self, project: &str) {
        match self.client.project_full(project).await {
            Ok(view) => self.emit(BackendEvent::ProjectFullLoaded(view)),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(project = %project, error = %err, "Failed to fetch full project view");
            }
        }
    }

    pub async fn fetch_project_for_view(&self, project: &str, full: bool) {
        if full {
            self.fetch_project_full(project).await;
        } else {
            self.fetch_project(project).await;
        }
    }

    pub async fn fetch_folded_lane(&self, project: &str, lane: &str, offset: u64) {
        match self.client.lane_items(project, lane, offset).await {
            Ok(page) => self.emit(BackendEvent::FoldedLaneLoaded {
                project: project.to_owned(),
                lane: lane.to_owned(),
                offset,
                items: page.items,
                next_offset: page.next_offset,
            }),
            Err(err) => {
                warn!(
                    project = %project,
                    lane = %lane,
                    offset,
                    error = %err,
                    "Failed to fetch folded lane items"
                );
                self.emit(BackendEvent::FoldedLaneLoadFailed {
                    project: project.to_owned(),
                    lane: lane.to_owned(),
                    error: err.to_string(),
                });
            }
        }
    }

    pub async fn fetch_task_run_history(&self, repository: String, number: u64) {
        let result = match self.client.task_full(&repository, number).await {
            Ok(task) => Ok(task.runs),
            Err(err) => {
                warn!(
                    repository = %repository,
                    number,
                    error = %err,
                    "Failed to fetch full task run history"
                );
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::TaskRunHistoryLoaded {
            repository,
            number,
            result,
        });
    }

    pub async fn fetch_capabilities(&self) {
        match self.client.configuration_capabilities().await {
            Ok(caps) => self.emit(BackendEvent::CapabilitiesLoaded(caps)),
            Err(err) => debug!(error = %err, "Failed to fetch /api/configuration/capabilities"),
        }
    }

    pub async fn fetch_agents(&self) {
        match self.client.agents().await {
            Ok(agents) => self.emit(BackendEvent::AgentsLoaded(agents)),
            Err(err) => debug!(error = %err, "Failed to fetch /api/agents"),
        }
    }

    pub async fn fetch_task(&self, key: TaskKey) {
        fetch_task_with(
            Arc::clone(&self.client),
            Arc::clone(&self.sink),
            Arc::clone(&self.generation),
            self.my_gen,
            self.internal_tx.clone(),
            key,
        )
        .await;
    }

    pub async fn fetch_task_runs_page(&self, key: TaskKey, offset: u64) {
        let result = match self
            .client
            .task_runs_page(&key.repository, key.number, offset)
            .await
        {
            Ok(page) => Ok(page),
            Err(err) => {
                warn!(
                    repository = %key.repository,
                    number = key.number,
                    offset,
                    error = %err,
                    "Failed to fetch task runs page"
                );
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::TaskRunsPageLoaded {
            key,
            offset,
            result,
        });
    }

    pub async fn fetch_pull_request_files(
        &self,
        project: String,
        repository: String,
        pull_number: u64,
        scope: FileChangesScope,
        base: String,
        head: String,
    ) {
        let (result, stale_head) = match self
            .client
            .pull_request_files(&project, &repository, pull_number, scope, &base, &head)
            .await
        {
            Ok(files) => (Ok(files), false),
            Err(err) => {
                let stale = matches!(
                    &err,
                    ApiError::Http { status: 409, code, .. }
                        if code.as_deref().is_none_or(|c| {
                            c == "code_host.pull_request_files_changed"
                                || c == "PullRequestFilesChangedError"
                        })
                );
                warn!(
                    project = %project,
                    repository = %repository,
                    pull_number,
                    stale_head = stale,
                    error = %err,
                    "Failed to fetch pull request files"
                );
                (Err(err.to_string()), stale)
            }
        };
        self.emit(BackendEvent::PullRequestFilesLoaded {
            repository,
            pull_number,
            scope,
            base,
            head,
            result,
            stale_head,
        });
    }

    pub async fn fetch_run(&self, run_id: &str, tail_after: Option<u64>) {
        fetch_run_with(
            Arc::clone(&self.client),
            Arc::clone(&self.sink),
            Arc::clone(&self.generation),
            self.my_gen,
            self.internal_tx.clone(),
            run_id,
            tail_after,
        )
        .await;
    }

    pub async fn fetch_run_github_changes(&self, run_id: &str) {
        let result = match self.client.run_github_changes(run_id).await {
            Ok(changes) => Ok(changes),
            Err(err) => {
                debug!(run_id = %run_id, error = %err, "Failed to fetch run GitHub changes");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::RunGitHubChangesLoaded {
            run_id: run_id.to_owned(),
            result,
        });
    }

    pub async fn fetch_run_text(&self, run_id: String, part: String) {
        let result = match self.client.run_text_all(&run_id, &part, None).await {
            Ok(text) => Ok(text),
            Err(err) => {
                warn!(run_id = %run_id, part = %part, error = %err, "Failed to fetch run text");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::RunTextLoaded {
            run_id,
            part,
            result,
        });
    }

    pub async fn fetch_step_output(&self, run_id: String, name: String) {
        let (result, pruned) = match self.client.step_output(&run_id, &name).await {
            Ok(value) => (Ok(value), false),
            Err(err) => {
                let is_pruned = matches!(&err, ApiError::Http { status: 410, .. });
                warn!(
                    run_id = %run_id,
                    output = %name,
                    pruned = is_pruned,
                    error = %err,
                    "Failed to fetch step output"
                );
                (Err(err.to_string()), is_pruned)
            }
        };
        self.emit(BackendEvent::StepOutputLoaded {
            run_id,
            name,
            result,
            pruned,
        });
    }

    pub async fn fetch_project_blob(&self, project: String, repository: String, sha: String) {
        let result = match self.client.project_blob(&project, &repository, &sha).await {
            Ok(text) => Ok(text),
            Err(err) => {
                warn!(
                    project = %project,
                    repository = %repository,
                    sha = %sha,
                    error = %err,
                    "Failed to fetch project blob"
                );
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::ProjectBlobLoaded { sha, result });
    }

    pub async fn fetch_walkthrough_review(&self, run_id: String, name: String) {
        let _ = self.ensure_member_session().await;
        let result = match self.client.walkthrough_review(&run_id, &name).await {
            Ok(review) => Ok(review),
            Err(err) => {
                warn!(
                    run_id = %run_id,
                    output = %name,
                    error = %err,
                    "Failed to fetch walkthrough review marks"
                );
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::WalkthroughReviewLoaded {
            run_id,
            name,
            result,
        });
    }

    pub async fn fetch_run_earlier(&self, run_id: &str, attempt_id: &str, before: u64) {
        match self.client.run_earlier(run_id, attempt_id, before).await {
            Ok(detail) => self.emit(BackendEvent::RunLoaded {
                detail,
                append_tail: false,
                prepend_earlier: true,
                earlier_attempt_id: Some(attempt_id.to_owned()),
            }),
            Err(err) => {
                warn!(
                    run_id = %run_id,
                    attempt_id = %attempt_id,
                    before,
                    error = %err,
                    "Failed to load earlier transcript page"
                );
                self.emit(BackendEvent::ActionFinished {
                    label: "Load earlier transcript".to_owned(),
                    error: Some(err.to_string()),
                });
            }
        }
    }

    pub async fn fetch_configuration(&self) {
        match self.client.configuration().await {
            Ok(config) => self.emit(BackendEvent::ConfigurationLoaded(config)),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/configuration");
            }
        }
        self.fetch_capabilities().await;
    }

    /// Loads configuration, head revision, project entity, and every non-schedule loop entity
    /// belonging to `project`.
    pub async fn fetch_flow_project(&self, project: &str) {
        let config = match self.client.configuration().await {
            Ok(config) => {
                self.emit(BackendEvent::ConfigurationLoaded(config.clone()));
                config
            }
            Err(err) => {
                warn!(project = %project, error = %err, "Failed to fetch /api/configuration for flow view");
                return;
            }
        };

        self.fetch_capabilities().await;

        let mut head_number = match self.client.configuration_head().await {
            Ok(head) => head.number,
            Err(err) => {
                warn!(project = %project, error = %err, "Failed to fetch /api/configuration/head");
                0
            }
        };

        let project_entity = match self.client.configuration_entity("project", project).await {
            Ok(entity) => {
                head_number = head_number.max(entity.number);
                Some(entity)
            }
            Err(err) => {
                debug!(project = %project, error = %err, "Project configuration entity unavailable");
                None
            }
        };

        let prefix = format!("{project}/");
        let loop_names: Vec<String> = config
            .loops
            .iter()
            .filter(|lp| lp.name.starts_with(&prefix))
            .map(|lp| lp.name.clone())
            .collect();

        let fetched = join_all(loop_names.iter().map(|name| async {
            (name.as_str(), self.client.configuration_entity("loop", name).await)
        }))
        .await;

        let mut loop_entities = Vec::with_capacity(fetched.len());
        for (name, res) in fetched {
            match res {
                Ok(entity) => {
                    head_number = head_number.max(entity.number);
                    loop_entities.push(entity);
                }
                Err(err) => {
                    warn!(project = %project, loop_name = %name, error = %err, "Failed to fetch loop entity for flow view");
                }
            }
        }

        self.emit(BackendEvent::FlowProjectLoaded {
            project: project.to_owned(),
            head_number,
            project_entity,
            loop_entities,
        });
    }

    /// Reloads a single configuration entity for the Flow view.
    pub async fn fetch_flow_entity(&self, project: &str, kind: &str, identifier: &str) {
        match self.client.configuration_entity(kind, identifier).await {
            Ok(entity) => self.emit(BackendEvent::FlowEntityReloaded {
                project: project.to_owned(),
                entity,
            }),
            Err(err) => {
                warn!(
                    project = %project,
                    kind = %kind,
                    identifier = %identifier,
                    error = %err,
                    "Failed to reload configuration entity"
                );
                self.emit(BackendEvent::ActionFinished {
                    label: format!("Reload {kind} {identifier}"),
                    error: Some(err.to_string()),
                });
            }
        }
    }

    /// Checks a loop draft without writing a revision.
    pub async fn check_loop_draft(
        &self,
        request_id: u64,
        name: String,
        value: Option<Value>,
        text: Option<String>,
    ) {
        let req = LoopDraftRequest {
            name: name.clone(),
            value,
            text,
        };
        match self.client.check_loop(&req).await {
            Ok(resp) => self.emit(BackendEvent::LoopCheckLoaded {
                request_id,
                name,
                problems: resp.problems,
                error: None,
            }),
            Err(ApiError::ConfigurationInvalid { message, problems }) => {
                let converted: Vec<ConfigProblem> = problems
                    .iter()
                    .map(|p| p.to_config_problem())
                    .collect();
                self.emit(BackendEvent::LoopCheckLoaded {
                    request_id,
                    name,
                    problems: converted,
                    error: Some(message),
                });
            }
            Err(err) => {
                debug!(request_id, loop_name = %name, error = %err, "Loop check request failed");
                self.emit(BackendEvent::LoopCheckLoaded {
                    request_id,
                    name,
                    problems: Vec::new(),
                    error: Some(err.to_string()),
                });
            }
        }
    }

    /// Previews matching stored items and prompt rendering for a loop draft.
    ///
    /// When `value` is `None`, fetches the current stored loop entity first so schedule loops or
    /// not-yet-hydrated loops preview against their real configuration.
    pub async fn preview_loop(&self, name: String, value: Option<Value>, item_key: Option<String>) {
        let resolved_value = match value {
            Some(v) => v,
            None => match self.client.configuration_entity("loop", &name).await {
                Ok(entity) => entity.value,
                Err(err) => {
                    self.emit(BackendEvent::LoopPreviewLoaded {
                        name,
                        preview: Err(err.to_string()),
                    });
                    return;
                }
            },
        };
        let req = LoopPreviewRequest {
            name: name.clone(),
            value: resolved_value,
            item_key,
        };
        let preview = self
            .client
            .preview_loop(&req)
            .await
            .map_err(|err| err.to_string());
        self.emit(BackendEvent::LoopPreviewLoaded { name, preview });
    }

    pub async fn fetch_conversation_status(&self) {
        match self.client.conversation_status().await {
            Ok(status) => self.emit(BackendEvent::ConversationStatusLoaded(status)),
            Err(err) => {
                self.observe_api_error(&err);
                debug!(error = %err, "Failed to fetch /api/conversations/status");
            }
        }
    }

    pub async fn fetch_conversations(&self) {
        match self.client.conversations().await {
            Ok(list) => self.emit(BackendEvent::ConversationsLoaded(list)),
            Err(err) => {
                self.observe_api_error(&err);
                debug!(error = %err, "Failed to fetch /api/conversations");
            }
        }
    }

    pub async fn fetch_conversation(&self, id: &str, events_after: u64) {
        let (detail_res, events_res) = tokio::join!(
            self.client.conversation(id),
            drain_conversation_events_with(&*self.client, id, events_after),
        );
        let detail = match detail_res {
            Ok(view) => Some(Box::new(view)),
            Err(err) => {
                warn!(conversation_id = %id, error = %err, "Failed to fetch conversation");
                None
            }
        };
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
        if detail.is_some() || events.is_some() {
            self.send_internal(InternalEvent::ConversationFetched {
                generation: self.my_gen,
                conversation_id: id.to_owned(),
                detail,
                events,
            });
        }
    }

    pub async fn fetch_setup(&self) {
        match self.client.setup_state().await {
            Ok(setup) => {
                let tag = setup.tag().to_owned();
                let providers = match self.client.providers().await {
                    Ok(p) => {
                        self.send_internal(InternalEvent::ProviderLoginsActive {
                            generation: self.my_gen,
                            active: p.has_in_progress_login(),
                        });
                        Some(p)
                    }
                    Err(err) => {
                        self.observe_api_error(&err);
                        debug!(error = %err, "Provider status unavailable during setup read");
                        self.send_internal(InternalEvent::ProviderLoginsActive {
                            generation: self.my_gen,
                            active: false,
                        });
                        None
                    }
                };
                self.send_internal(InternalEvent::SetupStateObserved {
                    generation: self.my_gen,
                    tag,
                });
                self.emit(BackendEvent::SetupLoaded { setup, providers });
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/setup");
            }
        }
    }

    pub async fn fetch_providers(&self) {
        let result = match self.client.providers().await {
            Ok(providers) => {
                self.send_internal(InternalEvent::ProviderLoginsActive {
                    generation: self.my_gen,
                    active: providers.has_in_progress_login(),
                });
                Ok(providers)
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/providers");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::ProvidersLoaded(result));
    }

    pub async fn fetch_session(&self) {
        match self.client.session().await {
            Ok(session) => self.emit(BackendEvent::SessionLoaded(session)),
            Err(err) => {
                self.observe_api_error(&err);
                debug!(error = %err, "Failed to fetch /api/auth/session");
            }
        }
    }

    pub async fn fetch_statistics(&self, window: StatisticsWindow) {
        let result = match self.client.statistics(window).await {
            Ok(stats) => Ok(stats),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(window = window.as_query_str(), error = %err, "Failed to fetch /api/statistics");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::StatisticsLoaded { window, result });
    }

    pub async fn fetch_run_statistics(&self, window: StatisticsWindow) {
        let result = match self.client.run_statistics(window).await {
            Ok(stats) => Ok(stats),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(window = window.as_query_str(), error = %err, "Failed to fetch /api/statistics/runs");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::RunStatisticsLoaded { window, result });
    }

    pub async fn fetch_configuration_entity(&self, kind: String, identifier: String) {
        let result = match self.client.configuration_entity(&kind, &identifier).await {
            Ok(entity) => Ok(entity),
            Err(err) => {
                warn!(kind = %kind, identifier = %identifier, error = %err, "Failed to fetch configuration entity");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::ConfigurationEntityLoaded {
            kind,
            identifier,
            result,
        });
    }

    pub async fn probe_configuration_entity(&self, kind: String, identifier: String) {
        let result = match self.client.configuration_entity(&kind, &identifier).await {
            Ok(entity) => Ok(ConfigurationEntityProbe::Exists(Box::new(entity))),
            Err(ApiError::Http { status: 404, .. }) => match self.client.configuration_head().await {
                Ok(head) => Ok(ConfigurationEntityProbe::Available { head: head.number }),
                Err(err) => Err(err.to_string()),
            },
            Err(err) => Err(err.to_string()),
        };
        self.emit(BackendEvent::ConfigurationEntityProbed {
            kind,
            identifier,
            result,
        });
    }

    pub async fn poll_configuration_writes(&self) {
        match self.client.configuration_writes().await {
            Ok(writes) => self.emit(BackendEvent::ConfigurationWritesLoaded(writes)),
            Err(err) => debug!(error = %err, "Failed to poll /api/configuration/writes"),
        }
    }

    pub async fn fetch_configuration_revisions(
        &self,
        project: Option<String>,
        kind: Option<String>,
        identifier: Option<String>,
        before: Option<u64>,
    ) {
        let result = match self
            .client
            .configuration_revisions(
                project.as_deref(),
                kind.as_deref(),
                identifier.as_deref(),
                before,
                Some(50),
            )
            .await
        {
            Ok(page) => Ok(page),
            Err(err) => {
                warn!(error = %err, "Failed to fetch /api/configuration/revisions");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::ConfigurationRevisionsLoaded {
            project,
            kind,
            identifier,
            before,
            result,
        });
    }

    pub async fn fetch_configuration_revision(&self, number: u64, project: Option<&str>) {
        let result = match self.client.configuration_revision(number, project).await {
            Ok(rev) => Ok(rev),
            Err(err) => {
                warn!(revision = number, error = %err, "Failed to fetch configuration revision");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::ConfigurationRevisionLoaded { number, result });
    }

    pub async fn fetch_configuration_repositories(&self) {
        let result = match self.client.configuration_repositories().await {
            Ok(repos) => Ok(repos),
            Err(err) => {
                warn!(error = %err, "Failed to fetch /api/configuration/repositories");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::ConfigurationRepositoriesLoaded(result));
    }

    pub async fn fetch_repository_labels(&self, repository: String) {
        let result = match self.client.configuration_labels(&repository).await {
            Ok(labels) => Ok(labels),
            Err(err) => {
                warn!(repository = %repository, error = %err, "Failed to fetch repository labels");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::RepositoryLabelsLoaded { repository, result });
    }

    pub async fn fetch_workers(&self) {
        let result = match self.client.workers().await {
            Ok(workers) => Ok(workers),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/workers");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::WorkersLoaded(result));
    }

    pub async fn fetch_members(&self) {
        let _ = self.ensure_member_session().await;
        let result = match self.client.members().await {
            Ok(members) => Ok(members),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/members");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::MembersLoaded(result));
    }

    pub async fn fetch_github_identity(&self) {
        let result = match self.client.github_identity().await {
            Ok(identity) => Ok(identity),
            Err(err) => {
                self.observe_api_error(&err);
                debug!(error = %err, "Failed to fetch /api/github");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::GitHubIdentityLoaded(result));
    }

    pub async fn fetch_upgrade(&self) {
        let result = match self.client.upgrade().await {
            Ok(upgrade) => Ok(upgrade),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/upgrade");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::UpgradeLoaded(result));
    }

    pub async fn fetch_supervisor_grants(&self) {
        let _ = self.ensure_member_session().await;
        let result = match self.client.supervisor_grants().await {
            Ok(grants) => Ok(grants),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/supervisor/grants");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::SupervisorGrantsLoaded(result));
    }

    pub async fn fetch_supervisor_actions(&self) {
        let _ = self.ensure_member_session().await;
        let result = match self.client.supervisor_actions().await {
            Ok(actions) => Ok(actions),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/supervisor/actions");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::SupervisorActionsLoaded(result));
    }

    pub async fn fetch_tokens(&self) {
        let _ = self.ensure_member_session().await;
        let result = match self.client.tokens().await {
            Ok(tokens) => Ok(tokens),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/tokens");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::TokensLoaded(result));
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
pub(crate) const MAX_AVATAR_BYTES: usize = 256 * 1024;
const AVATAR_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Validates a GitHub owner/organization handle for avatar fetching: 1..=39 ASCII `[A-Za-z0-9-]`,
/// never starting or ending with `-`, and guaranteed free of path/query/fragment characters.
pub fn is_valid_github_owner(owner: &str) -> bool {
    let bytes = owner.as_bytes();
    if bytes.is_empty() || bytes.len() > 39 {
        return false;
    }
    if bytes.first() == Some(&b'-') || bytes.last() == Some(&b'-') {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

/// Returns `true` when `host` is `github.com` or a subdomain of `githubusercontent.com`.
pub(crate) fn is_allowed_avatar_redirect_host(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    lower == "github.com"
        || (lower.ends_with(".githubusercontent.com")
            && lower.len() > ".githubusercontent.com".len())
}

/// Builds a lightweight unauthenticated HTTP client for fetching GitHub owner avatars.
///
/// Enforces a 5-second timeout, suppresses `Referer`, never attaches `Authorization`, and allows
/// at most 5 HTTPS-only redirects restricted strictly to `github.com` and
/// `*.githubusercontent.com`.
pub(crate) fn build_avatar_http_client() -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        .timeout(AVATAR_TIMEOUT)
        .connect_timeout(AVATAR_TIMEOUT)
        .referer(false)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                attempt.error("too many avatar redirects")
            } else if attempt.url().scheme() != "https" {
                attempt.error("refused non-HTTPS avatar redirect")
            } else if attempt
                .url()
                .host_str()
                .is_some_and(is_allowed_avatar_redirect_host)
            {
                attempt.follow()
            } else {
                attempt.error("refused avatar redirect outside GitHub host allowlist")
            }
        }))
        .build()
}

pub(crate) fn has_image_magic(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.starts_with(&[0xFF, 0xD8, 0xFF])
        || bytes.starts_with(b"GIF87a")
        || bytes.starts_with(b"GIF89a")
        || (bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP")
}

pub(crate) fn is_valid_avatar_payload(content_type: Option<&str>, bytes: &[u8]) -> bool {
    if bytes.is_empty() || bytes.len() > MAX_AVATAR_BYTES {
        return false;
    }
    if content_type.is_some_and(|ct| {
        ct.split(';')
            .next()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case("image/svg+xml")
    }) {
        return false;
    }
    has_image_magic(bytes)
}

pub(crate) async fn fetch_owner_avatar(client: &reqwest::Client, owner: &str) -> Option<Vec<u8>> {
    if !is_valid_github_owner(owner) {
        debug!(owner = %owner, "Skipping avatar fetch for invalid GitHub owner handle");
        return None;
    }
    let url = format!("https://github.com/{owner}.png?size=64");
    fetch_owner_avatar_from_url(client, &url, owner).await
}

pub(crate) async fn fetch_owner_avatar_from_url(
    client: &reqwest::Client,
    url: &str,
    owner: &str,
) -> Option<Vec<u8>> {
    let mut resp = match client
        .get(url)
        .header(reqwest::header::ACCEPT, "image/png,image/webp,image/jpeg,image/*;q=0.8")
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            debug!(owner = %owner, error = %err, "Avatar fetch failed; keeping monogram fallback");
            return None;
        }
    };
    if !resp.status().is_success() {
        debug!(owner = %owner, status = resp.status().as_u16(), "Avatar fetch returned non-success status");
        return None;
    }
    if resp
        .content_length()
        .is_some_and(|len| len > MAX_AVATAR_BYTES as u64)
    {
        debug!(owner = %owner, "Avatar response Content-Length exceeds 256 KiB limit");
        return None;
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);

    let mut bytes = Vec::new();
    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len().saturating_add(chunk.len()) > MAX_AVATAR_BYTES {
                    debug!(owner = %owner, "Avatar response body exceeded 256 KiB limit");
                    return None;
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(err) => {
                debug!(owner = %owner, error = %err, "Failed while reading avatar response body");
                return None;
            }
        }
    }

    if !is_valid_avatar_payload(content_type.as_deref(), &bytes) {
        debug!(
            owner = %owner,
            content_type = ?content_type,
            len = bytes.len(),
            "Avatar response failed image validation; keeping monogram fallback"
        );
        return None;
    }

    Some(bytes)
}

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

/// Returns the highest sequence present in `detail.transcript` only.
///
/// Never inspects `detail.session_state`, because `TAIL_TRANSCRIPT_LIMIT` caps `transcript` while
/// `session_state` jumps to HEAD; taking max across both would skip unread intermediate rows.
fn max_transcript_seq(detail: &RunDetailView) -> u64 {
    detail
        .transcript
        .iter()
        .map(|ev| ev.sequence)
        .max()
        .unwrap_or(0)
}

trait RunFetcher: Send + Sync + 'static {
    fn is_remote(&self) -> bool {
        false
    }

    fn fetch_run_detail(
        &self,
        run_id: &str,
    ) -> impl std::future::Future<Output = Result<RunDetailView, ApiError>> + Send;

    fn fetch_run_tail(
        &self,
        run_id: &str,
        after: u64,
    ) -> impl std::future::Future<Output = Result<RunDetailView, ApiError>> + Send;
}

impl RunFetcher for UsineClient {
    fn is_remote(&self) -> bool {
        UsineClient::is_remote(self)
    }

    async fn fetch_run_detail(&self, run_id: &str) -> Result<RunDetailView, ApiError> {
        self.run_detail(run_id).await
    }

    async fn fetch_run_tail(&self, run_id: &str, after: u64) -> Result<RunDetailView, ApiError> {
        self.run_tail(run_id, after).await
    }
}

async fn fetch_run_with<F: RunFetcher>(
    fetcher: Arc<F>,
    sink: Arc<dyn EventSink>,
    generation: Arc<AtomicU64>,
    my_gen: u64,
    internal_tx: mpsc::UnboundedSender<InternalEvent>,
    run_id: &str,
    tail_after: Option<u64>,
) {
    let tail_cursor = tail_after.filter(|&after| after > 0);
    let append_tail = tail_cursor.is_some();
    let result = match tail_cursor {
        Some(after) => fetcher.fetch_run_tail(run_id, after).await,
        None => fetcher.fetch_run_detail(run_id).await,
    };
    let mut detail = match result {
        Ok(detail) => detail,
        Err(err) => {
            notify_terminal_api_error(&err, fetcher.is_remote(), &generation, my_gen, &internal_tx);
            warn!(run_id = %run_id, append_tail, error = %err, "Failed to fetch run detail");
            return;
        }
    };

    // End-of-run drain loop matching `apps/web/src/lib/runs/transcript/fetch.ts:14-28`: when a
    // tail read sees `!can.cancel.allowed`, drain remaining pages until empty so >500-event bursts
    // aren't truncated when live tailing stops.
    if let Some(after) = tail_cursor
        && !detail.run.can.cancel.allowed
        && !detail.transcript.is_empty()
    {
        let mut last_seq = max_transcript_seq(&detail).max(after);
        let mut drained = std::mem::take(&mut detail.transcript);
        for _ in 0..MAX_DRAIN_PAGES {
            match fetcher.fetch_run_tail(run_id, last_seq).await {
                Ok(next_page) => {
                    let next_max = max_transcript_seq(&next_page);
                    let done = next_page.transcript.is_empty() || next_max <= last_seq;
                    if !next_page.transcript.is_empty() {
                        drained.extend(next_page.transcript);
                    }
                    detail = RunDetailView {
                        transcript: Vec::new(),
                        ..next_page
                    };
                    if done || detail.run.can.cancel.allowed {
                        break;
                    }
                    last_seq = next_max;
                }
                Err(err) => {
                    warn!(
                        run_id = %run_id,
                        after = last_seq,
                        error = %err,
                        "Failed to drain trailing transcript page after run ended"
                    );
                    break;
                }
            }
        }
        drained.sort_by_key(|ev| (ev.sequence, ev.attempt_id.clone()));
        drained.dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);
        detail.transcript = drained;
    }

    let max_seq = max_transcript_seq(&detail);
    if max_seq > 0
        && generation.load(Ordering::Acquire) == my_gen
        && internal_tx
            .send(InternalEvent::RunSeqObserved {
                generation: my_gen,
                run_id: run_id.to_owned(),
                max_seq,
            })
            .is_err()
    {
        debug!("Runtime actor internal channel closed after run detail fetch");
    }
    if generation.load(Ordering::Acquire) == my_gen {
        sink.emit(BackendEvent::RunLoaded {
            detail,
            append_tail,
            prepend_earlier: false,
            earlier_attempt_id: None,
        });
    }
}

trait TaskFetcher: Send + Sync + 'static {
    fn is_remote(&self) -> bool {
        false
    }

    fn fetch_task_view(
        &self,
        repository: String,
        number: u64,
    ) -> impl std::future::Future<Output = Result<TaskView, ApiError>> + Send;

    fn fetch_item_view(
        &self,
        repository: String,
        number: u64,
    ) -> impl std::future::Future<Output = Result<ItemView, ApiError>> + Send;

    fn fetch_merge_check(
        &self,
        repository: String,
        pull_number: u64,
        head: Option<String>,
    ) -> impl std::future::Future<Output = Result<PullRequestMergeCheckView, ApiError>> + Send;
}

impl TaskFetcher for UsineClient {
    fn is_remote(&self) -> bool {
        UsineClient::is_remote(self)
    }

    async fn fetch_task_view(&self, repository: String, number: u64) -> Result<TaskView, ApiError> {
        self.task(&repository, number).await
    }

    async fn fetch_item_view(&self, repository: String, number: u64) -> Result<ItemView, ApiError> {
        self.item(&repository, number, None, None).await
    }

    async fn fetch_merge_check(
        &self,
        repository: String,
        pull_number: u64,
        head: Option<String>,
    ) -> Result<PullRequestMergeCheckView, ApiError> {
        self.check_merge(&repository, pull_number, head.as_deref())
            .await
    }
}

async fn fetch_task_with<F: TaskFetcher>(
    fetcher: Arc<F>,
    sink: Arc<dyn EventSink>,
    generation: Arc<AtomicU64>,
    my_gen: u64,
    internal_tx: mpsc::UnboundedSender<InternalEvent>,
    key: TaskKey,
) {
    let emit = |event: BackendEvent| {
        if generation.load(Ordering::Acquire) == my_gen {
            sink.emit(event);
        }
    };

    let task = match fetcher
        .fetch_task_view(key.repository.clone(), key.number)
        .await
    {
        Ok(task) => task,
        Err(err) => {
            notify_terminal_api_error(&err, fetcher.is_remote(), &generation, my_gen, &internal_tx);
            warn!(
                repository = %key.repository,
                number = key.number,
                error = %err,
                "Failed to fetch task detail"
            );
            emit(BackendEvent::TaskLoadFailed {
                key,
                error: err.to_string(),
            });
            return;
        }
    };

    let canonical = TaskKey {
        repository: task.repository.clone(),
        number: task.number,
    };
    if canonical != key
        && generation.load(Ordering::Acquire) == my_gen
        && let Err(err) = internal_tx.send(InternalEvent::TaskCanonicalized {
            generation: my_gen,
            requested: key.clone(),
            canonical: canonical.clone(),
        })
    {
        debug!(error = %err, "Runtime actor dropped before TaskCanonicalized delivery");
    }

    // Emit the primary TaskView immediately so header and Walkthrough render without waiting on
    // GitHub threads or merge checks.
    emit(BackendEvent::TaskLoaded {
        key,
        task: task.clone(),
        item: None,
        merge: None,
    });

    let newest_pr_number = task
        .items
        .iter()
        .filter(|i| is_pr_kind(&i.kind))
        .map(|i| i.number)
        .max();

    let open_prs: Vec<(u64, Option<String>)> = task
        .items
        .iter()
        .filter(|i| is_pr_kind(&i.kind) && is_open_item_state(&i.state))
        .map(|i| {
            let head = i.pull_request.as_ref().map(|p| p.head.clone());
            (i.number, head)
        })
        .collect();

    tokio::spawn(async move {
        let emit_bg = |event: BackendEvent| {
            if generation.load(Ordering::Acquire) == my_gen {
                sink.emit(event);
            }
        };

        let item_fut = async {
            match fetcher
                .fetch_item_view(canonical.repository.clone(), canonical.number)
                .await
            {
                Ok(item) => {
                    emit_bg(BackendEvent::TaskItemLoaded {
                        key: canonical.clone(),
                        item,
                    });
                }
                Err(err) => {
                    debug!(
                        repository = %canonical.repository,
                        number = canonical.number,
                        error = %err,
                        "Optional item entries unavailable for task"
                    );
                }
            }
        };

        let pr_item_fut = async {
            if let Some(pr_number) = newest_pr_number
                && pr_number != canonical.number
            {
                match fetcher
                    .fetch_item_view(canonical.repository.clone(), pr_number)
                    .await
                {
                    Ok(pr_item) => {
                        emit_bg(BackendEvent::TaskPrItemLoaded {
                            key: canonical.clone(),
                            pull_number: pr_number,
                            item: pr_item,
                        });
                    }
                    Err(err) => {
                        debug!(
                            repository = %canonical.repository,
                            pull_number = pr_number,
                            error = %err,
                            "Optional PR item entries unavailable for task"
                        );
                    }
                }
            }
        };

        let merges_fut = join_all(open_prs.into_iter().map(|(pr_number, head)| {
            let fetcher = Arc::clone(&fetcher);
            let sink = Arc::clone(&sink);
            let generation = Arc::clone(&generation);
            let repo = canonical.repository.clone();
            async move {
                match fetcher.fetch_merge_check(repo.clone(), pr_number, head).await {
                    Ok(merge) => {
                        if generation.load(Ordering::Acquire) == my_gen {
                            sink.emit(BackendEvent::MergeCheckLoaded {
                                repository: repo,
                                pull_number: pr_number,
                                merge,
                            });
                        }
                    }
                    Err(err) => {
                        debug!(
                            repository = %repo,
                            pr_number,
                            error = %err,
                            "Optional merge check unavailable for task pull request"
                        );
                    }
                }
            }
        }));

        tokio::join!(item_fut, pr_item_fut, merges_fut);
    });
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::sync::atomic::AtomicUsize;
    use std::sync::{Arc, Mutex};

    use tokio::sync::{Barrier, Notify, mpsc};

    use super::*;
    use crate::api::types::{
        AgentBrain, Can, MergeCan, RunCan, RunDurationView, RunStateView, RunUsageView, RunView,
        TaskItemView, TaskLaneRef, TaskPullRequestMeta, TranscriptEventView,
    };
    use std::collections::VecDeque;

    struct RecordingSink {
        events: Mutex<Vec<BackendEvent>>,
        notify: Notify,
    }

    impl RecordingSink {
        fn new() -> Self {
            Self {
                events: Mutex::new(Vec::new()),
                notify: Notify::new(),
            }
        }

        fn snapshot(&self) -> Vec<BackendEvent> {
            self.events.lock().expect("lock").clone()
        }

        async fn wait_for_len(&self, expected: usize) -> Vec<BackendEvent> {
            loop {
                let current = self.snapshot();
                if current.len() >= expected {
                    return current;
                }
                self.notify.notified().await;
            }
        }
    }

    impl EventSink for RecordingSink {
        fn emit(&self, event: BackendEvent) {
            self.events.lock().expect("lock").push(event);
            self.notify.notify_waiters();
        }
    }

    struct FakeTaskFetcher {
        task_result: Result<TaskView, String>,
        parallel_barrier: Option<Arc<Barrier>>,
        release_secondary: Arc<Notify>,
        secondary_calls: AtomicUsize,
    }

    impl TaskFetcher for FakeTaskFetcher {
        async fn fetch_task_view(
            &self,
            _repository: String,
            _number: u64,
        ) -> Result<TaskView, ApiError> {
            match &self.task_result {
                Ok(task) => Ok(task.clone()),
                Err(msg) => Err(ApiError::Http {
                    status: 500,
                    code: Some("TaskReadFailed".to_owned()),
                    message: msg.clone(),
                }),
            }
        }

        async fn fetch_item_view(
            &self,
            repository: String,
            number: u64,
        ) -> Result<ItemView, ApiError> {
            self.secondary_calls.fetch_add(1, Ordering::SeqCst);
            if let Some(barrier) = &self.parallel_barrier {
                barrier.wait().await;
            }
            self.release_secondary.notified().await;
            Ok(ItemView {
                item_key: format!("{repository}#{number}"),
                repository,
                kind: if number == 188 {
                    "pr".to_owned()
                } else {
                    "issue".to_owned()
                },
                number,
                title: format!("Item #{number}"),
                url: format!("https://github.com/acme/core/issues/{number}"),
                state: "open".to_owned(),
                labels: Vec::new(),
                author: Some("operator".to_owned()),
                entries: Vec::new(),
                entries_total: 0,
                omitted: 0,
                next: None,
            })
        }

        async fn fetch_merge_check(
            &self,
            _repository: String,
            pull_number: u64,
            head: Option<String>,
        ) -> Result<PullRequestMergeCheckView, ApiError> {
            self.secondary_calls.fetch_add(1, Ordering::SeqCst);
            if let Some(barrier) = &self.parallel_barrier {
                barrier.wait().await;
            }
            self.release_secondary.notified().await;
            Ok(PullRequestMergeCheckView {
                pull_request: pull_number,
                head: Some(head.unwrap_or_else(|| "deadbeef".to_owned())),
                method: Some("squash".to_owned()),
                can: MergeCan {
                    merge: Can::allowed(),
                },
            })
        }
    }

    fn sample_task_with_pr() -> TaskView {
        TaskView {
            repository: "acme/core".to_owned(),
            number: 142,
            title: "Coalesce SSE refreshes".to_owned(),
            current: "acme/core#188".to_owned(),
            lane: TaskLaneRef {
                id: "reviewing".to_owned(),
                name: "Reviewing".to_owned(),
            },
            needs_you: false,
            items: vec![
                TaskItemView {
                    item_key: "acme/core#142".to_owned(),
                    kind: "issue".to_owned(),
                    number: 142,
                    title: "Issue #142".to_owned(),
                    url: "https://github.com/acme/core/issues/142".to_owned(),
                    state: "issue-open".to_owned(),
                    labels: Vec::new(),
                    conflicting: false,
                    pull_request: None,
                },
                TaskItemView {
                    item_key: "acme/core#188".to_owned(),
                    kind: "pr".to_owned(),
                    number: 188,
                    title: "PR #188".to_owned(),
                    url: "https://github.com/acme/core/pull/188".to_owned(),
                    state: "pr-open".to_owned(),
                    labels: Vec::new(),
                    conflicting: false,
                    pull_request: Some(TaskPullRequestMeta {
                        base: "main".to_owned(),
                        head: "a91f4c82".to_owned(),
                        checks: Some("SUCCESS".to_owned()),
                        review: None,
                    }),
                },
            ],
            runs: Vec::new(),
            runs_total: Some(0),
            comment_runs: Vec::new(),
            opened_by: None,
            issues: Vec::new(),
            comments: Vec::new(),
            attempt_changes: Vec::new(),
            run_lanes: Vec::new(),
            outputs: Vec::new(),
            merges: Vec::new(),
        }
    }

    #[tokio::test]
    async fn fetch_task_emits_task_loaded_immediately_before_parallel_secondary_reads() {
        // 4 parties: issue item + PR item + merge check + test coordinator.
        // Reaching the barrier proves all 3 secondary reads started concurrently in parallel!
        let barrier = Arc::new(Barrier::new(4));
        let release = Arc::new(Notify::new());
        let fetcher = Arc::new(FakeTaskFetcher {
            task_result: Ok(sample_task_with_pr()),
            parallel_barrier: Some(Arc::clone(&barrier)),
            release_secondary: Arc::clone(&release),
            secondary_calls: AtomicUsize::new(0),
        });
        let sink = Arc::new(RecordingSink::new());
        let sink_dyn: Arc<dyn EventSink> = sink.clone();
        let generation = Arc::new(AtomicU64::new(1));
        let (internal_tx, mut internal_rx) = mpsc::unbounded_channel();

        // Request via PR #188 so canonicalization to issue #142 is also verified.
        let requested_key = TaskKey {
            repository: "acme/core".to_owned(),
            number: 188,
        };
        fetch_task_with(
            Arc::clone(&fetcher),
            sink_dyn,
            generation,
            1,
            internal_tx,
            requested_key.clone(),
        )
        .await;

        // TaskLoaded MUST already be emitted even though all secondary reads are still blocked!
        let initial_events = sink.snapshot();
        assert_eq!(initial_events.len(), 1);
        assert!(matches!(
            &initial_events[0],
            BackendEvent::TaskLoaded {
                key,
                task,
                item: None,
                merge: None,
            } if *key == requested_key && task.number == 142
        ));

        // TaskCanonicalized must have been dispatched to the actor.
        let canonical_ev = internal_rx.try_recv().expect("TaskCanonicalized expected");
        assert!(matches!(
            canonical_ev,
            InternalEvent::TaskCanonicalized {
                generation: 1,
                requested,
                canonical,
            } if requested.number == 188 && canonical.number == 142
        ));

        // Wait for all 3 secondary fetches to enter simultaneously, then release them.
        barrier.wait().await;
        assert_eq!(fetcher.secondary_calls.load(Ordering::SeqCst), 3);
        release.notify_waiters();

        let all_events = sink.wait_for_len(4).await;
        assert!(all_events.iter().any(|ev| matches!(
            ev,
            BackendEvent::TaskItemLoaded { key, item } if key.number == 142 && item.number == 142
        )));
        assert!(all_events.iter().any(|ev| matches!(
            ev,
            BackendEvent::TaskPrItemLoaded {
                key,
                pull_number: 188,
                item,
            } if key.number == 142 && item.number == 188
        )));
        assert!(all_events.iter().any(|ev| matches!(
            ev,
            BackendEvent::MergeCheckLoaded {
                repository,
                pull_number: 188,
                merge,
            } if repository == "acme/core" && merge.head.as_deref() == Some("a91f4c82")
        )));
    }

    #[tokio::test]
    async fn fetch_task_emits_task_load_failed_on_error_without_secondary_reads() {
        let fetcher = Arc::new(FakeTaskFetcher {
            task_result: Err("backend timed out".to_owned()),
            parallel_barrier: None,
            release_secondary: Arc::new(Notify::new()),
            secondary_calls: AtomicUsize::new(0),
        });
        let sink = Arc::new(RecordingSink::new());
        let sink_dyn: Arc<dyn EventSink> = sink.clone();
        let generation = Arc::new(AtomicU64::new(1));
        let (internal_tx, _internal_rx) = mpsc::unbounded_channel();

        let key = TaskKey {
            repository: "acme/core".to_owned(),
            number: 142,
        };
        fetch_task_with(
            Arc::clone(&fetcher),
            sink_dyn,
            generation,
            1,
            internal_tx,
            key.clone(),
        )
        .await;

        let events = sink.snapshot();
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            BackendEvent::TaskLoadFailed { key: failed_key, error }
                if *failed_key == key && error.contains("backend timed out")
        ));
        assert_eq!(fetcher.secondary_calls.load(Ordering::SeqCst), 0);
    }

    fn sample_transcript_event(seq: u64) -> TranscriptEventView {
        TranscriptEventView {
            sequence: seq,
            attempt_id: "att-1".to_owned(),
            received_at: "2026-12-10T10:00:00Z".to_owned(),
            direction: "outbound".to_owned(),
            target: None,
            operator: None,
            payload: serde_json::json!({ "_tag": "Text", "text": format!("event-{seq}") }),
        }
    }

    fn sample_run_detail(
        can_cancel: bool,
        transcript_seqs: &[u64],
        session_state_seqs: &[u64],
        tokens: u64,
        ended_millis: u64,
    ) -> RunDetailView {
        RunDetailView {
            run: RunView {
                id: "run-1".to_owned(),
                item_key: "acme/core#1".to_owned(),
                item: None,
                issues: Vec::new(),
                loop_name: "core/work".to_owned(),
                repository: "acme/core".to_owned(),
                agent: "builder".to_owned(),
                agent_brain: AgentBrain::default(),
                state: if can_cancel {
                    RunStateView::from("Running")
                } else {
                    RunStateView::from("Succeeded")
                },
                ci_wait: None,
                handoff: None,
                upgrade_wait: None,
                provider_retry: None,
                machine_wait: None,
                loop_paused: false,
                opened_at: "2026-12-10T10:00:00Z".to_owned(),
                closed_at: (!can_cancel).then(|| "2026-12-10T10:05:00Z".to_owned()),
                task: "Implement feature".to_owned(),
                attempts: Vec::new(),
                approval: None,
                approval_reason: None,
                run_again: None,
                result_message: None,
                pull_request_url: None,
                failure_unresolved: false,
                can: RunCan {
                    cancel: if can_cancel {
                        Can::allowed()
                    } else {
                        Can::denied()
                    },
                    run_again: if !can_cancel {
                        Can::allowed()
                    } else {
                        Can::denied()
                    },
                    ..RunCan::default()
                },
                pickable_outcomes: None,
                incomplete_workflow_run_ids: None,
            },
            agent_definition_changed: false,
            event_dedup_key: String::new(),
            event_payload: Value::Null,
            transcript: transcript_seqs
                .iter()
                .map(|&s| sample_transcript_event(s))
                .collect(),
            session_state: session_state_seqs
                .iter()
                .map(|&s| sample_transcript_event(s))
                .collect(),
            earlier_transcript: Vec::new(),
            worker: Some("local".to_owned()),
            settled_item_state: None,
            duration: RunDurationView {
                ended_millis,
                running_since: None,
                unmeasured: 0,
            },
            usage: RunUsageView {
                tokens,
                pools: Vec::new(),
                sessions: Vec::new(),
            },
            unconfirmed_stop: None,
            machine: None,
            personal_token: None,
        }
    }

    struct FakeRunFetcher {
        detail_pages: Mutex<VecDeque<Result<RunDetailView, String>>>,
        tail_pages: Mutex<VecDeque<Result<RunDetailView, String>>>,
        tail_cursors: Mutex<Vec<u64>>,
    }

    impl FakeRunFetcher {
        fn new(
            detail_pages: Vec<Result<RunDetailView, String>>,
            tail_pages: Vec<Result<RunDetailView, String>>,
        ) -> Self {
            Self {
                detail_pages: Mutex::new(detail_pages.into()),
                tail_pages: Mutex::new(tail_pages.into()),
                tail_cursors: Mutex::new(Vec::new()),
            }
        }
    }

    impl RunFetcher for FakeRunFetcher {
        async fn fetch_run_detail(&self, _run_id: &str) -> Result<RunDetailView, ApiError> {
            let next = self
                .detail_pages
                .lock()
                .expect("lock")
                .pop_front()
                .expect("unexpected fetch_run_detail call");
            next.map_err(|message| ApiError::Http {
                status: 500,
                code: None,
                message,
            })
        }

        async fn fetch_run_tail(
            &self,
            _run_id: &str,
            after: u64,
        ) -> Result<RunDetailView, ApiError> {
            self.tail_cursors.lock().expect("lock").push(after);
            let next = self
                .tail_pages
                .lock()
                .expect("lock")
                .pop_front()
                .expect("unexpected fetch_run_tail call");
            next.map_err(|message| ApiError::Http {
                status: 500,
                code: None,
                message,
            })
        }
    }

    #[test]
    fn max_transcript_seq_ignores_higher_session_state_sequence() {
        let detail = sample_run_detail(true, &[10, 25, 50], &[900, 950], 100, 1_000);
        assert_eq!(max_transcript_seq(&detail), 50);

        let empty_transcript = sample_run_detail(true, &[], &[900], 100, 1_000);
        assert_eq!(max_transcript_seq(&empty_transcript), 0);
    }

    #[tokio::test]
    async fn fetch_run_drains_trailing_pages_when_run_ends_and_updates_metadata() {
        let page1 = sample_run_detail(false, &[101, 102], &[500], 1_000, 10_000);
        let page2 = sample_run_detail(false, &[103, 104], &[500], 2_500, 25_000);
        let page3 = sample_run_detail(false, &[], &[500], 2_600, 26_000);

        let fetcher = Arc::new(FakeRunFetcher::new(
            Vec::new(),
            vec![Ok(page1), Ok(page2), Ok(page3)],
        ));
        let sink = Arc::new(RecordingSink::new());
        let sink_dyn: Arc<dyn EventSink> = sink.clone();
        let generation = Arc::new(AtomicU64::new(1));
        let (internal_tx, mut internal_rx) = mpsc::unbounded_channel();

        fetch_run_with(
            Arc::clone(&fetcher),
            sink_dyn,
            generation,
            1,
            internal_tx,
            "run-1",
            Some(100),
        )
        .await;

        assert_eq!(
            *fetcher.tail_cursors.lock().expect("lock"),
            vec![100, 102, 104],
            "drain loop must advance cursor using transcript max, not session_state 500"
        );

        let events = sink.snapshot();
        assert_eq!(events.len(), 1);
        let BackendEvent::RunLoaded {
            detail,
            append_tail,
            prepend_earlier,
            ..
        } = &events[0]
        else {
            panic!("expected RunLoaded");
        };
        assert!(*append_tail);
        assert!(!*prepend_earlier);
        let seqs: Vec<u64> = detail.transcript.iter().map(|ev| ev.sequence).collect();
        assert_eq!(seqs, vec![101, 102, 103, 104]);
        assert_eq!(detail.usage.tokens, 2_600);
        assert_eq!(detail.duration.ended_millis, 26_000);

        let observed = internal_rx.try_recv().expect("RunSeqObserved");
        assert!(matches!(
            observed,
            InternalEvent::RunSeqObserved {
                generation: 1,
                ref run_id,
                max_seq: 104,
            } if run_id == "run-1"
        ));
    }

    #[tokio::test]
    async fn fetch_run_does_not_drain_while_running_or_on_cold_open_and_survives_drain_error() {
        // 1. Live running tail (`can_cancel == true`): single page, no drain.
        let live_page = sample_run_detail(true, &[11, 12], &[900], 500, 0);
        let fetcher = Arc::new(FakeRunFetcher::new(Vec::new(), vec![Ok(live_page)]));
        let sink = Arc::new(RecordingSink::new());
        let (internal_tx, mut internal_rx) = mpsc::unbounded_channel();

        fetch_run_with(
            Arc::clone(&fetcher),
            sink.clone(),
            Arc::new(AtomicU64::new(1)),
            1,
            internal_tx,
            "run-1",
            Some(10),
        )
        .await;
        assert_eq!(*fetcher.tail_cursors.lock().expect("lock"), vec![10]);
        assert!(matches!(
            internal_rx.try_recv().expect("RunSeqObserved"),
            InternalEvent::RunSeqObserved { max_seq: 12, .. }
        ));

        // 2. Cold open (`tail_after == None`) on finished run: single `fetch_run_detail`, no drain.
        let cold_page = sample_run_detail(false, &[499, 500], &[500], 900, 5_000);
        let cold_fetcher = Arc::new(FakeRunFetcher::new(vec![Ok(cold_page)], Vec::new()));
        let cold_sink = Arc::new(RecordingSink::new());
        let (cold_tx, _cold_rx) = mpsc::unbounded_channel();
        fetch_run_with(
            Arc::clone(&cold_fetcher),
            cold_sink.clone(),
            Arc::new(AtomicU64::new(1)),
            1,
            cold_tx,
            "run-1",
            None,
        )
        .await;
        assert!(cold_fetcher.tail_cursors.lock().expect("lock").is_empty());
        assert_eq!(cold_sink.snapshot().len(), 1);

        // 3. Error on drain page 2 still emits page 1 without losing collected events.
        let page1 = sample_run_detail(false, &[201, 202], &[500], 1_000, 10_000);
        let err_fetcher = Arc::new(FakeRunFetcher::new(
            Vec::new(),
            vec![Ok(page1), Err("transient timeout".to_owned())],
        ));
        let err_sink = Arc::new(RecordingSink::new());
        let (err_tx, mut err_rx) = mpsc::unbounded_channel();
        fetch_run_with(
            Arc::clone(&err_fetcher),
            err_sink.clone(),
            Arc::new(AtomicU64::new(1)),
            1,
            err_tx,
            "run-1",
            Some(200),
        )
        .await;
        assert_eq!(*err_fetcher.tail_cursors.lock().expect("lock"), vec![200, 202]);
        assert!(matches!(
            err_rx.try_recv().expect("RunSeqObserved"),
            InternalEvent::RunSeqObserved { max_seq: 202, .. }
        ));
        let emitted = err_sink.snapshot();
        assert_eq!(emitted.len(), 1);
        assert!(matches!(
            &emitted[0],
            BackendEvent::RunLoaded { detail, .. } if detail.transcript.len() == 2
        ));
    }

    #[tokio::test]
    async fn fetch_run_does_not_block_on_slow_github_changes() {
        // Simulate a slow `github-changes` fetch blocked forever on `slow_gh_gate` while `fetch_run`
        // completes immediately and emits `RunLoaded`.
        let slow_gh_gate = Arc::new(Notify::new());
        let slow_gh_started = Arc::new(Notify::new());
        let gate_clone = Arc::clone(&slow_gh_gate);
        let started_clone = Arc::clone(&slow_gh_started);
        let gh_task = tokio::spawn(async move {
            started_clone.notify_one();
            gate_clone.notified().await;
        });
        slow_gh_started.notified().await;

        let page = sample_run_detail(true, &[2, 3], &[3], 100, 0);
        let fetcher = Arc::new(FakeRunFetcher::new(Vec::new(), vec![Ok(page)]));
        let sink = Arc::new(RecordingSink::new());
        let (tx, _rx) = mpsc::unbounded_channel();

        // Completes immediately without waiting for `gh_task`.
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            fetch_run_with(
                fetcher,
                sink.clone(),
                Arc::new(AtomicU64::new(1)),
                1,
                tx,
                "run-1",
                Some(1),
            ),
        )
        .await
        .expect("fetch_run must not block on slow github-changes");

        assert_eq!(sink.snapshot().len(), 1);
        assert!(matches!(
            &sink.snapshot()[0],
            BackendEvent::RunLoaded { .. }
        ));
        assert!(!gh_task.is_finished());
        slow_gh_gate.notify_one();
        gh_task.await.expect("gh task join");
    }

    struct FakeConvEventsFetcher {
        pages: Mutex<VecDeque<Result<ConversationEventsResponse, String>>>,
        cursors: Mutex<Vec<u64>>,
    }

    impl FakeConvEventsFetcher {
        fn new(pages: Vec<Result<ConversationEventsResponse, String>>) -> Self {
            Self {
                pages: Mutex::new(pages.into()),
                cursors: Mutex::new(Vec::new()),
            }
        }
    }

    impl ConversationEventsFetcher for FakeConvEventsFetcher {
        async fn fetch_conversation_events_page(
            &self,
            _id: &str,
            after: u64,
        ) -> Result<ConversationEventsResponse, ApiError> {
            self.cursors.lock().expect("lock").push(after);
            let next = self
                .pages
                .lock()
                .expect("lock")
                .pop_front()
                .expect("unexpected conversation events page request");
            next.map_err(|message| ApiError::Http {
                status: 500,
                code: None,
                message,
            })
        }
    }

    fn conv_event_range(start: u64, count: usize) -> Vec<ConversationEventEntry> {
        (start..start + count as u64)
            .map(|seq| ConversationEventEntry {
                conversation: "c-1".to_owned(),
                sequence: seq,
                turn: "t-1".to_owned(),
                event: serde_json::json!({ "_tag": "TextOutput", "text": format!("ev-{seq}") }),
            })
            .collect()
    }

    #[tokio::test]
    async fn conversation_events_drain_multiple_full_pages_and_guard_against_loops() {
        // 1. Drains 450 events across 3 pages (200 + 200 + 50).
        let fetcher = FakeConvEventsFetcher::new(vec![
            Ok(ConversationEventsResponse {
                events: conv_event_range(1, 200),
                next: 200,
            }),
            Ok(ConversationEventsResponse {
                events: conv_event_range(201, 200),
                next: 400,
            }),
            Ok(ConversationEventsResponse {
                events: conv_event_range(401, 50),
                next: 450,
            }),
        ]);
        let (events, final_next) = drain_conversation_events_with(&fetcher, "c-1", 0)
            .await
            .expect("drained 3 pages");
        assert_eq!(events.len(), 450);
        assert_eq!(final_next, 450);
        assert_eq!(*fetcher.cursors.lock().expect("lock"), vec![0, 200, 400]);

        // 2. Stops immediately if a broken server returns `next <= after` on a full 200-event page.
        let stuck_fetcher = FakeConvEventsFetcher::new(vec![Ok(ConversationEventsResponse {
            events: conv_event_range(11, 200),
            next: 10,
        })]);
        let (stuck_events, stuck_next) = drain_conversation_events_with(&stuck_fetcher, "c-1", 10)
            .await
            .expect("stops on non-advancing cursor");
        assert_eq!(stuck_events.len(), 200);
        assert_eq!(stuck_next, 10);
        assert_eq!(*stuck_fetcher.cursors.lock().expect("lock"), vec![10]);

        // 3. Respects MAX_CONVERSATION_EVENT_PAGES safety ceiling on an infinite stream.
        struct InfiniteEventsFetcher {
            calls: AtomicUsize,
        }
        impl ConversationEventsFetcher for InfiniteEventsFetcher {
            async fn fetch_conversation_events_page(
                &self,
                _id: &str,
                after: u64,
            ) -> Result<ConversationEventsResponse, ApiError> {
                self.calls.fetch_add(1, Ordering::SeqCst);
                let next = after + CONVERSATION_EVENTS_PAGE_SIZE as u64;
                Ok(ConversationEventsResponse {
                    events: conv_event_range(after + 1, CONVERSATION_EVENTS_PAGE_SIZE),
                    next,
                })
            }
        }
        let inf = InfiniteEventsFetcher {
            calls: AtomicUsize::new(0),
        };
        let (capped, capped_next) = drain_conversation_events_with(&inf, "c-1", 0)
            .await
            .expect("capped drain");
        assert_eq!(inf.calls.load(Ordering::SeqCst), MAX_CONVERSATION_EVENT_PAGES);
        assert_eq!(
            capped.len(),
            MAX_CONVERSATION_EVENT_PAGES * CONVERSATION_EVENTS_PAGE_SIZE
        );
        assert_eq!(
            capped_next,
            (MAX_CONVERSATION_EVENT_PAGES * CONVERSATION_EVENTS_PAGE_SIZE) as u64
        );

        // 4. Error on page 2 preserves page 1 events instead of failing the entire read.
        let partial_fetcher = FakeConvEventsFetcher::new(vec![
            Ok(ConversationEventsResponse {
                events: conv_event_range(1, 200),
                next: 200,
            }),
            Err("transient network error".to_owned()),
        ]);
        let (partial_events, partial_next) = drain_conversation_events_with(&partial_fetcher, "c-1", 0)
            .await
            .expect("page 1 preserved");
        assert_eq!(partial_events.len(), 200);
        assert_eq!(partial_next, 200);
    }

    #[test]
    fn validates_github_owner_handles_and_avatar_payloads() {
        for valid in ["a", "octocat", "basaltbytes", "Acme-Org-42", &"a".repeat(39)] {
            assert!(is_valid_github_owner(valid), "expected `{valid}` valid");
        }
        for invalid in [
            "",
            "-leading",
            "trailing-",
            "owner/repo",
            "../etc",
            "user?size=64",
            "user#frag",
            "user.name",
            "user_name",
            "user name",
            &"a".repeat(40),
        ] {
            assert!(!is_valid_github_owner(invalid), "expected `{invalid}` invalid");
        }

        let png = b"\x89PNG\r\n\x1a\nfake-png-body";
        assert!(has_image_magic(png));
        assert!(is_valid_avatar_payload(None, png));
        assert!(is_valid_avatar_payload(Some("image/png"), png));

        let jpeg = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
        assert!(is_valid_avatar_payload(None, &jpeg));

        let webp = b"RIFF\x10\x00\x00\x00WEBPVP8 ";
        assert!(is_valid_avatar_payload(None, webp));

        // Rejects empty, SVG, spoofed MIME headers without raster magic, HTML, and oversized payloads.
        assert!(!is_valid_avatar_payload(Some("image/png"), &[]));
        assert!(!is_valid_avatar_payload(Some("image/svg+xml"), b"<svg/>"));
        assert!(!is_valid_avatar_payload(Some("image/png"), b"<svg xmlns='http://www.w3.org/2000/svg'/>"));
        assert!(!is_valid_avatar_payload(Some("image/svg+xml"), png));
        assert!(!is_valid_avatar_payload(Some("text/html"), b"<html>404</html>"));
        let too_big = vec![0x89u8; MAX_AVATAR_BYTES + 1];
        assert!(!is_valid_avatar_payload(Some("image/png"), &too_big));

        // Avatar redirect host allowlist accepts ONLY github.com and *.githubusercontent.com.
        for allowed in [
            "github.com",
            "GITHUB.COM",
            "github.com.",
            "avatars.githubusercontent.com",
            "avatars0.githubusercontent.com",
            "objects.githubusercontent.com.",
        ] {
            assert!(
                is_allowed_avatar_redirect_host(allowed),
                "expected redirect host `{allowed}` allowed"
            );
        }
        for blocked in [
            "",
            "githubusercontent.com",
            ".githubusercontent.com",
            "evilgithub.com",
            "evilgithubusercontent.com",
            "github.com.evil.example",
            "127.0.0.1",
            "169.254.169.254",
            "localhost",
        ] {
            assert!(
                !is_allowed_avatar_redirect_host(blocked),
                "expected redirect host `{blocked}` blocked"
            );
        }
    }
}
