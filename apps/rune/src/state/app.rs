use crate::ui::shell::inspector::Inspector;
use rune::{Image, ImageCache, Pixels, Provided, TextEdit, Tx, WindowHandle};
use rune_kit::ToastStack;
use rune_kit::diff::DiffState;
use rune_kit::shell::PaneState;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;
use usine_rune_core::api::types::{
    Action, ConfigurationCapabilitiesView, DeskView, NeedView, ProjectView, RunSummaryView,
};
use usine_rune_core::commands::{AppCommand, BrowserAuthState, ServerSnapshot, SetupManifestState};
use usine_rune_core::config::{Experimental, SavedConnection};
use usine_rune_core::keychain::KeychainStatus;
use usine_rune_core::updater::{InstallSource, UpdaterSnapshot, UpdaterStatus};
use usine_rune_core::version_gate::{
    BUILD_CHANNEL, CLIENT_VERSION, VersionGateState, default_update_channel,
};

use super::{
    AccessUiState, AppState, BoardUiState, ConfigCatalogState, ConversationPanelState,
    ConversationUiState, EntityEditorState, HistoryUiState, MembersUiState, OperationCall,
    OwnerAvatarEntry, Route, StatisticsUiState, Themes, TokensUiState, UpgradeUiState,
    WorkersUiState,
};
use crate::theme::UsineTheme;
use crate::ui::live_clock::{AGE_CADENCE, LiveClockStore};

impl AppState {
    pub fn new(instance_dir: PathBuf, cmd_tx: Option<UnboundedSender<AppCommand>>) -> Self {
        let themes = Themes::default();
        Self {
            theme: Provided::new(UsineTheme::new(themes.active())),
            themes,
            theme_select: Default::default(),
            experimental: Provided::new(Experimental::default()),
            cmd_tx,
            avatar_cache: None,
            decoding: Vec::new(),
            owner_avatars: HashMap::new(),
            server: ServerSnapshot::idle(instance_dir),
            logs: Vec::new(),
            log_base_seq: 0,
            show_logs_in_boot: true,
            sse_live: false,
            session_can: None,
            session_permissions: Vec::new(),
            session_operations: None,
            session_loaded: false,
            sign_out_confirm_open: false,
            signing_out: false,
            signed_out: false,
            connections: Vec::new(),
            active_connection_id: None,
            running_connection_id: None,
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
            app_settings_open: false,
            renaming_connection_id: None,
            rename_connection_input: TextEdit::default(),
            add_remote_origin: TextEdit::default(),
            add_remote_name: TextEdit::default(),
            add_remote_error: None,
            setup_credentials: TextEdit::default(),
            setup_read: Default::default(),
            setup_runtime_running: None,
            confirming_replacement: None,
            setup_app_name: TextEdit::default(),
            setup_app_org: TextEdit::default(),
            last_opened_auth_url: None,
            last_opened_setup_url: None,
            pending_incoming_urls: Vec::new(),
            sidebar: PaneState::new(262.0).range(188.0, 340.0),
            sidebar_ui: Default::default(),
            inspector: Inspector::default(),
            route: Route::Overview,
            workspace: Default::default(),
            leave_guard: None,
            overview: None,
            desk: DeskView::default(),
            projects: HashMap::new(),
            project_error: None,
            projects_full: HashMap::new(),
            folded_lanes: HashMap::new(),
            expanded_history_lanes: HashSet::new(),
            lane_move_open: None,
            board_ui: BoardUiState::default(),
            recent: Default::default(),
            walkthrough_marks: HashMap::new(),
            last_marks_read: 0,
            active_task: None,
            reader_memory: Default::default(),
            active_run: None,
            run_drawer: None,
            need_details_id: None,
            attention_first_seen: HashMap::new(),
            early_attention: None,
            approved_runs: HashSet::new(),
            notification_tray_open: false,
            pending_needs: Vec::new(),
            approval_refusals: HashMap::new(),
            hover_cards: Default::default(),
            run_id_copied: None,
            tray_confirm_cancel: None,
            overview_confirm_cancel: None,
            row_menu: None,
            cancel_run_confirm: None,
            configuration: None,
            capabilities: ConfigurationCapabilitiesView::default(),
            capabilities_revision: 0,
            catalog_revision: 0,
            server_versions: None,
            plugins: None,
            plugins_loading: false,
            plugins_error: None,
            plugin_preflight_busy: HashSet::new(),
            plugin_operations: Vec::new(),
            pending_operation_confirm: None,
            confirms_need: false,
            operations: Default::default(),
            review_requests: Default::default(),
            diff_comments: Default::default(),
            agents: Vec::new(),
            refresh: Default::default(),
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
            computers: Default::default(),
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
            tasks_filter: HashMap::new(),
            tasks_repository_filter: HashMap::new(),
            tasks_pool_popover: None,
            commands: Default::default(),
            desktop_plugins: Default::default(),
            slots: Default::default(),
            palette_open: false,
            palette_query: TextEdit::default(),
            palette_index: 0,
            error_banner: None,
            config_error: None,
            toast_stack: ToastStack::default(),
            last_clock: 0.0,
            toast_wake_dirty: false,
            toast_hovered_ids: HashSet::new(),
            toast_focused_ids: HashSet::new(),
            notified_attention_ids: HashSet::new(),
            attention_seeded: false,
            frame_remembered: false,
            is_scene_fixture: false,
            scene_page: None,
            desk_loaded: false,
            window: None,
            dock_badge: Default::default(),
            menu_bar: Default::default(),
            login_item: Default::default(),
            notifier: Default::default(),
            dismissed_expanded: false,
            tray_dismissed_expanded: false,
            live_clocks: LiveClockStore::new(),
            overview_origins: Default::default(),
            deterministic_now_ms: None,
            empty_diff_state: DiffState::default(),
        }
    }

    /// Gives the badge and the theme the window that shows them. Call on the UI thread.
    pub(crate) fn show_badge_and_theme_on(&mut self, window: WindowHandle) {
        window.set_color_scheme(self.color_scheme());
        self.dock_badge.show(Some(&window));
        self.window = Some(window);
    }

    /// Marks this state as a deterministic headless scene/fixture so platform hooks (AppKit
    /// window frame persistence and OS notifications) are skipped.
    pub fn mark_scene_fixture(&mut self) {
        self.is_scene_fixture = true;
        self.frame_remembered = true;
    }

    /// Clears all instance-scoped UI state when switching to a different instance directory or
    /// connection target.
    pub fn reset_instance_state(&mut self) {
        self.identify_author(None);
        self.logs.clear();
        self.log_base_seq = 0;
        self.sse_live = false;
        self.session_can = None;
        self.session_permissions.clear();
        self.session_operations = None;
        self.session_loaded = false;
        self.sign_out_confirm_open = false;
        self.signing_out = false;
        self.signed_out = false;
        self.auth_info = None;
        self.version_gate = VersionGateState::Compatible;
        self.current_device_token = None;
        self.setup_credentials = TextEdit::default();
        self.setup_read = Default::default();
        self.setup_runtime_running = None;
        self.confirming_replacement = None;
        self.setup_manifest = SetupManifestState::Idle;
        self.setup_identity_refusal = None;
        self.last_opened_setup_url = None;
        self.route = Route::Overview;
        self.workspace.reset();
        self.leave_guard = None;
        self.overview = None;
        self.desk = DeskView::default();
        self.projects.clear();
        self.project_error = None;
        self.projects_full.clear();
        self.folded_lanes.clear();
        self.expanded_history_lanes.clear();
        self.lane_move_open = None;
        self.board_ui = BoardUiState::default();
        self.recent = Default::default();
        self.walkthrough_marks.clear();
        self.active_task = None;
        self.remember_run();
        self.active_run = None;
        self.run_drawer = None;
        self.notification_tray_open = false;
        self.pending_needs.clear();
        self.approval_refusals.clear();
        self.tray_confirm_cancel = None;
        self.overview_confirm_cancel = None;
        self.row_menu = None;
        self.cancel_run_confirm = None;
        self.configuration = None;
        self.capabilities = ConfigurationCapabilitiesView::default();
        self.capabilities_revision = self.capabilities_revision.wrapping_add(1);
        self.catalog_revision += 1;
        self.server_versions = None;
        self.plugins = None;
        self.plugins_loading = false;
        self.plugins_error = None;
        self.plugin_preflight_busy.clear();
        self.plugin_operations.clear();
        self.pending_operation_confirm = None;
        self.operations.clear();
        self.agents.clear();
        self.refresh.stop_polling("instance reset");
        self.refresh = Default::default();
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
        self.leave_computers();
        self.composer_input = TextEdit::default();
        self.new_conversation_input = TextEdit::default();
        self.creating_conversation = false;
        self.preloaded_reference_projects.clear();
        self.preloaded_configuration = false;
        self.setup = None;
        self.setup_app_org = TextEdit::default();
        self.providers = None;
        self.providers_error = None;
        self.api_key_inputs.clear();
        self.provider_code_input = TextEdit::default();
        self.tasks_filter.clear();
        self.tasks_repository_filter.clear();
        self.tasks_pool_popover = None;
        self.palette_open = false;
        self.error_banner = None;
        self.need_details_id = None;
        self.attention_first_seen.clear();
        self.early_attention = None;
        self.approved_runs.clear();
        self.notified_attention_ids.clear();
        self.attention_seeded = false;
        self.desk_loaded = false;
        self.dismissed_expanded = false;
        self.tray_dismissed_expanded = false;
        self.live_clocks.clear();
        self.sidebar_ui.account_menu_open = false;
        self.sidebar_ui.added = 0;
        self.restart_scripts();
    }

    /// Returns the currently active saved connection entry, if any.
    pub fn active_connection(&self) -> Option<&SavedConnection> {
        let id = self.effective_connection_id()?;
        self.connections.iter().find(|conn| conn.id == id)
    }

    /// Where a browser finds the web UI, or `None` for a server that runs without one. Until the
    /// server has said, this is its own address.
    pub(crate) fn web_url(&self) -> Option<&str> {
        match &self.auth_info {
            Some(_) => self.ui_url(),
            None => self.server.url.as_deref(),
        }
    }

    /// Returns the connected instance's public web UI origin from `GET /api/auth/info`, if any.
    pub fn ui_url(&self) -> Option<&str> {
        self.auth_info.as_ref().and_then(|i| i.ui_url.as_deref())
    }

    /// Returns the ID of the saved connection currently running, falling back to the persisted
    /// default unless an explicit CLI target is running outside the saved connections list.
    pub fn effective_connection_id(&self) -> Option<&str> {
        if let Some(id) = self.running_connection_id.as_deref() {
            return Some(id);
        }
        if self.explicit_cli_target && self.connections_loaded {
            return None;
        }
        self.active_connection_id.as_deref()
    }

    /// Returns `true` when `id` matches either the running target or the persisted active
    /// connection, either of which triggers a connection switch when removed.
    pub fn is_active_or_running_connection(&self, id: &str) -> bool {
        self.running_connection_id.as_deref() == Some(id)
            || self.active_connection_id.as_deref() == Some(id)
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
                let call = OperationCall {
                    label,
                    operation,
                    parameters,
                    repository,
                };
                if confirm {
                    if !self.operation_status(&call).busy() {
                        self.confirms_need = self.offered_by_a_need(&call);
                        self.pending_operation_confirm = Some(call);
                    }
                } else {
                    self.call_operation(call);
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

        let on_overview =
            |section| self.route == Route::Overview && self.slots.overview.lists(section);
        if (on_overview("needs-attention") || self.notification_tray_open)
            && !self.attention_first_seen.is_empty()
        {
            consider(Duration::from_secs(15));
        }

        if self.sidebar_shows_attempt() {
            // The clock itself asks for each second of the first minute.
            consider(Duration::from_secs(15));
        }
        if self.sidebar_shows_conversation() {
            consider(AGE_CADENCE);
        }

        match &self.route {
            Route::Overview => {
                if (on_overview("running") && !self.desk.running.is_empty())
                    || (on_overview("recent-runs") && !self.desk.last_outcomes.is_empty())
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
            | Route::NewInstanceRule
            | Route::InstanceRule { .. }
            | Route::InstanceRepository { .. }
            | Route::InstanceAccess
            | Route::InstanceBinding { .. }
            | Route::InstanceHistory
            | Route::Tokens => {}
        }

        tightest
    }

    /// Returns how many attempts of runs and turns of conversations run now.
    pub fn running_total(&self) -> usize {
        self.desk.running.len() + self.running_conversations()
    }

    /// Returns how many conversations of the instance run now.
    pub(crate) fn running_conversations(&self) -> usize {
        let conversations = self.conversations.iter();
        conversations.filter(|entry| entry.is_running()).count()
    }

    /// Whether the instance answered that no run is in progress and nothing needs the operator.
    pub(crate) fn knows_nothing_runs(&self) -> bool {
        // A shell of Overview has no entries.
        let read = self.desk_loaded && self.overview.is_some() && self.attention_seeded;
        read && self.running_total() == 0 && self.needs_you_total() == 0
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

    /// Whether the app lists `project`: one that was removed stays cached for a while.
    pub(crate) fn lists_project(&self, project: &str) -> bool {
        let projects = self.ordered_projects();
        projects.iter().any(|listed| listed.project_id() == project)
    }

    /// The project of a loop. Its name starts with the project, and the repository decides only when
    /// that project is gone.
    pub(crate) fn project_of(
        &self,
        loop_name: Option<&str>,
        repository: Option<&str>,
    ) -> Option<String> {
        loop_name
            .and_then(|name| name.split_once('/'))
            .map(|(project, _)| project)
            .filter(|project| self.lists_project(project))
            .map(ToOwned::to_owned)
            .or_else(|| self.project_for_repository(repository?))
    }

    pub(crate) fn project_of_run(&self, run: &RunSummaryView) -> Option<String> {
        self.project_of(Some(&run.loop_name), Some(&run.repository))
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
        self.avatar_cache = Some(cache);
        for (key, bytes) in buffered {
            self.decode_owner_avatar(key, bytes);
        }
    }

    /// Starts decoding `bytes` to fit `points` at 2x, or returns `None` before
    /// `init_avatar_cache`.
    pub(super) fn decode_image(&mut self, bytes: Vec<u8>, points: f32) -> Option<Image> {
        let image = self.avatar_cache.as_ref()?.load_scaled(bytes, points, 2.0);
        self.decoding.push(image.clone());
        Some(image)
    }

    /// Returns whether an image finished decoding since the last call. Rune's waker runs only
    /// `poll`, so the view draws a decoded image once `poll` reports it.
    pub fn poll_decodes(&mut self) -> bool {
        let pending = self.decoding.len();
        self.decoding.retain(|image| !image.is_ready());
        self.decoding.len() < pending
    }

    fn decode_owner_avatar(&mut self, key: String, bytes: Vec<u8>) {
        if let Some(image) = self.decode_image(bytes, 24.0) {
            self.owner_avatars
                .insert(key, OwnerAvatarEntry::Ready(image));
        }
    }

    pub(super) fn on_owner_avatar_loaded(&mut self, owner: &str, bytes: Vec<u8>) {
        let key = owner.to_ascii_lowercase();
        if bytes.is_empty() {
            self.owner_avatars.remove(&key);
        } else if self.avatar_cache.is_some() {
            self.decode_owner_avatar(key, bytes);
        } else {
            // Buffer raw bytes until `init_avatar_cache` initializes `ImageCache` so the
            // entry never stays permanently stuck in `OwnerAvatarEntry::Pending`.
            self.owner_avatars
                .insert(key, OwnerAvatarEntry::Buffered(bytes));
        }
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
}

fn need_matches_project(need: &NeedView, project: &ProjectView) -> bool {
    let server_projects = need.projects();
    if !server_projects.is_empty() {
        let project_id = project.project_id();
        return server_projects
            .iter()
            .any(|p| p.eq_ignore_ascii_case(project_id.as_ref()));
    }
    let Some(repo) = need.repository() else {
        return false;
    };
    project.repository.eq_ignore_ascii_case(&repo)
        || project
            .repositories
            .iter()
            .any(|r| r.eq_ignore_ascii_case(&repo))
}
