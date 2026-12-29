//! What a page loads when it opens, and what the page before it lets go.

use rune::TextEdit;
use usine_rune_core::commands::{AppCommand, ConfigSection, TaskKey, TaskValidator};

use crate::state::{AppState, HistoryUiState, PendingLeave, Route, TabKey};

impl AppState {
    /// Leaves the page on screen for `route`, and sends the command that loads it.
    ///
    /// A page that returns from another tab goes on with the editor it left. While that editor has
    /// unsaved edits, only the section that the page shows is loaded again.
    pub(in crate::state) fn enter(&mut self, route: Route) {
        self.keep_draft_scope();
        let settings = route.tab_key() == TabKey::Settings;
        let shown = self.tab_showing(&TabKey::Settings);
        let shown = shown.and_then(|id| self.tab_route(id));
        let returning = route != self.route && shown == Some(&route);
        self.leave_page(&route);
        if !self.can_access_route(&route) {
            if settings {
                self.close_editor(returning);
            }
            self.route = route;
            return;
        }
        match &route {
            Route::ProjectHistory { project } => self.show_history_of(Some(project)),
            Route::InstanceHistory => self.show_history_of(None),
            _ => {}
        }
        if let Some(section) = self.config_section(&route) {
            self.send(AppCommand::EnterConfigSection { section });
        }
        let editor = &self.entity_editor;
        if !settings {
            self.load_page(&route);
        } else if (editor.is_unsaved() || editor.is_writing()) && (returning || route == self.route)
        {
            tracing::info!(?route, "Kept the unsaved edits of the page");
            if route == Route::Setup {
                self.send(AppCommand::OpenSetup);
            }
        } else {
            self.load_settings_page(&route, returning);
        }
        self.route = route;
        if matches!(self.route, Route::TaskDetail { .. }) {
            self.ensure_active_task_tab_loaded();
        }
    }

    /// Closes what floats over the page on screen, and tells the runtime that the page is gone.
    fn leave_page(&mut self, route: &Route) {
        if *route != self.route {
            self.refresh.change_page(route);
            self.close_confirmations();
        }
        self.project_error = None;
        self.close_floating();
        if let Route::RunDetail { run_id, .. } = route
            && let Some(in_drawer) = self.put_drawer_away()
            && in_drawer == *run_id
            && let Some(run) = &mut self.active_run
            && let Some(anchor) = run.reader.anchor()
        {
            run.resume_in_workspace(anchor);
        }
        let leaves = |page: fn(&Route) -> bool| page(&self.route) && !page(route);
        let leaves_run = leaves(|page| matches!(page, Route::RunDetail { .. }));
        let leaves_task = leaves(|page| matches!(page, Route::TaskDetail { .. }));
        if matches!(self.route, Route::Loops { .. }) && self.route != *route {
            self.loops_ui.clear_transient_overlays();
            self.leave_guard
                .take_if(|pending| !matches!(pending, PendingLeave::To(_)));
        }
        if matches!(self.route, Route::RunDetail { .. })
            && self.route != *route
            && self.run_drawer.is_none()
            && let Some(run) = &mut self.active_run
        {
            run.reader.pause_transcript();
        }
        if leaves_run && self.run_drawer.is_none() {
            self.leave_run();
            self.send(AppCommand::CloseRun);
        }
        if self.route == Route::Overview
            && *route != Route::Overview
            && self.statistics.details_open
        {
            self.send(AppCommand::CloseRunStatistics);
        }
        if leaves_task {
            self.leave_task();
            self.send(AppCommand::CloseTask);
        }
        if self.route == Route::Conversations
            && *route != Route::Conversations
            && !self.conversation_panel.open
        {
            self.save_active_composer_draft();
            if let Some(shown) = self.conversation_ui.selected_conversation_id.take()
                && !self.creating_conversation
            {
                self.conversation_ui.page_conversation = Some(shown);
            }
        }
    }

    /// Closes what floats over every page.
    pub(in crate::state) fn close_floating(&mut self) {
        self.lane_move_open = None;
        self.tasks_pool_popover = None;
        self.palette_open = false;
        self.close_menus();
        self.notification_tray_open = false;
        self.tray_confirm_cancel = None;
        self.overview_confirm_cancel = None;
        self.hover_cards.close();
        self.cancel_run_confirm = None;
        self.board_ui.clear_transient();
    }

    /// Closes the confirmations and popovers of the settings pages, and of the conversation.
    fn close_confirmations(&mut self) {
        self.statistics.clear_hovers();
        self.entity_editor.confirm_delete = false;
        self.history_ui.confirm_revert = None;
        self.members_ui.confirm_remove = None;
        self.access_ui.confirm_revoke_grant = None;
        self.tokens_ui.confirm_revoke = None;
        self.conversation_ui.confirm_cancel_turn = None;
        self.conversation_ui.usage_open = None;
    }

    /// The section of the configuration that `route` shows. The runtime keeps it up to date.
    fn config_section(&self, route: &Route) -> Option<ConfigSection> {
        Some(match route {
            Route::NewProject => ConfigSection::ProjectConfiguration { project: None },
            Route::ProjectSettings { project }
            | Route::ProjectRepository { project, .. }
            | Route::ProjectBinding { project, .. } => ConfigSection::ProjectConfiguration {
                project: Some(project.clone()),
            },
            Route::ProjectAccess { .. } | Route::InstanceAccess => {
                ConfigSection::SupervisorPermissions
            }
            Route::ProjectHistory { .. } | Route::InstanceHistory => {
                let identifier = self.history_ui.identifier_filter.text.trim();
                ConfigSection::History {
                    project: self.history_ui.project.clone(),
                    kind: self.history_ui.kind_filter.clone(),
                    identifier: (!identifier.is_empty()).then(|| identifier.to_owned()),
                }
            }
            Route::Agents
            | Route::AgentDetail { .. }
            | Route::Plugins
            | Route::PluginDetail { .. }
            | Route::NewInstanceRule
            | Route::InstanceRule { .. }
            | Route::InstanceRepository { .. }
            | Route::InstanceBinding { .. } => ConfigSection::Configuration,
            Route::Workers | Route::WorkerDetail { .. } => ConfigSection::Workers,
            Route::Members => ConfigSection::Members,
            Route::InstanceSettings => ConfigSection::InstanceSettings,
            Route::Tokens => ConfigSection::Tokens,
            Route::Overview
            | Route::Board { .. }
            | Route::Tasks { .. }
            | Route::TaskDetail { .. }
            | Route::RunDetail { .. }
            | Route::Loops { .. }
            | Route::Conversations
            | Route::Setup => return None,
        })
    }

    /// Lists the history of `project`, or of the instance. The filters stay with their own list.
    fn show_history_of(&mut self, project: Option<&str>) {
        if self.history_ui.project.as_deref() != project {
            self.history_ui = HistoryUiState {
                project: project.map(str::to_owned),
                ..HistoryUiState::default()
            };
        }
        self.history_ui.loading = self.history_ui.revisions.is_empty();
    }

    /// Lists only the changes to one entity.
    pub(in crate::state) fn filter_history(
        &mut self,
        project: Option<String>,
        kind: Option<String>,
        identifier: String,
    ) {
        self.history_ui = HistoryUiState {
            project,
            kind_filter: kind,
            identifier_filter: TextEdit::new(identifier),
            ..HistoryUiState::default()
        };
    }

    fn close_editor(&mut self, returning: bool) {
        if !returning {
            self.entity_editor.reset();
        }
    }

    fn start_editor(&mut self, kind: &str, returning: bool) {
        let editor = &mut self.entity_editor;
        if !(returning && editor.creating && editor.kind == kind) {
            editor.start_create(kind, None, None);
        }
    }

    fn open_editor(&mut self, kind: &str, identifier: &str, direct: bool, returning: bool) {
        let editor = &mut self.entity_editor;
        let loaded = editor.entity.is_some()
            && editor.load_error.is_none()
            && editor.kind == kind
            && editor.identifier == identifier;
        if !(returning && loaded) {
            editor.open_for(kind, identifier, direct);
        }
    }

    fn load_page(&mut self, route: &Route) {
        match route {
            Route::Overview => {
                self.send(AppCommand::EnterOverview);
                self.load_overview_statistics();
                if self.statistics.details_open {
                    self.load_run_statistics();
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
                self.select_task(&key);
                if self.active_task.as_ref().is_some_and(|t| t.task.is_none())
                    && let Some(preview) = self.task_preview(project, &key)
                {
                    self.supply_task_preview(repository, *number, preview);
                }
                if self.project_by_id(project).is_none() {
                    self.send(AppCommand::SelectProject(project.clone()));
                }
                self.send(AppCommand::OpenTask {
                    validator: self.active_task.as_ref().and_then(|entry| {
                        Some(TaskValidator::new(
                            entry.etag.clone()?,
                            entry.task.as_ref()?,
                        ))
                    }),
                    repository: key.repository,
                    number: key.number,
                });
            }
            Route::RunDetail { run_id, .. } => {
                self.select_run(run_id);
            }
            Route::Loops { project } => {
                let source = &mut self.loops_ui.source;
                if route == &self.route && !source.dirty && !source.is_writing() {
                    // Opened again, the page starts from its loops.
                    source.reset();
                }
                self.loops_ui.set_active_project(project);
                self.loops_ui
                    .sync_from_configuration(self.configuration.as_ref());
                self.send(AppCommand::FetchFlowProject {
                    project: project.clone(),
                });
            }
            Route::Conversations => {
                self.close_conversation_panel();
                if self.conversations.is_empty() && !self.conversation_ui.inbox_loaded {
                    self.conversation_ui.inbox_loading = true;
                }
                self.send(AppCommand::OpenConversations);
            }
            _ => {}
        }
    }

    fn load_settings_page(&mut self, route: &Route, returning: bool) {
        match route {
            Route::Setup => {
                self.close_editor(returning);
                self.send(AppCommand::OpenSetup);
            }
            Route::NewProject => {
                self.start_editor("project", returning);
                self.config_catalog.available_repos_loading = true;
                self.send(AppCommand::LoadConfigurationRepositories);
            }
            Route::ProjectSettings { project } => {
                if self.can_edit_entity("project", Some(project)) {
                    self.open_editor("project", project, false, returning);
                    self.send(AppCommand::LoadConfigurationEntity {
                        kind: "project".to_owned(),
                        identifier: project.clone(),
                    });
                } else {
                    self.close_editor(returning);
                }
                if self.is_admin() {
                    self.send(AppCommand::LoadConfigurationRepositories);
                }
            }
            Route::ProjectRepository {
                project,
                repository,
            } => {
                if self.is_admin() {
                    self.open_editor("repository", repository, false, returning);
                    self.send(AppCommand::LoadConfigurationEntity {
                        kind: "repository".to_owned(),
                        identifier: repository.clone(),
                    });
                } else {
                    self.close_editor(returning);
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
            Route::ProjectAccess { .. } => {
                self.close_editor(returning);
                self.access_ui.grants_loading = self.access_ui.grants.is_empty();
                self.access_ui.actions_loading = self.access_ui.actions.is_empty();
                self.send(AppCommand::LoadConfiguration);
                if self.is_admin() {
                    self.send(AppCommand::LoadMembers);
                }
            }
            Route::ProjectBinding { binding, .. } => {
                self.open_editor("binding", binding, false, returning);
                self.send(AppCommand::LoadConfigurationEntity {
                    kind: "binding".to_owned(),
                    identifier: binding.clone(),
                });
                if self.is_admin() {
                    self.send(AppCommand::LoadMembers);
                }
            }
            Route::Agents => {
                self.close_editor(returning);
            }
            Route::AgentDetail { agent } => {
                self.open_editor("agent", agent, false, returning);
                // The form can't show an agent whose file doesn't parse.
                self.entity_editor.text_mode |= self
                    .configuration
                    .iter()
                    .flat_map(|c| &c.invalid_agents)
                    .any(|invalid| invalid.name == *agent);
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
                self.close_editor(returning);
                self.workers_ui.loading = self.workers_ui.data.is_none();
                if self.providers.is_none() {
                    self.send(AppCommand::LoadProviders);
                }
            }
            Route::WorkerDetail { worker } => {
                self.open_editor("worker", worker, false, returning);
                self.workers_ui.loading = self.workers_ui.data.is_none();
                self.send(AppCommand::LoadConfigurationEntity {
                    kind: "worker".to_owned(),
                    identifier: worker.clone(),
                });
                if self.providers.is_none() {
                    self.send(AppCommand::LoadProviders);
                }
            }
            Route::Plugins => {
                self.close_editor(returning);
                self.plugins_loading = self.plugins.is_none();
                self.plugins_error = None;
                self.send(AppCommand::LoadPlugins);
                if self.configuration.is_none() {
                    self.send(AppCommand::LoadConfiguration);
                }
            }
            Route::PluginDetail { name } => {
                self.open_editor("plugin", name, false, returning);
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
            Route::ProjectHistory { .. } | Route::InstanceHistory => {
                // The entities of a revision are links while the configuration still has them.
                self.send(AppCommand::LoadConfiguration);
                if *route == Route::InstanceHistory && self.plugins.is_none() {
                    self.plugins_loading = true;
                    self.plugins_error = None;
                    self.send(AppCommand::LoadPlugins);
                }
            }
            Route::Members => {
                self.members_ui.loading = self.members_ui.members.is_empty();
            }
            Route::InstanceSettings => {
                self.open_editor("settings", "instance", false, returning);
                self.upgrade_ui.loading = self.upgrade_ui.data.is_none();
                self.providers_error = None;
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
                self.start_editor("rule", returning);
            }
            Route::InstanceRule { rule } => {
                self.open_editor("rule", rule, true, returning);
                self.send(AppCommand::LoadConfigurationEntity {
                    kind: "rule".to_owned(),
                    identifier: rule.clone(),
                });
            }
            Route::InstanceRepository { repository } => {
                if self.is_admin() {
                    self.open_editor("repository", repository, false, returning);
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
                    self.close_editor(returning);
                }
            }
            Route::InstanceAccess => {
                self.close_editor(returning);
                self.access_ui.grants_loading = self.access_ui.grants.is_empty();
                self.access_ui.actions_loading = self.access_ui.actions.is_empty();
                self.send(AppCommand::LoadConfiguration);
                if self.is_admin() {
                    self.send(AppCommand::LoadMembers);
                }
            }
            Route::InstanceBinding { binding } => {
                self.open_editor("binding", binding, false, returning);
                self.send(AppCommand::LoadConfigurationEntity {
                    kind: "binding".to_owned(),
                    identifier: binding.clone(),
                });
                if self.is_admin() {
                    self.send(AppCommand::LoadMembers);
                }
            }
            Route::Tokens => {
                self.tokens_ui.loading = self.tokens_ui.tokens.is_empty();
                self.send(AppCommand::LoadPluginOperations);
            }
            _ => {}
        }
    }
}
