//! Settings, statistics, entity editor, revision history, workers, members, access, upgrade,
//! tokens, and repository catalog UI state structs.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use crate::ui::settings::editor::DraftCheck;
use rune::TextEdit;
use usine_rune_core::api::types::{ConfigProblem, ConfigurationDraftView};
use usine_rune_core::api::types::{
    ConfigurationEntityKey, ConfigurationEntityView, ConfigurationRevisionSummary,
    ConfigurationRevisionView, GitHubIdentityView, InstanceTokenView, MemberView, PermissionGrant,
    PermissionRequestView, RepositoryLabelView, RunStatisticsView, StandingGrantView,
    StatisticsView, StatisticsWindow, UpgradeView, WorkersResponse,
};
use usine_rune_core::commands::{AppCommand, ConfigurationWriteError, ServerSnapshot};

use super::{AppState, Destination, Route};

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
}

impl EditorSlot {
    /// The source comes first: it is only open while **Loops** is on screen.
    pub const ALL: [Self; 2] = [Self::LoopSource, Self::Settings];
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
    pub leave_guard: Option<Destination>,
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
            leave_guard: None,
        }
    }
}

impl EntityEditorState {
    pub fn has_unsaved_changes(&self) -> bool {
        self.dirty && !self.saving
    }

    /// Whether a save or a deletion is pending. The fields are read-only until the server answers,
    /// because the answer can close the editor.
    pub fn is_writing(&self) -> bool {
        self.saving || self.deleting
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

    pub fn restore_template(&mut self) {
        if let Some(template) = &self.create_template {
            self.form_value = template.value.clone();
            self.source_input = TextEdit::new(template.text.clone());
            self.draft_problems = template.problems.clone();
            self.text_mode = template.value.is_null();
            self.form_inputs.clear();
        }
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
    pub discarding: HashSet<String>,
    pub discard_errors: HashMap<String, String>,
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
        }
    }

    pub fn editor_mut(&mut self, slot: EditorSlot) -> &mut EntityEditorState {
        match slot {
            EditorSlot::Settings => &mut self.entity_editor,
            EditorSlot::LoopSource => &mut self.loops_ui.source,
        }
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

    /// Returns whether leaving the page would lose the edits in `slot`. The source of a loop closes
    /// with its page, so its edits are at risk until the server accepts them.
    pub(super) fn leaving_loses_edits(&self, slot: EditorSlot) -> bool {
        let ed = self.editor(slot);
        match slot {
            EditorSlot::Settings => ed.has_unsaved_changes(),
            EditorSlot::LoopSource => ed.dirty,
        }
    }

    /// Checks whether `identifier` is free for the entity that the settings editor creates. The
    /// editor accepts only the reply for this name.
    pub(crate) fn probe_entity_name(&mut self, kind: String, identifier: String) {
        let ed = &mut self.entity_editor;
        ed.create_probe = Some(identifier.clone());
        ed.create_probe_error = None;
        self.send(AppCommand::ProbeConfigurationEntity { kind, identifier });
    }

    /// Returns the editor whose unsaved edits hold a navigation back.
    pub fn held_editor(&self) -> Option<EditorSlot> {
        EditorSlot::ALL
            .into_iter()
            .find(|slot| self.editor(*slot).leave_guard.is_some())
    }

    pub(super) fn open_entity_history(&mut self, route: Route, kind: &str, identifier: &str) {
        self.history_ui = HistoryUiState {
            project: route.active_project().map(str::to_owned),
            kind_filter: Some(kind.to_owned()),
            identifier_filter: TextEdit::new(identifier.to_owned()),
            ..Default::default()
        };
        self.request_navigate(route);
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

    /// Switches instance folder or connection, opening `LeaveGuard` when leaving `Route::Loops` or
    /// a dirty configuration entity editor with unsaved edits.
    pub fn request_connection_switch(&mut self, switch: PendingConnectionSwitch) {
        if !self.request_destination(Destination::ConnectionSwitch(switch)) {
            self.connections_modal_open = false;
            self.add_remote_error = None;
            self.renaming_connection_id = None;
        }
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
            PendingConnectionSwitch::RemoveConnection { id } => {
                if self.renaming_connection_id.as_deref() == Some(id.as_str()) {
                    self.renaming_connection_id = None;
                }
                self.removing_connection(id.clone());
                self.send(AppCommand::RemoveConnection { id });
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
}
