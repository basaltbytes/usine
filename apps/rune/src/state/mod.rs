//! Application state, navigation routes, backend event reducer, and formatting helpers.

mod board;
mod conversations;
mod events;
mod events_admin;
mod events_config;
mod events_run;
mod events_task;
mod formatting;
mod route;
mod run;
mod settings;
mod task;
mod toasts_notify;

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::Duration;

use rune::{Image, ImageCache, Pixels, TextEdit, Tx};
use rune_kit::ToastStack;
use rune_kit::diff::DiffState;
use rune_kit::shell::PaneState;
use tokio::sync::mpsc::UnboundedSender;

use usine_rune_core::api::types::{
    Action, ApiVersions, AuthInfoView, ConfigurationCapabilitiesView, ConfigurationView,
    ConversationEventEntry, ConversationListEntry, ConversationStatusView, ConversationView,
    DeskView, FactoryOverview, NeedView, OperatorView, PermissionGrant, PluginOperationView,
    PluginsView, ProjectView, ProviderStatusView, SetupIdentityRefusedRepo, SetupStateView,
};
use usine_rune_core::commands::{
    AppCommand, BrowserAuthState, LogLine, ServerSnapshot, SetupManifestState, TokenView,
};
use usine_rune_core::config::SavedConnection;
use usine_rune_core::keychain::KeychainStatus;
use usine_rune_core::references::ReferenceCatalog;
use usine_rune_core::updater::{InstallSource, UpdaterSnapshot, UpdaterStatus};
use usine_rune_core::version_gate::{
    BUILD_CHANNEL, CLIENT_VERSION, VersionGateState, default_update_channel,
};

use crate::theme::UsineTheme;
use crate::ui::live_clock::LiveClockStore;

pub use crate::ui::scenes::scenes;

pub use board::{
    BoardCancelConfirm, BoardDragState, BoardMenuSub, BoardMovePhase, BoardUiState,
    FoldedLaneState, TaskRunHistoryCache, TrackedBoardMove,
};
pub use conversations::{ConversationPanelState, ConversationPanelView, ConversationUiState};
pub use formatting::{
    clock_label, clock_seconds_label, day_time_label, duration_label_web, elapsed_label,
    format_cost, format_duration_ms, format_tokens, full_time_label, relative_time,
};
pub use route::Route;
pub use run::{
    AttemptCacheFingerprint, DisclosureState, OutlineSelection, ReaderDocumentCacheKey,
    RunDrawerState, RunDrawerTab, RunEditFormState, RunEditIntent, RunState,
};
pub use settings::{
    AccessUiState, ConfigCatalogState, CreateEntityStep, EntityEditorState, HistoryUiState,
    MembersUiState, PendingConnectionSwitch, PendingEditorLeave, PendingOperationConfirm,
    StatisticsBreakdownTab,
    StatisticsUiState, TokenOperationsEditMode, TokensUiState, UpgradeUiState, WorkersUiState,
};
pub use task::{
    BlobLoadCache, CachedFileDiff, PrCompareChoice, PrFilesCache, RunTextCache, StepOutputCache,
    TaskState, TaskTab, WalkthroughDiffMode, WalkthroughReviewCache, WalkthroughUiState,
    compute_cached_file_diff,
};
pub use toasts_notify::{TOAST_ERROR_SECS, TOAST_INFO_SECS, ToastPayload};

/// Lifecycle state of an asynchronous GitHub owner avatar image fetch/decode.
#[derive(Clone, Debug)]
pub enum OwnerAvatarEntry {
    Pending,
    Buffered(Vec<u8>),
    Ready(Image),
}

/// Complete client state owned by Rune's UI thread.
pub struct AppState {
    pub theme: UsineTheme,
    pub cmd_tx: Option<UnboundedSender<AppCommand>>,
    pub avatar_cache: Option<ImageCache>,
    pub owner_avatars: HashMap<String, OwnerAvatarEntry>,
    pub server: ServerSnapshot,
    pub logs: Vec<LogLine>,
    pub log_base_seq: u64,
    pub show_logs_in_boot: bool,
    pub sse_live: bool,
    pub session_permissions: Vec<PermissionGrant>,
    pub session_operations: Option<Vec<String>>,
    pub session_loaded: bool,
    pub sign_out_confirm_open: bool,
    pub signing_out: bool,
    pub signed_out: bool,
    pub connections: Vec<SavedConnection>,
    pub active_connection_id: Option<String>,
    pub connections_loaded: bool,
    pub explicit_cli_target: bool,
    pub keychain_status: KeychainStatus,
    pub auth_info: Option<AuthInfoView>,
    pub version_gate: VersionGateState,
    pub browser_auth: BrowserAuthState,
    pub current_device_token: Option<TokenView>,
    pub setup_manifest: SetupManifestState,
    pub setup_identity_refusal: Option<Vec<SetupIdentityRefusedRepo>>,
    pub connections_modal_open: bool,
    pub updater: UpdaterSnapshot,
    pub updates_modal_open: bool,
    pub renaming_connection_id: Option<String>,
    pub rename_connection_input: TextEdit,
    pub add_remote_origin: TextEdit,
    pub add_remote_name: TextEdit,
    pub add_remote_error: Option<String>,
    pub setup_app_name: TextEdit,
    pub setup_app_org: TextEdit,
    pub last_opened_auth_url: Option<String>,
    pub last_opened_setup_url: Option<String>,
    pending_incoming_urls: Vec<String>,
    pub sidebar: PaneState,
    pub route: Route,
    pub overview: Option<FactoryOverview>,
    pub desk: DeskView,
    /// Lightweight `X-Usine-View: board` project projections (used by Board and metadata lookups).
    pub projects: HashMap<String, ProjectView>,
    /// Complete `X-Usine-View: full` project projections (used by Tasks and reference chips so
    /// board-only SSE refreshes never wipe folded/settled tasks).
    pub projects_full: HashMap<String, ProjectView>,
    pub folded_lanes: HashMap<(String, String), FoldedLaneState>,
    pub expanded_history_lanes: HashSet<String>,
    pub lane_move_open: Option<String>,
    pub board_ui: BoardUiState,
    pub active_task: Option<TaskState>,
    pub active_run: Option<RunState>,
    pub run_drawer: Option<RunDrawerState>,
    pub notification_tray_open: bool,
    pub tray_confirm_cancel: Option<String>,
    pub overview_confirm_cancel: Option<String>,
    pub configuration: Option<ConfigurationView>,
    pub capabilities: ConfigurationCapabilitiesView,
    pub capabilities_revision: u64,
    pub server_versions: Option<ApiVersions>,
    pub plugins: Option<PluginsView>,
    pub plugins_loading: bool,
    pub plugins_error: Option<String>,
    pub plugin_preflight_busy: HashSet<String>,
    pub plugin_operations: Vec<PluginOperationView>,
    pub pending_operation_confirm: Option<PendingOperationConfirm>,
    pub agents: Vec<String>,
    pub last_updated: Option<String>,
    pub selected_loop: Option<String>,
    pub loops_ui: crate::ui::loops::LoopsUiState,
    pub statistics: StatisticsUiState,
    pub entity_editor: EntityEditorState,
    pub history_ui: HistoryUiState,
    pub workers_ui: WorkersUiState,
    pub members_ui: MembersUiState,
    pub access_ui: AccessUiState,
    pub upgrade_ui: UpgradeUiState,
    pub tokens_ui: TokensUiState,
    pub config_catalog: ConfigCatalogState,
    pub conversation_status: Option<ConversationStatusView>,
    pub conversations: Vec<ConversationListEntry>,
    pub active_conversation: Option<ConversationView>,
    pub conversation_events: HashMap<String, Vec<ConversationEventEntry>>,
    pub conversation_panel: ConversationPanelState,
    pub conversation_ui: ConversationUiState,
    pub composer_input: TextEdit,
    pub new_conversation_input: TextEdit,
    pub creating_conversation: bool,
    pub preloaded_reference_projects: HashSet<String>,
    pub preloaded_configuration: bool,
    pub setup: Option<SetupStateView>,
    pub providers: Option<ProviderStatusView>,
    pub providers_error: Option<String>,
    pub api_key_inputs: HashMap<String, TextEdit>,
    pub provider_code_input: TextEdit,
    pub tasks_filter: TextEdit,
    pub tasks_repository_filter: HashMap<String, String>,
    pub tasks_pool_popover: Option<String>,
    pub palette_open: bool,
    pub palette_query: TextEdit,
    pub palette_index: usize,
    pub error_banner: Option<String>,
    pub toast_stack: ToastStack<ToastPayload>,
    pub last_clock: f64,
    pub toast_wake_dirty: bool,
    toast_hovered_ids: HashSet<u64>,
    toast_focused_ids: HashSet<u64>,
    pub notified_attention_ids: HashSet<String>,
    pub attention_seeded: bool,
    pub frame_remembered: bool,
    pub is_scene_fixture: bool,
    desk_loaded: bool,
    pub dismissed_expanded: bool,
    pub live_clocks: LiveClockStore,
    pub deterministic_now_ms: Option<i64>,
    pub(crate) empty_diff_state: DiffState,
}

impl AppState {
    pub fn new(instance_dir: PathBuf, cmd_tx: Option<UnboundedSender<AppCommand>>) -> Self {
        Self {
            theme: UsineTheme::mocha(),
            cmd_tx,
            avatar_cache: None,
            owner_avatars: HashMap::new(),
            server: ServerSnapshot::idle(instance_dir),
            logs: Vec::new(),
            log_base_seq: 0,
            show_logs_in_boot: true,
            sse_live: false,
            session_permissions: Vec::new(),
            session_operations: None,
            session_loaded: false,
            sign_out_confirm_open: false,
            signing_out: false,
            signed_out: false,
            connections: Vec::new(),
            active_connection_id: None,
            connections_loaded: false,
            explicit_cli_target: false,
            keychain_status: KeychainStatus::Available,
            auth_info: None,
            version_gate: VersionGateState::Compatible,
            browser_auth: BrowserAuthState::Idle,
            current_device_token: None,
            setup_manifest: SetupManifestState::Idle,
            setup_identity_refusal: None,
            connections_modal_open: false,
            updater: UpdaterSnapshot {
                current_version: CLIENT_VERSION.to_owned(),
                build_channel: BUILD_CHANNEL.to_owned(),
                active_channel: default_update_channel(),
                install_source: InstallSource::SourceCheckout,
                status: UpdaterStatus::Idle,
                last_checked_at: None,
                pending_channel_switch: None,
            },
            updates_modal_open: false,
            renaming_connection_id: None,
            rename_connection_input: TextEdit::default(),
            add_remote_origin: TextEdit::default(),
            add_remote_name: TextEdit::default(),
            add_remote_error: None,
            setup_app_name: TextEdit::default(),
            setup_app_org: TextEdit::default(),
            last_opened_auth_url: None,
            last_opened_setup_url: None,
            pending_incoming_urls: Vec::new(),
            sidebar: PaneState::new(244.0).range(188.0, 340.0),
            route: Route::Overview,
            overview: None,
            desk: DeskView::default(),
            projects: HashMap::new(),
            projects_full: HashMap::new(),
            folded_lanes: HashMap::new(),
            expanded_history_lanes: HashSet::new(),
            lane_move_open: None,
            board_ui: BoardUiState::default(),
            active_task: None,
            active_run: None,
            run_drawer: None,
            notification_tray_open: false,
            tray_confirm_cancel: None,
            overview_confirm_cancel: None,
            configuration: None,
            capabilities: ConfigurationCapabilitiesView::default(),
            capabilities_revision: 0,
            server_versions: None,
            plugins: None,
            plugins_loading: false,
            plugins_error: None,
            plugin_preflight_busy: HashSet::new(),
            plugin_operations: Vec::new(),
            pending_operation_confirm: None,
            agents: Vec::new(),
            last_updated: None,
            selected_loop: None,
            loops_ui: crate::ui::loops::LoopsUiState::default(),
            statistics: StatisticsUiState::default(),
            entity_editor: EntityEditorState::default(),
            history_ui: HistoryUiState::default(),
            workers_ui: WorkersUiState::default(),
            members_ui: MembersUiState::default(),
            access_ui: AccessUiState::default(),
            upgrade_ui: UpgradeUiState::default(),
            tokens_ui: TokensUiState::default(),
            config_catalog: ConfigCatalogState::default(),
            conversation_status: None,
            conversations: Vec::new(),
            active_conversation: None,
            conversation_events: HashMap::new(),
            conversation_panel: ConversationPanelState::default(),
            conversation_ui: ConversationUiState::default(),
            composer_input: TextEdit::default(),
            new_conversation_input: TextEdit::default(),
            creating_conversation: false,
            preloaded_reference_projects: HashSet::new(),
            preloaded_configuration: false,
            setup: None,
            providers: None,
            providers_error: None,
            api_key_inputs: HashMap::new(),
            provider_code_input: TextEdit::default(),
            tasks_filter: TextEdit::default(),
            tasks_repository_filter: HashMap::new(),
            tasks_pool_popover: None,
            palette_open: false,
            palette_query: TextEdit::default(),
            palette_index: 0,
            error_banner: None,
            toast_stack: ToastStack::default(),
            last_clock: 0.0,
            toast_wake_dirty: false,
            toast_hovered_ids: HashSet::new(),
            toast_focused_ids: HashSet::new(),
            notified_attention_ids: HashSet::new(),
            attention_seeded: false,
            frame_remembered: false,
            is_scene_fixture: false,
            desk_loaded: false,
            dismissed_expanded: false,
            live_clocks: LiveClockStore::new(),
            deterministic_now_ms: None,
            empty_diff_state: DiffState::default(),
        }
    }

    /// Marks this state as a deterministic headless scene/fixture so platform hooks (AppKit
    /// window frame persistence and OS notifications) are skipped.
    pub fn mark_scene_fixture(&mut self) {
        self.is_scene_fixture = true;
        self.frame_remembered = true;
    }

    /// Clears all instance-scoped UI state when switching to a different instance directory.
    pub fn reset_instance_state(&mut self) {
        self.logs.clear();
        self.log_base_seq = 0;
        self.sse_live = false;
        self.session_permissions.clear();
        self.session_operations = None;
        self.session_loaded = false;
        self.sign_out_confirm_open = false;
        self.signing_out = false;
        self.signed_out = false;
        self.auth_info = None;
        self.current_device_token = None;
        self.setup_manifest = SetupManifestState::Idle;
        self.setup_identity_refusal = None;
        self.last_opened_setup_url = None;
        self.route = Route::Overview;
        self.overview = None;
        self.desk = DeskView::default();
        self.projects.clear();
        self.projects_full.clear();
        self.folded_lanes.clear();
        self.expanded_history_lanes.clear();
        self.lane_move_open = None;
        self.board_ui = BoardUiState::default();
        self.active_task = None;
        self.active_run = None;
        self.run_drawer = None;
        self.notification_tray_open = false;
        self.tray_confirm_cancel = None;
        self.overview_confirm_cancel = None;
        self.configuration = None;
        self.capabilities = ConfigurationCapabilitiesView::default();
        self.capabilities_revision = self.capabilities_revision.wrapping_add(1);
        self.server_versions = None;
        self.plugins = None;
        self.plugins_loading = false;
        self.plugins_error = None;
        self.plugin_preflight_busy.clear();
        self.plugin_operations.clear();
        self.pending_operation_confirm = None;
        self.agents.clear();
        self.last_updated = None;
        self.selected_loop = None;
        self.loops_ui = crate::ui::loops::LoopsUiState::default();
        self.statistics.clear_hovers();
        self.statistics = StatisticsUiState::default();
        self.entity_editor = EntityEditorState::default();
        self.history_ui = HistoryUiState::default();
        self.workers_ui = WorkersUiState::default();
        self.members_ui = MembersUiState::default();
        self.access_ui = AccessUiState::default();
        self.upgrade_ui = UpgradeUiState::default();
        self.tokens_ui = TokensUiState::default();
        self.config_catalog = ConfigCatalogState::default();
        self.conversation_status = None;
        self.conversations.clear();
        self.active_conversation = None;
        self.conversation_events.clear();
        self.conversation_panel = ConversationPanelState::default();
        self.conversation_ui = ConversationUiState::default();
        self.composer_input = TextEdit::default();
        self.new_conversation_input = TextEdit::default();
        self.creating_conversation = false;
        self.preloaded_reference_projects.clear();
        self.preloaded_configuration = false;
        self.setup = None;
        self.providers = None;
        self.providers_error = None;
        self.api_key_inputs.clear();
        self.provider_code_input = TextEdit::default();
        self.tasks_filter = TextEdit::default();
        self.tasks_repository_filter.clear();
        self.tasks_pool_popover = None;
        self.palette_open = false;
        self.error_banner = None;
        self.notified_attention_ids.clear();
        self.attention_seeded = false;
        self.desk_loaded = false;
        self.dismissed_expanded = false;
        self.live_clocks.clear();
    }

    /// Switches instance folder or connection, opening `LeaveGuard` when leaving `Route::Loops` or
    /// a dirty configuration entity editor with unsaved edits.
    pub fn request_connection_switch(&mut self, switch: PendingConnectionSwitch) {
        if matches!(self.route, Route::Loops { .. }) && self.loops_ui.has_unsaved_changes() {
            self.palette_open = false;
            self.connections_modal_open = false;
            self.add_remote_error = None;
            self.renaming_connection_id = None;
            self.loops_ui.leave_guard =
                Some(crate::ui::loops::PendingLeave::ConnectionSwitch(switch));
            return;
        }
        if self.entity_editor.has_unsaved_changes() {
            self.palette_open = false;
            self.connections_modal_open = false;
            self.add_remote_error = None;
            self.renaming_connection_id = None;
            self.notification_tray_open = false;
            self.tray_confirm_cancel = None;
            self.entity_editor.leave_guard = Some(PendingEditorLeave::ConnectionSwitch(switch));
            return;
        }
        self.execute_connection_switch(switch);
    }

    /// Executes a deferred or unguarded connection switch immediately.
    pub fn execute_connection_switch(&mut self, switch: PendingConnectionSwitch) {
        match switch {
            PendingConnectionSwitch::SwitchInstance(dir) => self.switch_instance(dir),
            PendingConnectionSwitch::AddLocalConnection { instance_dir, name } => {
                self.send(AppCommand::AddLocalConnection { instance_dir, name });
            }
            PendingConnectionSwitch::AddRemoteConnection { origin, name } => {
                self.send(AppCommand::AddRemoteConnection { origin, name });
            }
            PendingConnectionSwitch::SelectConnection { id } => {
                self.send(AppCommand::SelectConnection { id });
            }
        }
    }

    /// Switches instance directory, opening `LeaveGuard` when leaving `Route::Loops` or a dirty
    /// configuration entity editor with unsaved edits.
    pub fn request_switch_instance(&mut self, dir: PathBuf) {
        self.request_connection_switch(PendingConnectionSwitch::SwitchInstance(dir));
    }

    /// Resets instance state immediately and dispatches `AppCommand::SwitchInstance`.
    pub fn switch_instance(&mut self, dir: PathBuf) {
        self.reset_instance_state();
        self.server = ServerSnapshot::idle(dir.clone());
        self.send(AppCommand::SwitchInstance(dir));
    }

    /// Sends a typed command to the background Tokio actor if connected.
    pub fn send(&self, cmd: AppCommand) {
        if let Some(tx) = &self.cmd_tx
            && let Err(err) = tx.send(cmd)
        {
            tracing::warn!("failed to enqueue backend command: {err}");
        }
    }

    /// Executes an interactive [`Action`] attached to a [`Notice`] or [`StalledItemView`].
    pub fn trigger_operation_action(&mut self, action: Action, tx: &mut Tx) {
        match action {
            Action::Open { url, .. } => {
                crate::ui::components::open_external_url(self, &url, tx);
            }
            Action::Operation {
                label,
                operation,
                parameters,
                repository,
                confirm,
                can,
            } => {
                if !can.allowed {
                    let reason = can
                        .reason_plain()
                        .unwrap_or_else(|| "Action is not permitted".to_owned());
                    self.push_toast_tx(reason, true, tx);
                    return;
                }
                if confirm {
                    self.pending_operation_confirm = Some(PendingOperationConfirm {
                        label,
                        operation,
                        parameters,
                        repository,
                    });
                } else {
                    self.send(AppCommand::CallOperation {
                        operation,
                        parameters,
                        repository,
                        label,
                    });
                }
            }
            Action::Unknown => {}
        }
    }

    /// Returns the expected tightest live-clock cadence implied by the current route and loaded
    /// data so timer wakes arm immediately on transitions before the upcoming `view()` commits.
    pub fn expected_live_clock_cadence(&self) -> Option<Duration> {
        let mut tightest: Option<Duration> = None;
        let mut consider = |d: Duration| {
            tightest = Some(match tightest {
                Some(prev) => prev.min(d),
                None => d,
            });
        };

        let active_run_live = self
            .active_run
            .as_ref()
            .and_then(|r| r.detail.as_ref())
            .is_some_and(|d| {
                d.duration.running_since.is_some()
                    || matches!(
                        d.run.state.as_str(),
                        "Running" | "Pending" | "Queued" | "Waiting"
                    )
                    || d.run.attempts.iter().any(|a| a.outcome.is_none())
            });

        if active_run_live
            && (matches!(self.route, Route::RunDetail { .. }) || self.run_drawer.is_some())
        {
            consider(Duration::from_secs(1));
        }

        let conv_visible = self.route == Route::Conversations || self.conversation_panel.open;
        let conv_running = self
            .active_conversation
            .as_ref()
            .is_some_and(|c| c.turns.iter().any(|t| t.parsed_state().is_running()));
        if conv_visible && conv_running {
            consider(Duration::from_secs(1));
        }

        match &self.route {
            Route::Overview => {
                if !self.desk.running.is_empty() {
                    consider(Duration::from_secs(1));
                }
                if !self.desk.last_outcomes.is_empty()
                    || self.desk.polls.iter().any(|p| p.polled_at.is_some())
                {
                    consider(Duration::from_secs(15));
                }
            }
            Route::Board { project } => {
                let has_inline = self.project_by_id(project).is_some_and(|proj| {
                    proj.board
                        .lanes
                        .iter()
                        .any(|lane| lane.items().iter().any(|item| item.run.is_some()))
                });
                let has_folded = self.folded_lanes.iter().any(|((p, _), lane)| {
                    p == project && lane.items.iter().any(|item| item.run.is_some())
                });
                if has_inline || has_folded {
                    consider(Duration::from_secs(30));
                }
            }
            Route::Tasks { project } => {
                let has_inline = self.project_by_id(project).is_some_and(|proj| {
                    proj.board.lanes.iter().any(|lane| {
                        lane.items()
                            .iter()
                            .any(|item| !item.usage.running_since.is_empty())
                    })
                });
                let has_folded = self.folded_lanes.iter().any(|((p, _), lane)| {
                    p == project
                        && lane
                            .items
                            .iter()
                            .any(|item| !item.usage.running_since.is_empty())
                });
                if has_inline || has_folded {
                    consider(Duration::from_secs(30));
                }
            }
            Route::TaskDetail { .. } => {
                if self
                    .active_task
                    .as_ref()
                    .and_then(|t| t.task.as_ref())
                    .is_some_and(|t| {
                        t.runs
                            .iter()
                            .any(|r| r.attempts.iter().any(|att| att.outcome.is_none()))
                    })
                {
                    consider(Duration::from_secs(30));
                }
            }
            Route::RunDetail { .. }
            | Route::Loops { .. }
            | Route::Conversations
            | Route::Setup
            | Route::NewProject
            | Route::ProjectSettings { .. }
            | Route::ProjectRepository { .. }
            | Route::ProjectAccess { .. }
            | Route::ProjectBinding { .. }
            | Route::ProjectHistory { .. }
            | Route::Agents
            | Route::AgentDetail { .. }
            | Route::Workers
            | Route::WorkerDetail { .. }
            | Route::Plugins
            | Route::PluginDetail { .. }
            | Route::Members
            | Route::InstanceSettings
            | Route::InstanceRepository { .. }
            | Route::InstanceAccess
            | Route::InstanceBinding { .. }
            | Route::InstanceHistory
            | Route::Tokens => {}
        }

        tightest
    }

    pub fn running_total(&self) -> usize {
        self.desk.running.len()
    }

    pub fn needs_you_total(&self) -> usize {
        self.overview.as_ref().map_or(0, |o| o.needs_you().len())
    }

    pub fn project_needs_count(&self, project_id: &str) -> usize {
        let Some(overview) = &self.overview else {
            return 0;
        };
        let Some(project) = self.projects.get(project_id).or_else(|| {
            overview
                .projects()
                .iter()
                .find(|p| p.project_id().as_ref() == project_id)
        }) else {
            return 0;
        };
        overview
            .needs_you()
            .iter()
            .filter(|need| need_matches_project(need, project))
            .count()
    }

    pub fn ordered_projects(&self) -> Vec<&ProjectView> {
        if let Some(overview) = &self.overview {
            return overview
                .projects()
                .iter()
                .map(|p| self.projects.get(p.project_id().as_ref()).unwrap_or(p))
                .collect();
        }
        let mut list: Vec<&ProjectView> = self.projects.values().collect();
        list.sort_by(|a, b| a.display_name().cmp(b.display_name()));
        list
    }

    pub fn project_by_id(&self, project_id: &str) -> Option<&ProjectView> {
        self.projects.get(project_id).or_else(|| {
            self.overview
                .as_ref()?
                .projects()
                .iter()
                .find(|p| p.project_id().as_ref() == project_id)
        })
    }

    /// Returns the complete `X-Usine-View: full` project view for the Tasks list.
    ///
    /// Falls back to [`Self::project_by_id`] only when the cached board projection has no
    /// unloaded folded lanes (`total_items > items.len()`), preventing a brief flash of an
    /// incomplete open-only task list while `SelectProjectFull` is in flight.
    pub fn project_tasks_by_id(&self, project_id: &str) -> Option<&ProjectView> {
        if let Some(full) = self.projects_full.get(project_id) {
            return Some(full);
        }
        self.project_by_id(project_id)
            .filter(|project| !project.has_unloaded_folded_lanes())
    }

    pub fn project_for_repository(&self, repository: &str) -> Option<String> {
        self.ordered_projects()
            .into_iter()
            .find(|p| {
                p.repository.eq_ignore_ascii_case(repository)
                    || p.repositories
                        .iter()
                        .any(|r| r.eq_ignore_ascii_case(repository))
            })
            .map(|p| p.project_id().into_owned())
    }

    pub fn api_key_input(&self, key: &str) -> TextEdit {
        self.api_key_inputs.get(key).cloned().unwrap_or_default()
    }

    pub fn api_key_input_mut(&mut self, key: String) -> &mut TextEdit {
        self.api_key_inputs.entry(key).or_default()
    }

    /// Initializes `avatar_cache` and decodes any raw avatar payloads buffered prior to startup.
    pub fn init_avatar_cache(&mut self, cache: ImageCache) {
        let buffered: Vec<(String, Vec<u8>)> = self
            .owner_avatars
            .iter()
            .filter_map(|(k, entry)| match entry {
                OwnerAvatarEntry::Buffered(bytes) => Some((k.clone(), bytes.clone())),
                _ => None,
            })
            .collect();
        for (key, bytes) in buffered {
            let img = cache.load_scaled(bytes, 24.0, 2.0);
            self.owner_avatars.insert(key, OwnerAvatarEntry::Ready(img));
        }
        self.avatar_cache = Some(cache);
    }

    /// Extracts the GitHub owner login from an `owner/repo` slug.
    pub fn extract_repo_owner(repository: &str) -> Option<&str> {
        let (owner, _) = repository.split_once('/')?;
        let trimmed = owner.trim();
        (!trimmed.is_empty()).then_some(trimmed)
    }

    /// Requests the GitHub owner avatar for `repository` once when connected to the backend actor.
    pub fn request_owner_avatar(&mut self, repository: &str) {
        if self.cmd_tx.is_none() {
            return;
        }
        let Some(owner) = Self::extract_repo_owner(repository) else {
            return;
        };
        let key = owner.to_ascii_lowercase();
        if self.owner_avatars.contains_key(&key) {
            return;
        }
        self.owner_avatars.insert(key, OwnerAvatarEntry::Pending);
        self.send(AppCommand::LoadOwnerAvatar {
            owner: owner.to_owned(),
        });
    }

    /// Requests owner avatars for a project's primary and member repositories.
    pub fn request_project_avatars(&mut self, project: &ProjectView) {
        self.request_owner_avatar(&project.repository);
        for repo in &project.repositories {
            self.request_owner_avatar(repo);
        }
    }

    /// Returns decoded avatar pixels for `repository`'s GitHub owner once ready without error.
    pub fn owner_avatar_pixels(&self, repository: &str) -> Option<&Pixels> {
        let owner = Self::extract_repo_owner(repository)?;
        let key = owner.to_ascii_lowercase();
        match self.owner_avatars.get(&key) {
            Some(OwnerAvatarEntry::Ready(img)) if img.is_ready() && img.error().is_none() => {
                Some(img.pixels())
            }
            _ => None,
        }
    }

    /// Builds a read-only [`ReferenceCatalog`] snapshot for resolving inline Markdown references.
    pub fn reference_catalog(&self) -> ReferenceCatalog<'_> {
        ReferenceCatalog {
            overview: self.overview.as_ref(),
            projects: &self.projects,
            projects_full: Some(&self.projects_full),
            desk: Some(&self.desk),
            configuration: self.configuration.as_ref(),
            shows_configuration: self.shows_view(OperatorView::Configuration) && self.is_admin(),
        }
    }
}

fn need_matches_project(need: &NeedView, project: &ProjectView) -> bool {
    let server_projects = need.projects();
    if !server_projects.is_empty() {
        let project_id = project.project_id();
        return server_projects.iter().any(|p| p.eq_ignore_ascii_case(project_id.as_ref()));
    }
    let Some(repo) = need.repository() else { return false };
    project.repository.eq_ignore_ascii_case(&repo)
        || project.repositories.iter().any(|r| r.eq_ignore_ascii_case(&repo))
}
