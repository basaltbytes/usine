//! Backend event reducers for configuration entities, revision history, and repository catalogs.

use rune::TextEdit;
use usine_rune_core::api::types::{
    ConfigurationEntityView, ConfigurationRevisionPage, ConfigurationRevisionView,
    ConfigurationWriteProgress, RepositoryLabelView,
};
use usine_rune_core::commands::{AppCommand, ConfigurationEntityProbe, ConfigurationWriteError};

use crate::state::{AppState, CreateEntityStep, Route};

impl AppState {
    pub(super) fn on_configuration_entity_loaded(
        &mut self,
        kind: String,
        identifier: String,
        result: Result<ConfigurationEntityView, String>,
    ) {
        if self.entity_editor.kind == kind
            && self.entity_editor.identifier == identifier
            && !self.entity_editor.creating
        {
            self.entity_editor.loading = false;
            let is_conflict_reload = self.entity_editor.entity.is_some()
                && (self.entity_editor.dirty
                    || matches!(
                        self.entity_editor.write_error,
                        Some(ConfigurationWriteError::StaleRevision { .. })
                    ));
            match result {
                Ok(entity) => {
                    self.entity_editor.revisions.clear();
                    if is_conflict_reload {
                        self.entity_editor.conflict_latest = Some(entity);
                        self.entity_editor.conflict_deleted = false;
                    } else {
                        self.entity_editor.reset_check();
                        self.entity_editor.source_input = TextEdit::new(entity.text.clone());
                        self.entity_editor.form_value = entity.value.clone();
                        self.entity_editor.form_inputs.clear();
                        self.entity_editor.entity = Some(entity);
                        self.entity_editor.load_error = None;
                        self.entity_editor.conflict_latest = None;
                        self.entity_editor.conflict_deleted = false;
                    }
                }
                Err(err) => {
                    if is_conflict_reload
                        && (err.contains("404") || err.to_ascii_lowercase().contains("not found"))
                    {
                        self.entity_editor.conflict_deleted = true;
                    } else {
                        self.entity_editor.load_error = Some(err);
                    }
                }
            }
        }
    }

    pub(super) fn on_entity_revisions(
        &mut self,
        change: usine_rune_core::commands::EntityRevisions,
    ) {
        let ed = &mut self.entity_editor;
        if let Some(entity) = ed.conflict_latest.as_ref().or(ed.entity.as_ref())
            && entity.key == change.key
            && entity.number == change.head
        {
            ed.revisions = change.revisions;
        }
    }

    pub(super) fn on_configuration_entity_probed(
        &mut self,
        kind: String,
        identifier: String,
        result: Result<ConfigurationEntityProbe, String>,
    ) {
        if self.entity_editor.creating && self.entity_editor.kind == kind {
            self.entity_editor.create_probing = false;
            match result {
                Ok(ConfigurationEntityProbe::Available { head, template }) => {
                    let ed = &mut self.entity_editor;
                    ed.reset_check();
                    if ed.dirty && ed.identifier != identifier && !ed.text_mode {
                        for field in ["name", "id"] {
                            if template.value[field] == identifier
                                && ed.form_value[field] == ed.identifier
                            {
                                ed.form_value[field] = identifier.clone().into();
                            }
                        }
                        ed.changed();
                    }
                    ed.identifier = identifier;
                    ed.create_template = Some(template);
                    if !ed.dirty {
                        ed.restore_template();
                    }
                    self.entity_editor.create_head = Some(head);
                    self.entity_editor.create_probe_error = None;
                    self.entity_editor.write_error = None;
                    self.entity_editor.create_step = CreateEntityStep::Form;
                }
                Ok(ConfigurationEntityProbe::Exists(_)) => {
                    let msg = format!("A {kind} named \"{identifier}\" already exists.");
                    self.entity_editor.create_probe_error = Some(msg.clone());
                    if self.entity_editor.create_step == CreateEntityStep::Form {
                        self.entity_editor.write_error = Some(ConfigurationWriteError::Other {
                            status: Some(409),
                            code: Some("AlreadyExists".to_owned()),
                            message: msg,
                        });
                    }
                }
                Err(err) => {
                    self.entity_editor.create_probe_error = Some(err.clone());
                    if self.entity_editor.create_step == CreateEntityStep::Form {
                        self.entity_editor.write_error = Some(ConfigurationWriteError::Other {
                            status: None,
                            code: None,
                            message: err,
                        });
                    }
                }
            }
        }
    }

    pub(super) fn on_configuration_entity_saved(
        &mut self,
        kind: String,
        identifier: String,
        result: Result<ConfigurationRevisionView, ConfigurationWriteError>,
    ) {
        if kind == "repository" {
            self.config_catalog.adding_repo = false;
        }
        match result {
            Ok(rev) => {
                let matches_editor =
                    self.entity_editor.kind == kind && self.entity_editor.identifier == identifier;
                let was_creating = matches_editor && self.entity_editor.creating;
                if matches_editor {
                    self.entity_editor.revisions.clear();
                    self.entity_editor.saving = false;
                    self.entity_editor.save_id = None;
                    self.entity_editor.save_progress = None;
                    self.entity_editor.write_error = None;
                    self.entity_editor.conflict_latest = None;
                    self.entity_editor.conflict_deleted = false;
                    self.entity_editor.dirty = false;
                    self.entity_editor.commit_message = TextEdit::default();
                    self.entity_editor.creating = false;
                    self.entity_editor.editing = false;
                    if kind == "loop"
                        && let Route::Loops { project } = &self.route
                        && self.loops_ui.drawer_loop.as_ref() == Some(&identifier)
                    {
                        self.loops_ui.handle_loop_text_saved(
                            project,
                            identifier.clone(),
                            rev.number,
                            self.entity_editor.source_input.text.clone(),
                        );
                    }
                }
                if kind == "repository" && self.config_catalog.creating_repo_picker_open {
                    self.config_catalog.creating_repo_picker_open = false;
                    self.config_catalog.selected_new_repo = None;
                    self.config_catalog.add_repo_error = None;
                }
                self.push_toast(
                    format!("Saved {kind} {identifier} (rev #{})", rev.number),
                    false,
                );
                if matches_editor && self.finish_loop_repair(&kind) {
                    return;
                }
                if was_creating {
                    let next_route = match (&self.route, kind.as_str()) {
                        (Route::NewProject, "project") => Some(Route::Board {
                            project: identifier.clone(),
                        }),
                        (Route::NewInstanceRule, "rule") => Some(Route::InstanceRule {
                            rule: identifier.clone(),
                        }),
                        (Route::Agents, "agent") => Some(Route::AgentDetail {
                            agent: identifier.clone(),
                        }),
                        (Route::Workers, "worker") => Some(Route::WorkerDetail {
                            worker: identifier.clone(),
                        }),
                        (Route::Plugins, "plugin") => Some(Route::PluginDetail {
                            name: identifier.clone(),
                        }),
                        (Route::ProjectAccess { project }, "binding") => {
                            Some(Route::ProjectBinding {
                                project: project.clone(),
                                binding: identifier.clone(),
                            })
                        }
                        (Route::InstanceAccess, "binding") => Some(Route::InstanceBinding {
                            binding: identifier.clone(),
                        }),
                        _ => None,
                    };
                    if let Some(target) = next_route {
                        self.navigate(target);
                    } else if matches_editor {
                        self.send(AppCommand::LoadConfigurationEntity { kind, identifier });
                    }
                } else if matches_editor {
                    self.send(AppCommand::LoadConfigurationEntity { kind, identifier });
                } else if self.route == Route::InstanceSettings
                    && kind == "repository"
                    && self.entity_editor.kind == "settings"
                    && self.entity_editor.identifier == "instance"
                {
                    if let Some(entity) = self.entity_editor.entity.as_mut() {
                        entity.number = rev.number;
                    }
                    if !self.entity_editor.dirty {
                        self.send(AppCommand::LoadConfigurationEntity {
                            kind: "settings".to_owned(),
                            identifier: "instance".to_owned(),
                        });
                    }
                }
            }
            Err(err) => {
                if kind == "repository" && self.config_catalog.creating_repo_picker_open {
                    self.config_catalog.add_repo_error = Some(err.message().to_owned());
                }
                if self.entity_editor.kind == kind && self.entity_editor.identifier == identifier {
                    self.entity_editor.saving = false;
                    self.entity_editor.save_id = None;
                    self.entity_editor.save_progress = None;
                    self.entity_editor.write_error = Some(err.clone());
                    if let ConfigurationWriteError::StaleRevision { current, .. } = &err {
                        if self.entity_editor.creating {
                            self.entity_editor.create_head = Some(*current);
                        } else {
                            self.send(AppCommand::LoadConfigurationEntity {
                                kind: kind.clone(),
                                identifier: identifier.clone(),
                            });
                        }
                    }
                }
                self.push_toast(format!("Save {kind}: {}", err.message()), true);
            }
        }
    }

    fn finish_loop_repair(&mut self, kind: &str) -> bool {
        if kind == "loop"
            && let Route::Loops { project } = &self.route
        {
            self.entity_editor.reset();
            self.send(AppCommand::FetchFlowProject {
                project: project.clone(),
            });
            return true;
        }
        false
    }

    pub(super) fn on_configuration_entity_deleted(
        &mut self,
        kind: String,
        identifier: String,
        result: Result<ConfigurationRevisionView, ConfigurationWriteError>,
    ) {
        match result {
            Ok(rev) => {
                if self.entity_editor.kind == kind && self.entity_editor.identifier == identifier {
                    self.entity_editor.deleting = false;
                    self.entity_editor.confirm_delete = false;
                    self.entity_editor.delete_message = TextEdit::default();
                    self.entity_editor.dirty = false;
                    self.entity_editor.write_error = None;
                    self.entity_editor.entity = None;
                }
                self.push_toast(
                    format!("Deleted {kind} {identifier} (rev #{})", rev.number),
                    false,
                );
                if self.entity_editor.identifier == identifier && self.finish_loop_repair(&kind) {
                    return;
                }
                let fallback = match (&self.route, kind.as_str()) {
                    (Route::AgentDetail { agent }, "agent") if agent == &identifier => {
                        Some(Route::Agents)
                    }
                    (Route::WorkerDetail { worker }, "worker") if worker == &identifier => {
                        Some(Route::Workers)
                    }
                    (Route::PluginDetail { name }, "plugin") if name == &identifier => {
                        Some(Route::Plugins)
                    }
                    (Route::ProjectSettings { project }, "project") if project == &identifier => {
                        Some(Route::Overview)
                    }
                    (
                        Route::ProjectRepository {
                            project,
                            repository,
                        },
                        "repository",
                    ) if repository == &identifier => Some(Route::ProjectSettings {
                        project: project.clone(),
                    }),
                    (Route::InstanceRepository { repository }, "repository")
                        if repository == &identifier =>
                    {
                        Some(Route::InstanceSettings)
                    }
                    (Route::ProjectBinding { project, binding }, "binding")
                        if binding == &identifier =>
                    {
                        Some(Route::ProjectAccess {
                            project: project.clone(),
                        })
                    }
                    (Route::InstanceBinding { binding }, "binding") if binding == &identifier => {
                        Some(Route::InstanceAccess)
                    }
                    _ => None,
                };
                if let Some(target) = fallback {
                    self.navigate(target);
                }
            }
            Err(err) => {
                let is_stale = matches!(err, ConfigurationWriteError::StaleRevision { .. });
                if self.entity_editor.kind == kind && self.entity_editor.identifier == identifier {
                    self.entity_editor.deleting = false;
                    self.entity_editor.write_error = Some(err.clone());
                    if is_stale {
                        self.send(AppCommand::LoadConfigurationEntity {
                            kind: kind.clone(),
                            identifier: identifier.clone(),
                        });
                    }
                }
                self.push_toast(format!("Delete {kind}: {}", err.message()), true);
            }
        }
    }

    pub(super) fn on_configuration_writes_loaded(
        &mut self,
        writes: Vec<ConfigurationWriteProgress>,
    ) {
        if self.entity_editor.saving {
            let matched = match self.entity_editor.save_id.as_deref() {
                Some(sid) => writes
                    .iter()
                    .find(|w| w.save.as_deref() == Some(sid))
                    .or_else(|| writes.first()),
                None => writes.first(),
            };
            self.entity_editor.save_progress = matched.map(|w| w.step.clone());
        }
    }

    pub(super) fn on_configuration_revisions_loaded(
        &mut self,
        project: Option<String>,
        kind: Option<String>,
        identifier: Option<String>,
        before: Option<u64>,
        result: Result<ConfigurationRevisionPage, String>,
    ) {
        let cur_id = {
            let trimmed = self.history_ui.identifier_filter.text.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        };
        if project == self.history_ui.project
            && kind == self.history_ui.kind_filter
            && identifier == cur_id
        {
            self.history_ui.loading = false;
            self.history_ui.loading_more = false;
            match result {
                Ok(page) => {
                    self.history_ui.error = None;
                    if before.is_none() {
                        self.history_ui.revisions = page.revisions;
                    } else {
                        for rev in page.revisions {
                            if !self
                                .history_ui
                                .revisions
                                .iter()
                                .any(|r| r.number == rev.number)
                            {
                                self.history_ui.revisions.push(rev);
                            }
                        }
                    }
                    self.history_ui.next_before = page.next_before;
                }
                Err(err) => {
                    self.history_ui.error = Some(err);
                }
            }
        }
    }

    pub(super) fn on_configuration_revision_loaded(
        &mut self,
        number: u64,
        result: Result<ConfigurationRevisionView, String>,
    ) {
        self.history_ui.loading_details.remove(&number);
        match result {
            Ok(detail) => {
                self.history_ui.details.insert(number, detail);
            }
            Err(err) => {
                self.push_toast(format!("Load revision #{number}: {err}"), true);
            }
        }
    }

    pub(super) fn on_configuration_revision_reverted(
        &mut self,
        number: u64,
        result: Result<ConfigurationRevisionView, ConfigurationWriteError>,
    ) {
        self.history_ui.reverting = None;
        match result {
            Ok(rev) => {
                self.history_ui.confirm_revert = None;
                self.history_ui.revert_message = TextEdit::default();
                self.history_ui.revert_error = None;
                self.history_ui.revert_blocked.clear();
                self.push_toast(
                    format!("Reverted revision #{number} (rev #{})", rev.number),
                    false,
                );
            }
            Err(err) => {
                self.history_ui.revert_error = Some(err.message().to_owned());
                self.history_ui.revert_blocked = match &err {
                    ConfigurationWriteError::ConfigurationRevertBlocked { entities, .. } => {
                        entities.clone()
                    }
                    _ => Vec::new(),
                };
                self.push_toast(
                    format!("Revert revision #{number}: {}", err.message()),
                    true,
                );
            }
        }
    }

    pub(super) fn on_configuration_repositories_loaded(
        &mut self,
        result: Result<Vec<String>, String>,
    ) {
        self.config_catalog.available_repos_loading = false;
        match result {
            Ok(repos) => {
                self.config_catalog.available_repos = repos;
                self.config_catalog.available_repos_error = None;
            }
            Err(err) => {
                self.config_catalog.available_repos_error = Some(err);
            }
        }
    }

    pub(super) fn on_repository_labels_loaded(
        &mut self,
        repository: String,
        result: Result<Vec<RepositoryLabelView>, String>,
    ) {
        self.config_catalog.repo_labels_loading.remove(&repository);
        match result {
            Ok(labels) => {
                self.config_catalog.repo_labels.insert(repository, labels);
            }
            Err(err) => {
                self.push_toast(format!("Load labels for {repository}: {err}"), true);
            }
        }
    }
}
