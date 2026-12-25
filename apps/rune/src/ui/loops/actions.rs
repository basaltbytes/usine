//! Camera operations, drawer buffer sync, draft mutation dispatchers, and Loops keyboard handling.

use rune::{Key, KeyEvent, TextEdit, Tx};
use rune_kit::{NumberFieldState, SelectState};
use serde_json::Value;
use usine_rune_core::api::types::ConfigurationEntityView;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::{
    FLOW_SIZES, FlowLabel, FlowLayout, FlowLoop, Focus, LayoutNode, LoopEdit, MomentRef,
    label_slot, plan_flow_saves,
};

use crate::state::{AppState, Route};
use crate::ui::loops::fields::priority_text;
use crate::ui::loops::state::{
    ApprovalMode, DRAWER_WIDTH, DrawerEditorMode, LabelFormState, LoopsUiState, LoopsViewMode,
    NewLoopModalState, PendingLeave, PreviewModalState, REVEAL_MARGIN, ZOOM_MAX, ZOOM_MIN,
    ZOOM_STEP,
};

impl LoopsUiState {
    fn yaml_base(&self, id: &str) -> Option<(u64, &str)> {
        if let Some((revision, text)) = self.saved_yaml.get(id) {
            return Some((*revision, text));
        }
        let (stored, _) = self.stored_loops.get(id)?;
        Some((stored.number, &stored.text))
    }

    pub fn is_yaml_dirty(&self) -> bool {
        self.drawer_mode == DrawerEditorMode::Yaml && self.yaml_edited()
    }

    /// Returns whether the drawer's YAML differs from the stored source, also while the form shows.
    pub(super) fn yaml_edited(&self) -> bool {
        self.drawer_loop
            .as_deref()
            .and_then(|id| self.yaml_base(id))
            .is_some_and(|(_, text)| self.yaml_edit.text != text)
    }

    /// Shows the loops of a new read in the open drawer, except where the member has edits.
    /// `yaml_edited` is [`Self::yaml_edited`] from before the read replaced the stored source.
    pub(super) fn refresh_drawer(&mut self, yaml_edited: bool) {
        let Some(open_id) = self.drawer_loop.clone() else {
            return;
        };
        if !self.stored_loops.contains_key(&open_id) {
            self.drawer_loop = None;
            self.writing_sheet_open = false;
            self.open_moment = None;
            self.open_moment_anchor = None;
            self.drawer_overlay = None;
            if matches!(&self.selected, Some(Focus::Loop(selected)) if *selected == open_id) {
                self.selected = None;
            }
            return;
        }
        let keeps_yaml = yaml_edited && self.yaml_edited();
        if self.drafts.loops.contains_key(&open_id) {
            if !keeps_yaml && let Some((_, source)) = self.yaml_base(&open_id) {
                self.yaml_edit = TextEdit::new(source.to_owned());
            }
        } else if !keeps_yaml || self.drawer_mode == DrawerEditorMode::Form {
            self.sync_drawer_buffers(&open_id);
        }
    }

    pub fn handle_loop_text_saved(
        &mut self,
        project: &str,
        name: String,
        revision: u64,
        text: String,
    ) {
        if self.project.as_deref() != Some(project)
            || self
                .saved_yaml
                .get(&name)
                .is_some_and(|(saved, _)| *saved > revision)
        {
            return;
        }
        self.head_number = self.head_number.max(revision);
        self.save_errors.remove(&format!("loop:{name}"));
        self.loop_problems.remove(&name);
        self.check_errors.remove(&name);
        self.drafts.loops.remove(&name);
        if self
            .stored_loops
            .get(&name)
            .is_some_and(|(stored, _)| stored.number >= revision)
        {
            if self.drawer_loop.as_ref() == Some(&name) && self.yaml_edit.text == text {
                self.sync_drawer_buffers(&name);
            }
        } else {
            self.saved_yaml.insert(name, (revision, text));
        }
    }

    pub(super) fn reconcile_saved_yaml(&mut self, entity: &ConfigurationEntityView) {
        let id = &entity.key.identifier;
        if let Some((revision, text)) = self.saved_yaml.get(id)
            && entity.number >= *revision
        {
            if self.drawer_loop.as_ref() == Some(id) && self.yaml_edit.text == *text {
                self.yaml_edit = TextEdit::new(entity.text.clone());
            }
            self.saved_yaml.remove(id);
            if !self.drafts.loops.contains_key(id) {
                self.drafts.reload_loop(entity);
            }
        }
    }

    pub fn sync_drawer_buffers(&mut self, loop_id: &str) {
        let Some((_, stored_loop)) = self.stored_loops.get(loop_id) else {
            return;
        };
        let Some((_, text)) = self.yaml_base(loop_id) else {
            return;
        };
        let flow = self.drafts.effective_loop(loop_id, stored_loop);
        self.yaml_edit = TextEdit::new(text.to_owned());
        self.trigger_inputs.clear();
        self.condition_edit = TextEdit::new(flow.condition.clone().unwrap_or_default());
        self.prompt_edit = TextEdit::new(flow.body.clone());
        self.approval_mode = ApprovalMode::of(&flow.approval);
        let approval_cel = if self.approval_mode == ApprovalMode::Condition {
            flow.approval.clone()
        } else {
            String::new()
        };
        self.approval_cel_edit = TextEdit::new(approval_cel);
        self.check_edit = TextEdit::new(flow.check.clone().unwrap_or_default());
        self.priority_edit = TextEdit::new(priority_text(flow.priority.as_ref()));
        self.step_edit = TextEdit::new(flow.step.clone());
        self.max_cycles_num = NumberFieldState::new(Some(flow.max_cycles as f64));
        let ci_mins = flow
            .ci
            .as_ref()
            .map(|c| ((c.timeout_seconds as f64) / 60.0).round().max(1.0))
            .unwrap_or(30.0);
        self.ci_timeout_num = NumberFieldState::new(Some(ci_mins));
        self.outcome_form = None;
        self.payload_picker_open = None;
        self.payload_filter_edit = TextEdit::default();
        self.prompt_editing = false;
        self.drawer_overlay = None;
        self.trigger_add_picker = None;
    }

    // -----------------------------------------------------------------------
    // Camera operations (always sync Live handles so gestures stay live-only)
    // -----------------------------------------------------------------------

    pub fn set_camera(&mut self, pan: [f32; 2], zoom: f32) {
        let clamped_zoom = if zoom.is_finite() {
            zoom.clamp(ZOOM_MIN, ZOOM_MAX)
        } else {
            1.0
        };
        let safe_pan = [
            if pan[0].is_finite() {
                pan[0].round()
            } else {
                0.0
            },
            if pan[1].is_finite() {
                pan[1].round()
            } else {
                0.0
            },
        ];
        self.pan = safe_pan;
        self.zoom = clamped_zoom;
        self.live_pan.set(safe_pan);
        self.live_zoom.set(clamped_zoom);
        let pct = (clamped_zoom * 100.0).round() as i32;
        self.live_zoom_label.set(format!("{pct}%"));
    }

    pub fn zoom_at(&mut self, new_zoom: f32, anchor_local: [f32; 2]) {
        let old_zoom = self.zoom.max(ZOOM_MIN);
        let target_zoom = new_zoom.clamp(ZOOM_MIN, ZOOM_MAX);
        if (target_zoom - old_zoom).abs() < 1e-4 {
            return;
        }
        let world_x = (anchor_local[0] - self.pan[0]) / old_zoom;
        let world_y = (anchor_local[1] - self.pan[1]) / old_zoom;
        let next_pan = [
            anchor_local[0] - world_x * target_zoom,
            anchor_local[1] - world_y * target_zoom,
        ];
        self.set_camera(next_pan, target_zoom);
    }

    pub fn zoom_in(&mut self) {
        self.zoom_center(ZOOM_STEP);
    }

    pub fn zoom_out(&mut self) {
        self.zoom_center(1.0 / ZOOM_STEP);
    }

    fn zoom_center(&mut self, factor: f32) {
        let avail_w = self.available_width(self.drawer_loop.is_some());
        let anchor = [avail_w * 0.5, (self.viewport_size[1] * 0.5).max(80.0)];
        self.zoom_at(self.zoom * factor, anchor);
    }

    pub fn opening_viewport(&mut self, layout: &FlowLayout, drawer_open: bool) {
        let avail_w = self.available_width(drawer_open);
        let content_w = layout.width.max(FLOW_SIZES.column);
        let zoom = ((avail_w - 2.0 * REVEAL_MARGIN) / content_w).clamp(ZOOM_MIN, 1.0);
        let x = REVEAL_MARGIN.max(((avail_w - content_w * zoom) * 0.5).round());
        let y = REVEAL_MARGIN;
        self.set_camera([x, y], zoom);
    }

    pub fn fit_to_layout(&mut self, layout: &FlowLayout, drawer_open: bool) {
        let avail_w = self.available_width(drawer_open);
        let avail_h = self.viewport_size[1].max(160.0);
        let slot = label_slot(layout);
        let content_w = layout.width.max(slot[0] + slot[2]).max(FLOW_SIZES.column);
        let content_h = (slot[1] + slot[3]).max(layout.height).max(160.0);
        let zx = (avail_w - 2.0 * REVEAL_MARGIN) / content_w;
        let zy = (avail_h - 2.0 * REVEAL_MARGIN) / content_h;
        let zoom = zx.min(zy).clamp(ZOOM_MIN, ZOOM_MAX);
        let x = ((avail_w - content_w * zoom) * 0.5)
            .round()
            .max(REVEAL_MARGIN);
        let y = ((avail_h - content_h * zoom) * 0.5)
            .round()
            .max(REVEAL_MARGIN);
        self.set_camera([x, y], zoom);
    }

    /// Pans the camera minimally so `(x, y, w, h)` sits clear of viewport margins and the
    /// floating right-side `LoopDrawer` when `drawer_open` is true.
    pub fn reveal_node(&mut self, x: f32, y: f32, w: f32, h: f32, drawer_open: bool) {
        let avail_w = self.available_width(drawer_open);
        let avail_h = self.viewport_size[1].max(160.0);
        let left = x * self.zoom + self.pan[0];
        let top = y * self.zoom + self.pan[1];
        let dx = shift_span(left, left + w * self.zoom, avail_w);
        let dy = shift_span(top, top + h * self.zoom, avail_h);
        if dx != 0.0 || dy != 0.0 {
            self.set_camera([self.pan[0] + dx, self.pan[1] + dy], self.zoom);
        }
    }

    fn available_width(&self, drawer_open: bool) -> f32 {
        let right_inset = if drawer_open {
            DRAWER_WIDTH + 24.0
        } else {
            0.0
        };
        (self.viewport_size[0] - right_inset).max(200.0)
    }
}

fn shift_span(start: f32, end: f32, size: f32) -> f32 {
    if start < REVEAL_MARGIN || (end - start) > size - 2.0 * REVEAL_MARGIN {
        REVEAL_MARGIN - start
    } else if end > size - REVEAL_MARGIN {
        size - REVEAL_MARGIN - end
    } else {
        0.0
    }
}

// ---------------------------------------------------------------------------
// AppState-level Loops mutation & navigation helpers
// ---------------------------------------------------------------------------

pub fn open_loop_drawer(state: &mut AppState, loop_id: &str) {
    let was_same = state.loops_ui.drawer_loop.as_deref() == Some(loop_id);
    if was_same {
        close_loop_drawer(state);
        return;
    }
    let outside_canvas = state
        .loops_ui
        .effective_loop_pair(loop_id)
        .is_some_and(|(lp, _, _)| !lp.stream.is_item_stream());
    state.loops_ui.open_moment = None;
    state.loops_ui.open_moment_anchor = None;
    state.loops_ui.open_label = None;
    state.loops_ui.selected = (!outside_canvas).then(|| Focus::Loop(loop_id.to_owned()));
    state.loops_ui.drawer_loop = Some(loop_id.to_owned());
    state.loops_ui.drawer_mode = DrawerEditorMode::Form;
    state.loops_ui.writing_sheet_open = false;
    state.loops_ui.sync_drawer_buffers(loop_id);

    if !outside_canvas && let Some(project) = state.loops_ui.project.clone() {
        let scene = state
            .loops_ui
            .build_scene_data(&project, state.configuration.as_ref());
        if let Some(node) = scene.layout.nodes.iter().find(|n| match n {
            LayoutNode::Loop { loop_id: id, .. } => id == loop_id,
            _ => false,
        }) {
            let [x, y, w, h] = node.rect();
            state.loops_ui.reveal_node(x, y, w, h, true);
        }
    }
    // The server checks a loop only for members who can edit it.
    if state.loops_ui.can_edit() {
        trigger_loop_check(state, loop_id, None);
    }
}

/// Shows the drawer of a loop on the Flow canvas, the only view that has it. Unlike
/// [`open_loop_drawer`], leaves a drawer that is open already as it is.
pub(crate) fn show_loop_drawer(state: &mut AppState, loop_id: &str) {
    if state.loops_ui.view_mode != LoopsViewMode::Flow {
        set_view_mode(state, LoopsViewMode::Flow);
    }
    if state.loops_ui.drawer_loop.as_deref() != Some(loop_id) {
        open_loop_drawer(state, loop_id);
    }
}

pub fn close_loop_drawer(state: &mut AppState) {
    if let Some(id) = state.loops_ui.drawer_loop.take()
        && matches!(&state.loops_ui.selected, Some(Focus::Loop(sel)) if sel == &id)
    {
        state.loops_ui.selected = None;
    }
    state.loops_ui.writing_sheet_open = false;
    state.loops_ui.outcome_form = None;
    state.loops_ui.payload_picker_open = None;
    state.loops_ui.drawer_overlay = None;
    state.loops_ui.trigger_add_picker = None;
}

/// Highlights the lines of the label `name` on the canvas, or stops highlighting them.
pub fn toggle_label_selection(state: &mut AppState, name: &str) {
    let label = Focus::Label(name.to_owned());
    let selected = &mut state.loops_ui.selected;
    *selected = (selected.as_ref() != Some(&label)).then_some(label);
}

pub fn open_label_popover(state: &mut AppState, label: Option<&FlowLabel>, anchor_key: String) {
    state.loops_ui.open_moment = None;
    state.loops_ui.open_moment_anchor = None;
    let form = match label {
        Some(lbl) => {
            state.loops_ui.selected = Some(Focus::Label(lbl.name.clone()));
            let color_hex = lbl.color.clone();
            LabelFormState {
                original_name: Some(lbl.name.clone()),
                is_new: false,
                anchor_key,
                name_edit: TextEdit::new(lbl.name.clone()),
                color_edit: TextEdit::new(color_hex.clone().unwrap_or_default()),
                color_hex,
                desc_edit: TextEdit::new(lbl.description.clone().unwrap_or_default()),
                lane: lbl.lane.clone(),
                new_lane_edit: TextEdit::default(),
                field_stream: None,
                confirm_delete: false,
                tried_submit: false,
            }
        }
        None => {
            let default_hex = usine_rune_core::flow::DEFAULT_LABEL_COLOR.to_owned();
            LabelFormState {
                original_name: None,
                is_new: true,
                anchor_key,
                name_edit: TextEdit::default(),
                color_edit: TextEdit::new(default_hex.clone()),
                color_hex: Some(default_hex),
                desc_edit: TextEdit::default(),
                lane: None,
                new_lane_edit: TextEdit::default(),
                field_stream: None,
                confirm_delete: false,
                tried_submit: false,
            }
        }
    };
    state.loops_ui.payload_picker_open = None;
    state.loops_ui.open_label = Some(form);
}

pub fn open_moment_popover(
    state: &mut AppState,
    loop_id: String,
    moment: MomentRef,
    anchor_key: String,
    from_drawer: bool,
) {
    let same = state
        .loops_ui
        .open_moment
        .as_ref()
        .is_some_and(|(lp, m)| *lp == loop_id && *m == moment);
    if same {
        state.loops_ui.open_moment = None;
        state.loops_ui.open_moment_anchor = None;
        return;
    }
    state.loops_ui.open_label = None;
    state.loops_ui.outcome_form = None;
    state.loops_ui.open_moment = Some((loop_id, moment));
    state.loops_ui.open_moment_anchor = Some(anchor_key);
    state.loops_ui.open_moment_from_drawer = from_drawer;
}

pub fn edit_loop_labels_and_check(state: &mut AppState, loop_id: &str, edit: LoopEdit) {
    let Some((stored, stored_lp)) = state.loops_ui.stored_loops.get(loop_id).cloned() else {
        return;
    };
    state
        .loops_ui
        .drafts
        .edit_loop_labels(&stored, &stored_lp, &edit);
    state.loops_ui.save_summary = None;
    trigger_loop_check(state, loop_id, None);
}

pub fn edit_loop_field_and_check(
    state: &mut AppState,
    loop_id: &str,
    path: &str,
    value: Option<Value>,
) {
    let Some((stored, stored_lp)) = state.loops_ui.stored_loops.get(loop_id).cloned() else {
        return;
    };
    state
        .loops_ui
        .drafts
        .edit_loop_field(&stored, &stored_lp, path, value);
    state.loops_ui.save_summary = None;
    trigger_loop_check(state, loop_id, None);
}

pub fn edit_loop_full_and_check(state: &mut AppState, loop_id: &str, next_flow: FlowLoop) {
    let Some((stored, stored_lp)) = state.loops_ui.stored_loops.get(loop_id).cloned() else {
        return;
    };
    state
        .loops_ui
        .drafts
        .edit_loop_full(&stored, &stored_lp, next_flow);
    state.loops_ui.save_summary = None;
    trigger_loop_check(state, loop_id, None);
}

pub fn trigger_loop_check(state: &mut AppState, loop_id: &str, text_override: Option<String>) {
    if state.cmd_tx.is_none() {
        state.loops_ui.checking_loop = None;
        return;
    }
    let request_id = state.loops_ui.next_check_id;
    state.loops_ui.next_check_id = state.loops_ui.next_check_id.saturating_add(1);
    state.loops_ui.active_check_id = Some(request_id);
    state.loops_ui.checking_loop = Some(loop_id.to_owned());

    let (value, text) = if let Some(raw_text) = text_override {
        (None, Some(raw_text))
    } else {
        let val = state
            .loops_ui
            .effective_loop_pair(loop_id)
            .map(|(_, v, _)| v);
        (val, None)
    };
    if value.is_none() && text.is_none() {
        state.loops_ui.checking_loop = None;
        return;
    }
    state.send(AppCommand::CheckLoopDraft {
        request_id,
        name: loop_id.to_owned(),
        value,
        text,
    });
}

pub fn save_flow_changes(state: &mut AppState) {
    let ui = &state.loops_ui;
    if ui.saving || !ui.can_edit() || !ui.has_unsaved_changes() {
        return;
    }
    let Some(project) = state.loops_ui.project.clone() else {
        return;
    };
    if state.loops_ui.is_yaml_dirty()
        && let Some(loop_id) = state.loops_ui.drawer_loop.clone()
        && let Some((expected, original_text)) = state.loops_ui.yaml_base(&loop_id)
    {
        let raw = state.loops_ui.yaml_edit.text.clone();
        state.send(AppCommand::SaveLoopText {
            project,
            name: loop_id,
            expected,
            original_text: original_text.to_owned(),
            text: raw,
            message: None,
        });
        return;
    }
    let saves = plan_flow_saves(&state.loops_ui.drafts);
    if saves.is_empty() {
        return;
    }
    state.loops_ui.saving = true;
    state.loops_ui.save_summary = None;
    state.send(AppCommand::SaveFlowBatch { project, saves });
}

pub fn discard_flow_changes(state: &mut AppState) {
    state.loops_ui.drafts.discard_all();
    state.loops_ui.labels_section_expanded.clear();
    state.loops_ui.save_errors.clear();
    state.loops_ui.save_summary = None;
    state.loops_ui.loop_problems.clear();
    state.loops_ui.check_errors.clear();
    state.loops_ui.open_moment = None;
    state.loops_ui.open_label = None;
    if let Some(open_id) = state.loops_ui.drawer_loop.clone() {
        state.loops_ui.sync_drawer_buffers(&open_id);
    }
}

pub fn open_preview_modal(state: &mut AppState, loop_id: &str, for_resume: bool) {
    let val = state
        .loops_ui
        .effective_loop_pair(loop_id)
        .map(|(_, val, _)| val);

    state.loops_ui.preview = Some(PreviewModalState {
        loop_name: loop_id.to_owned(),
        for_resume,
        loading: true,
        data: None,
        error: None,
        selected_item_key: None,
    });
    state.send(AppCommand::PreviewLoop {
        name: loop_id.to_owned(),
        value: val,
        item_key: None,
    });
}

pub fn open_new_loop_modal(state: &mut AppState) {
    let default_agent = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.agents.first())
        .map(|a| a.name.clone())
        .unwrap_or_default();
    let mut name_edit = TextEdit::default();
    name_edit.focused = true;
    state.loops_ui.new_loop = Some(NewLoopModalState {
        name_edit,
        agent: default_agent,
        item: "exclusive".to_owned(),
        agent_select: SelectState::default(),
        error: None,
        submitting: false,
    });
}

pub fn request_view_mode(state: &mut AppState, mode: LoopsViewMode) {
    if state.loops_ui.view_mode == mode {
        return;
    }
    if state.loops_ui.has_unsaved_changes() {
        state.loops_ui.leave_guard = Some(PendingLeave::ViewMode(mode));
    } else {
        set_view_mode(state, mode);
    }
}

/// Switches the view without checking for unsaved edits.
pub(super) fn set_view_mode(state: &mut AppState, mode: LoopsViewMode) {
    state.loops_ui.view_mode = mode;
    state.loops_ui.open_moment = None;
    state.loops_ui.open_label = None;
    state.loops_ui.live_hover.clear();
}

// ---------------------------------------------------------------------------
// Loops-scoped keys (Escape cascade, Space) and when the Loops commands can run
// ---------------------------------------------------------------------------

/// Loops-scoped keyboard handler called from `shell::on_key` while on `Route::Loops`.
pub fn handle_key(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if super::shows_source(state) {
        return false;
    }
    if ev.key == Key::Escape {
        return handle_escape_cascade(state);
    }

    let pans = matches!(&ev.key, Key::Text(s) if s == " ")
        && !ev.mods.alt
        && !ev.mods.cmd
        && !ev.mods.ctrl
        && !tx.text_focused()
        && shows_flow(state)
        && !covers_flow(state);
    if pans {
        state.loops_ui.space_held = true;
    }
    pans
}

/// Whether the page shows the Flow canvas.
pub(crate) fn shows_flow(state: &AppState) -> bool {
    matches!(state.route, Route::Loops { .. })
        && state.can_read_overview()
        && !super::shows_source(state)
        && state.loops_ui.view_mode == LoopsViewMode::Flow
}

/// Whether a dialog, a popover, or the writing sheet is open over the canvas.
pub(crate) fn covers_flow(state: &AppState) -> bool {
    let ui = &state.loops_ui;
    ui.leave_guard.is_some()
        || ui.preview.is_some()
        || ui.new_loop.is_some()
        || ui.open_label.is_some()
        || ui.open_moment.is_some()
        || ui.writing_sheet_open
}

pub(crate) fn can_save(state: &AppState) -> bool {
    matches!(state.route, Route::Loops { .. })
        && state.can_read_overview()
        && state.loops_ui.can_edit()
        && state.loops_ui.has_unsaved_changes()
        && !state.loops_ui.saving
}

/// Releases the Space-pan shield when the Space key comes up.
pub fn handle_key_up(state: &mut AppState, ev: &KeyEvent) -> bool {
    let is_space =
        matches!(&ev.key, Key::Text(s) if s == " ") || matches!(ev.key, Key::Command(' '));
    if is_space && state.loops_ui.space_held {
        state.loops_ui.space_held = false;
        return true;
    }
    false
}

fn handle_escape_cascade(state: &mut AppState) -> bool {
    if state.loops_ui.leave_guard.is_some() {
        state.loops_ui.leave_guard = None;
        return true;
    }
    if state.loops_ui.preview.is_some() {
        state.loops_ui.preview = None;
        return true;
    }
    if state.loops_ui.new_loop.is_some() {
        state.loops_ui.new_loop = None;
        return true;
    }
    if let Some(form) = state.loops_ui.open_label.as_mut() {
        if form.confirm_delete {
            form.confirm_delete = false;
        } else {
            state.loops_ui.open_label = None;
            if matches!(state.loops_ui.selected, Some(Focus::Label(_))) {
                state.loops_ui.selected = None;
            }
        }
        return true;
    }
    if state.loops_ui.open_moment.is_some() {
        if state.loops_ui.outcome_form.is_some() {
            state.loops_ui.outcome_form = None;
        } else {
            state.loops_ui.open_moment = None;
            state.loops_ui.open_moment_anchor = None;
        }
        return true;
    }
    if state.loops_ui.payload_picker_open.is_some() {
        state.loops_ui.payload_picker_open = None;
        return true;
    }
    if state.loops_ui.trigger_add_picker.is_some() {
        state.loops_ui.trigger_add_picker = None;
        return true;
    }
    if state.loops_ui.writing_sheet_open {
        state.loops_ui.writing_sheet_open = false;
        return true;
    }
    if state.loops_ui.drawer_overlay.take().is_some() {
        return true;
    }
    if super::outcome_form_shown(state) {
        state.loops_ui.outcome_form = None;
        return true;
    }
    if state.loops_ui.drawer_loop.is_some() {
        close_loop_drawer(state);
        return true;
    }
    if state.loops_ui.selected.is_some() {
        state.loops_ui.selected = None;
        return true;
    }
    false
}

pub(crate) fn fit_active_project(state: &mut AppState) {
    let Some(project) = state.loops_ui.project.clone() else {
        return;
    };
    let scene = state
        .loops_ui
        .build_scene_data(&project, state.configuration.as_ref());
    let drawer_open = state.loops_ui.drawer_loop.is_some();
    state.loops_ui.fit_to_layout(&scene.layout, drawer_open);
}
