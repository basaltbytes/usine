use rune::{Key, KeyEvent, Mods, Runtime};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::LoopText;

use super::read_only::running_save;
use super::yaml::sent_in;
use super::{build_loops_runtime, click_key};
use crate::state::{AppState, Route};
use crate::ui::tests::shortcut;
use crate::ui::tests_layout::mount_scene;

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
fn drawer_keeps_unknown_option_fields_when_editing_check_and_priority() {
    use serde_json::json;
    use usine_rune_core::flow::read_flow_loop;

    let (mut rt, mut rx) = build_loops_runtime("loops");
    rt.set_paint_keep_strict(true);
    let id = "core/review";
    let (stored, flow) = rt
        .state
        .loops_ui
        .stored_loops
        .get_mut(id)
        .expect("review loop");
    stored.value["check"] = json!({"_tag": "None", "notify": true});
    stored.value["priority"] = json!({"_tag": "None", "queue": "fast"});
    *flow = read_flow_loop(id, &stored.value).expect("review loop with extra fields");
    rt.state.loops_ui.drawer_sections_open = [false, false, false, true, false];
    crate::ui::loops::open_loop_drawer(&mut rt.state, id);
    rt.invalidate();
    rt.frame(0.0);
    rt.settle_all();

    rt.click("drawer-check-input");
    rt.paste("usine/check");
    rt.frame(1.0 / 60.0);
    click_in_drawer(&mut rt, "drawer-priority-input");
    rt.paste("7");
    rt.frame(1.0 / 60.0);

    let mut draft = None;
    while let Ok(command) = rx.try_recv() {
        if let AppCommand::CheckLoopDraft { name, value, .. } = command
            && name == id
        {
            draft = value;
        }
    }
    let saved = draft.expect("edited loop sent for validation");
    assert_eq!(
        saved["check"],
        json!({"_tag": "Some", "value": "usine/check", "notify": true})
    );
    assert_eq!(
        saved["priority"],
        json!({"_tag": "Some", "value": 7, "queue": "fast"})
    );
    assert_eq!(rt.paint_keep_mismatches(), 0);
    assert!(rt.live_only_warnings().is_empty());
    assert!(rune::memo::region_warnings().is_empty());
}

#[test]
fn saving_yaml_clears_old_diagnostics_and_refreshes_the_form() {
    use crate::ui::loops::{DrawerEditorMode, actions::save_flow_changes};
    use usine_rune_core::api::types::{
        ConfigProblem, ConfigurationEntityKey, ConfigurationEntityView,
    };
    use usine_rune_core::commands::BackendEvent;
    use usine_rune_core::flow::EntitySaveFailure;

    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let id = "core/implement";
    let ui = &mut rt.state.loops_ui;
    ui.drawer_mode = DrawerEditorMode::Yaml;
    ui.yaml.edit.text.push_str("Add tests.");
    let text = ui.yaml.edit.text.clone();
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
        EntitySaveFailure::Failed {
            message: "Previous save failed".into(),
        },
    );
    assert!(ui.is_yaml_dirty());
    save_flow_changes(&mut rt.state);
    let request_id = running_save(&rt);
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::LoopTextSaved {
                request_id,
                project: "core".into(),
                name: id.into(),
                revision: 13,
                text: sent_in(13, &text),
            },
            tx,
        )
    });
    let ui = &rt.state.loops_ui;
    assert!(!ui.is_yaml_dirty());
    assert!(ui.problems_for_loop(id).is_empty());
    assert!(ui.save_errors.is_empty());

    let refreshed = format!("{text} Check formatting.");
    let mut value = ui.stored_loops[id].0.value.clone();
    value["body"] = format!("{}\nAdd tests. Check formatting.", ui.prompt_edit.text).into();
    let project = super::project_entity(&rt.state);
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::FlowProjectLoaded {
                project: "core".into(),
                error: None,
                head_number: 14,
                project_entity: Some(project),
                loop_entities: vec![ConfigurationEntityView {
                    key: ConfigurationEntityKey::new("loop", id),
                    value,
                    text: refreshed.clone(),
                    number: 14,
                    quarantine: None,
                    can: None,
                }],
            },
            tx,
        )
    });
    let ui = &rt.state.loops_ui;
    assert!(
        ui.prompt_edit
            .text
            .ends_with("Add tests. Check formatting.")
    );
    assert_eq!(ui.yaml.edit.text, refreshed);
    assert!(!ui.has_unsaved_changes());

    rt.state.loops_ui.yaml.edit.text.push_str(" Run lint.");
    save_flow_changes(&mut rt.state);
    assert!(
        std::iter::from_fn(|| rx.try_recv().ok()).any(|command| matches!(command,
            AppCommand::SaveLoopText { expected: 14, original_text, .. }
            if original_text == LoopText::Stored(refreshed.clone())
        ))
    );
}

#[test]
fn second_yaml_save_uses_the_acknowledged_revision_before_the_refresh() {
    use crate::ui::loops::{DrawerEditorMode, actions::save_flow_changes};
    use usine_rune_core::commands::BackendEvent;

    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    rt.state.loops_ui.drawer_mode = DrawerEditorMode::Yaml;
    let saved = format!("{}Add tests.", rt.state.loops_ui.yaml.edit.text);
    let next = format!("{saved} Check formatting.");
    rt.state.loops_ui.yaml.edit.text = saved.clone();
    save_flow_changes(&mut rt.state);
    rt.state.loops_ui.yaml.edit.text = next.clone();
    let request_id = running_save(&rt);
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::LoopTextSaved {
                request_id,
                project: "core".into(),
                name: "core/implement".into(),
                revision: 13,
                text: sent_in(13, &saved),
            },
            tx,
        );
        save_flow_changes(s);
    });
    assert!(
        std::iter::from_fn(|| rx.try_recv().ok()).any(|command| matches!(command,
            AppCommand::SaveLoopText { expected: 13, original_text, text, .. }
            if original_text == sent_in(13, &saved) && text == next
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
    rt.state.loops_ui.saving = None;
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
    click_key(&mut rt, "drawer-stream/segment2");
    assert!(rt.find("drawer-trigger-cron").is_some());
    assert!(rt.find("drawer-trigger-tz").is_some());
    click_key(&mut rt, "drawer-stream/segment3");
    // Catches a label in another color than that of the field above it.
    let elements = rt.elements();
    let color = |label: &str| {
        let mut texts = elements.iter();
        let text = texts.find(|e| e.text.as_deref() == Some(label) && e.path.contains("drawer"));
        text.unwrap_or_else(|| panic!("no label {label}"))
            .text_color
    };
    assert_eq!(color("Depth"), color("Runs on"));
    assert_eq!(color("Backfill"), color("Runs on"));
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

    click_key(&mut rt, "drawer-stream/segment4");
    let value = &rt.state.loops_ui.drafts.loops[&id].value;
    assert_eq!(value["trigger"]["on"], "alerts.tick");
    assert!(value.get("item").is_none());
    assert!(value["trigger"].get("backfill").is_none());
}

#[test]
fn primary_enter_validates_the_label_before_saving_the_flow() {
    let (mut rt, mut rx) = build_loops_runtime("loops-label-edit");
    crate::ui::loops::state::edit_loop_field_and_check(
        &mut rt.state,
        "core/implement",
        "body",
        Some("Updated prompt".into()),
    );
    click_key(&mut rt, "label-form-description");
    let submit = KeyEvent {
        key: Key::Enter,
        mods: Mods {
            cmd: true,
            ..Default::default()
        },
    };
    rt.paste("x".repeat(101));
    rt.key(submit.clone());
    rt.frame(0.1);
    assert!(rt.find("label-form-body").is_some());
    assert!(
        !std::iter::from_fn(|| rx.try_recv().ok())
            .any(|cmd| matches!(cmd, AppCommand::SaveFlowBatch { .. }))
    );
    rt.key(KeyEvent::from(Key::Command('a')));
    rt.paste("Ready to work");
    rt.key(submit);
    rt.frame(0.1);
    assert!(rt.find("label-form-body").is_none());
    assert!(std::iter::from_fn(|| rx.try_recv().ok()).any(|cmd| matches!(cmd,
        AppCommand::SaveFlowBatch { project, saves, .. } if project == "core"
            && saves.iter().any(|save| save.key.kind == "label")
            && saves.iter().any(|save| save.key.kind == "loop" && save.key.identifier == "core/implement")
    )));
}

#[test]
fn control_space_opens_payload_fields_in_expressions_and_both_prompt_editors() {
    use crate::ui::loops::state::{ApprovalMode, PayloadPickerTarget};
    for (field, section, target) in [
        ("drawer-condition-input", 0, PayloadPickerTarget::Condition),
        ("drawer-approval-cel", 3, PayloadPickerTarget::Approval),
        ("drawer-priority-input", 3, PayloadPickerTarget::Priority),
        ("drawer-prompt-editor", 1, PayloadPickerTarget::Prompt),
        ("writing-sheet-editor", 1, PayloadPickerTarget::Prompt),
    ] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        rt.update(|s, _| {
            s.capabilities = stream_capabilities();
            let ui = &mut s.loops_ui;
            ui.drawer_sections_open = [false; 5];
            ui.drawer_sections_open[section] = true;
            ui.approval_mode = ApprovalMode::Condition;
            ui.prompt_editing = true;
            ui.writing_sheet_open = field == "writing-sheet-editor";
        });
        rt.frame(0.1);
        rt.settle_all();
        rt.update(move |_, tx| tx.scroll_center_in_instant("loop-drawer-scroll", field));
        rt.frame(0.1);
        rt.click(field);
        while rx.try_recv().is_ok() {}
        rt.key(KeyEvent {
            key: Key::Text(" ".into()),
            mods: Mods {
                ctrl: true,
                ..Default::default()
            },
        });
        rt.frame(0.1);
        assert_eq!(
            rt.state.loops_ui.payload_picker_open,
            Some(target),
            "{field}"
        );
        let searches = rt
            .elements()
            .iter()
            .filter(|el| el.key.as_deref() == Some("payload-field-search"))
            .count();
        assert_eq!(searches, 1, "{field}");
        assert!(
            !std::iter::from_fn(|| rx.try_recv().ok())
                .any(|cmd| matches!(cmd, AppCommand::CheckLoopDraft { .. })),
            "opening fields edited {field}"
        );

        if field == "drawer-priority-input" {
            rt.click("payload-field-repo.name");
            assert!(std::iter::from_fn(|| rx.try_recv().ok()).any(|cmd| matches!(
                cmd, AppCommand::CheckLoopDraft { value: Some(value), .. }
                    if value["priority"]["_tag"] == "Some" && value["priority"]["value"] == "repo.name"
            )));
        }
    }
}

#[test]
fn condition_picker_waits_for_capabilities_and_inserts_a_filtered_plugin_field() {
    use serde_json::json;

    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    click_key(&mut rt, "drawer-condition-fields-btn");
    assert!(
        rt.accessibility_json()
            .to_string()
            .contains("Loading fields…")
    );
    assert!(rt.find("payload-field-search").is_none());

    rt.state.capabilities = serde_json::from_value(json!({"streams": [{
        "name": "alerts.event",
        "label": "Alerts",
        "environment": {
            "variables": [{"name": "item", "type": "Alert"}],
            "types": [{"name": "Alert", "fields": [
                {"name": "severity", "type": "int", "nullable": false},
                {"name": "resolved", "type": "bool", "nullable": false}
            ]}]
        }
    }]}))
    .expect("alerts stream");
    rt.invalidate();
    rt.frame(0.1);
    click_key(&mut rt, "drawer-stream/segment3");
    rt.state.loops_ui.condition_edit = rune::TextEdit::new("item.res");
    rt.state.loops_ui.condition_edit.set_caret(8);
    click_key(&mut rt, "drawer-condition-fields-btn");
    rt.settle_all();
    click_key(&mut rt, "payload-field-search");
    rt.paste("RES");
    rt.frame(0.1);
    rt.settle_all();
    assert!(rt.find("payload-field-item.severity").is_none());
    click_key(&mut rt, "payload-field-item.resolved");
    let mut draft = None;
    while let Ok(command) = rx.try_recv() {
        if let AppCommand::CheckLoopDraft { value, .. } = command {
            draft = value;
        }
    }
    let value = draft.expect("condition sent for validation");
    assert_eq!(value["trigger"]["on"], "alerts.event");
    assert_eq!(value["trigger"]["if"], "item.resolved");
}

#[test]
fn opening_a_label_closes_the_drawer_condition_picker() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    rt.state.capabilities = stream_capabilities();
    rt.invalidate();
    rt.frame(0.1);
    rt.click("drawer-condition-fields-btn");
    assert!(rt.find("payload-field-search").is_some());

    rt.click("flow-label-ready");
    assert!(rt.find("label-form-body").is_some());
    assert!(rt.find("payload-field-search").is_none());
}

#[test]
fn label_form_waits_for_streams_then_copies_a_field_without_editing_the_label() {
    let (mut rt, _rx) = build_loops_runtime("loops-label-edit");
    assert!(
        rt.accessibility_json()
            .to_string()
            .contains("Loading fields…")
    );
    assert!(rt.find("payload-field-search").is_none());

    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    rt.state.capabilities = stream_capabilities();
    rt.invalidate();
    rt.frame(0.1);
    rt.settle_all();
    rt.click("label-fields-test.ping");
    rt.settle_all();
    let (x, y) = rt.find("label-fields-test.ping").expect("stream choice");
    rt.wheel(x, y, -300.0);
    rt.frame(0.1);
    rt.click("payload-field-repo.owner");
    assert_eq!(
        clipboard.text().expect("copied field").as_str(),
        "repo.owner"
    );
    assert!(!rt.state.loops_ui.drafts.is_dirty());
}

fn stream_capabilities() -> usine_rune_core::api::types::ConfigurationCapabilitiesView {
    serde_json::from_str(include_str!("../../../tests/fixtures/capabilities.json"))
        .expect("stream capabilities")
}

#[test]
fn repository_selector_copies_a_field_without_changing_the_loop() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    rt.state.capabilities = stream_capabilities();
    rt.state.loops_ui.drawer_sections_open = [false, false, false, true, false];
    rt.invalidate();
    rt.frame(0.1);
    // The button sits below the fold of the drawer.
    let (x, y) = rt.find("flow-loop-drawer").expect("loop drawer");
    rt.wheel(x, y, -240.0);
    rt.frame(0.1);
    rt.click("drawer-selector-fields-btn");
    let (x, y) = rt.find("drawer-selector-fields-btn").expect("field button");
    rt.wheel(x, y, -300.0);
    rt.frame(0.1);
    rt.click("payload-field-repo.name");
    assert_eq!(
        clipboard.text().expect("copied field").as_str(),
        "repo.name"
    );
    assert!(!rt.state.loops_ui.drafts.is_dirty());
}

#[test]
fn prompt_picker_inserts_a_nested_field_as_a_template_expression() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    rt.state.capabilities = stream_capabilities();
    rt.state.loops_ui.drawer_sections_open = [false, true, false, false, false];
    rt.state.loops_ui.prompt_edit = rune::TextEdit::default();
    rt.invalidate();
    rt.frame(0.1);
    rt.click("drawer-prompt-fields-btn");
    rt.click("payload-field-search");
    rt.paste("nodes[0].name");
    rt.frame(0.1);
    rt.click("payload-field-item.labels.nodes[0].name");
    assert!(std::iter::from_fn(|| rx.try_recv().ok()).any(|command| matches!(command,
        AppCommand::CheckLoopDraft { value: Some(value), .. } if value["body"] == "{{ item.labels.nodes[0].name }}"
    )));
}

pub(super) fn click_in_drawer(rt: &mut Runtime<AppState>, key: &str) {
    rt.update(|_, tx| tx.scroll_center_in_instant("loop-drawer-scroll", key));
    rt.frame(1.0 / 60.0);
    click_key(rt, key);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

#[test]
fn page_shortcuts_work_once_an_outcome_form_is_out_of_sight() {
    type Hide = fn(&mut Runtime<AppState>);
    let hides: [(&str, Hide); 6] = [
        ("YAML", |rt| click_key(rt, "drawer-mode-seg/segment1")),
        ("the list", |rt| click_key(rt, "loops-view-switch/segment1")),
        ("the list, after a discard", |rt| {
            click_in_drawer(rt, "drawer-trig-without-rm-blocked");
            click_key(rt, "loops-view-switch/segment1");
            click_key(rt, "leave-guard-discard-btn");
        }),
        ("Edit as text", |rt| {
            click_key(rt, "drawer-actions-btn");
            rt.settle_all();
            rt.frame(1.0 / 60.0);
            click_key(rt, "drawer-actions-menu-item-edit");
        }),
        ("a folded section", |rt| {
            click_in_drawer(rt, "drawer-section-toggle-2")
        }),
        ("a deleted loop", |rt| {
            rt.state.loops_ui.handle_loop_deleted("core", "core/review");
            rt.invalidate();
            rt.frame(1.0 / 60.0);
        }),
    ];
    for (name, hide) in hides {
        let (mut rt, _rx) = build_loops_runtime("loops");
        crate::ui::loops::state::open_loop_drawer(&mut rt.state, "core/review");
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        click_in_drawer(&mut rt, "drawer-add-outcome-btn");
        assert!(rt.find("outcome-form").is_some(), "{name}");
        let press_overview = |rt: &mut Runtime<AppState>| {
            rt.key(crate::ui::tests::shifted('o'));
            rt.frame(1.0 / 60.0);
        };
        press_overview(&mut rt);
        assert_ne!(rt.state.route, Route::Overview, "{name}");
        hide(&mut rt);
        rt.settle_all();
        assert!(rt.find("outcome-form").is_none(), "{name}");
        press_overview(&mut rt);
        assert_eq!(rt.state.route, Route::Overview, "{name}");
    }
}

/// Catches a control that goes dead beside an open form: only keys wait for it.
#[test]
fn a_press_works_beside_an_open_outcome_form() {
    for control in ["status-running", "nav-overview", "toolbar-palette"] {
        let (mut rt, _rx) = build_loops_runtime("loops");
        crate::ui::loops::state::open_loop_drawer(&mut rt.state, "core/review");
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        click_in_drawer(&mut rt, "drawer-add-outcome-btn");
        assert!(crate::ui::loops::form_open(&rt.state));
        rt.key(shortcut('k'));
        rt.key(shortcut('1'));
        assert!(!rt.state.palette_open && rt.state.route != Route::Overview);
        click_key(&mut rt, control);
        if control == "toolbar-palette" {
            assert!(rt.state.palette_open);
        } else {
            assert_eq!(rt.state.route, Route::Overview, "{control}");
        }
    }
}

#[test]
fn a_half_typed_outcome_comes_back_from_the_yaml_and_the_list() {
    for control in ["drawer-mode-seg", "loops-view-switch"] {
        let (mut rt, _rx) = build_loops_runtime("loops");
        crate::ui::loops::state::open_loop_drawer(&mut rt.state, "core/review");
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        click_in_drawer(&mut rt, "drawer-add-outcome-btn");
        click_in_drawer(&mut rt, "outcome-form-name");
        rt.paste("half-typed");
        rt.frame(1.0 / 60.0);
        for segment in ["segment1", "segment0"] {
            click_key(&mut rt, &format!("{control}/{segment}"));
            rt.settle_all();
            rt.frame(1.0 / 60.0);
            let shown = rt.find("outcome-form").is_some();
            assert_eq!(shown, segment == "segment0", "{control}");
        }
        let elements = rt.elements();
        let typed = elements
            .iter()
            .any(|e| e.text.as_deref() == Some("half-typed"));
        assert!(typed, "{control}");
    }
}

/// Catches a drawer over the schedule loops or the flow, zoom buttons over a label, and a flow that
/// starts lower although the zoom buttons cover nothing.
#[test]
fn an_open_drawer_covers_no_loop_and_the_zoom_buttons_cover_no_label() {
    let right = |[x, _, w, _]: [f32; 4]| x + w;
    let bottom = |[_, y, _, h]: [f32; 4]| y + h;
    // In the wide window, a loop is below the zoom buttons, but not under them.
    for (size, top_margin) in [((960.0, 620.0), 52.0), ((1300.0, 860.0), 24.0)] {
        let (mut rt, _rx) = mount_scene("loops-drawer", size, |_| {});
        for fitted in [false, true] {
            if fitted {
                click_key(&mut rt, "flow-zoom-fit");
                rt.settle_all();
            }
            let context = format!("{size:?}, fitted: {fitted}");
            let elements = rt.elements();
            let rect = |key: &str| rt.presented(key).expect(key).0;
            let drawer = rect("flow-loop-drawer");
            assert!(bottom(drawer) <= rect("flow-bottom-strips")[1], "{context}");

            let zoom_buttons = rect("flow-hud");
            let nodes = elements
                .iter()
                .filter(|e| e.path.contains("flow-world/") && e.text.is_some());
            for node in nodes {
                let covered =
                    node.rect[0] < right(zoom_buttons) && node.rect[1] < bottom(zoom_buttons);
                assert!(!covered, "{:?} at {context}", node.text);
                assert!(
                    right(node.rect) <= drawer[0],
                    "{:?} at {context}",
                    node.text
                );
            }
            let top = rect("flow-label-ready")[1] - rect("flow-stage")[1];
            assert_eq!(top, top_margin, "{context}");
        }

        click_key(&mut rt, "loop-strip-core/nightly-audit");
        assert_eq!(
            rt.state.loops_ui.drawer_loop.as_deref(),
            Some("core/nightly-audit")
        );
    }
}
