//! Active desktop shell routes, navigation transitions, `RunDrawer` routing, and permission gates.

use rune::Tx;
use usine_rune_core::api::types::{ConversationStatusView, FactoryOverview, OperatorView, permits};
use usine_rune_core::commands::{AppCommand, ConfigSection, TaskKey};

use super::{AppState, HistoryUiState, PendingEditorLeave, RunDrawerState, RunState, TaskState};

/// Active screen inside the desktop shell.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Route {
    Overview,
    Board {
        project: String,
    },
    Tasks {
        project: String,
    },
    TaskDetail {
        project: String,
        repository: String,
        number: u64,
    },
    RunDetail {
        project: Option<String>,
        run_id: String,
    },
    Loops {
        project: String,
    },
    Conversations,
    Setup,
    NewProject,
    ProjectSettings {
        project: String,
    },
    ProjectRepository {
        project: String,
        repository: String,
    },
    ProjectAccess {
        project: String,
    },
    ProjectBinding {
        project: String,
        binding: String,
    },
    ProjectHistory {
        project: String,
    },
    Agents,
    AgentDetail {
        agent: String,
    },
    Workers,
    WorkerDetail {
        worker: String,
    },
    Plugins,
    PluginDetail {
        name: String,
    },
    Members,
    InstanceSettings,
    NewInstanceRule,
    InstanceRule {
        rule: String,
    },
    InstanceRepository {
        repository: String,
    },
    InstanceAccess,
    InstanceBinding {
        binding: String,
    },
    InstanceHistory,
    Tokens,
}

impl Route {
    pub fn active_project(&self) -> Option<&str> {
        match self {
            Self::Board { project }
            | Self::Tasks { project }
            | Self::TaskDetail { project, .. }
            | Self::Loops { project }
            | Self::ProjectSettings { project }
            | Self::ProjectRepository { project, .. }
            | Self::ProjectAccess { project }
            | Self::ProjectBinding { project, .. }
            | Self::ProjectHistory { project } => Some(project.as_str()),
            Self::RunDetail { project, .. } => project.as_deref(),
            Self::Overview
            | Self::Conversations
            | Self::Setup
            | Self::NewProject
            | Self::Agents
            | Self::AgentDetail { .. }
            | Self::Workers
            | Self::WorkerDetail { .. }
            | Self::Plugins
            | Self::PluginDetail { .. }
            | Self::Members
            | Self::InstanceSettings
            | Self::NewInstanceRule
            | Self::InstanceRule { .. }
            | Self::InstanceRepository { .. }
            | Self::InstanceAccess
            | Self::InstanceBinding { .. }
            | Self::InstanceHistory
            | Self::Tokens => None,
        }
    }

    /// Maps this route to its gated [`OperatorView`] (`None` for `Setup`, which is always reachable).
    pub fn operator_view(&self) -> Option<OperatorView> {
        match self {
            Self::Overview => Some(OperatorView::Desk),
            Self::Board { .. } => Some(OperatorView::Board),
            Self::Tasks { .. } | Self::TaskDetail { .. } => Some(OperatorView::Tasks),
            Self::RunDetail { .. } => Some(OperatorView::Project),
            Self::Loops { .. } => Some(OperatorView::Loops),
            Self::Conversations => Some(OperatorView::Conversations),
            Self::Setup => None,
            Self::NewProject
            | Self::ProjectSettings { .. }
            | Self::ProjectRepository { .. }
            | Self::ProjectAccess { .. }
            | Self::ProjectBinding { .. }
            | Self::ProjectHistory { .. } => Some(OperatorView::ProjectConfiguration),
            Self::Agents
            | Self::AgentDetail { .. }
            | Self::Workers
            | Self::WorkerDetail { .. }
            | Self::Plugins
            | Self::PluginDetail { .. }
            | Self::InstanceSettings
            | Self::NewInstanceRule
            | Self::InstanceRule { .. }
            | Self::InstanceRepository { .. }
            | Self::InstanceAccess
            | Self::InstanceBinding { .. }
            | Self::InstanceHistory => Some(OperatorView::Configuration),
            Self::Members => Some(OperatorView::Members),
            Self::Tokens => Some(OperatorView::Tokens),
        }
    }

    /// Returns `true` when this route is restricted to instance administrators.
    pub fn requires_admin(&self) -> bool {
        matches!(
            self,
            Self::NewProject
                | Self::Agents
                | Self::AgentDetail { .. }
                | Self::Workers
                | Self::WorkerDetail { .. }
                | Self::Plugins
                | Self::PluginDetail { .. }
                | Self::Members
                | Self::InstanceSettings
                | Self::NewInstanceRule
                | Self::InstanceRule { .. }
                | Self::InstanceRepository { .. }
                | Self::InstanceBinding { .. }
                | Self::InstanceHistory
                | Self::ProjectBinding { .. }
        )
    }
}

impl AppState {
    /// Navigates to `route`, opening the Loops or Entity Editor `LeaveGuard` confirmation when
    /// leaving a screen with unsaved edits.
    pub fn request_navigate(&mut self, route: Route) {
        if matches!(self.route, Route::Loops { .. })
            && self.route != route
            && self.loops_ui.has_unsaved_changes()
        {
            self.palette_open = false;
            self.notification_tray_open = false;
            self.tray_confirm_cancel = None;
            self.loops_ui.leave_guard = Some(crate::ui::loops::PendingLeave::Route(route));
            return;
        }
        if self.entity_editor.has_unsaved_changes() {
            self.palette_open = false;
            self.notification_tray_open = false;
            self.tray_confirm_cancel = None;
            if self.route != route {
                self.entity_editor.leave_guard = Some(PendingEditorLeave::Route(route));
            }
            return;
        }
        self.navigate(route);
    }

    /// Like [`Self::request_navigate`], requesting an instant commit (`tx.instant()`) whenever the
    /// active page swaps so outgoing and incoming screens never crossfade over each other.
    pub fn request_navigate_tx(&mut self, route: Route, tx: &mut Tx) {
        let prev = self.route.clone();
        self.request_navigate(route);
        if self.route != prev {
            tx.instant();
        }
    }

    /// Opens (or switches) the non-modal floating `RunDrawer` for `run_id` without leaving the
    /// active page. When already on `Route::RunDetail`, navigates directly to the requested run
    /// page so the underlying full-page view is never stranded on a loading screen.
    pub fn open_run_drawer(&mut self, run_id: String) {
        self.close_conversation_panel();
        self.notification_tray_open = false;
        self.tray_confirm_cancel = None;
        self.palette_open = false;
        self.board_ui.open_menu_item = None;
        self.board_ui.open_menu_sub = None;

        if matches!(self.route, Route::RunDetail { .. }) {
            let project = self.route.active_project().map(ToOwned::to_owned);
            self.navigate(Route::RunDetail { project, run_id });
            return;
        }

        let already_loaded = self
            .active_run
            .as_ref()
            .and_then(|r| r.detail.as_ref())
            .is_some_and(|d| d.run.id == run_id);
        let same_drawer = self.run_drawer.as_ref().is_some_and(|d| d.run_id == run_id);
        if !same_drawer {
            self.run_drawer = Some(RunDrawerState::new(run_id.clone()));
        }
        if !already_loaded {
            self.active_run = Some(RunState::loading());
        }
        self.send(AppCommand::OpenRun { run_id });
    }

    /// Closes the floating `RunDrawer` and stops SSE transcript tailing unless on `Route::RunDetail`.
    pub fn close_run_drawer(&mut self) {
        if self.run_drawer.take().is_some() {
            if let Route::RunDetail { run_id, .. } = &self.route {
                let matches = self
                    .active_run
                    .as_ref()
                    .and_then(|r| r.detail.as_ref())
                    .is_some_and(|d| d.run.id == *run_id);
                if !matches {
                    let rid = run_id.clone();
                    self.active_run = Some(RunState::loading());
                    self.send(AppCommand::OpenRun { run_id: rid });
                }
            } else {
                self.send(AppCommand::CloseRun);
            }
        }
    }

    /// Expands the active floating `RunDrawer` into the full-page `Route::RunDetail`, preserving
    /// the already-loaded `RunDetailView` and transcript.
    pub fn expand_run_drawer(&mut self) {
        let Some(drawer) = self.run_drawer.take() else {
            return;
        };
        let project = self
            .active_run
            .as_ref()
            .and_then(|r| r.detail.as_ref())
            .and_then(|d| self.project_for_repository(&d.run.repository))
            .or_else(|| self.route.active_project().map(ToOwned::to_owned));
        self.navigate(Route::RunDetail {
            project,
            run_id: drawer.run_id,
        });
    }

    /// Transitions the active route and dispatches the corresponding backend load command.
    pub fn navigate(&mut self, route: Route) {
        self.lane_move_open = None;
        self.tasks_pool_popover = None;
        self.palette_open = false;
        self.notification_tray_open = false;
        self.tray_confirm_cancel = None;
        self.overview_confirm_cancel = None;
        self.board_ui.clear_transient();
        if matches!(route, Route::RunDetail { .. }) {
            self.run_drawer = None;
        }
        if matches!(self.route, Route::Loops { .. }) && self.route != route {
            self.loops_ui.clear_transient_overlays();
        }
        if matches!(self.route, Route::RunDetail { .. })
            && !matches!(route, Route::RunDetail { .. })
            && self.run_drawer.is_none()
        {
            self.send(AppCommand::CloseRun);
        }
        if matches!(self.route, Route::TaskDetail { .. })
            && !matches!(route, Route::TaskDetail { .. })
        {
            self.send(AppCommand::CloseTask);
        }
        if self.route == Route::Conversations
            && route != Route::Conversations
            && !self.conversation_panel.open
        {
            self.save_active_composer_draft();
            self.conversation_ui.selected_conversation_id = None;
            self.conversation_ui.thread_loading = None;
        }
        if !self.can_access_route(&route) {
            self.entity_editor.reset();
            self.route = route;
            return;
        }
        match &route {
            Route::Overview => {
                self.send(AppCommand::EnterOverview);
                if self.shows_statistics() {
                    if self.statistics.data_for(self.statistics.window).is_none() {
                        self.statistics.loading = true;
                    }
                    self.send(AppCommand::LoadStatistics {
                        window: self.statistics.window,
                    });
                }
            }
            Route::Board { project } => {
                self.send(AppCommand::SelectProject(project.clone()));
            }
            Route::Tasks { project } => {
                self.send(AppCommand::SelectProjectFull(project.clone()));
            }
            Route::TaskDetail {
                project,
                repository,
                number,
            } => {
                let key = TaskKey {
                    repository: repository.clone(),
                    number: *number,
                };
                let preserve = self
                    .active_task
                    .as_ref()
                    .is_some_and(|existing| existing.key == key);
                if !preserve {
                    self.active_task = Some(TaskState::loading(key.clone()));
                } else if let Some(active) = self.active_task.as_mut()
                    && active.load_error.is_some()
                {
                    active.load_error = None;
                    active.loading = true;
                }
                if self.project_by_id(project).is_none() {
                    self.send(AppCommand::SelectProject(project.clone()));
                }
                self.send(AppCommand::OpenTask {
                    repository: key.repository,
                    number: key.number,
                });
            }
            Route::RunDetail { run_id, .. } => {
                let preserve = self
                    .active_run
                    .as_ref()
                    .and_then(|r| r.detail.as_ref())
                    .is_some_and(|d| d.run.id == *run_id);
                if !preserve {
                    self.active_run = Some(RunState::loading());
                }
                self.send(AppCommand::OpenRun {
                    run_id: run_id.clone(),
                });
            }
            Route::Loops { project } => {
                self.loops_ui.set_active_project(project);
                self.loops_ui
                    .sync_from_configuration(self.configuration.as_ref());
                self.send(AppCommand::FetchFlowProject {
                    project: project.clone(),
                });
            }
            Route::Conversations => {
                self.conversation_panel.open = false;
                if !self.creating_conversation
                    && self.conversation_ui.selected_conversation_id.is_none()
                    && let Some(active) = &self.active_conversation
                {
                    self.conversation_ui.selected_conversation_id =
                        Some(active.conversation.id.clone());
                }
                if self.conversations.is_empty() {
                    self.conversation_ui.inbox_loading = true;
                }
                self.send(AppCommand::OpenConversations);
            }
            Route::Setup => {
                self.send(AppCommand::OpenSetup);
            }
            Route::NewProject => {
                self.entity_editor.start_create("project", None, None);
                self.config_catalog.available_repos_loading = true;
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::ProjectConfiguration { project: None },
                });
                self.send(AppCommand::LoadConfigurationRepositories);
            }
            Route::ProjectSettings { project } => {
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::ProjectConfiguration {
                        project: Some(project.clone()),
                    },
                });
                if self.can_edit_entity("project", Some(project)) {
                    self.entity_editor
                        .open_for("project", project.clone(), false);
                    self.send(AppCommand::LoadConfigurationEntity {
                        kind: "project".to_owned(),
                        identifier: project.clone(),
                    });
                } else {
                    self.entity_editor.reset();
                }
                if self.is_admin() {
                    self.send(AppCommand::LoadConfigurationRepositories);
                }
            }
            Route::ProjectRepository {
                project,
                repository,
            } => {
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::ProjectConfiguration {
                        project: Some(project.clone()),
                    },
                });
                if self.is_admin() {
                    self.entity_editor
                        .open_for("repository", repository.clone(), false);
                    self.send(AppCommand::LoadConfigurationEntity {
                        kind: "repository".to_owned(),
                        identifier: repository.clone(),
                    });
                } else {
                    self.entity_editor.reset();
                }
                if self.is_admin() || self.can("maintain", Some(project)) {
                    self.config_catalog
                        .repo_labels_loading
                        .insert(repository.clone());
                    self.send(AppCommand::LoadRepositoryLabels {
                        repository: repository.clone(),
                    });
                }
            }
            Route::ProjectAccess { project } => {
                self.entity_editor.reset();
                self.access_ui.grants_loading = self.access_ui.grants.is_empty();
                self.access_ui.actions_loading = self.access_ui.actions.is_empty();
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::SupervisorPermissions,
                });
                self.send(AppCommand::LoadConfiguration);
                if self.is_admin() {
                    self.send(AppCommand::LoadMembers);
                }
                let _ = project;
            }
            Route::ProjectBinding { project, binding } => {
                self.entity_editor
                    .open_for("binding", binding.clone(), false);
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::ProjectConfiguration {
                        project: Some(project.clone()),
                    },
                });
                self.send(AppCommand::LoadConfigurationEntity {
                    kind: "binding".to_owned(),
                    identifier: binding.clone(),
                });
                if self.is_admin() {
                    self.send(AppCommand::LoadMembers);
                }
            }
            Route::ProjectHistory { project } => {
                if self.history_ui.project.as_deref() != Some(project.as_str()) {
                    self.history_ui = HistoryUiState {
                        project: Some(project.clone()),
                        loading: true,
                        ..HistoryUiState::default()
                    };
                } else {
                    self.history_ui.loading = self.history_ui.revisions.is_empty();
                }
                let kind = self.history_ui.kind_filter.clone();
                let identifier = {
                    let trimmed = self.history_ui.identifier_filter.text.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                };
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::History {
                        project: Some(project.clone()),
                        kind,
                        identifier,
                    },
                });
            }
            Route::Agents => {
                self.entity_editor.reset();
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Configuration,
                });
            }
            Route::AgentDetail { agent } => {
                self.entity_editor.open_for("agent", agent.clone(), false);
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Configuration,
                });
                self.send(AppCommand::LoadConfigurationEntity {
                    kind: "agent".to_owned(),
                    identifier: agent.clone(),
                });
                if self.shows_statistics() {
                    if self
                        .statistics
                        .data_for(self.statistics.agent_window)
                        .is_none()
                    {
                        self.statistics.agent_loading = true;
                    }
                    self.send(AppCommand::LoadStatistics {
                        window: self.statistics.agent_window,
                    });
                }
            }
            Route::Workers => {
                self.entity_editor.reset();
                self.workers_ui.loading = self.workers_ui.data.is_none();
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Workers,
                });
                if self.providers.is_none() {
                    self.send(AppCommand::LoadProviders);
                }
            }
            Route::WorkerDetail { worker } => {
                self.entity_editor.open_for("worker", worker.clone(), false);
                self.workers_ui.loading = self.workers_ui.data.is_none();
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Workers,
                });
                self.send(AppCommand::LoadConfigurationEntity {
                    kind: "worker".to_owned(),
                    identifier: worker.clone(),
                });
                if self.providers.is_none() {
                    self.send(AppCommand::LoadProviders);
                }
            }
            Route::Plugins => {
                self.entity_editor.reset();
                self.plugins_loading = self.plugins.is_none();
                self.plugins_error = None;
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Configuration,
                });
                self.send(AppCommand::LoadPlugins);
                if self.configuration.is_none() {
                    self.send(AppCommand::LoadConfiguration);
                }
            }
            Route::PluginDetail { name } => {
                self.entity_editor.open_for("plugin", name.clone(), false);
                self.entity_editor.text_mode = true;
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Configuration,
                });
                self.send(AppCommand::LoadConfigurationEntity {
                    kind: "plugin".to_owned(),
                    identifier: name.clone(),
                });
                if self.plugins.is_none() {
                    self.plugins_loading = true;
                    self.plugins_error = None;
                    self.send(AppCommand::LoadPlugins);
                }
            }
            Route::Members => {
                self.members_ui.loading = self.members_ui.members.is_empty();
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Members,
                });
            }
            Route::InstanceSettings => {
                self.entity_editor.open_for("settings", "instance", false);
                self.upgrade_ui.loading = self.upgrade_ui.data.is_none();
                self.providers_error = None;
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::InstanceSettings,
                });
                self.send(AppCommand::LoadProviders);
                self.send(AppCommand::LoadUpgrade);
                self.send(AppCommand::LoadConfigurationEntity {
                    kind: "settings".to_owned(),
                    identifier: "instance".to_owned(),
                });
                self.send(AppCommand::LoadGitHubIdentity);
                self.send(AppCommand::LoadConfigurationRepositories);
            }
            Route::NewInstanceRule => {
                self.entity_editor.start_create("rule", None, None);
                self.entity_editor.create_template = Some(crate::ui::settings::instance::seed_rule);
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Configuration,
                });
            }
            Route::InstanceRule { rule } => {
                self.entity_editor.open_for("rule", rule, true);
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Configuration,
                });
                self.send(AppCommand::LoadConfigurationEntity {
                    kind: "rule".to_owned(),
                    identifier: rule.clone(),
                });
            }
            Route::InstanceRepository { repository } => {
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Configuration,
                });
                if self.is_admin() {
                    self.entity_editor
                        .open_for("repository", repository.clone(), false);
                    self.config_catalog
                        .repo_labels_loading
                        .insert(repository.clone());
                    self.send(AppCommand::LoadConfigurationEntity {
                        kind: "repository".to_owned(),
                        identifier: repository.clone(),
                    });
                    self.send(AppCommand::LoadRepositoryLabels {
                        repository: repository.clone(),
                    });
                } else {
                    self.entity_editor.reset();
                }
            }
            Route::InstanceAccess => {
                self.entity_editor.reset();
                self.access_ui.grants_loading = self.access_ui.grants.is_empty();
                self.access_ui.actions_loading = self.access_ui.actions.is_empty();
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::SupervisorPermissions,
                });
                self.send(AppCommand::LoadConfiguration);
                if self.is_admin() {
                    self.send(AppCommand::LoadMembers);
                }
            }
            Route::InstanceBinding { binding } => {
                self.entity_editor
                    .open_for("binding", binding.clone(), false);
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Configuration,
                });
                self.send(AppCommand::LoadConfigurationEntity {
                    kind: "binding".to_owned(),
                    identifier: binding.clone(),
                });
                if self.is_admin() {
                    self.send(AppCommand::LoadMembers);
                }
            }
            Route::InstanceHistory => {
                if self.history_ui.project.is_some() {
                    self.history_ui = HistoryUiState {
                        project: None,
                        loading: true,
                        ..HistoryUiState::default()
                    };
                }
                self.history_ui.loading = self.history_ui.revisions.is_empty();
                let kind = self.history_ui.kind_filter.clone();
                let identifier = {
                    let trimmed = self.history_ui.identifier_filter.text.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                };
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::History {
                        project: None,
                        kind,
                        identifier,
                    },
                });
            }
            Route::Tokens => {
                self.tokens_ui.loading = self.tokens_ui.tokens.is_empty();
                self.send(AppCommand::EnterConfigSection {
                    section: ConfigSection::Tokens,
                });
                self.send(AppCommand::LoadPluginOperations);
            }
        }
        self.route = route;
    }

    /// Returns `true` while the instance is in initial `NeedsSetup` state.
    pub fn in_setup(&self) -> bool {
        self.overview
            .as_ref()
            .is_some_and(FactoryOverview::is_needs_setup)
    }

    /// Returns `true` when the supervisor reports `state == "ready"`.
    pub fn is_supervisor_ready(&self) -> bool {
        self.conversation_status
            .as_ref()
            .is_some_and(ConversationStatusView::is_ready)
    }

    /// Returns the instance's `settings.web_pages` setting, defaulting to `"all"`.
    pub fn web_pages(&self) -> &str {
        self.overview
            .as_ref()
            .map_or("all", FactoryOverview::web_pages)
    }

    /// Returns whether the UI displays `view` under the instance's `web_pages` setting.
    pub fn shows_view(&self, view: OperatorView) -> bool {
        usine_rune_core::api::types::shows_view(self.web_pages(), view, self.is_supervisor_ready())
    }

    /// Returns whether Overview displays Statistics under the instance's `web_pages` setting.
    pub fn shows_statistics(&self) -> bool {
        usine_rune_core::api::types::shows_statistics(self.web_pages())
    }

    /// Returns whether Conversations is accessible: always in `"all"` mode once setup is complete,
    /// and only when the supervisor is ready in `"essential"` mode.
    pub fn shows_conversations(&self) -> bool {
        !self.in_setup() && self.shows_view(OperatorView::Conversations)
    }

    /// Checks whether the current session holds `permission` (scoped to `project`, if any).
    ///
    /// Returns `true` before session permissions load so offline scenes and local admin boot cleanly.
    pub fn can(&self, permission: &str, project: Option<&str>) -> bool {
        if self.session_loaded {
            permits(&self.session_permissions, permission, project)
        } else {
            true
        }
    }

    /// Returns whether the current session holds instance administrator permission.
    pub fn is_admin(&self) -> bool {
        self.can("admin", None)
    }

    /// Returns whether the current session is authorized to open `route`.
    pub fn can_access_route(&self, route: &Route) -> bool {
        if route.requires_admin() {
            return self.is_admin();
        }
        if let Route::ProjectHistory { project } = route {
            return self.is_admin() || self.can("maintain", Some(project));
        }
        true
    }

    /// Returns whether the current session can edit configuration entity `kind` scoped to `project`.
    pub fn can_edit_entity(&self, kind: &str, project: Option<&str>) -> bool {
        if self.session_loaded {
            usine_rune_core::api::types::can_edit_entity(&self.session_permissions, kind, project)
        } else {
            true
        }
    }

    pub(super) fn sync_route_after_overview(&mut self, was_needs_setup: bool, needs_setup: bool) {
        if needs_setup && self.route == Route::Overview {
            self.route = Route::Setup;
            self.send(AppCommand::OpenSetup);
        } else if was_needs_setup && !needs_setup && self.route == Route::Setup {
            self.route = Route::Overview;
            self.send(AppCommand::EnterOverview);
            if self.shows_statistics() {
                if self.statistics.data_for(self.statistics.window).is_none() {
                    self.statistics.loading = true;
                }
                self.send(AppCommand::LoadStatistics {
                    window: self.statistics.window,
                });
            }
        } else if !needs_setup
            && self.route == Route::Overview
            && self.shows_statistics()
            && self.statistics.data_for(self.statistics.window).is_none()
            && !self.statistics.loading
        {
            self.statistics.loading = true;
            self.send(AppCommand::LoadStatistics {
                window: self.statistics.window,
            });
        }
    }
}
