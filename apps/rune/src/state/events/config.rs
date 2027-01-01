//! Backend event reducers for configuration entities, revision history, and repository catalogs.

use rune::TextEdit;
use usine_rune_core::api::types::{
    ConfigurationEntityView, ConfigurationRevisionPage, ConfigurationRevisionView,
    ConfigurationWriteProgress, RepositoryLabelView,
};
use usine_rune_core::commands::{AppCommand, ConfigurationEntityProbe, ConfigurationWriteError};
use usine_rune_core::flow::LoopText;

use crate::state::{AppState, CreateEntityStep, EditorSlot, Route, TabKey};
use crate::ui::settings::brain::refresh_effort;
use crate::ui::settings::editor::rewrite_source;

impl AppState {
    pub(super) fn on_configuration_entity_loaded(
        &mut self,
        kind: String,
        identifier: String,
        result: Result<ConfigurationEntityView, String>,
    ) {
        let Some(slot) = self.editor_for(&kind, &identifier) else {
            return;
        };
        let ed = self.editor_mut(slot);
        if ed.creating {
            return;
        }
        ed.loading = false;
        let is_conflict_reload = ed.entity.is_some()
            && (ed.dirty
                || matches!(
                    ed.write_error,
                    Some(ConfigurationWriteError::StaleRevision { .. })
                ));
        match result {
            Ok(entity) => {
                ed.revisions.clear();
                if is_conflict_reload {
                    ed.conflict_latest = Some(entity);
                    ed.conflict_deleted = false;
                } else {
                    ed.reset_check();
                    ed.source_input = TextEdit::new(entity.text.clone());
                    ed.form_value = entity.value.clone();
                    ed.form_inputs.clear();
                    ed.effort_follows_model = false;
                    ed.entity = Some(entity);
                    ed.load_error = None;
                    ed.conflict_latest = None;
                    ed.conflict_deleted = false;
                }
            }
            Err(err) => {
                if is_conflict_reload
                    && (err.contains("404") || err.to_ascii_lowercase().contains("not found"))
                {
                    ed.conflict_deleted = true;
                } else {
                    ed.load_error = Some(err);
                }
            }
        }
    }

    pub(super) fn on_entity_revisions(
        &mut self,
        change: usine_rune_core::commands::EntityRevisions,
    ) {
        let Some(slot) = self.editor_for(&change.key.kind, &change.key.identifier) else {
            return;
        };
        let ed = self.editor_mut(slot);
        if let Some(entity) = ed.conflict_latest.as_ref().or(ed.entity.as_ref())
            && entity.number == change.head
        {
            ed.revisions = change.revisions;
        }
    }

    /// The editor that asked takes the name from the reply, also while its tab is set aside. A reply
    /// for a name that no editor waits for is ignored.
    pub(super) fn on_configuration_entity_probed(
        &mut self,
        kind: String,
        identifier: String,
        result: Result<ConfigurationEntityProbe, String>,
    ) {
        let waiting = EditorSlot::ALL.into_iter().find(|slot| {
            let ed = self.editor(*slot);
            ed.kind == kind && ed.create_probe.as_ref() == Some(&identifier)
        });
        let Some(slot) = waiting else {
            tracing::info!(kind, identifier, "Ignored the result of an old name check");
            return;
        };
        let ed = self.editor_mut(slot);
        ed.create_probe = None;
        match result {
            Ok(ConfigurationEntityProbe::Available { head, template }) => {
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
                ed.create_head = Some(head);
                ed.create_probe_error = None;
                ed.write_error = None;
                ed.create_step = CreateEntityStep::Form;
                refresh_effort(self, slot);
                // The source can have the old name, or the effort from before a rewrite that the
                // reset dropped.
                self.rewrite_unedited_source(slot);
            }
            Ok(ConfigurationEntityProbe::Exists(_)) => {
                let msg = format!("A {kind} named \"{identifier}\" already exists.");
                ed.create_probe_error = Some(msg.clone());
                if ed.create_step == CreateEntityStep::Form {
                    ed.write_error = Some(ConfigurationWriteError::Other {
                        status: Some(409),
                        code: Some("AlreadyExists".to_owned()),
                        message: msg,
                    });
                }
            }
            Err(err) => {
                ed.create_probe_error = Some(err.clone());
                if ed.create_step == CreateEntityStep::Form {
                    ed.write_error = Some(ConfigurationWriteError::Other {
                        status: None,
                        code: None,
                        message: err,
                    });
                }
            }
        }
    }

    /// Only the editor that sent the save changes. Another editor may have opened the same entity
    /// since then: it keeps its edits, and reads the stored entity again.
    pub(super) fn on_configuration_entity_saved(
        &mut self,
        kind: String,
        identifier: String,
        save: Option<String>,
        result: Result<ConfigurationRevisionView, ConfigurationWriteError>,
    ) {
        if kind == "repository" {
            self.config_catalog.adding_repo = false;
        }
        let slot = self.editor_of_write(save.as_deref());
        let open = self.editor_for(&kind, &identifier);
        if slot.is_none() && open.is_some() {
            tracing::info!(
                kind,
                identifier,
                save,
                "The open editor didn't send this save"
            );
        }
        match result {
            Ok(rev) => {
                let mut was_creating = false;
                if let Some(slot) = slot {
                    let ed = self.editor_mut(slot);
                    was_creating = ed.creating;
                    ed.revisions.clear();
                    ed.saving = false;
                    ed.save_id = None;
                    ed.save_progress = None;
                    ed.write_error = None;
                    ed.conflict_latest = None;
                    ed.conflict_deleted = false;
                    ed.dirty = false;
                    ed.commit_message = TextEdit::default();
                    ed.creating = false;
                    ed.editing = false;
                    if slot == EditorSlot::LoopSource
                        && let Some(Route::Loops { project }) = self.page_in_tab(&TabKey::Loops)
                        && self.loops_ui.drawer_loop.as_ref() == Some(&identifier)
                        && let Some(edited) = &self.loops_ui.source.entity
                    {
                        let sent = self.loops_ui.source.source_input.text.clone();
                        let text = LoopText::Stored(edited.text.clone()).after_save(
                            &identifier,
                            sent,
                            &rev,
                        );
                        let project = project.clone();
                        self.loops_ui.handle_loop_source_saved(
                            &project,
                            &identifier,
                            rev.number,
                            text,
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
                if self.finish_loop_repair(slot) {
                    return;
                }
                let tab = self.tab_of_editor(slot.unwrap_or(EditorSlot::Settings));
                let shown = tab.and_then(|tab| self.tab_route(tab)).cloned();
                if was_creating {
                    let next_route = match (shown.as_ref().unwrap_or(&self.route), kind.as_str()) {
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
                    if let (Some(target), Some(tab)) = (next_route, tab) {
                        self.replace_page_in(tab, target);
                    } else {
                        self.send(AppCommand::LoadConfigurationEntity { kind, identifier });
                    }
                } else if let Some(open) = open {
                    if open == EditorSlot::LoopSource {
                        self.fetch_loops();
                    }
                    self.send(AppCommand::LoadConfigurationEntity { kind, identifier });
                } else if shown == Some(Route::InstanceSettings)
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
                if let Some(slot) = slot {
                    let ed = self.editor_mut(slot);
                    ed.saving = false;
                    ed.save_id = None;
                    ed.save_progress = None;
                    ed.write_error = Some(err.clone());
                    if let ConfigurationWriteError::StaleRevision { current, .. } = &err {
                        if ed.creating {
                            ed.create_head = Some(*current);
                        } else {
                            self.send(AppCommand::LoadConfigurationEntity {
                                kind: kind.clone(),
                                identifier: identifier.clone(),
                            });
                        }
                    }
                    // The save can have sent a form that is newer than the source on screen.
                    self.rewrite_unedited_source(slot);
                }
                self.push_toast(format!("Save {kind}: {}", err.message()), true);
            }
        }
    }

    /// Writes the source that is open in `slot` again, unless someone edited it or its new text is
    /// already on the way.
    fn rewrite_unedited_source(&mut self, slot: EditorSlot) {
        let ed = self.editor(slot);
        if ed.text_mode && !ed.drafts_source() && !ed.is_rewriting() {
            rewrite_source(self, slot);
        }
    }

    /// Lets the agent forms be saved, and gives each new brain the default effort of its model. After
    /// a failed first read, that is the one of an empty catalog.
    pub(super) fn on_model_catalog_read(&mut self) {
        self.model_catalog_pending = false;
        for slot in EditorSlot::ALL {
            refresh_effort(self, slot);
        }
    }

    /// Writes each source again whose new text got lost with the previous server generation.
    pub(super) fn resume_rewrites(&mut self) {
        for slot in EditorSlot::ALL {
            if self.editor(slot).is_rewriting() {
                rewrite_source(self, slot);
            }
        }
    }

    /// Closes the source of a loop that was saved or deleted, and reads the loops again. Returns
    /// whether it closed.
    fn finish_loop_repair(&mut self, slot: Option<EditorSlot>) -> bool {
        let closes =
            slot == Some(EditorSlot::LoopSource) && self.page_in_tab(&TabKey::Loops).is_some();
        if closes {
            self.loops_ui.source.reset();
            self.fetch_loops();
        }
        closes
    }

    /// Reads the loops of the project on **Loops** again.
    fn fetch_loops(&self) {
        if let Some(Route::Loops { project }) = self.page_in_tab(&TabKey::Loops) {
            self.send(AppCommand::FetchFlowProject {
                project: project.clone(),
            });
        }
    }

    /// The editor that sent the deletion closes, and so does one without edits. Another editor may
    /// have edits that were made since then: it keeps them.
    pub(super) fn on_configuration_entity_deleted(
        &mut self,
        kind: String,
        identifier: String,
        save: Option<String>,
        result: Result<ConfigurationRevisionView, ConfigurationWriteError>,
    ) {
        let slot = self.editor_of_write(save.as_deref());
        match result {
            Ok(rev) => {
                self.push_toast(
                    format!("Deleted {kind} {identifier} (rev #{})", rev.number),
                    false,
                );
                let open = slot.or_else(|| self.editor_for(&kind, &identifier));
                if slot.is_none() && open.is_some_and(|open| self.editor(open).dirty) {
                    tracing::info!(
                        kind,
                        identifier,
                        save,
                        "Kept the edits of an editor that didn't send this deletion"
                    );
                    return;
                }
                if let Some(open) = open {
                    let ed = self.editor_mut(open);
                    ed.deleting = false;
                    ed.confirm_delete = false;
                    ed.delete_message = TextEdit::default();
                    ed.dirty = false;
                    ed.write_error = None;
                    ed.entity = None;
                }
                if self.finish_loop_repair(open) {
                    return;
                }
                let Some(tab) = self.tab_of_editor(open.unwrap_or(EditorSlot::Settings)) else {
                    return;
                };
                let shown = self.tab_route(tab).unwrap_or(&self.route);
                let fallback = match (shown, kind.as_str()) {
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
                    self.replace_page_in(tab, target);
                }
            }
            Err(err) => {
                let is_stale = matches!(err, ConfigurationWriteError::StaleRevision { .. });
                if let Some(slot) = slot {
                    let ed = self.editor_mut(slot);
                    ed.save_id = None;
                    ed.deleting = false;
                    ed.write_error = Some(err.clone());
                    if is_stale {
                        self.send(AppCommand::LoadConfigurationEntity {
                            kind: kind.clone(),
                            identifier: identifier.clone(),
                        });
                    }
                }
                if slot == Some(EditorSlot::LoopSource) {
                    // The refusal stays on screen. The loop of a link that waited for the deletion
                    // would replace it at some later read.
                    self.loops_ui
                        .forget_unloaded_drawer(self.configuration.as_ref());
                }
                self.push_toast(format!("Delete {kind}: {}", err.message()), true);
            }
        }
    }

    pub(super) fn on_configuration_writes_loaded(
        &mut self,
        writes: Vec<ConfigurationWriteProgress>,
    ) {
        for slot in EditorSlot::ALL {
            let ed = self.editor_mut(slot);
            if ed.saving {
                ed.save_progress = writes
                    .iter()
                    .find(|write| write.save.is_some() && write.save == ed.save_id)
                    .map(|write| write.step.clone());
            }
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
