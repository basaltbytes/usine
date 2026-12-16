//! Client state model, backend hydration, and scene computation for Loops Flow & Editor.
//! Camera methods, action dispatchers, and keyboard handling live in `actions.rs`.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::rc::Rc;

use rune::{Live, LiveRev, LiveText, TextEdit};
use rune_kit::{NumberFieldState, SelectState};
use serde_json::{Value, json};
use tracing::warn;
use usine_rune_core::api::types::{
    ConfigProblem, ConfigurationEntityView, ConfigurationView, LoopPreviewResponse,
};
use usine_rune_core::flow::{
    EntitySaveResult, EntitySaveStatus, FlowDrafts, FlowLabel, FlowLane, FlowLayout, FlowLoop,
    Focus, LabelFields, LayoutEdge, LinkedSet, MomentRef, StoredEntity, TriggerLabelKey,
    canonical_label_name, label_row, label_slot, lanes_json, layout_flow, linked, read_flow_loop,
    read_lanes, same_label,
};

use crate::state::Route;

pub use crate::ui::loops::actions::{
    close_loop_drawer, discard_flow_changes, edit_loop_field_and_check, edit_loop_full_and_check,
    edit_loop_labels_and_check, open_label_popover, open_loop_drawer, open_moment_popover,
    open_new_loop_modal, open_preview_modal, request_view_mode, save_flow_changes,
    trigger_loop_check,
};

pub const ZOOM_MIN: f32 = 0.4;
pub const ZOOM_MAX: f32 = 1.5;
pub const ZOOM_STEP: f32 = 1.2;
pub const REVEAL_MARGIN: f32 = 24.0;
pub const DRAWER_WIDTH: f32 = 448.0;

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

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ApprovalMode {
    #[default]
    None,
    Required,
    Condition,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PendingLeave {
    Route(Route),
    ViewMode(LoopsViewMode),
    ConnectionSwitch(crate::state::PendingConnectionSwitch),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PayloadPickerTarget {
    Condition,
    Prompt,
    Approval,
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
    pub effective_loops: Vec<FlowLoop>,
    pub labels: Vec<FlowLabel>,
    pub layout: FlowLayout,
    pub slot: [f32; 4],
}

#[derive(Clone, Debug, Default)]
struct LoopsHoverGraph {
    labels: Vec<FlowLabel>,
    loops: Vec<FlowLoop>,
    edges: Vec<LayoutEdge>,
    selected: Option<Focus>,
}

/// Zero-rebuild hover controller for the Loops Flow canvas.
///
/// Hover state lives behind `Rc<RefCell<...>>` and drives node `Live<f32>` opacities plus a
/// `LiveRev`-backed edge canvas so pointer hover triggers zero `view()` rebuilds.
#[derive(Clone, Debug)]
pub struct LoopsLiveHover {
    hovered: Rc<RefCell<Option<Focus>>>,
    pub edges_rev: LiveRev,
    graph: Rc<RefCell<LoopsHoverGraph>>,
    label_opacities: Rc<RefCell<HashMap<String, Live<f32>>>>,
    loop_opacities: Rc<RefCell<HashMap<String, Live<f32>>>>,
}

impl Default for LoopsLiveHover {
    fn default() -> Self {
        Self::new()
    }
}

impl LoopsLiveHover {
    const DIMMED_OPACITY: f32 = 0.15;

    pub fn new() -> Self {
        Self {
            hovered: Rc::new(RefCell::new(None)),
            edges_rev: LiveRev::new(),
            graph: Rc::new(RefCell::new(LoopsHoverGraph::default())),
            label_opacities: Rc::new(RefCell::new(HashMap::new())),
            loop_opacities: Rc::new(RefCell::new(HashMap::new())),
        }
    }

    pub fn hovered(&self) -> Option<Focus> {
        self.hovered.borrow().clone()
    }

    /// Refreshes the cached graph topology and `selected` focus during `view()`, pruning stale
    /// opacity handles and synchronizing every live opacity from `(selected, hovered)`.
    pub fn sync_scene(
        &self,
        labels: &[FlowLabel],
        loops: &[FlowLoop],
        edges: &[LayoutEdge],
        selected: Option<&Focus>,
    ) {
        {
            let mut g = self.graph.borrow_mut();
            g.labels.clear();
            g.labels.extend_from_slice(labels);
            g.loops.clear();
            g.loops.extend_from_slice(loops);
            g.edges.clear();
            g.edges.extend_from_slice(edges);
            g.selected = selected.cloned();
        }
        {
            let valid_labels: HashSet<String> = labels
                .iter()
                .map(|l| canonical_label_name(&l.name))
                .collect();
            let mut ops = self.label_opacities.borrow_mut();
            ops.retain(|k, _| valid_labels.contains(k));
            for key in valid_labels {
                ops.entry(key).or_insert_with(|| Live::new(1.0));
            }
        }
        {
            let valid_loops: HashSet<&str> = loops.iter().map(|lp| lp.id.as_str()).collect();
            let mut ops = self.loop_opacities.borrow_mut();
            ops.retain(|k, _| valid_loops.contains(k.as_str()));
            for lp in loops {
                ops.entry(lp.id.clone()).or_insert_with(|| Live::new(1.0));
            }
        }
        self.apply_opacities();
    }

    pub fn label_opacity(&self, label_name: &str) -> Live<f32> {
        let key = canonical_label_name(label_name);
        self.label_opacities
            .borrow_mut()
            .entry(key)
            .or_insert_with(|| Live::new(1.0))
            .clone()
    }

    pub fn loop_opacity(&self, loop_id: &str) -> Live<f32> {
        self.loop_opacities
            .borrow_mut()
            .entry(loop_id.to_owned())
            .or_insert_with(|| Live::new(1.0))
            .clone()
    }

    pub fn set_hover(&self, next: Option<Focus>) {
        if *self.hovered.borrow() == next {
            return;
        }
        *self.hovered.borrow_mut() = next;
        self.apply_opacities();
        self.edges_rev.bump();
    }

    pub fn set_hover_for(&self, target: Focus, inside: bool) {
        if inside {
            self.set_hover(Some(target));
        } else if self.hovered.borrow().as_ref() == Some(&target) {
            self.set_hover(None);
        }
    }

    /// Sets edge hover unless the pointer is currently hovering a node card layered above edges.
    pub fn set_line_hover(&self, edge_id: String) {
        if matches!(
            *self.hovered.borrow(),
            Some(Focus::Label(_) | Focus::Loop(_))
        ) {
            return;
        }
        self.set_hover(Some(Focus::Line(edge_id)));
    }

    pub fn clear_line_hover(&self) {
        if matches!(*self.hovered.borrow(), Some(Focus::Line(_))) {
            self.set_hover(None);
        }
    }

    pub fn clear(&self) {
        self.set_hover(None);
    }

    /// Computes the active linked neighborhood for `(hovered, selected)` against the current graph.
    pub fn active_linked(&self) -> Option<LinkedSet> {
        let graph = self.graph.borrow();
        let hovered = self.hovered.borrow();
        let active = resolve_active_focus(hovered.as_ref(), graph.selected.as_ref(), &graph)?;
        Some(linked(&active, &graph.loops, &graph.labels, &graph.edges))
    }

    /// Visits every edge belonging to `lit_layer` (`true` = lit, `false` = dimmed).
    pub fn for_each_edge(&self, lit_layer: bool, mut f: impl FnMut(&LayoutEdge)) {
        let graph = self.graph.borrow();
        let hovered = self.hovered.borrow();
        let lit = resolve_active_focus(hovered.as_ref(), graph.selected.as_ref(), &graph)
            .map(|focus| linked(&focus, &graph.loops, &graph.labels, &graph.edges));
        for edge in &graph.edges {
            let is_lit = lit.as_ref().is_none_or(|set| set.contains_edge(&edge.id));
            if is_lit == lit_layer {
                f(edge);
            }
        }
    }

    fn apply_opacities(&self) {
        let lit = self.active_linked();
        {
            let ops = self.label_opacities.borrow();
            for (canon_name, live_op) in ops.iter() {
                let is_lit = lit.as_ref().is_none_or(|set| set.contains_label(canon_name));
                live_op.set(if is_lit { 1.0 } else { Self::DIMMED_OPACITY });
            }
        }
        {
            let ops = self.loop_opacities.borrow();
            for (loop_id, live_op) in ops.iter() {
                let is_lit = lit.as_ref().is_none_or(|set| set.contains_loop(loop_id));
                live_op.set(if is_lit { 1.0 } else { Self::DIMMED_OPACITY });
            }
        }
    }
}

fn resolve_active_focus(
    hovered: Option<&Focus>,
    selected: Option<&Focus>,
    graph: &LoopsHoverGraph,
) -> Option<Focus> {
    let is_present = |focus: &Focus| -> bool {
        match focus {
            Focus::Label(name) => graph.labels.iter().any(|l| same_label(&l.name, name)),
            Focus::Loop(id) => graph.loops.iter().any(|lp| lp.id == *id),
            Focus::Line(id) => graph.edges.iter().any(|e| e.id == *id),
        }
    };
    hovered
        .filter(|f| is_present(f))
        .or_else(|| selected.filter(|f| is_present(f)))
        .cloned()
}

/// Complete client state for the Loops Flow canvas, popovers, drawer, and modals.
pub struct LoopsUiState {
    pub project: Option<String>,
    pub view_mode: LoopsViewMode,
    pub drafts: FlowDrafts,
    pub head_number: u64,
    pub stored_project: Option<StoredEntity>,
    pub stored_lanes: Vec<FlowLane>,
    pub stored_labels: Vec<LabelFields>,
    pub stored_loops: BTreeMap<String, (StoredEntity, FlowLoop)>,
    pub entities_hydrated: bool,
    pub loading_entities: bool,
    pub saving: bool,
    pub save_summary: Option<String>,
    pub save_errors: HashMap<String, EntitySaveStatus>,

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
    pub drawer_sections_open: [bool; 4],
    pub approval_mode: ApprovalMode,
    pub labels_section_expanded: HashSet<String>,
    pub condition_edit: TextEdit,
    pub prompt_edit: TextEdit,
    pub yaml_edit: TextEdit,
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
    pub confirm_delete_loop: bool,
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
    pub leave_guard: Option<PendingLeave>,
}

impl Default for LoopsUiState {
    fn default() -> Self {
        Self {
            project: None,
            view_mode: LoopsViewMode::Flow,
            drafts: FlowDrafts::default(),
            head_number: 0,
            stored_project: None,
            stored_lanes: Vec::new(),
            stored_labels: Vec::new(),
            stored_loops: BTreeMap::new(),
            entities_hydrated: false,
            loading_entities: false,
            saving: false,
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
            drawer_sections_open: [true, true, true, true],
            approval_mode: ApprovalMode::None,
            labels_section_expanded: HashSet::new(),
            condition_edit: TextEdit::default(),
            prompt_edit: TextEdit::default(),
            yaml_edit: TextEdit::default(),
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
            confirm_delete_loop: false,
            trigger_add_picker: None,
            next_check_id: 1,
            active_check_id: None,
            checking_loop: None,
            loop_problems: HashMap::new(),
            check_errors: HashMap::new(),
            new_loop: None,
            preview: None,
            leave_guard: None,
        }
    }
}

impl LoopsUiState {
    pub fn is_yaml_dirty(&self) -> bool {
        if self.drawer_mode != DrawerEditorMode::Yaml {
            return false;
        }
        let Some(loop_id) = self.drawer_loop.as_deref() else {
            return false;
        };
        self.stored_loops
            .get(loop_id)
            .is_some_and(|(stored, _)| self.yaml_edit.text != stored.text)
    }

    pub fn has_unsaved_changes(&self) -> bool {
        self.drafts.is_dirty() || self.is_yaml_dirty()
    }

    /// Clears transient overlays and modals that should not persist across route round-trips.
    pub fn clear_transient_overlays(&mut self) {
        self.open_moment = None;
        self.open_moment_anchor = None;
        self.open_label = None;
        self.outcome_form = None;
        self.payload_picker_open = None;
        self.confirm_delete_loop = false;
        self.trigger_add_picker = None;
        self.new_loop = None;
        self.preview = None;
        self.leave_guard = None;
        self.space_held = false;
        self.live_hover.clear();
    }

    pub fn set_active_project(&mut self, project: &str) {
        if self.project.as_deref() == Some(project) {
            return;
        }
        self.project = Some(project.to_owned());
        self.drafts = FlowDrafts::new(project);
        self.stored_project = None;
        self.stored_lanes.clear();
        self.stored_labels.clear();
        self.stored_loops.clear();
        self.entities_hydrated = false;
        self.loading_entities = true;
        self.saving = false;
        self.save_summary = None;
        self.save_errors.clear();
        self.selected = None;
        self.live_hover.clear();
        self.drawer_loop = None;
        self.writing_sheet_open = false;
        self.labels_section_expanded.clear();
        self.clear_transient_overlays();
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
            self.stored_labels = proj.labels.iter().map(LabelFields::from).collect();
            if self.stored_project.is_none() {
                self.stored_lanes = proj.lanes.iter().map(FlowLane::from).collect();
            }
        }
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

        if let Some(proj_ent) = project_entity {
            if let Some(lanes) = read_lanes(&proj_ent.value) {
                self.stored_lanes = lanes;
            }
            self.stored_project = Some(StoredEntity::from(proj_ent));
        }

        let mut next_loops = BTreeMap::new();
        for ent in loop_entities {
            let id = ent.key.identifier.clone();
            match read_flow_loop(&id, &ent.value) {
                Ok(parsed) => {
                    next_loops.insert(id, (StoredEntity::from(ent), parsed));
                }
                Err(err) => {
                    warn!(loop_id = %id, error = %err, "Failed to parse loop entity for flow view");
                }
            }
        }
        // Keep any loop that currently has unsaved user drafts if a transient GET failed.
        for dirty_id in self.drafts.loops.keys() {
            if !next_loops.contains_key(dirty_id)
                && let Some(prev) = self.stored_loops.get(dirty_id)
            {
                next_loops.insert(dirty_id.clone(), prev.clone());
            }
        }
        self.stored_loops = next_loops;

        if let Some(open_id) = self.drawer_loop.clone() {
            if !self.stored_loops.contains_key(&open_id) {
                self.drawer_loop = None;
                self.writing_sheet_open = false;
                self.open_moment = None;
                self.open_moment_anchor = None;
                self.confirm_delete_loop = false;
                if matches!(&self.selected, Some(Focus::Loop(sel)) if sel == &open_id) {
                    self.selected = None;
                }
            } else if !self.drafts.loops.contains_key(&open_id) && !self.is_yaml_dirty() {
                self.sync_drawer_buffers(&open_id);
            }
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
                match read_flow_loop(&id, &entity.value) {
                    Ok(parsed) => {
                        self.stored_loops
                            .insert(id.clone(), (StoredEntity::from(&entity), parsed));
                    }
                    Err(err) => {
                        warn!(loop_id = %id, error = %err, "Failed to parse reloaded loop entity for flow view");
                    }
                }
                self.drafts.reload_loop(&entity);
                self.save_errors.remove(&format!("loop:{id}"));
                self.loop_problems.remove(&id);
                if self.drawer_loop.as_deref() == Some(id.as_str()) {
                    self.sync_drawer_buffers(&id);
                }
            }
            "project" => {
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
                if let Some(obj) = entity.value.as_object() {
                    let reloaded = LabelFields {
                        name: obj
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or(target_name)
                            .to_owned(),
                        color: obj
                            .get("color")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned),
                        description: obj
                            .get("description")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned),
                    };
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
        if self.active_check_id.is_some_and(|active| request_id < active) {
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
    pub fn handle_save_finished(
        &mut self,
        project: &str,
        results: &[EntitySaveResult],
        summary: &str,
    ) -> bool {
        if self.project.as_deref() != Some(project) {
            return false;
        }
        self.saving = false;
        self.save_summary = Some(summary.to_owned());

        for res in results {
            if let EntitySaveStatus::Saved { revision } = res.status {
                self.head_number = self.head_number.max(revision);
                if let Some(loop_id) = res.id.strip_prefix("loop:")
                    && let Some(draft) = self.drafts.loops.get(loop_id)
                {
                    let mut updated_stored = draft.stored.clone();
                    updated_stored.value = draft.value.clone();
                    updated_stored.number = revision;
                    self.stored_loops
                        .insert(loop_id.to_owned(), (updated_stored, draft.flow.clone()));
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
                other => {
                    had_error = true;
                    self.save_errors.insert(res.id.clone(), other.clone());
                    if let EntitySaveStatus::Invalid { problems, .. } = other
                        && let Some(loop_id) = res.id.strip_prefix("loop:")
                    {
                        let mapped: Vec<ConfigProblem> =
                            problems.iter().map(|p| p.to_config_problem()).collect();
                        self.loop_problems.insert(loop_id.to_owned(), mapped);
                    }
                }
            }
        }
        had_error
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
        match read_flow_loop(name, &entity.value) {
            Ok(parsed) => {
                let is_item = parsed.stream.is_item_stream();
                self.stored_loops
                    .insert(name.to_owned(), (StoredEntity::from(&entity), parsed));
                if is_item {
                    self.selected = Some(Focus::Loop(name.to_owned()));
                }
                self.drawer_loop = Some(name.to_owned());
                self.drawer_mode = if is_item {
                    DrawerEditorMode::Form
                } else {
                    DrawerEditorMode::Yaml
                };
                self.open_moment = None;
                self.open_label = None;
                self.sync_drawer_buffers(name);
            }
            Err(err) => {
                warn!(loop_id = %name, error = %err, "Failed to parse newly created loop entity for flow view");
            }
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
        self.stored_loops.remove(name);
        self.drafts.loops.remove(name);
        self.loop_problems.remove(name);
        self.save_errors.remove(&format!("loop:{name}"));
        if self.drawer_loop.as_deref() == Some(name) {
            self.drawer_loop = None;
            self.writing_sheet_open = false;
            self.confirm_delete_loop = false;
        }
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
                    .map(|p| p.labels.iter().map(LabelFields::from).collect())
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
        // Flow canvas only places issue/PR loops; schedule loops stay in `stored_loops` for
        // preview, resume, and YAML editing without appearing as canvas nodes.
        let effective_loops: Vec<FlowLoop> = self
            .stored_loops
            .values()
            .map(|(_, stored_lp)| self.drafts.effective_loop(&stored_lp.id, stored_lp).clone())
            .filter(|lp| lp.stream.is_item_stream())
            .collect();

        let labels = label_row(&effective_lanes, &effective_declared, &effective_loops);
        let open_row = self
            .open_moment
            .as_ref()
            .map(|(lp, moment)| (lp.as_str(), moment));
        let layout = layout_flow(&labels, &effective_loops, open_row);
        let slot = label_slot(&layout);

        FlowSceneData {
            effective_lanes,
            effective_declared,
            effective_declared_names,
            effective_loops,
            labels,
            layout,
            slot,
        }
    }

    /// Returns the effective `FlowLoop` and form JSON for `loop_id`, if loaded.
    pub fn effective_loop_pair(&self, loop_id: &str) -> Option<(FlowLoop, Value, StoredEntity)> {
        let (stored, stored_lp) = self.stored_loops.get(loop_id)?;
        let flow = self.drafts.effective_loop(loop_id, stored_lp).clone();
        let val = self.drafts.effective_loop_value(loop_id, stored).clone();
        Some((flow, val, stored.clone()))
    }

    pub fn problems_for_loop(&self, loop_id: &str) -> Vec<ConfigProblem> {
        let mut out = Vec::new();
        if let Some(draft) = self.drafts.loops.get(loop_id)
            && let Some(EntitySaveStatus::Invalid { problems, .. }) = &draft.failure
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
