//! Headless `Runtime` tests for the Loops Flow canvas, camera gestures, popovers, LoopDrawer,
//! LeaveGuard, and New loop dialog.

use std::path::PathBuf;

use rune::{Env, Key, KeyEvent, MagnifyEvent, Mods, Runtime, WheelEvent};
use tokio::sync::mpsc;
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, Route, scenes};
use crate::ui::loops::{LoopsViewMode, PendingLeave};
use crate::ui::{on_key, view};

fn build_loops_runtime(
    scene_name: &str,
) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-loops-test"), Some(tx));
    let Some((_, setup_fn)) = scenes().iter().find(|(name, _)| *name == scene_name) else {
        panic!("scene `{scene_name}` should exist");
    };
    setup_fn(&mut state);

    let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
    rt.on_key = Some(on_key);
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    (rt, rx)
}

fn click_key(rt: &mut Runtime<AppState>, key: &str) {
    let Some((x, y)) = rt.find(key) else {
        panic!("expected element `{key}` to be mounted and laid out");
    };
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
}

#[test]
fn flow_scene_renders_nodes_schedule_strip_hud_with_zero_live_only_warnings() {
    let (mut rt, _rx) = build_loops_runtime("loops");

    // Advance clock past the 250ms live_only verification interval so Rune's debug checker runs.
    rt.frame(0.4);
    rt.frame(0.4);

    assert!(
        rt.live_only_warnings().is_empty(),
        "initial Flow layout/opening_viewport must emit zero live_only warnings, got: {:?}",
        rt.live_only_warnings()
    );

    // Label nodes
    for label_key in [
        "flow-label-ready",
        "flow-label-working",
        "flow-label-review",
        "flow-label-changes-requested",
        "flow-label-approved",
        "flow-label-question",
        "flow-label-blocked",
    ] {
        assert!(
            rt.find(label_key).is_some(),
            "expected label node `{label_key}` to render on Flow canvas"
        );
    }

    // Loop nodes
    for loop_key in [
        "flow-loop-node-core/implement",
        "flow-loop-node-core/review",
        "flow-loop-node-core/fix-ci",
    ] {
        assert!(
            rt.find(loop_key).is_some(),
            "expected loop node `{loop_key}` to render on Flow canvas"
        );
    }

    // NewLabelNode, Schedule strip, and HUD controls
    assert!(
        rt.find("flow-new-label").is_some(),
        "NewLabelNode should render"
    );
    assert!(
        rt.find("flow-schedule-strip").is_some(),
        "Schedule strip should render below the canvas"
    );
    assert!(
        rt.find("schedule-strip-core/nightly-audit").is_some(),
        "nightly-audit schedule loop should render in the Schedule strip"
    );
    for hud_key in ["flow-zoom-out", "flow-zoom-in", "flow-zoom-fit"] {
        assert!(
            rt.find(hud_key).is_some(),
            "HUD control `{hud_key}` should render"
        );
    }
}

#[test]
fn camera_hud_drag_wheel_magnify_and_fit_update_camera_with_zero_live_only_warnings() {
    let (mut rt, _rx) = build_loops_runtime("loops");
    let initial_zoom = rt.state.loops_ui.zoom;

    // 1. Zoom In HUD button
    click_key(&mut rt, "flow-zoom-in");
    rt.frame(0.35);
    assert!(
        rt.state.loops_ui.zoom > initial_zoom,
        "Zoom In should increase zoom ({} -> {})",
        initial_zoom,
        rt.state.loops_ui.zoom
    );
    let zoomed_in = rt.state.loops_ui.zoom;
    let expected_label = format!("{}%", (zoomed_in * 100.0).round() as i32);
    assert_eq!(
        rt.state.loops_ui.live_zoom_label.get().as_ref(),
        expected_label
    );

    // 2. Zoom Out HUD button
    click_key(&mut rt, "flow-zoom-out");
    rt.frame(0.35);
    assert!(
        rt.state.loops_ui.zoom < zoomed_in,
        "Zoom Out should decrease zoom"
    );

    // 3. Drag empty viewport area to pan
    let Some(vp_el) = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("flow-viewport-core"))
    else {
        panic!("flow-viewport-core must exist");
    };
    let drag_x = vp_el.rect[0] + vp_el.rect[2] - 24.0;
    let drag_y = vp_el.rect[1] + vp_el.rect[3] - 24.0;
    let pan_before_drag = rt.state.loops_ui.pan;
    rt.pointer_move(drag_x, drag_y);
    rt.pointer_down(drag_x, drag_y);
    rt.pointer_move(drag_x - 80.0, drag_y - 45.0);
    rt.pointer_up(drag_x - 80.0, drag_y - 45.0);
    rt.frame(0.35);
    let pan_after_drag = rt.state.loops_ui.pan;
    assert!(
        (pan_after_drag[0] - (pan_before_drag[0] - 80.0)).abs() < 2.0
            && (pan_after_drag[1] - (pan_before_drag[1] - 45.0)).abs() < 2.0,
        "dragging empty canvas should pan by drag delta: before={pan_before_drag:?} after={pan_after_drag:?}"
    );

    // 4. Trackpad precise wheel pan
    let pan_before_wheel = rt.state.loops_ui.pan;
    let mut wheel_pan = WheelEvent::new(30.0, -20.0).at(drag_x, drag_y);
    wheel_pan.precise = true;
    rt.wheel_event(wheel_pan);
    rt.frame(0.35);
    assert!(
        (rt.state.loops_ui.pan[0] - (pan_before_wheel[0] + 30.0)).abs() < 2.0
            && (rt.state.loops_ui.pan[1] - (pan_before_wheel[1] - 20.0)).abs() < 2.0,
        "trackpad wheel should pan canvas"
    );

    // 5. Cmd+wheel zoom anchored at pointer (Rune WheelEvent::dy > 0 is scroll up -> zoom in)
    let zoom_before_wheel = rt.state.loops_ui.zoom;
    let mut wheel_zoom = WheelEvent::new(0.0, 40.0).at(drag_x, drag_y);
    wheel_zoom.mods = Mods {
        cmd: true,
        ..Mods::default()
    };
    rt.wheel_event(wheel_zoom);
    rt.frame(0.35);
    assert!(
        rt.state.loops_ui.zoom > zoom_before_wheel,
        "Cmd+wheel up should zoom in"
    );

    // 6. Trackpad magnify pinch zoom
    let zoom_before_pinch = rt.state.loops_ui.zoom;
    rt.magnify_event(MagnifyEvent::new(-0.15).at(drag_x, drag_y));
    rt.frame(0.35);
    assert!(
        rt.state.loops_ui.zoom < zoom_before_pinch,
        "negative magnify pinch should zoom out"
    );

    // 7. Fit button and keyboard `0` shortcut
    click_key(&mut rt, "flow-zoom-fit");
    rt.frame(0.35);
    let fitted_zoom = rt.state.loops_ui.zoom;
    assert!(
        (0.4..=1.5).contains(&fitted_zoom),
        "Fit to view should produce a valid zoom in 0.4..=1.5"
    );

    // 8. Click empty viewport to focus it (moving focus off HUD button), then Space enables pan shield
    rt.pointer_move(drag_x, drag_y);
    rt.pointer_down(drag_x, drag_y);
    rt.pointer_up(drag_x, drag_y);
    rt.frame(1.0 / 60.0);
    rt.key(KeyEvent::from(Key::Text(" ".to_owned())));
    rt.frame(1.0 / 60.0);
    assert!(
        rt.state.loops_ui.space_held,
        "Space should activate pan shield"
    );
    assert!(
        rt.find("flow-space-shield").is_some(),
        "Space pan shield overlay should mount while Space is held"
    );
    rt.key_up(KeyEvent::from(Key::Text(" ".to_owned())));
    rt.frame(1.0 / 60.0);
    assert!(
        !rt.state.loops_ui.space_held,
        "Space key_up should release pan shield"
    );

    assert!(
        rt.live_only_warnings().is_empty(),
        "camera interactions must emit zero live_only warnings, got: {:?}",
        rt.live_only_warnings()
    );
}

#[test]
fn clicking_loop_header_opens_drawer_and_close_or_escape_dismisses_it() {
    let (mut rt, _rx) = build_loops_runtime("loops");
    assert!(rt.state.loops_ui.drawer_loop.is_none());
    assert!(rt.find("flow-loop-drawer").is_none());

    // Clicking header selects loop and opens LoopDrawer
    click_key(&mut rt, "flow-loop-header-core/implement");
    assert_eq!(
        rt.state.loops_ui.drawer_loop.as_deref(),
        Some("core/implement")
    );
    assert!(
        rt.find("flow-loop-drawer").is_some(),
        "LoopDrawer should mount after clicking loop header"
    );

    // Clicking Close dismisses drawer
    click_key(&mut rt, "drawer-close-btn");
    assert!(rt.state.loops_ui.drawer_loop.is_none());
    assert!(rt.find("flow-loop-drawer").is_none());

    // Re-open, then press Escape to close
    click_key(&mut rt, "flow-zoom-fit");
    rt.settle_all();
    click_key(&mut rt, "flow-loop-header-core/review");
    assert_eq!(
        rt.state.loops_ui.drawer_loop.as_deref(),
        Some("core/review")
    );
    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(1.0 / 60.0);
    assert!(
        rt.state.loops_ui.drawer_loop.is_none(),
        "Escape should close the open LoopDrawer"
    );
}

#[test]
fn saving_yaml_clears_old_diagnostics_and_refreshes_the_form() {
    use crate::ui::loops::DrawerEditorMode;
    use usine_rune_core::api::types::{
        ConfigProblem, ConfigurationEntityKey, ConfigurationEntityView,
    };
    use usine_rune_core::commands::BackendEvent;
    use usine_rune_core::flow::EntitySaveStatus;

    let (mut rt, _) = build_loops_runtime("loops-drawer");
    let id = "core/implement";
    let ui = &mut rt.state.loops_ui;
    ui.drawer_mode = DrawerEditorMode::Yaml;
    ui.yaml_edit.text.push_str("Add tests.");
    let text = ui.yaml_edit.text.clone();
    let mut value = ui.stored_loops[id].0.value.clone();
    value["body"] = format!("{}\nAdd tests.", ui.prompt_edit.text).into();
    ui.loop_problems.insert(
        id.into(),
        vec![ConfigProblem {
            path: vec![],
            message: "Invalid agent".into(),
            expression: None,
            position: None,
        }],
    );
    ui.save_errors.insert(
        format!("loop:{id}"),
        EntitySaveStatus::Failed {
            message: "Previous save failed".into(),
        },
    );
    assert!(ui.is_yaml_dirty());
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::LoopTextSaved {
                project: "core".into(),
                name: id.into(),
                revision: 13,
                text: text.clone(),
            },
            tx,
        )
    });
    let ui = &rt.state.loops_ui;
    assert!(!ui.is_yaml_dirty());
    assert!(ui.problems_for_loop(id).is_empty());
    assert!(ui.save_errors.is_empty());

    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::FlowProjectLoaded {
                project: "core".into(),
                head_number: 13,
                project_entity: None,
                loop_entities: vec![ConfigurationEntityView {
                    key: ConfigurationEntityKey::new("loop", id),
                    value,
                    text,
                    number: 13,
                    quarantine: None,
                    can: None,
                }],
            },
            tx,
        )
    });
    assert!(rt.state.loops_ui.prompt_edit.text.ends_with("Add tests."));
    assert!(!rt.state.loops_ui.has_unsaved_changes());
}

#[test]
fn second_yaml_save_uses_the_acknowledged_revision_before_the_refresh() {
    use crate::ui::loops::{DrawerEditorMode, actions::save_flow_changes};
    use usine_rune_core::commands::BackendEvent;

    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    rt.state.loops_ui.drawer_mode = DrawerEditorMode::Yaml;
    let saved = format!("{}Add tests.", rt.state.loops_ui.yaml_edit.text);
    let next = format!("{saved} Check formatting.");
    rt.state.loops_ui.yaml_edit.text = next.clone();
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::LoopTextSaved {
                project: "core".into(),
                name: "core/implement".into(),
                revision: 13,
                text: saved.clone(),
            },
            tx,
        );
        save_flow_changes(s);
    });
    assert!(
        std::iter::from_fn(|| rx.try_recv().ok()).any(|command| matches!(command,
            AppCommand::SaveLoopText { expected: 13, original_text, text, .. }
            if original_text == saved && text == next
        ))
    );
}

#[test]
fn editing_drawer_field_marks_dirty_dispatches_check_and_discard_reverts() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    while rx.try_recv().is_ok() {}

    assert!(!rt.state.loops_ui.has_unsaved_changes());
    assert!(rt.find("loops-save-btn").is_none());
    assert!(rt.find("loops-discard-btn").is_none());

    // Remove a skip-label chip (`blocked`) in Triggers section (visible at top of LoopDrawer)
    click_key(&mut rt, "drawer-trig-without-rm-blocked");

    assert!(
        rt.state.loops_ui.has_unsaved_changes(),
        "editing a drawer field should mark drafts dirty"
    );
    assert!(
        rt.find("loops-save-btn").is_some(),
        "Save button should appear once drafts are dirty"
    );
    assert!(
        rt.find("loops-discard-btn").is_some(),
        "Discard button should appear once drafts are dirty"
    );

    let mut saw_check = false;
    while let Ok(cmd) = rx.try_recv() {
        if matches!(
            cmd,
            AppCommand::CheckLoopDraft { ref name, .. } if name == "core/implement"
        ) {
            saw_check = true;
        }
    }
    assert!(
        saw_check,
        "editing a drawer field should dispatch CheckLoopDraft for live validation"
    );

    // Verify Cmd+S dispatches SaveFlowBatch when dirty
    rt.key(KeyEvent {
        key: Key::Command('s'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    rt.frame(1.0 / 60.0);
    let mut saw_save = false;
    while let Ok(cmd) = rx.try_recv() {
        if matches!(cmd, AppCommand::SaveFlowBatch { ref project, .. } if project == "core") {
            saw_save = true;
        }
    }
    assert!(saw_save, "Cmd+S while dirty should dispatch SaveFlowBatch");
    rt.state.loops_ui.saving = false;
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    // Clicking Discard reverts edits and hides Save/Discard buttons
    click_key(&mut rt, "loops-discard-btn");
    assert!(
        !rt.state.loops_ui.has_unsaved_changes(),
        "Discard should clear unsaved drafts"
    );
    assert!(rt.find("loops-save-btn").is_none());
    let Some((flow, _, _)) = rt.state.loops_ui.effective_loop_pair("core/implement") else {
        panic!("core/implement should still be stored");
    };
    assert!(
        flow.without.iter().any(|l| l == "blocked"),
        "Discard should restore removed `blocked` skip label"
    );
}

#[test]
fn clicking_moment_row_opens_change_editor_and_adding_label_updates_graph() {
    let (mut rt, _rx) = build_loops_runtime("loops");
    let before_edges = rt
        .state
        .loops_ui
        .build_scene_data("core", rt.state.configuration.as_ref())
        .layout
        .edges
        .len();

    click_key(&mut rt, "flow-row-core/implement-start");
    assert!(
        rt.find("change-editor-body").is_some(),
        "clicking a moment row should open the ChangeEditor popover"
    );

    // Add `review` label to core/implement's At start moment
    click_key(&mut rt, "change-add-pick-review");
    assert!(
        rt.state.loops_ui.has_unsaved_changes(),
        "adding a label in ChangeEditor should mark drafts dirty"
    );

    let after_scene = rt
        .state
        .loops_ui
        .build_scene_data("core", rt.state.configuration.as_ref());
    assert!(
        after_scene.layout.edges.len() > before_edges,
        "adding a label to a moment should add a new Flow wire ({before_edges} -> {})",
        after_scene.layout.edges.len()
    );
    let Some((flow, _, _)) = rt.state.loops_ui.effective_loop_pair("core/implement") else {
        panic!("core/implement exists");
    };
    let on_start_adds = flow
        .labels
        .and_then(|l| l.on_start)
        .map(|c| c.add)
        .unwrap_or_default();
    assert!(
        on_start_adds.iter().any(|l| l == "review"),
        "core/implement onStart.add should now include `review`"
    );
}

#[test]
fn clicking_label_node_opens_label_form_and_applying_color_marks_dirty() {
    let (mut rt, _rx) = build_loops_runtime("loops");

    click_key(&mut rt, "flow-label-ready");
    assert!(
        rt.find("label-form-body").is_some(),
        "clicking a LabelNode should open the LabelForm popover"
    );

    // Pick a different GitHub swatch color and apply
    click_key(&mut rt, "label-swatch-b60205");
    click_key(&mut rt, "label-form-apply");

    assert!(
        rt.state.loops_ui.open_label.is_none(),
        "Apply should close LabelForm"
    );
    assert!(
        rt.state.loops_ui.has_unsaved_changes(),
        "editing a label's color should mark drafts dirty"
    );
    let scene = rt
        .state
        .loops_ui
        .build_scene_data("core", rt.state.configuration.as_ref());
    let Some(ready) = scene.labels.iter().find(|l| l.name == "ready") else {
        panic!("ready label should exist");
    };
    assert_eq!(
        ready.color.as_deref(),
        Some("b60205"),
        "applied swatch color should update the effective FlowLabel"
    );
}

#[test]
fn switching_flow_to_list_or_leaving_route_while_dirty_triggers_leave_guard() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");

    // Make drafts dirty by removing a skip-label chip in Triggers
    click_key(&mut rt, "drawer-trig-without-rm-blocked");
    assert!(rt.state.loops_ui.has_unsaved_changes());

    // 1. Attempt to navigate away via sidebar Overview button -> intercepted by LeaveGuard
    click_key(&mut rt, "nav-overview");
    assert_eq!(
        rt.state.route,
        Route::Loops {
            project: "core".to_owned()
        },
        "sidebar navigation while dirty must stay on Loops until LeaveGuard is confirmed"
    );
    assert_eq!(
        rt.state.loops_ui.leave_guard,
        Some(PendingLeave::Route(Route::Overview))
    );
    assert!(rt.find("leave-guard-discard-btn").is_some());

    // Keep editing closes LeaveGuard without discarding
    click_key(&mut rt, "leave-guard-stay-btn");
    assert!(rt.state.loops_ui.leave_guard.is_none());
    assert!(rt.state.loops_ui.has_unsaved_changes());

    // 2. Click List segment of Flow | List switch -> triggers LeaveGuard for ViewMode(List)
    let Some(seg) = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("loops-view-switch"))
    else {
        panic!("loops-view-switch should exist");
    };
    let list_x = seg.rect[0] + seg.rect[2] * 0.78;
    let list_y = seg.rect[1] + seg.rect[3] * 0.5;
    rt.pointer_move(list_x, list_y);
    rt.pointer_down(list_x, list_y);
    rt.pointer_up(list_x, list_y);
    rt.frame(1.0 / 60.0);

    assert_eq!(
        rt.state.loops_ui.leave_guard,
        Some(PendingLeave::ViewMode(LoopsViewMode::List)),
        "switching Flow -> List while dirty must open LeaveGuard"
    );
    assert_eq!(rt.state.loops_ui.view_mode, LoopsViewMode::Flow);

    // Confirm Discard -> clears drafts and switches to List view
    click_key(&mut rt, "leave-guard-discard-btn");
    assert!(!rt.state.loops_ui.has_unsaved_changes());
    assert_eq!(rt.state.loops_ui.view_mode, LoopsViewMode::List);
    assert!(
        rt.find("loops-list-view").is_some(),
        "confirming Discard should switch workspace to List view"
    );
    assert!(
        rt.elements()
            .iter()
            .any(|el| { el.help.as_deref() == Some("Ready for an automated coding attempt") })
    );
}

#[test]
fn clicking_new_loop_button_opens_creation_dialog() {
    let (mut rt, _rx) = build_loops_runtime("loops");
    assert!(rt.state.loops_ui.new_loop.is_none());

    click_key(&mut rt, "loops-new-btn");
    assert!(
        rt.state.loops_ui.new_loop.is_some(),
        "clicking New loop should open creation modal state"
    );
    assert!(
        rt.find("new-loop-name-input").is_some(),
        "New loop dialog name input should render"
    );
    assert!(
        rt.find("new-loop-submit-btn").is_some(),
        "New loop dialog submit button should render"
    );

    // Escape closes modal cleanly
    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(1.0 / 60.0);
    assert!(
        rt.state.loops_ui.new_loop.is_none(),
        "Escape should close New loop modal"
    );
}

#[test]
fn hovering_flow_labels_loops_and_edges_triggers_zero_rebuilds_and_preserves_selection() {
    use usine_rune_core::flow::Focus;

    let (mut rt, _rx) = build_loops_runtime("loops");

    let Some((label_x, label_y)) = rt.find("flow-label-ready") else {
        panic!("ready label mounted");
    };
    let Some((loop_x, loop_y)) = rt.find("flow-loop-node-core/implement") else {
        panic!("implement loop mounted");
    };
    let Some((review_rect, _)) = rt.presented("flow-loop-node-core/review") else {
        panic!("review loop mounted");
    };
    let Some((vp_rect, _)) = rt.presented("flow-viewport-core") else {
        panic!("viewport mounted");
    };
    // Target the visible upper portion of `core/review` inside the clipped viewport.
    let review_loop_x = review_rect[0] + review_rect[2] * 0.5;
    let review_loop_y = (review_rect[1] + 24.0).min(vp_rect[1] + vp_rect[3] - 12.0);
    let empty_x = vp_rect[0] + 4.0;
    let empty_y = vp_rect[1] + vp_rect[3] - 4.0;

    // 1. Disable live_only debug re-commit so we can assert exact zero view rebuilds on hover.
    rt.check_live_only(false);
    let baseline_rebuilds = rt.stats.rebuilds;

    // Hover label -> unlinked nodes dim via Live<f32>, zero view rebuilds.
    rt.pointer_move(label_x, label_y);
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.stats.rebuilds, baseline_rebuilds,
        "hovering a label node must not rebuild the view"
    );
    assert_eq!(
        rt.state.loops_ui.live_hover.hovered(),
        Some(Focus::Label("ready".to_owned()))
    );
    assert_eq!(
        rt.state.loops_ui.live_hover.label_opacity("ready").get(),
        1.0
    );
    assert!(
        rt.state
            .loops_ui
            .live_hover
            .loop_opacity("core/review")
            .get()
            < 0.5,
        "unrelated loop must dim when hovering ready"
    );

    // Hover loop node -> updates live opacities with zero rebuilds.
    rt.pointer_move(loop_x, loop_y);
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.stats.rebuilds, baseline_rebuilds,
        "hovering a loop node must not rebuild the view"
    );
    assert_eq!(
        rt.state.loops_ui.live_hover.hovered(),
        Some(Focus::Loop("core/implement".to_owned()))
    );

    // Leave to empty canvas -> restores all opacities to 1.0 with zero rebuilds.
    rt.pointer_move(empty_x, empty_y);
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.stats.rebuilds, baseline_rebuilds,
        "unhovering flow nodes must not rebuild the view"
    );
    assert_eq!(rt.state.loops_ui.live_hover.hovered(), None);
    assert_eq!(
        rt.state
            .loops_ui
            .live_hover
            .loop_opacity("core/review")
            .get(),
        1.0
    );

    // 2. When a selection is active, hovering another node previews it and leaving restores selection.
    rt.state.loops_ui.selected = Some(Focus::Loop("core/implement".to_owned()));
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let sel_rebuilds = rt.stats.rebuilds;
    assert!(
        rt.state
            .loops_ui
            .live_hover
            .loop_opacity("core/review")
            .get()
            < 0.5,
        "selected loop must dim unrelated loops"
    );

    rt.pointer_move(review_loop_x, review_loop_y);
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.stats.rebuilds, sel_rebuilds);
    assert_eq!(
        rt.state.loops_ui.live_hover.hovered(),
        Some(Focus::Loop("core/review".to_owned()))
    );
    assert_eq!(
        rt.state
            .loops_ui
            .live_hover
            .loop_opacity("core/review")
            .get(),
        1.0
    );

    rt.pointer_move(empty_x, empty_y);
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.stats.rebuilds, sel_rebuilds);
    assert!(
        rt.state
            .loops_ui
            .live_hover
            .loop_opacity("core/review")
            .get()
            < 0.5,
        "leaving hover must restore selection dimming instead of clobbering to 1.0"
    );

    // 3. Hovering a visible edge segment sets Focus::Line with zero rebuilds.
    let scene = rt
        .state
        .loops_ui
        .build_scene_data("core", rt.state.configuration.as_ref());
    let zoom = rt.state.loops_ui.zoom;
    let pan = rt.state.loops_ui.pan;
    let Some((edge_x, edge_y, edge_id)) = scene.layout.edges.iter().find_map(|edge| {
        for pair in edge.points.windows(2) {
            let mid = [
                (pair[0][0] + pair[1][0]) * 0.5,
                (pair[0][1] + pair[1][1]) * 0.5,
            ];
            let sx = vp_rect[0] + pan[0] + mid[0] * zoom;
            let sy = vp_rect[1] + pan[1] + mid[1] * zoom;
            if sx > vp_rect[0] + 60.0
                && sx < vp_rect[0] + vp_rect[2] - 20.0
                && sy > vp_rect[1] + 60.0
                && sy < vp_rect[1] + vp_rect[3] - 20.0
            {
                let hits_node = scene.layout.nodes.iter().any(|n| {
                    let r = n.rect();
                    mid[0] >= r[0]
                        && mid[0] <= r[0] + r[2]
                        && mid[1] >= r[1]
                        && mid[1] <= r[1] + r[3]
                });
                if !hits_node {
                    return Some((sx, sy, edge.id.clone()));
                }
            }
        }
        None
    }) else {
        panic!("expected at least one visible non-occluded flow edge segment");
    };
    rt.pointer_move(edge_x, edge_y);
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.stats.rebuilds, sel_rebuilds);
    assert_eq!(
        rt.state.loops_ui.live_hover.hovered(),
        Some(Focus::Line(edge_id))
    );
    rt.pointer_move(empty_x, empty_y);
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.stats.rebuilds, sel_rebuilds);
    assert_eq!(rt.state.loops_ui.live_hover.hovered(), None);

    // 4. Re-enable debug live_only self-check across >250ms hovers -> zero warnings!
    rt.check_live_only(true);
    rt.pointer_move(label_x, label_y);
    rt.frame(0.4);
    rt.pointer_move(review_loop_x, review_loop_y);
    rt.frame(0.4);
    rt.pointer_move(edge_x, edge_y);
    rt.frame(0.4);
    rt.pointer_move(empty_x, empty_y);
    rt.frame(0.4);
    assert!(
        rt.live_only_warnings().is_empty(),
        "Flow live hover must emit zero live_only warnings, got: {:?}",
        rt.live_only_warnings()
    );
}

#[test]
fn flow_edge_hover_clears_on_viewport_leave_and_view_mode_switch_with_zero_live_only_warnings() {
    use usine_rune_core::flow::Focus;

    let (mut rt, _rx) = build_loops_runtime("loops");
    let Some((vp_rect, _)) = rt.presented("flow-viewport-core") else {
        panic!("viewport mounted");
    };
    let scene = rt
        .state
        .loops_ui
        .build_scene_data("core", rt.state.configuration.as_ref());
    let zoom = rt.state.loops_ui.zoom;
    let pan = rt.state.loops_ui.pan;
    let Some((edge_x, edge_y, edge_id)) = scene.layout.edges.iter().find_map(|edge| {
        for pair in edge.points.windows(2) {
            let mid = [
                (pair[0][0] + pair[1][0]) * 0.5,
                (pair[0][1] + pair[1][1]) * 0.5,
            ];
            let sx = vp_rect[0] + pan[0] + mid[0] * zoom;
            let sy = vp_rect[1] + pan[1] + mid[1] * zoom;
            if sx > vp_rect[0] + 60.0
                && sx < vp_rect[0] + vp_rect[2] - 20.0
                && sy > vp_rect[1] + 60.0
                && sy < vp_rect[1] + vp_rect[3] - 20.0
            {
                let hits_node = scene.layout.nodes.iter().any(|n| {
                    let r = n.rect();
                    mid[0] >= r[0]
                        && mid[0] <= r[0] + r[2]
                        && mid[1] >= r[1]
                        && mid[1] <= r[1] + r[3]
                });
                if !hits_node {
                    return Some((sx, sy, edge.id.clone()));
                }
            }
        }
        None
    }) else {
        panic!("expected at least one visible non-occluded flow edge segment");
    };

    // Hover an edge inside the viewport -> dims unlinked nodes.
    rt.check_live_only(true);
    rt.pointer_move(edge_x, edge_y);
    rt.frame(0.4);
    assert_eq!(
        rt.state.loops_ui.live_hover.hovered(),
        Some(Focus::Line(edge_id.clone()))
    );
    let any_dimmed = scene
        .effective_loops
        .iter()
        .any(|lp| rt.state.loops_ui.live_hover.loop_opacity(&lp.id).get() < 0.5)
        || scene
            .labels
            .iter()
            .any(|l| rt.state.loops_ui.live_hover.label_opacity(&l.name).get() < 0.5);
    assert!(any_dimmed, "hovering an edge must dim unrelated flow nodes");

    // Move pointer directly outside the viewport (into the sidebar/top-left chrome) without
    // passing over empty canvas -> `on_hover_change(!inside)` clears edge hover and restores 1.0.
    let outside_x = (vp_rect[0] - 20.0).max(4.0);
    let outside_y = (vp_rect[1] - 20.0).max(4.0);
    rt.pointer_move(outside_x, outside_y);
    rt.frame(0.4);
    assert_eq!(
        rt.state.loops_ui.live_hover.hovered(),
        None,
        "leaving viewport must clear Focus::Line hover"
    );
    for lp in &scene.effective_loops {
        assert_eq!(
            rt.state.loops_ui.live_hover.loop_opacity(&lp.id).get(),
            1.0,
            "loop `{}` must restore to 1.0 opacity on canvas leave",
            lp.id
        );
    }
    for lbl in &scene.labels {
        assert_eq!(
            rt.state.loops_ui.live_hover.label_opacity(&lbl.name).get(),
            1.0,
            "label `{}` must restore to 1.0 opacity on canvas leave",
            lbl.name
        );
    }
    assert!(
        rt.live_only_warnings().is_empty(),
        "viewport leave live hover clear must emit zero live_only warnings, got: {:?}",
        rt.live_only_warnings()
    );

    // Re-hover edge then switch view mode to List -> `request_view_mode` clears hover state.
    rt.pointer_move(edge_x, edge_y);
    rt.frame(0.4);
    assert_eq!(
        rt.state.loops_ui.live_hover.hovered(),
        Some(Focus::Line(edge_id))
    );
    crate::ui::loops::actions::request_view_mode(
        &mut rt.state,
        crate::ui::loops::LoopsViewMode::List,
    );
    assert_eq!(rt.state.loops_ui.live_hover.hovered(), None);
}

#[test]
fn quarantined_loop_repairs_and_deletes_use_the_loaded_revision() {
    use usine_rune_core::api::types::{
        Can, ConfigurationEntityCan, ConfigurationEntityKey, ConfigurationEntityView,
        ConfigurationRevisionView, QuarantinedLoopView,
    };
    use usine_rune_core::commands::BackendEvent;

    for delete in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops");
        let name = "core/broken";
        rt.state.loops_ui.view_mode = LoopsViewMode::List;
        let Some(config) = rt.state.configuration.as_mut() else {
            panic!("missing configuration")
        };
        config.loops.clear();
        config.quarantined_loops = vec![QuarantinedLoopView {
            name: name.into(),
            file: "loops/core/broken.md".into(),
            ..Default::default()
        }];
        rt.invalidate();
        rt.frame(0.1);
        click_key(&mut rt, "open-quarantined-core_broken");
        assert!(std::iter::from_fn(|| rx.try_recv().ok()).any(|cmd| matches!(
            cmd, AppCommand::LoadConfigurationEntity { kind, identifier } if kind=="loop" && identifier == name
        )));
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::ConfigurationEntityLoaded {
                    kind: "loop".into(),
                    identifier: name.into(),
                    result: Ok(ConfigurationEntityView {
                        key: ConfigurationEntityKey::new("loop", name),
                        value: serde_json::Value::Null,
                        text: "---\nagent: dev\n---\n".into(),
                        quarantine: Some(serde_json::json!({"message":"Missing prompt"})),
                        number: 42,
                        can: (!delete).then(|| ConfigurationEntityCan {
                            replace_configuration_entity: Can::allowed(),
                            delete_configuration_entity: Can::denied(),
                        }),
                    }),
                },
                tx,
            )
        });
        rt.frame(0.1);
        if delete {
            click_key(&mut rt, "entity-delete-arm-loop-core_broken");
            click_key(&mut rt, "entity-delete-confirm-loop-core_broken");
            assert!(
                matches!(rx.try_recv(), Ok(AppCommand::DeleteConfigurationEntity {
                identifier, write, ..
            }) if identifier == name && write.expected == 42)
            );
        } else {
            assert!(rt.find("entity-delete-arm-loop-core_broken").is_none());
            rt.update(|s, tx| {
                s.apply_backend_event(
                    BackendEvent::ConfigurationEntityDeleted {
                        kind: "loop".into(),
                        identifier: "core/other".into(),
                        result: Ok(ConfigurationRevisionView {
                            number: 43,
                            actor: None,
                            time: "2026-12-10T10:00:00Z".into(),
                            message: None,
                            entities: vec![ConfigurationEntityKey::new("loop", "core/other")],
                            changes: Vec::new(),
                            can: None,
                        }),
                    },
                    tx,
                );
            });
            rt.frame(0.1);
            click_key(&mut rt, "entity-source-textarea-loop-core_broken");
            rt.paste("Inspect this issue");
            click_key(&mut rt, "entity-save-loop-core_broken");
            assert!(
                matches!(rx.try_recv(), Ok(AppCommand::SaveConfigurationEntity {
                identifier, replacement, ..
            }) if identifier == name && replacement.expected == 42 &&
                replacement.text.as_ref().is_some_and(|text| text.contains("Inspect this issue") && text.contains("agent: dev")))
            );
        }
    }
}

#[test]
fn drawer_switches_to_schedule_and_edits_a_registered_plugin_stream() {
    use usine_rune_core::api::types::{StreamCapabilityView, StreamSettingField};
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    rt.state.capabilities.streams.push(StreamCapabilityView {
        name: "alerts.event".into(),
        label: "Alerts".into(),
        subject: "item".into(),
        condition: "required".into(),
        setting_fields: vec![StreamSettingField {
            key: "depth".into(),
            label: "Depth".into(),
            default: 1.into(),
        }],
        ..Default::default()
    });
    rt.state.capabilities.streams.push(StreamCapabilityView {
        name: "alerts.tick".into(),
        label: "Tick".into(),
        subject: "none".into(),
        ..Default::default()
    });
    rt.invalidate();
    rt.frame(0.1);
    click_key(&mut rt, "drawer-stream-schedule");
    assert!(rt.find("drawer-trigger-cron").is_some());
    assert!(rt.find("drawer-trigger-tz").is_some());
    click_key(&mut rt, "drawer-stream-alerts.event");
    click_key(&mut rt, "drawer-backfill/segment1");
    let Some(id) = rt.state.loops_ui.drawer_loop.clone() else {
        panic!("missing drawer")
    };
    crate::ui::loops::state::edit_loop_field_and_check(
        &mut rt.state,
        &id,
        "item",
        Some("shared".into()),
    );
    let value = &rt.state.loops_ui.drafts.loops[&id].value;
    assert_eq!(value["item"], "shared");
    assert_eq!(value["trigger"]["on"], "alerts.event");
    assert_eq!(value["trigger"]["depth"], 1);
    assert_eq!(value["trigger"]["backfill"], true);
    assert!(value["trigger"].get("cron").is_none());

    click_key(&mut rt, "drawer-stream-alerts.tick");
    let value = &rt.state.loops_ui.drafts.loops[&id].value;
    assert_eq!(value["trigger"]["on"], "alerts.tick");
    assert!(value.get("item").is_none());
    assert!(value["trigger"].get("backfill").is_none());
}
