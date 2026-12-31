//! Client state model, backend hydration, and scene computation for Loops Flow & Editor.
//! Camera methods, action dispatchers, and keyboard handling live in `actions.rs`.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::rc::Rc;

use rune::{Live, LiveRev, LiveText, TextEdit};
use rune_kit::{NumberFieldState, SelectState};
use serde_json::{Value, json};
use tracing::info;
use usine_rune_core::api::types::{
    ConfigProblem, ConfigurationEntityView, ConfigurationView, LoopPreviewResponse,
};
use usine_rune_core::flow::{
    EntitySaveFailure, EntitySaveResult, EntitySaveStatus, FlowDrafts, FlowLabel, FlowLane,
    FlowLayout, FlowLoop, Focus, LabelFields, LayoutEdge, LinkedSet, MomentRef, StoredEntity,
    TriggerLabelKey, canonical_label_name, is_on_canvas, label_row, label_slot, lanes_json,
    layout_flow, linked, read_lanes, same_label,
};

use crate::state::EntityEditorState;

pub use crate::ui::loops::actions::{
    close_loop_drawer, discard_flow_changes, edit_loop_field_and_check, edit_loop_full_and_check,
    edit_loop_labels_and_check, open_label_popover, open_loop_drawer, open_moment_popover,
    open_new_loop_modal, open_preview_modal, request_view_mode, save_flow_changes,
    toggle_label_selection, trigger_loop_check,
};

pub const ZOOM_MIN: f32 = 0.4;
pub const ZOOM_MAX: f32 = 1.5;
pub const ZOOM_STEP: f32 = 1.2;
pub const REVEAL_MARGIN: f32 = 24.0;
pub const DRAWER_WIDTH: f32 = 448.0;
/// The top left corner of the zoom buttons on the canvas, their size, and the gap between them.
pub const HUD_ORIGIN: [f32; 2] = [16.0, 12.0];
pub const HUD_BUTTON: f32 = 28.0;
pub const HUD_GAP: f32 = 4.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LoopsViewMode {
    #[default]
    Flow,
    List,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DrawerEditorMode {
    #[default]
    Form,
    Yaml,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrawerOverlay {
    Menu,
    ConfirmDelete,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PayloadPickerTarget {
    Condition,
    Priority,
    Prompt,
    Approval,
    Selector,
}

#[derive(Clone, Debug)]
pub struct LabelFormState {
    pub original_name: Option<String>,
    pub is_new: bool,
    pub anchor_key: String,
    pub name_edit: TextEdit,
    pub color_hex: Option<String>,
    pub color_edit: TextEdit,
    pub desc_edit: TextEdit,
    pub field_stream: Option<String>,
    pub lane: Option<String>,
    pub new_lane_edit: TextEdit,
    pub confirm_delete: bool,
    pub tried_submit: bool,
}

#[derive(Clone, Debug)]
pub struct OutcomeFormState {
    pub editing_name: Option<String>,
    pub name_edit: TextEdit,
    pub when_edit: TextEdit,
    pub error: Option<String>,
}

#[derive(Clone, Debug)]
pub struct NewLoopModalState {
    pub name_edit: TextEdit,
    pub agent: String,
    pub item: String,
    pub agent_select: SelectState,
    pub error: Option<String>,
    pub submitting: bool,
}

#[derive(Clone, Debug)]
pub struct PreviewModalState {
    pub loop_name: String,
    pub for_resume: bool,
    pub loading: bool,
    pub data: Option<LoopPreviewResponse>,
    pub error: Option<String>,
    pub selected_item_key: Option<String>,
}

/// Derived Flow canvas model and layout for the active frame.
pub struct FlowSceneData {
    pub effective_lanes: Vec<FlowLane>,
    pub effective_declared: Vec<LabelFields>,
    pub effective_declared_names: Vec<String>,
    /// Every loop that a read has, with its unsaved changes.
    pub effective_loops: Vec<FlowLoop>,
    /// The loops that the canvas has a node for.
    pub canvas_loops: Vec<FlowLoop>,
    pub labels: Vec<FlowLabel>,
    pub layout: FlowLayout,
    pub slot: [f32; 4],
}

mod access;
mod approval;
mod hover;
mod reads;
mod yaml;
pub use access::LoopsAccess;
pub use approval::ApprovalMode;
pub use hover::LoopsLiveHover;
pub(in crate::ui::loops) use reads::UnreadableForm;
pub use yaml::YamlEditor;

/// Complete client state for the Loops Flow canvas, popovers, drawer, and modals.
pub struct LoopsUiState {
    pub project: Option<String>,
    pub access: LoopsAccess,
    pub view_mode: LoopsViewMode,
    pub drafts: FlowDrafts,
    pub head_number: u64,
    pub stored_project: Option<StoredEntity>,
    pub stored_lanes: Vec<FlowLane>,
    pub stored_labels: Vec<LabelFields>,
    /// The last read of each loop.
    pub stored_loops: BTreeMap<String, (StoredEntity, FlowLoop)>,
    /// The loops that a form save stored at a revision that no read has yet.
    saved_forms: BTreeMap<String, (StoredEntity, FlowLoop)>,
    /// The YAML of each revision that `stored_loops` doesn't have yet: one that a save of the YAML
    /// stored, or one that the form can't show.
    newer_yaml: HashMap<String, yaml::YamlRevision>,
    /// The loops whose current revision the form can't show.
    pub(super) unreadable: HashMap<String, UnreadableForm>,
    /// The loops that another member deleted while this one had unsaved changes to them.
    pub(super) deleted: BTreeSet<String>,
    pub entities_hydrated: bool,
    pub loading_entities: bool,
    /// The request ID of the save that the server hasn't answered yet.
    pub saving: Option<u64>,
    next_save_id: u64,
    pub save_summary: Option<String>,
    pub save_errors: HashMap<String, EntitySaveFailure>,

    // Camera state (always synced with Live handles so gestures use Tx::live_only cleanly)
    pub pan: [f32; 2],
    pub zoom: f32,
    pub viewport_size: [f32; 2],
    pub viewport_measured: bool,
    pub viewport_initialized_for: Option<String>,
    pub live_pan: Live<[f32; 2]>,
    pub live_zoom: Live<f32>,
    pub live_zoom_label: LiveText,
    pub space_held: bool,

    // Interaction & popovers
    pub selected: Option<Focus>,
    pub live_hover: LoopsLiveHover,
    pub open_moment: Option<(String, MomentRef)>,
    pub open_moment_anchor: Option<String>,
    pub open_moment_from_drawer: bool,
    pub open_label: Option<LabelFormState>,

    // Drawer & editor buffers
    pub drawer_loop: Option<String>,
    pub drawer_mode: DrawerEditorMode,
    pub writing_sheet_open: bool,
    pub drawer_sections_open: [bool; 5],
    pub approval_mode: ApprovalMode,
    pub labels_section_expanded: HashSet<String>,
    pub trigger_inputs: BTreeMap<String, TextEdit>,
    pub condition_edit: TextEdit,
    pub prompt_edit: TextEdit,
    pub yaml: YamlEditor,
    /// The loop's current YAML, for a member who can only read it.
    pub(super) viewed_yaml: TextEdit,
    pub approval_cel_edit: TextEdit,
    pub check_edit: TextEdit,
    pub priority_edit: TextEdit,
    pub step_edit: TextEdit,
    pub max_cycles_num: NumberFieldState,
    pub ci_timeout_num: NumberFieldState,
    pub agent_select: SelectState,
    pub fix_loop_select: SelectState,
    pub outcome_form: Option<OutcomeFormState>,
    pub payload_picker_open: Option<PayloadPickerTarget>,
    pub payload_filter_edit: TextEdit,
    pub prompt_editing: bool,
    pub drawer_overlay: Option<DrawerOverlay>,
    pub trigger_add_picker: Option<TriggerLabelKey>,

    // Live check diagnostics
    pub next_check_id: u64,
    pub active_check_id: Option<u64>,
    pub checking_loop: Option<String>,
    pub loop_problems: HashMap<String, Vec<ConfigProblem>>,
    pub check_errors: HashMap<String, String>,

    // Modals
    pub new_loop: Option<NewLoopModalState>,
    pub preview: Option<PreviewModalState>,

    /// The editor of a loop's source. It takes the place of the loops while its kind is `loop`.
    pub source: EntityEditorState,
}

impl Default for LoopsUiState {
    fn default() -> Self {
        Self {
            project: None,
            access: LoopsAccess::default(),
            view_mode: LoopsViewMode::Flow,
            drafts: FlowDrafts::default(),
            head_number: 0,
            stored_project: None,
            stored_lanes: Vec::new(),
            stored_labels: Vec::new(),
            stored_loops: BTreeMap::new(),
            saved_forms: BTreeMap::new(),
            newer_yaml: HashMap::new(),
            unreadable: HashMap::new(),
            deleted: BTreeSet::new(),
            entities_hydrated: false,
            loading_entities: false,
            saving: None,
            next_save_id: 1,
            save_summary: None,
            save_errors: HashMap::new(),
            pan: [REVEAL_MARGIN, REVEAL_MARGIN],
            zoom: 1.0,
            viewport_size: [1080.0, 740.0],
            viewport_measured: false,
            viewport_initialized_for: None,
            live_pan: Live::new([REVEAL_MARGIN, REVEAL_MARGIN]),
            live_zoom: Live::new(1.0),
            live_zoom_label: LiveText::new("100%"),
            space_held: false,
            selected: None,
            live_hover: LoopsLiveHover::new(),
            open_moment: None,
            open_moment_anchor: None,
            open_moment_from_drawer: false,
            open_label: None,
            drawer_loop: None,
            drawer_mode: DrawerEditorMode::Form,
            writing_sheet_open: false,
            drawer_sections_open: [true; 5],
            approval_mode: ApprovalMode::None,
            labels_section_expanded: HashSet::new(),
            trigger_inputs: BTreeMap::new(),
            condition_edit: TextEdit::default(),
            prompt_edit: TextEdit::default(),
            yaml: YamlEditor::default(),
            viewed_yaml: TextEdit::default(),
            approval_cel_edit: TextEdit::default(),
            check_edit: TextEdit::default(),
            priority_edit: TextEdit::default(),
            step_edit: TextEdit::default(),
            max_cycles_num: NumberFieldState::new(Some(3.0)),
            ci_timeout_num: NumberFieldState::new(Some(30.0)),
            agent_select: SelectState::default(),
            fix_loop_select: SelectState::default(),
            outcome_form: None,
            payload_picker_open: None,
            payload_filter_edit: TextEdit::default(),
            prompt_editing: false,
            drawer_overlay: None,
            trigger_add_picker: None,
            next_check_id: 1,
            active_check_id: None,
            checking_loop: None,
            loop_problems: HashMap::new(),
            check_errors: HashMap::new(),
            new_loop: None,
            preview: None,
            source: EntityEditorState::default(),
        }
    }
}

impl LoopsUiState {
    pub fn has_unsaved_changes(&self) -> bool {
        self.drafts.is_dirty() || self.is_yaml_dirty()
    }

    /// Starts a save, and returns the ID that its reply has.
    pub(in crate::ui::loops) fn start_save(&mut self) -> u64 {
        let request_id = self.next_save_id;
        self.next_save_id += 1;
        self.saving = Some(request_id);
        self.save_summary = None;
        request_id
    }

    /// Makes **Save** available again if `request_id` is the running save. Returns `false` for a save
    /// from an earlier visit to the project.
    fn end_save(&mut self, request_id: u64) -> bool {
        let running = self.saving == Some(request_id);
        if running {
            self.saving = None;
        } else {
            info!(request_id, running = ?self.saving, "The reply is to an earlier save");
        }
        running
    }

    /// Clears transient overlays and modals that should not persist across route round-trips.
    pub fn clear_transient_overlays(&mut self) {
        self.open_moment = None;
        self.open_moment_anchor = None;
        self.open_label = None;
        self.outcome_form = None;
        self.payload_picker_open = None;
        self.drawer_overlay = None;
        self.trigger_add_picker = None;
        self.new_loop = None;
        self.preview = None;
        self.space_held = false;
        self.live_hover.clear();
    }

    pub fn set_active_project(&mut self, project: &str) {
        if self.project.as_deref() == Some(project) {
            return;
        }
        self.project = Some(project.to_owned());
        self.access = LoopsAccess::default();
        self.drafts = FlowDrafts::new(project);
        self.stored_project = None;
        self.stored_lanes.clear();
        self.stored_labels.clear();
        self.stored_loops.clear();
        self.saved_forms.clear();
        self.newer_yaml.clear();
        self.unreadable.clear();
        self.deleted.clear();
        self.entities_hydrated = false;
        self.loading_entities = true;
        self.saving = None;
        self.save_summary = None;
        self.save_errors.clear();
        self.selected = None;
        self.live_hover.clear();
        self.close_drawer();
        self.labels_section_expanded.clear();
        self.clear_transient_overlays();
        self.source.reset();
        self.viewport_initialized_for = None;
        self.loop_problems.clear();
        self.check_errors.clear();
    }

    pub fn sync_from_configuration(&mut self, config: Option<&ConfigurationView>) {
        let Some(project_id) = self.project.as_deref() else {
            return;
        };
        let Some(cfg) = config else {
            return;
        };
        if let Some(proj) = cfg.projects.iter().find(|p| p.id == project_id) {
            self.stored_labels = proj.labels.clone();
            if self.stored_project.is_none() {
                self.stored_lanes = proj.lanes.iter().map(FlowLane::from).collect();
            }
        }
        self.close_unanchored_popovers(cfg);
    }

    /// Hydrates stored project/loop entities from `@usine/server` without clobbering active drafts.
    pub fn hydrate_from_entities(
        &mut self,
        project: &str,
        head_number: u64,
        project_entity: Option<ConfigurationEntityView>,
        loop_entities: Vec<ConfigurationEntityView>,
        config: Option<&ConfigurationView>,
    ) {
        if self.project.as_deref() != Some(project) {
            self.set_active_project(project);
        }
        let was_first_hydration = !self.entities_hydrated;
        self.head_number = self.head_number.max(head_number);
        self.loading_entities = false;
        self.entities_hydrated = true;
        self.sync_from_configuration(config);

        self.access = LoopsAccess::of(project_entity.as_ref());
        if let Some(proj_ent) = project_entity {
            if let Some(lanes) = read_lanes(&proj_ent.value) {
                self.stored_lanes = lanes;
            }
            self.stored_project = Some(StoredEntity::from(proj_ent));
        }

        self.store_read_loops(loop_entities, head_number, config);
        if let Some(open_id) = self.drawer_loop.clone() {
            if !self.stored_loops.contains_key(&open_id) {
                self.close_drawer();
                self.open_moment = None;
                self.open_moment_anchor = None;
            } else if !self.drafts.loops.contains_key(&open_id) {
                self.sync_form_buffers(&open_id);
            }
            self.follow_yaml();
        }

        if was_first_hydration && self.viewport_measured {
            let scene = self.build_scene_data(project, config);
            let open_drawer = self.drawer_loop.is_some();
            self.opening_viewport(&scene.layout, open_drawer);
            self.viewport_initialized_for = Some(project.to_owned());
        }
    }

    pub fn handle_entity_reloaded(
        &mut self,
        project: &str,
        entity: ConfigurationEntityView,
        config: Option<&ConfigurationView>,
    ) {
        if self.project.as_deref() != Some(project) {
            return;
        }
        self.head_number = self.head_number.max(entity.number);
        match entity.key.kind.as_str() {
            "loop" => {
                let id = entity.key.identifier.clone();
                self.store_read_loop(&entity);
                self.drafts.reload_loop(&entity);
                self.save_errors.remove(&format!("loop:{id}"));
                self.loop_problems.remove(&id);
                if self.drawer_loop.as_deref() == Some(id.as_str()) {
                    self.sync_drawer_buffers(&id);
                }
            }
            "project" => {
                self.access = LoopsAccess::of(Some(&entity));
                if let Some(lanes) = read_lanes(&entity.value) {
                    self.stored_lanes = lanes;
                }
                self.stored_project = Some(StoredEntity::from(entity));
                self.drafts.reload_lanes();
                self.save_errors.remove("lanes");
            }
            "label" => {
                let target_name = entity
                    .key
                    .identifier
                    .split_once('/')
                    .map(|(_, rest)| rest)
                    .unwrap_or(&entity.key.identifier);
                let matching_key = self
                    .drafts
                    .labels
                    .iter()
                    .find(|(_, d)| {
                        same_label(&d.name, target_name)
                            || d.original_name
                                .as_deref()
                                .is_some_and(|orig| same_label(orig, target_name))
                    })
                    .map(|(k, _)| k.clone());
                if let Some(key) = matching_key {
                    self.drafts.reload_label(&key);
                    self.save_errors.remove(&format!("label:{key}:create"));
                    self.save_errors.remove(&format!("label:{key}:remove"));
                }
                // Update `stored_labels` directly from the reloaded entity JSON so the latest
                // color/description is immediately visible without waiting for ConfigurationLoaded.
                if let Ok(reloaded) = serde_json::from_value::<LabelFields>(entity.value) {
                    if let Some(slot) = self
                        .stored_labels
                        .iter_mut()
                        .find(|l| same_label(&l.name, &reloaded.name))
                    {
                        *slot = reloaded;
                    } else {
                        self.stored_labels.push(reloaded);
                    }
                } else {
                    self.sync_from_configuration(config);
                }
            }
            _ => {}
        }
    }

    pub fn handle_check_loaded(
        &mut self,
        request_id: u64,
        name: String,
        problems: Vec<ConfigProblem>,
        error: Option<String>,
    ) {
        if self
            .active_check_id
            .is_some_and(|active| request_id < active)
        {
            return;
        }
        if self.checking_loop.as_deref() == Some(name.as_str()) {
            self.checking_loop = None;
        }
        if problems.is_empty() {
            self.loop_problems.remove(&name);
        } else {
            self.loop_problems.insert(name.clone(), problems);
        }
        match error {
            Some(msg) => {
                self.check_errors.insert(name, msg);
            }
            None => {
                self.check_errors.remove(&name);
            }
        }
    }

    pub fn handle_preview_loaded(
        &mut self,
        name: String,
        preview: Result<LoopPreviewResponse, String>,
    ) {
        let Some(modal) = self.preview.as_mut() else {
            return;
        };
        if modal.loop_name != name {
            return;
        }
        modal.loading = false;
        match preview {
            Ok(data) => {
                modal.selected_item_key = data.prompt.as_ref().map(|p| p.item_key.clone());
                modal.data = Some(data);
                modal.error = None;
            }
            Err(err) => {
                modal.error = Some(err);
            }
        }
    }

    /// Reconciles batch save results and returns `true` when any entity failed or conflicted.
    /// The reply to a save from an earlier visit to the project says nothing about the drafts of this
    /// one.
    pub fn handle_save_finished(
        &mut self,
        request_id: u64,
        project: &str,
        results: &[EntitySaveResult],
        summary: &str,
    ) -> bool {
        if self.project.as_deref() != Some(project) {
            return false;
        }
        if !self.end_save(request_id) {
            return results
                .iter()
                .any(|result| !matches!(result.status, EntitySaveStatus::Saved { .. }));
        }
        self.save_summary = Some(summary.to_owned());

        let mut read_already = Vec::new();
        for res in results {
            if let EntitySaveStatus::Saved { revision } = res.status {
                self.head_number = self.head_number.max(revision);
                if let Some(loop_id) = res.id.strip_prefix("loop:") {
                    if !self.store_saved_loop(loop_id, revision) {
                        read_already.push(loop_id);
                    }
                } else if res.id == "lanes"
                    && let Some(lanes_draft) = &self.drafts.lanes
                {
                    self.stored_lanes = lanes_draft.lanes.clone();
                    let mut proj_stored = lanes_draft.stored.clone();
                    proj_stored.value = lanes_json(&proj_stored.value, &lanes_draft.lanes);
                    proj_stored.number = revision;
                    self.stored_project = Some(proj_stored);
                }
            }
        }

        let effective_declared_before = self.drafts.declared_labels_after(&self.stored_labels);
        let save_summary = self.drafts.apply_save_results(results);
        // The form still holds the draft, and the read can be newer.
        if let Some(open_id) = self.drawer_loop.clone()
            && read_already.contains(&open_id.as_str())
        {
            self.sync_form_buffers(&open_id);
        }
        if save_summary.remaining.labels == 0 && save_summary.saved.labels > 0 {
            self.stored_labels = effective_declared_before;
        }

        self.save_errors.clear();
        let mut had_error = false;
        for res in results {
            match &res.status {
                EntitySaveStatus::Saved { .. } => {
                    if let Some(loop_id) = res.id.strip_prefix("loop:") {
                        self.loop_problems.remove(loop_id);
                    }
                }
                EntitySaveStatus::Skipped { .. } => {
                    had_error = true;
                }
                EntitySaveStatus::NotSaved(failure) => {
                    had_error = true;
                    self.note_save_failure(&res.id, failure.clone());
                }
            }
        }
        had_error
    }

    /// Keeps why the save step `id`, such as `loop:core/implement`, failed.
    fn note_save_failure(&mut self, id: &str, failure: EntitySaveFailure) {
        if let EntitySaveFailure::Invalid { problems, .. } = &failure
            && let Some(loop_id) = id.strip_prefix("loop:")
        {
            let mapped = problems.iter().map(|p| p.to_config_problem()).collect();
            self.loop_problems.insert(loop_id.to_owned(), mapped);
        }
        self.save_errors.insert(id.to_owned(), failure);
    }

    pub fn handle_loop_created(
        &mut self,
        project: &str,
        name: &str,
        entity: ConfigurationEntityView,
        config: Option<&ConfigurationView>,
    ) {
        if self.project.as_deref() != Some(project) {
            return;
        }
        self.new_loop = None;
        self.head_number = self.head_number.max(entity.number);
        if !self.store_read_loop(&entity) {
            return;
        }
        // The drawer keeps the loop whose YAML would be lost. The canvas and the list show this one.
        if !self.is_yaml_dirty()
            && let Some((_, created)) = self.stored_loops.get(name)
        {
            self.selected = is_on_canvas(created).then(|| Focus::Loop(name.to_owned()));
            self.drawer_loop = Some(name.to_owned());
            self.drawer_mode = DrawerEditorMode::Form;
            self.open_moment = None;
            self.open_label = None;
            self.sync_drawer_buffers(name);
        }
        self.sync_from_configuration(config);
    }

    pub fn handle_loop_create_failed(&mut self, project: &str, message: &str) {
        if self.project.as_deref() != Some(project) {
            return;
        }
        if let Some(modal) = self.new_loop.as_mut() {
            modal.submitting = false;
            modal.error = Some(message.to_owned());
        }
    }

    pub fn handle_loop_deleted(&mut self, project: &str, name: &str) {
        if self.project.as_deref() != Some(project) {
            return;
        }
        self.forget_loop(name);
        if matches!(&self.selected, Some(Focus::Loop(id)) if id == name) {
            self.selected = None;
        }
    }

    /// Fallback project entity for lane edits when `stored_project` has not arrived yet.
    pub fn fallback_project_entity(&self) -> StoredEntity {
        if let Some(proj) = &self.stored_project {
            return proj.clone();
        }
        let base = json!({
            "id": self.project.clone().unwrap_or_default(),
            "lanes": usine_rune_core::flow::lanes_array_json(&self.stored_lanes),
        });
        StoredEntity {
            can: None,
            value: base,
            text: String::new(),
            number: self.head_number,
        }
    }

    /// Computes effective labels, loops, and deterministic Flow layout for the active project.
    pub fn build_scene_data(
        &self,
        project_id: &str,
        config: Option<&ConfigurationView>,
    ) -> FlowSceneData {
        let fallback_labels: Vec<LabelFields> =
            if !self.entities_hydrated && self.stored_labels.is_empty() {
                config
                    .and_then(|cfg| cfg.projects.iter().find(|p| p.id == project_id))
                    .map(|p| p.labels.clone())
                    .unwrap_or_default()
            } else {
                self.stored_labels.clone()
            };
        let fallback_lanes: Vec<FlowLane> =
            if !self.entities_hydrated && self.stored_lanes.is_empty() {
                config
                    .and_then(|cfg| cfg.projects.iter().find(|p| p.id == project_id))
                    .map(|p| p.lanes.iter().map(FlowLane::from).collect())
                    .unwrap_or_default()
            } else {
                self.stored_lanes.clone()
            };

        let effective_lanes = self.drafts.effective_lanes(&fallback_lanes);
        let effective_declared = self.drafts.declared_labels_after(&fallback_labels);
        let effective_declared_names: Vec<String> =
            effective_declared.iter().map(|l| l.name.clone()).collect();
        let effective_loops: Vec<FlowLoop> = self
            .current_loops()
            .map(|(_, stored_lp)| self.drafts.effective_loop(&stored_lp.id, stored_lp).clone())
            .collect();
        // Every other loop shows below the canvas.
        let mut canvas_loops = effective_loops.clone();
        canvas_loops.retain(|flow| self.canvas_has(flow, config));

        let labels = label_row(&effective_lanes, &effective_declared, &canvas_loops);
        let open_row = self
            .open_moment
            .as_ref()
            .map(|(lp, moment)| (lp.as_str(), moment));
        let layout = layout_flow(&labels, &canvas_loops, open_row);
        let slot = label_slot(&layout);

        FlowSceneData {
            effective_lanes,
            effective_declared,
            effective_declared_names,
            effective_loops,
            canvas_loops,
            labels,
            layout,
            slot,
        }
    }

    /// Returns the effective `FlowLoop` and form JSON for `loop_id`, if loaded.
    pub fn effective_loop_pair(&self, loop_id: &str) -> Option<(FlowLoop, Value, StoredEntity)> {
        let (stored, stored_lp) = self.current_loop(loop_id)?;
        let flow = self.drafts.effective_loop(loop_id, stored_lp).clone();
        let val = self.drafts.effective_loop_value(loop_id, stored).clone();
        Some((flow, val, stored.clone()))
    }

    pub fn problems_for_loop(&self, loop_id: &str) -> Vec<ConfigProblem> {
        let mut out = Vec::new();
        if let Some(draft) = self.drafts.loops.get(loop_id)
            && let Some(EntitySaveFailure::Invalid { problems, .. }) = &draft.failure
        {
            for p in problems {
                out.push(p.to_config_problem());
            }
        }
        if let Some(live) = self.loop_problems.get(loop_id) {
            out.extend(live.iter().cloned());
        }
        out
    }
}
