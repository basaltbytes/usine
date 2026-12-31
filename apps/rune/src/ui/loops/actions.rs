//! Camera operations, drawer buffer sync, draft mutation dispatchers, and Loops keyboard handling.

use rune::{Key, KeyEvent, TextEdit, Tx};
use rune_kit::{NumberFieldState, SelectState};
use serde_json::Value;
use tracing::info;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::{
    FLOW_SIZES, FlowLabel, FlowLayout, FlowLoop, Focus, LayoutNode, LoopEdit, MomentRef,
    label_slot, plan_flow_saves,
};

use crate::state::{AppState, PendingLeave, Route};
use crate::ui::loops::fields::priority_text;
use crate::ui::loops::state::{
    ApprovalMode, DRAWER_WIDTH, DrawerEditorMode, HUD_BUTTON, HUD_GAP, HUD_ORIGIN, LabelFormState,
    LoopsUiState, LoopsViewMode, NewLoopModalState, PreviewModalState, REVEAL_MARGIN, YamlEditor,
    ZOOM_MAX, ZOOM_MIN, ZOOM_STEP,
};

const HUD_RIGHT: f32 = HUD_ORIGIN[0] + 3.0 * HUD_BUTTON + 2.0 * HUD_GAP;
const HUD_BOTTOM: f32 = HUD_ORIGIN[1] + HUD_BUTTON;
/// The top margin of a flow that starts below the zoom buttons.
const BELOW_HUD: f32 = HUD_BOTTOM + 12.0;

/// What a press of **Save** writes.
enum NextSave {
    Yaml,
    Drafts,
}

impl LoopsUiState {
    /// Replaces the form and the YAML of the drawer with those of the loop, which it shows.
    pub fn sync_drawer_buffers(&mut self, loop_id: &str) {
        self.sync_form_buffers(loop_id);
        self.reload_yaml();
        self.show_current_yaml();
    }

    /// Replaces the fields of the drawer's form with those of the loop, and leaves the YAML.
    pub(super) fn sync_form_buffers(&mut self, loop_id: &str) {
        let Some((_, stored_loop)) = self.current_loop(loop_id) else {
            return;
        };
        let flow = self.drafts.effective_loop(loop_id, stored_loop).clone();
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

    /// Closes the drawer without checking for unsaved YAML.
    pub(super) fn close_drawer(&mut self) {
        if let Some(id) = self.drawer_loop.take()
            && matches!(&self.selected, Some(Focus::Loop(selected)) if *selected == id)
        {
            self.selected = None;
        }
        self.yaml = YamlEditor::default();
        self.writing_sheet_open = false;
        self.outcome_form = None;
        self.payload_picker_open = None;
        self.drawer_overlay = None;
        self.trigger_add_picker = None;
    }

    /// Returns what **Save** writes: what the drawer shows, if the server can take it now. The form
    /// drafts of the page are next when the source has nothing to save.
    fn next_save(&self) -> Option<NextSave> {
        if self.drawer_mode == DrawerEditorMode::Yaml && self.can_save_yaml() {
            Some(NextSave::Yaml)
        } else {
            self.can_save_drafts().then_some(NextSave::Drafts)
        }
    }

    /// Returns whether there is a draft that the server can take now.
    fn can_save_drafts(&self) -> bool {
        let mut loops = self.drafts.loops.keys();
        self.saving.is_none()
            && (!self.drafts.labels.is_empty()
                || self.drafts.lanes.is_some()
                || loops.any(|id| !self.deleted.contains(id)))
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
        let (pan, zoom) = opening_camera(layout, self.viewport_size[0], drawer_open);
        self.set_camera(pan, zoom);
    }

    pub fn fit_to_layout(&mut self, layout: &FlowLayout, drawer_open: bool) {
        let avail_w = self.available_width(drawer_open);
        let avail_h = self.viewport_size[1].max(160.0);
        let slot = label_slot(layout);
        let content_w = layout.width.max(slot[0] + slot[2]).max(FLOW_SIZES.column);
        let content_h = (slot[1] + slot[3]).max(layout.height).max(160.0);
        let zx = (avail_w - 2.0 * REVEAL_MARGIN) / content_w;
        let fit_below = |top: f32| {
            let zy = (avail_h - top - REVEAL_MARGIN) / content_h;
            let zoom = zx.min(zy).clamp(ZOOM_MIN, ZOOM_MAX);
            let x = ((avail_w - content_w * zoom) * 0.5)
                .round()
                .max(REVEAL_MARGIN);
            let y = ((avail_h - content_h * zoom) * 0.5).round().max(top);
            ([x, y], zoom)
        };
        let (pan, zoom) = clear_of_hud(layout, fit_below);
        self.set_camera(pan, zoom);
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
        width_beside_drawer(self.viewport_size[0], drawer_open)
    }
}

fn width_beside_drawer(canvas_width: f32, drawer_open: bool) -> f32 {
    let right_inset = if drawer_open {
        DRAWER_WIDTH + 24.0
    } else {
        0.0
    };
    (canvas_width - right_inset).max(200.0)
}

/// The pan and the zoom that a flow opens with on a canvas `canvas_width` points wide.
pub(super) fn opening_camera(
    layout: &FlowLayout,
    canvas_width: f32,
    drawer_open: bool,
) -> ([f32; 2], f32) {
    let avail_w = width_beside_drawer(canvas_width, drawer_open);
    let content_w = layout.width.max(FLOW_SIZES.column);
    let zoom = ((avail_w - 2.0 * REVEAL_MARGIN) / content_w).clamp(ZOOM_MIN, 1.0);
    let x = REVEAL_MARGIN.max(((avail_w - content_w * zoom) * 0.5).round());
    clear_of_hud(layout, |top| ([x, top], zoom))
}

/// Places the flow with `place`, which takes the least top margin. The margin grows when a node
/// would be under the zoom buttons.
fn clear_of_hud(layout: &FlowLayout, place: impl Fn(f32) -> ([f32; 2], f32)) -> ([f32; 2], f32) {
    let (pan, zoom) = place(REVEAL_MARGIN);
    let mut nodes = layout.nodes.iter().map(LayoutNode::rect);
    let covered =
        nodes.any(|[x, y, ..]| x * zoom + pan[0] < HUD_RIGHT && y * zoom + pan[1] < HUD_BOTTOM);
    if covered {
        place(BELOW_HUD)
    } else {
        (pan, zoom)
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

/// Opens the drawer of a loop, or closes it if it is open. Asks first when unsaved YAML would be
/// lost.
pub fn open_loop_drawer(state: &mut AppState, loop_id: &str) {
    let was_same = state.loops_ui.drawer_loop.as_deref() == Some(loop_id);
    if was_same {
        close_loop_drawer(state);
        return;
    }
    if state.loops_ui.is_yaml_dirty() {
        state.hold(PendingLeave::LoopDrawer(Some(loop_id.to_owned())));
        return;
    }
    state.loops_ui.open_moment = None;
    state.loops_ui.open_moment_anchor = None;
    let outside_canvas = state
        .loops_ui
        .effective_loop_pair(loop_id)
        .is_some_and(|(lp, _, _)| {
            let config = state.configuration.as_ref();
            !state.loops_ui.canvas_has(&lp, config)
        });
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

/// Closes the drawer. Asks first when unsaved YAML would be lost, and then returns `false`.
pub fn close_loop_drawer(state: &mut AppState) -> bool {
    if state.loops_ui.is_yaml_dirty() {
        state.hold(PendingLeave::LoopDrawer(None));
        return false;
    }
    state.loops_ui.close_drawer();
    true
}

/// Discards the unsaved YAML of the drawer's loop. The drafts of the page stay.
pub(crate) fn discard_yaml(state: &mut AppState) {
    let ui = &mut state.loops_ui;
    let Some(id) = ui.drawer_loop.clone() else {
        return;
    };
    ui.reload_yaml();
    ui.save_errors.remove(&format!("loop:{id}"));
    ui.loop_problems.remove(&id);
    ui.check_errors.remove(&id);
    ui.forget_clean_deleted();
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
    let Some((stored, stored_lp)) = state.loops_ui.current_loop(loop_id).cloned() else {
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
    let Some((stored, stored_lp)) = state.loops_ui.current_loop(loop_id).cloned() else {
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
    let Some((stored, stored_lp)) = state.loops_ui.current_loop(loop_id).cloned() else {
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
    if !can_save(state) {
        return;
    }
    let Some(project) = state.loops_ui.project.clone() else {
        return;
    };
    let ui = &mut state.loops_ui;
    if matches!(ui.next_save(), Some(NextSave::Yaml))
        && let Some(name) = ui.drawer_loop.clone()
    {
        let (request_id, base, text) = ui.start_yaml_save();
        info!(loop_id = %name, request_id, expected = base.number, "Saving the loop's YAML");
        state.send(AppCommand::SaveLoopText {
            request_id,
            project,
            name,
            expected: base.number,
            original_text: base.text,
            text,
            message: None,
        });
        return;
    }
    let mut drafts = ui.drafts.clone();
    drafts.loops.retain(|id, _| !ui.deleted.contains(id));
    let saves = plan_flow_saves(&drafts);
    if saves.is_empty() {
        return;
    }
    let request_id = ui.start_save();
    info!(%project, request_id, writes = saves.len(), "Saving the drafts");
    state.send(AppCommand::SaveFlowBatch {
        request_id,
        project,
        saves,
    });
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
    state.loops_ui.forget_clean_deleted();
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
        state.hold(PendingLeave::ViewMode(mode));
    } else {
        set_view_mode(state, mode);
    }
}

/// Switches the view without checking for unsaved edits.
pub(crate) fn set_view_mode(state: &mut AppState, mode: LoopsViewMode) {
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
    state.leave_guard.is_some()
        || ui.preview.is_some()
        || ui.new_loop.is_some()
        || ui.open_label.is_some()
        || ui.open_moment.is_some()
        || ui.writing_sheet_open
}

/// Whether the member can save the unsaved edits on screen.
pub(crate) fn can_save(state: &AppState) -> bool {
    matches!(state.route, Route::Loops { .. })
        && state.can_read_overview()
        && state.loops_ui.can_edit()
        && state.loops_ui.next_save().is_some()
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
    if state.leave_guard.is_some() {
        state.keep_editing();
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
