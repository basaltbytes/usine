//! Settings, statistics, entity editor, revision history, workers, members, access, upgrade,
//! tokens, and repository catalog UI state structs.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use crate::ui::settings::editor::DraftCheck;
use rune::{TextEdit, Tx};
use rune_kit::ComboboxState;
use usine_rune_core::api::types::{ConfigProblem, ConfigurationDraftView};
use usine_rune_core::api::types::{
    ConfigurationEntityKey, ConfigurationEntityView, ConfigurationRevisionSummary,
    ConfigurationRevisionView, GitHubIdentityView, InstanceTokenView, MemberView, PermissionGrant,
    PermissionRequestView, RepositoryLabelView, RunStatisticsView, StandingGrantView,
    StatisticsView, StatisticsWindow, UpgradeView, WorkersResponse,
};
use usine_rune_core::commands::{AppCommand, ConfigurationWriteError, ServerSnapshot};

use super::{AppState, Destination, OpenIn};

/// Active breakdown tab inside Overview Run Statistics.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum StatisticsBreakdownTab {
    #[default]
    Loop,
    Agent,
    Model,
}

/// Interactive state for Overview task/run statistics and per-agent model outcomes.
#[derive(Clone, Debug, Default)]
pub struct StatisticsUiState {
    pub window: StatisticsWindow,
    pub loading: bool,
    pub data_by_window: HashMap<StatisticsWindow, StatisticsView>,
    pub data_revision: u64,
    pub error: Option<String>,
    pub details_open: bool,
    pub runs_loading: bool,
    pub runs_data_by_window: HashMap<StatisticsWindow, RunStatisticsView>,
    pub runs_error: Option<String>,
    pub breakdown_tab: StatisticsBreakdownTab,
    pub agent_window: StatisticsWindow,
    pub agent_loading: bool,
    pub agent_error: Option<String>,
    pub scatter_hover: crate::ui::statistics::ChartHoverState,
    pub weekly_hover: crate::ui::statistics::ChartHoverState,
    pub ftr_spark_hover: crate::ui::statistics::ChartHoverState,
    pub actions_spark_hover: crate::ui::statistics::ChartHoverState,
    pub throughput_hover: crate::ui::statistics::ChartHoverState,
    pub attention_hover: crate::ui::statistics::ChartHoverState,
    pub time_share_hover: crate::ui::statistics::ShareBarHoverState,
    pub tokens_share_hover: crate::ui::statistics::ShareBarHoverState,
    scatter_cache: RefCell<HashMap<StatisticsWindow, crate::ui::statistics::CachedScatterPlot>>,
}

impl StatisticsUiState {
    /// Clears all chart crosshairs, floating tooltips, sparkline readouts, and share-bar dimmings.
    pub fn clear_hovers(&self) {
        self.scatter_hover.clear();
        self.weekly_hover.clear();
        self.ftr_spark_hover.clear();
        self.actions_spark_hover.clear();
        self.throughput_hover.clear();
        self.attention_hover.clear();
        self.time_share_hover.clear();
        self.tokens_share_hover.clear();
    }

    /// Returns cached task statistics for `window`, if loaded.
    pub fn data_for(&self, window: StatisticsWindow) -> Option<&StatisticsView> {
        self.data_by_window.get(&window)
    }

    /// Returns cached run/attempt/worker statistics for `window`, if loaded.
    pub fn runs_data_for(&self, window: StatisticsWindow) -> Option<&RunStatisticsView> {
        self.runs_data_by_window.get(&window)
    }

    /// Stores fresh task statistics for `window`, bumps `data_revision`, clears active chart
    /// hovers, and invalidates the cached scatter plot for `window`.
    pub fn set_data(&mut self, window: StatisticsWindow, view: StatisticsView) {
        self.data_revision = self.data_revision.wrapping_add(1);
        self.clear_hovers();
        self.scatter_cache.get_mut().remove(&window);
        self.data_by_window.insert(window, view);
    }

    /// Stores fresh run/attempt/worker statistics for `window`, bumps `data_revision`, and clears
    /// active chart hovers.
    pub fn set_runs_data(&mut self, window: StatisticsWindow, view: RunStatisticsView) {
        self.data_revision = self.data_revision.wrapping_add(1);
        self.clear_hovers();
        self.runs_data_by_window.insert(window, view);
    }

    /// Returns cached [`ScatterPlotData`] when `fingerprint` matches, otherwise runs `build` once
    /// and stores the resulting `Arc` in `scatter_cache`.
    pub(crate) fn cached_scatter_plot(
        &self,
        view: &StatisticsView,
        fingerprint: crate::ui::statistics::ScatterFingerprint,
        build: impl FnOnce() -> crate::ui::statistics::ScatterPlotData,
    ) -> Arc<crate::ui::statistics::ScatterPlotData> {
        {
            let cache = self.scatter_cache.borrow();
            if let Some(entry) = cache.get(&view.window)
                && entry.fingerprint == fingerprint
            {
                return Arc::clone(&entry.data);
            }
        }
        let data = Arc::new(build());
        self.scatter_cache.borrow_mut().insert(
            view.window,
            crate::ui::statistics::CachedScatterPlot {
                fingerprint,
                data: Arc::clone(&data),
            },
        );
        data
    }
}

/// Pending connection or instance-folder switch deferred while an editor has unsaved changes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PendingConnectionSwitch {
    SwitchInstance(PathBuf),
    AddLocalConnection {
        instance_dir: PathBuf,
        name: Option<String>,
    },
    AddRemoteConnection {
        origin: String,
        name: Option<String>,
    },
    SelectConnection {
        id: String,
    },
    RemoveConnection {
        id: String,
    },
}

/// Active step in the create-entity wizard (`Name` probe -> `Form` edit).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CreateEntityStep {
    #[default]
    Name,
    Form,
}

/// An entity editor of the app. Each slot keeps its own [`EntityEditorState`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorSlot {
    /// The editor of the settings pages.
    Settings,
    /// The editor of a loop's source on **Loops**.
    LoopSource,
    /// The editor of the settings page that is set aside during the setup.
    SetAside,
}

impl EditorSlot {
    /// The source comes first: it is only open while **Loops** is on screen.
    pub const ALL: [Self; 3] = [Self::LoopSource, Self::Settings, Self::SetAside];
}

/// Shared state for viewing, creating, editing, saving, conflict-resolving, and deleting
/// configuration entities across settings, agents, workers, repositories, projects, and bindings.
#[derive(Clone, Debug)]
pub struct EntityEditorState {
    pub kind: String,
    pub identifier: String,
    pub creating: bool,
    pub loading: bool,
    pub entity: Option<ConfigurationEntityView>,
    /// The latest changes to this entity, newest first.
    pub revisions: Vec<ConfigurationRevisionSummary>,
    pub load_error: Option<String>,
    pub editing: bool,
    pub text_mode: bool,
    pub source_input: TextEdit,
    pub commit_message: TextEdit,
    pub dirty: bool,
    pub form_value: serde_json::Value,
    pub form_inputs: HashMap<String, TextEdit>,
    /// The lists of the form's selects, by the key of the select.
    pub value_lists: HashMap<String, ComboboxState>,
    pub lane_rects: HashMap<usize, [f32; 4]>,
    pub lane_drop_slot: Option<usize>,
    pub saving: bool,
    /// The ID of the pending save or deletion.
    pub save_id: Option<String>,
    pub save_progress: Option<String>,
    pub write_error: Option<ConfigurationWriteError>,
    pub conflict_latest: Option<ConfigurationEntityView>,
    pub conflict_deleted: bool,
    pub confirm_delete: bool,
    pub deleting: bool,
    pub delete_message: TextEdit,
    pub persona_preview: bool,
    /// Whether the brain in the form is new and nobody set its effort yet. The effort is then the
    /// default one of the model.
    pub effort_follows_model: bool,
    pub create_kind: Option<String>,
    pub create_step: CreateEntityStep,
    pub create_template: Option<Box<ConfigurationDraftView>>,
    pub draft_check: DraftCheck,
    pub draft_error: Option<String>,
    pub draft_problems: Vec<ConfigProblem>,
    pub create_name_input: TextEdit,
    /// The name whose check is pending.
    pub create_probe: Option<String>,
    pub create_probe_error: Option<String>,
    pub create_head: Option<u64>,
    pub create_project_scope: Option<String>,
    pub create_member_prefill: Option<String>,
}

impl Default for EntityEditorState {
    fn default() -> Self {
        Self {
            kind: String::new(),
            identifier: String::new(),
            creating: false,
            loading: false,
            entity: None,
            revisions: Vec::new(),
            load_error: None,
            editing: false,
            text_mode: false,
            source_input: TextEdit::default(),
            commit_message: TextEdit::default(),
            dirty: false,
            form_value: serde_json::Value::Null,
            form_inputs: HashMap::new(),
            value_lists: HashMap::new(),
            lane_rects: HashMap::new(),
            lane_drop_slot: None,
            saving: false,
            save_id: None,
            save_progress: None,
            write_error: None,
            conflict_latest: None,
            conflict_deleted: false,
            confirm_delete: false,
            deleting: false,
            delete_message: TextEdit::default(),
            persona_preview: false,
            effort_follows_model: false,
            create_kind: None,
            create_step: CreateEntityStep::Name,
            create_template: None,
            draft_check: DraftCheck::Idle,
            draft_error: None,
            draft_problems: Vec::new(),
            create_name_input: TextEdit::default(),
            create_probe: None,
            create_probe_error: None,
            create_head: None,
            create_project_scope: None,
            create_member_prefill: None,
        }
    }
}

impl EntityEditorState {
    pub fn has_unsaved_changes(&self) -> bool {
        self.dirty && !self.saving
    }

    /// Whether the editor holds text that another page would lose: an edit, or the name of an entity
    /// that isn't created yet.
    pub fn is_unsaved(&self) -> bool {
        self.dirty || self.creating && !self.create_name_input.text.trim().is_empty()
    }

    /// Lets another page take the place of the edits.
    pub fn discard(&mut self) {
        self.dirty = false;
        self.create_name_input = TextEdit::default();
    }

    /// Whether a save or a deletion is pending. The fields are read-only until the server answers,
    /// because the answer can close the editor.
    pub fn is_writing(&self) -> bool {
        self.saving || self.deleting
    }

    /// Whether the source that is open waits for the new text of its form. It is read-only until
    /// then, because an edit would bring the old text back.
    pub fn is_rewriting(&self) -> bool {
        matches!(self.draft_check, DraftCheck::Rewriting(_))
    }

    /// Opens the form in place of a source that nobody edited. Drops that source and a pending
    /// rewrite of it, so the next switch asks for the text of the form.
    pub fn reopen_form(&mut self) {
        self.reset_check();
        self.source_input = TextEdit::default();
        self.text_mode = false;
    }

    pub fn reset_check(&mut self) {
        self.draft_check = DraftCheck::Idle;
        self.draft_error = None;
        self.draft_problems.clear();
    }

    pub fn changed(&mut self) {
        self.dirty = true;
        self.reset_check();
        self.draft_check = DraftCheck::Changed;
    }

    /// Notes an edit of the source, which can set any field of the form.
    pub fn source_changed(&mut self) {
        self.effort_follows_model = false;
        self.changed();
    }

    pub fn restore_template(&mut self) {
        if let Some(template) = &self.create_template {
            self.form_value = template.value.clone();
            self.source_input = TextEdit::new(template.text.clone());
            self.draft_problems = template.problems.clone();
            self.text_mode = template.value.is_null();
            self.form_inputs.clear();
            self.effort_follows_model = self.kind == "agent";
        }
    }

    /// Whether the draft is the text of the source. Until someone edits the source of a new brain,
    /// its form is the draft, because a change of the default effort reaches the form first.
    pub fn drafts_source(&self) -> bool {
        self.text_mode && !(self.effort_follows_model && self.form_value.is_object())
    }

    pub fn form_input(&self, key: &str) -> TextEdit {
        self.form_inputs.get(key).cloned().unwrap_or_default()
    }

    pub fn form_input_mut(&mut self, key: String) -> &mut TextEdit {
        self.form_inputs.entry(key).or_default()
    }

    pub fn open_for(
        &mut self,
        kind: impl Into<String>,
        identifier: impl Into<String>,
        direct: bool,
    ) {
        self.reset();
        self.kind = kind.into();
        self.identifier = identifier.into();
        self.loading = true;
        self.editing = direct;
    }

    pub fn start_create(
        &mut self,
        kind: impl Into<String>,
        project_scope: Option<String>,
        member_prefill: Option<String>,
    ) {
        self.reset();
        let kind = kind.into();
        self.kind = kind.clone();
        self.creating = true;
        self.editing = true;
        self.create_kind = Some(kind);
        self.create_step = CreateEntityStep::Name;
        self.create_project_scope = project_scope;
        self.create_member_prefill = member_prefill;
        self.create_name_input.focused = true;
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// Closes the editor, unless it has edits or waits for the server to answer a write.
    pub fn reset_if_idle(&mut self) {
        if !self.dirty && !self.is_writing() {
            self.reset();
        }
    }
}

/// Interactive state for Project and Instance configuration revision history & revert flows.
#[derive(Clone, Debug, Default)]
pub struct HistoryUiState {
    pub project: Option<String>,
    pub kind_filter: Option<String>,
    pub identifier_filter: TextEdit,
    pub loading: bool,
    pub loading_more: bool,
    pub error: Option<String>,
    pub revisions: Vec<ConfigurationRevisionSummary>,
    pub next_before: Option<u64>,
    pub expanded: HashSet<u64>,
    pub details: HashMap<u64, ConfigurationRevisionView>,
    pub loading_details: HashSet<u64>,
    pub confirm_revert: Option<u64>,
    pub revert_message: TextEdit,
    pub reverting: Option<u64>,
    pub revert_error: Option<String>,
    pub revert_blocked: Vec<ConfigurationEntityKey>,
}

/// Interactive state for `Route::Workers` and `Route::WorkerDetail`.
#[derive(Clone, Debug, Default)]
pub struct WorkersUiState {
    pub loading: bool,
    pub error: Option<String>,
    pub data: Option<WorkersResponse>,
    pub preflighting: HashSet<String>,
    pub preflight_errors: HashMap<String, String>,
}

/// Interactive state for `Route::Members`.
#[derive(Clone, Debug, Default)]
pub struct MembersUiState {
    pub loading: bool,
    pub error: Option<String>,
    pub members: Vec<MemberView>,
    pub github_identity: Option<GitHubIdentityView>,
    pub add_login: TextEdit,
    pub adding: bool,
    pub add_error: Option<String>,
    pub confirm_remove: Option<u64>,
    pub removing: HashSet<u64>,
    pub remove_error: Option<String>,
}

/// Interactive state for standing grants and supervisor action history on Access screens.
#[derive(Clone, Debug, Default)]
pub struct AccessUiState {
    pub grants_loading: bool,
    pub grants_error: Option<String>,
    pub grants: Vec<StandingGrantView>,
    pub confirm_revoke_grant: Option<String>,
    pub revoking_grants: HashSet<String>,
    pub actions_loading: bool,
    pub actions_error: Option<String>,
    pub actions: Vec<PermissionRequestView>,
}

/// Interactive state for server release upgrade controls on `Route::InstanceSettings`.
#[derive(Clone, Debug, Default)]
pub struct UpgradeUiState {
    pub can_check: bool,
    pub loading: bool,
    pub error: Option<String>,
    pub data: Option<UpgradeView>,
    pub busy: bool,
    pub action_error: Option<String>,
}

/// Explicit 3-state editing mode for a device token's operations ceiling.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TokenOperationsEditMode {
    #[default]
    Keep,
    Clear,
    Replace,
}

/// Interactive state for `Route::Tokens`.
#[derive(Clone, Debug, Default)]
pub struct TokensUiState {
    pub loading: bool,
    pub error: Option<String>,
    pub tokens: Vec<InstanceTokenView>,
    pub create_name: TextEdit,
    pub create_scopes: Vec<PermissionGrant>,
    pub create_operations: TextEdit,
    pub create_plugin_operations: Vec<String>,
    pub create_expires: TextEdit,
    pub creating: bool,
    pub create_error: Option<String>,
    pub created_secret: Option<String>,
    pub editing_id: Option<String>,
    pub edit_scopes: Vec<PermissionGrant>,
    pub edit_operations: TextEdit,
    pub edit_operations_mode: TokenOperationsEditMode,
    pub edit_plugin_operations: Vec<String>,
    pub edit_initial_plugin_operations: Vec<String>,
    pub updating: bool,
    pub update_error: Option<String>,
    pub confirm_revoke: Option<String>,
    pub revoking: HashSet<String>,
}

/// Cached repository catalog and GitHub label listings used by project/repository editors.
#[derive(Clone, Debug, Default)]
pub struct ConfigCatalogState {
    pub available_repos: Vec<String>,
    pub available_repos_loading: bool,
    pub available_repos_error: Option<String>,
    pub repo_labels: HashMap<String, Vec<RepositoryLabelView>>,
    pub repo_labels_loading: HashSet<String>,
    pub creating_repo_picker_open: bool,
    pub selected_new_repo: Option<String>,
    pub adding_repo: bool,
    pub add_repo_error: Option<String>,
}

impl AppState {
    pub fn editor(&self, slot: EditorSlot) -> &EntityEditorState {
        match slot {
            EditorSlot::Settings => &self.entity_editor,
            EditorSlot::LoopSource => &self.loops_ui.source,
            EditorSlot::SetAside => &self.workspace.editor_aside,
        }
    }

    pub fn editor_mut(&mut self, slot: EditorSlot) -> &mut EntityEditorState {
        match slot {
            EditorSlot::Settings => &mut self.entity_editor,
            EditorSlot::LoopSource => &mut self.loops_ui.source,
            EditorSlot::SetAside => &mut self.workspace.editor_aside,
        }
    }

    /// Whether the draft in `slot` can't be saved yet, because the app still reads what decides the
    /// effort of an agent, or writes the source that is open again.
    pub(crate) fn save_waits(&self, slot: EditorSlot) -> bool {
        let editor = self.editor(slot);
        editor.kind == "agent" && self.model_catalog_pending || editor.is_rewriting()
    }

    /// Returns the editor that `(kind, identifier)` is open in.
    pub(super) fn editor_for(&self, kind: &str, identifier: &str) -> Option<EditorSlot> {
        EditorSlot::ALL.into_iter().find(|slot| {
            let ed = self.editor(*slot);
            ed.kind == kind && ed.identifier == identifier
        })
    }

    /// Returns the editor that waits for the save or the deletion with the ID `save`.
    pub(super) fn editor_of_write(&self, save: Option<&str>) -> Option<EditorSlot> {
        let save = save?;
        EditorSlot::ALL
            .into_iter()
            .find(|slot| self.editor(*slot).save_id.as_deref() == Some(save))
    }

    /// Checks whether `identifier` is free for the entity that the settings editor creates. The
    /// editor accepts only the reply for this name.
    pub(crate) fn probe_entity_name(&mut self, kind: String, identifier: String) {
        let ed = &mut self.entity_editor;
        ed.create_probe = Some(identifier.clone());
        ed.create_probe_error = None;
        self.send(AppCommand::ProbeConfigurationEntity { kind, identifier });
    }

    /// Returns cached pre-parsed [`ScatterPlotData`] for `view` enriched with task titles and
    /// project IDs resolved from cached projects and overview identities (zero network calls).
    pub(crate) fn scatter_plot_data(
        &self,
        view: &StatisticsView,
    ) -> Arc<crate::ui::statistics::ScatterPlotData> {
        let context_fp = crate::ui::statistics::ScatterContextFingerprint::from_state(self);
        let fp = crate::ui::statistics::ScatterFingerprint::from_statistics(
            view,
            self.statistics.data_revision,
            context_fp,
        );
        self.statistics.cached_scatter_plot(view, fp, || {
            crate::ui::statistics::ScatterPlotData::from_statistics_with_state(view, self)
        })
    }

    /// Switches instance folder or connection, after a confirmation when a tab has unsaved edits.
    pub fn request_connection_switch(&mut self, switch: PendingConnectionSwitch, tx: &mut Tx) {
        // The switch saves the tabs, and can close them at once.
        self.with_positions(tx, |state, _| {
            if !state.request_destination(Destination::ConnectionSwitch(switch), OpenIn::Temporary)
            {
                state.connections_modal_open = false;
                state.add_remote_error = None;
                state.renaming_connection_id = None;
            }
        });
    }

    /// Executes a deferred or unguarded connection switch immediately.
    pub fn execute_connection_switch(&mut self, switch: PendingConnectionSwitch) {
        self.save_workspace();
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
            PendingConnectionSwitch::RemoveConnection { id } => {
                if self.renaming_connection_id.as_deref() == Some(id.as_str()) {
                    self.renaming_connection_id = None;
                }
                self.removing_connection(&id);
                self.send(AppCommand::RemoveConnection { id });
            }
        }
    }

    /// Switches instance directory, after a confirmation when a tab has unsaved edits.
    pub fn request_switch_instance(&mut self, dir: PathBuf, tx: &mut Tx) {
        self.request_connection_switch(PendingConnectionSwitch::SwitchInstance(dir), tx);
    }

    /// Resets instance state immediately and dispatches `AppCommand::SwitchInstance`.
    pub fn switch_instance(&mut self, dir: PathBuf) {
        self.reset_instance_state();
        self.server = ServerSnapshot::idle(dir.clone());
        self.send(AppCommand::SwitchInstance(dir));
    }
}
