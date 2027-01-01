//! Agent and worker pages: content in the middle, properties in the inspector.

use rune::{ElementInfo, Key, KeyEvent, Mods, Runtime, rune_json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{Can, ConfigurationEntityCan, Message};
use usine_rune_core::commands::{AppCommand, BackendEvent, ConfigurationWriteError};

use super::{build_scene_runtime, collect_visible_text};
use crate::state::{AppState, Route};
use crate::ui::tests::open_page;
use crate::ui::tests_design::keyed;
use crate::ui::tests_layout::mount_scene;

fn refresh(rt: &mut Runtime<AppState>) {
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    rt.click(key);
    refresh(rt);
}

fn width(rt: &Runtime<AppState>, key: &str) -> f32 {
    rt.presented(key)
        .unwrap_or_else(|| panic!("missing {key}"))
        .0[2]
}

fn chord(key: Key, alt: bool) -> KeyEvent {
    KeyEvent {
        key,
        mods: Mods {
            cmd: true,
            alt,
            ..Mods::default()
        },
    }
}

#[test]
fn primary_enter_in_an_inspector_field_saves_the_agent() {
    let (mut rt, mut rx) = build_scene_runtime("agent-detail");
    while rx.try_recv().is_ok() {}
    assert!(rt.find("entity-save-agent-coding-agent").is_none());

    click(&mut rt, "agent-effort-input-coding-agent");
    rt.paste("-next");
    refresh(&mut rt);
    assert!(rt.find("entity-save-agent-coding-agent").is_some());

    rt.key(chord(Key::Enter, false));
    rt.frame(1.0 / 60.0);
    let saved = std::iter::from_fn(|| rx.try_recv().ok()).find_map(|cmd| match cmd {
        AppCommand::SaveConfigurationEntity { replacement, .. } => replacement.value,
        _ => None,
    });
    let effort = saved.expect("saved agent")["effort"].clone();
    assert!(
        effort.as_str().is_some_and(|e| e.contains("-next")),
        "{effort}"
    );
}

/// Confirms the deletion of the open entity, and returns the event for the server's refusal.
fn confirm_deletion(
    rt: &mut Runtime<AppState>,
    rx: &mut UnboundedReceiver<AppCommand>,
    entity: &str,
) -> BackendEvent {
    while rx.try_recv().is_ok() {}
    click(rt, &format!("entity-delete-confirm-{entity}"));
    let Ok(AppCommand::DeleteConfigurationEntity {
        kind,
        identifier,
        write,
    }) = rx.try_recv()
    else {
        panic!("expected the deletion of {entity}");
    };
    BackendEvent::ConfigurationEntityDeleted {
        kind,
        identifier,
        save: write.save,
        result: Err(ConfigurationWriteError::offline("Connection reset")),
    }
}

/// Catches a page that takes text while its deletion is pending, which the deletion then erases,
/// and a page that stays locked after the server refuses the deletion.
#[test]
fn a_pending_deletion_locks_the_form_and_the_source() {
    for (field, text_mode) in [
        ("agent-effort-input-coding-agent", false),
        ("agent-persona-textarea-coding-agent", false),
        ("entity-source-textarea-agent-coding-agent", true),
    ] {
        let (mut rt, mut rx) = mount_scene("agent-detail", (1360.0, 1300.0), |_| {});
        rt.state.entity_editor.text_mode = text_mode;
        refresh(&mut rt);
        click(&mut rt, "entity-delete-arm-agent-coding-agent");
        let refused = confirm_deletion(&mut rt, &mut rx, "agent-coding-agent");

        click(&mut rt, field);
        rt.paste("late text");
        refresh(&mut rt);
        assert!(!rt.state.entity_editor.dirty, "{field} took text");

        rt.update(|s, tx| s.apply_backend_event(refused, tx));
        refresh(&mut rt);
        click(&mut rt, field);
        rt.paste("late text");
        refresh(&mut rt);
        assert!(rt.state.entity_editor.dirty, "{field} stayed locked");
    }
}

/// Catches a provider suggestion that fills in a field while the worker's deletion is pending, and
/// one that stays locked after the server refuses the deletion.
#[test]
fn a_pending_deletion_locks_the_provider_suggestions() {
    for (kind, suggestion) in [
        (1, "worker-gw-prov-sug-eu-hetzner-1-1"),
        (1, "worker-prov-apikey-sug-eu-hetzner-1-1"),
        (2, "worker-cf-prov-sug-eu-hetzner-1-1"),
    ] {
        let (mut rt, mut rx) = mount_scene("worker-detail", (1360.0, 4000.0), |_| {});
        click(&mut rt, &format!("worker-kind-eu-hetzner-1/segment{kind}"));
        click(&mut rt, "entity-delete-arm-worker-eu-hetzner-1");
        let refused = confirm_deletion(&mut rt, &mut rx, "worker-eu-hetzner-1");
        let filled = |rt: &Runtime<AppState>| {
            let ed = &rt.state.entity_editor;
            ed.form_value.to_string().contains("cloud-provider")
                || ed.form_inputs.values().any(|i| i.text == "cloud-provider")
        };

        click(&mut rt, suggestion);
        assert!(!filled(&rt), "{suggestion} changed the form");

        rt.update(|s, tx| s.apply_backend_event(refused, tx));
        refresh(&mut rt);
        click(&mut rt, suggestion);
        assert!(filled(&rt), "{suggestion} stayed locked");
    }
}

#[test]
fn dragging_and_hiding_the_inspector_carries_over_to_the_next_page() {
    let (mut rt, _rx) = build_scene_runtime("agent-detail");
    assert_eq!(width(&rt, "inspector"), 320.0);

    let (x, y) = rt.find("inspector-grip").expect("resize grip");
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_move(x - 40.0, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_up(x - 40.0, y);
    refresh(&mut rt);
    assert_eq!(width(&rt, "inspector"), 360.0);

    let worker = Route::WorkerDetail {
        worker: "eu-hetzner-1".into(),
    };
    open_page(&mut rt.state, worker);
    refresh(&mut rt);
    assert_eq!(width(&rt, "inspector"), 360.0);

    rt.key(chord(Key::Command('i'), true));
    refresh(&mut rt);
    assert_eq!(width(&rt, "inspector"), 0.0);
    open_page(
        &mut rt.state,
        Route::AgentDetail {
            agent: "coding-agent".into(),
        },
    );
    refresh(&mut rt);
    assert_eq!(width(&rt, "inspector"), 0.0);
    click(&mut rt, "inspector-toggle");
    assert_eq!(width(&rt, "inspector"), 360.0);
}

#[test]
fn dragging_an_inspector_that_the_window_squeezes_moves_its_edge_at_once() {
    let (mut rt, _rx) = mount_scene("agent-detail", (1016.0, 620.0), |_| {});
    let start = width(&rt, "inspector");
    assert!(start < 320.0, "{start}");
    let reported = |rt: &Runtime<AppState>| {
        fn find(node: &rune_json::Value) -> Option<f64> {
            if node["name"] == "Resize inspector" {
                return node["range"][0].as_f64();
            }
            node["children"].as_array()?.iter().find_map(find)
        }
        find(&rt.accessibility_json()).expect("grip value") as f32
    };
    assert_eq!(reported(&rt), start);

    let (x, y) = rt.find("inspector-grip").expect("resize grip");
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_move(x + 20.0, y);
    rt.frame(1.0 / 60.0);
    rt.pointer_up(x + 20.0, y);
    refresh(&mut rt);
    assert_eq!(width(&rt, "inspector"), start - 20.0);
    assert_eq!(reported(&rt), start - 20.0);
}

#[test]
fn a_closed_inspector_takes_no_focus_and_no_keys() {
    let (mut rt, _rx) = build_scene_runtime("agent-detail");
    click(&mut rt, "agent-effort-input-coding-agent");
    rt.key(chord(Key::Command('i'), true));
    refresh(&mut rt);
    rt.key(KeyEvent::from(Key::Text("x".to_owned())));
    refresh(&mut rt);
    assert!(
        !rt.state.entity_editor.dirty,
        "typing changed a hidden field"
    );

    for _ in 0..80 {
        rt.key(KeyEvent::from(Key::Tab));
        rt.frame(1.0 / 60.0);
        let focused = rt.elements().into_iter().find(|e| e.focused);
        let path = focused.map(|e| e.path).unwrap_or_default();
        assert!(!path.contains("/inspector/"), "{path}");
    }
}

#[test]
fn an_edit_can_be_discarded_while_the_inspector_is_closed() {
    let (mut rt, _rx) = build_scene_runtime("agent-detail-unsaved");
    click(&mut rt, "inspector-toggle");
    assert!(
        rt.find("entity-commit-message-agent-coding-agent")
            .is_some()
    );
    click(&mut rt, "entity-discard-agent-coding-agent");
    assert!(!rt.state.entity_editor.dirty);
}

/// The items that say which document is open, from the path to who changed it.
fn identity_items(elements: &[ElementInfo]) -> Vec<&ElementInfo> {
    let identity = elements
        .iter()
        .position(|e| e.key.as_deref() == Some("document-identity"));
    elements.iter().filter(|e| e.parent == identity).collect()
}

fn shows_whole(item: &ElementInfo) -> bool {
    item.visible[2] >= item.rect[2] - 0.5 && item.visible[3] >= item.rect[3] - 0.5
}

#[test]
fn a_narrow_header_drops_whole_items_before_it_cuts_the_file_name() {
    for (scene, name) in [
        ("agent-detail", "coding-agent.md"),
        ("agent-detail-unsaved", "coding-agent.md"),
        ("worker-detail", "eu-hetzner-1"),
    ] {
        for width in [960.0, 1000.0, 1030.0, 1060.0, 1090.0] {
            let (rt, _rx) = mount_scene(scene, (width, 620.0), |_| {});
            let elements = rt.elements();
            let path = keyed(&elements, "document-path");
            let font = rt.state.theme.mono_table();
            let (needed, _) = rune::text::measure(&format!("…{name}"), &[], font, None);
            assert!(
                path.visible[2] >= needed,
                "{scene} at {width} cuts {name}: {:?} of {needed}",
                path.visible
            );
            for item in identity_items(&elements) {
                assert!(
                    item.visible[2] * item.visible[3] <= 0.0 || shows_whole(item),
                    "{scene} at {width} cuts {}: {:?} of {:?}",
                    item.path,
                    item.visible,
                    item.rect
                );
            }
        }
    }
}

#[test]
fn read_only_worker_facts_do_not_overlap() {
    for size in [(1360.0, 860.0), (960.0, 620.0)] {
        for worker in ["eu-hetzner-1", "edge-sandbox-1"] {
            let (mut rt, _rx) = mount_scene("workers", size, |_| {});
            open_page(
                &mut rt.state,
                Route::WorkerDetail {
                    worker: worker.into(),
                },
            );
            refresh(&mut rt);
            let texts: Vec<_> = rt
                .elements()
                .into_iter()
                .filter(|e| e.path.contains("/inspector/") && e.text.is_some())
                .collect();
            assert!(
                texts
                    .iter()
                    .any(|e| { e.text.as_deref() == Some("Max concurrent attempts") })
            );
            for (i, a) in texts.iter().enumerate() {
                for b in &texts[i + 1..] {
                    let apart = |axis: usize| {
                        a.rect[axis] + a.rect[axis + 2] <= b.rect[axis] + 0.5
                            || b.rect[axis] + b.rect[axis + 2] <= a.rect[axis] + 0.5
                    };
                    assert!(
                        apart(0) || apart(1),
                        "{worker} {size:?}: {:?} is drawn over {:?}",
                        a.text,
                        b.text
                    );
                }
            }
        }
    }
}

#[test]
fn segmented_switches_report_their_selection() {
    let (rt, _rx) = build_scene_runtime("agent-detail");
    let mut selected = Vec::new();
    fn collect(node: &rune_json::Value, out: &mut Vec<String>) {
        if node["role"] == "radio-button"
            && node["states"]
                .as_array()
                .is_some_and(|s| s.contains(&"checked".into()))
        {
            out.push(node["name"].as_str().unwrap_or_default().to_owned());
        }
        for child in node["children"].as_array().into_iter().flatten() {
            collect(child, out);
        }
    }
    collect(&rt.accessibility_json(), &mut selected);
    for name in ["Persona prompt", "Primary Harness"] {
        assert!(selected.iter().any(|s| s == name), "{name}: {selected:?}");
    }
}

#[test]
fn an_open_source_takes_no_form_edits_that_saving_would_drop() {
    let (mut rt, _rx) = build_scene_runtime("agent-detail");
    assert!(rt.find("agent-model-coding-agent-trigger").is_some());
    rt.state.entity_editor.text_mode = true;
    refresh(&mut rt);
    assert!(
        rt.find("entity-source-textarea-agent-coding-agent")
            .is_some()
    );
    assert!(rt.find("agent-model-coding-agent-trigger").is_none());
}

#[test]
fn used_by_names_the_project_and_opens_the_loop() {
    let (mut rt, _rx) = mount_scene("agent-detail", (1360.0, 1000.0), |_| {});
    let texts = collect_visible_text(&rt);
    assert!(texts.iter().any(|t| t == "Core / implement"), "{texts:?}");
    click(&mut rt, "agent-ref-loop-coding-agent-0");
    assert_eq!(
        rt.state.loops_ui.drawer_loop.as_deref(),
        Some("core/implement")
    );
    assert_eq!(
        rt.state.route,
        Route::Loops {
            project: "core".into()
        }
    );
}

/// The accessible names of the images in the tree.
fn image_names(node: &rune_json::Value, out: &mut Vec<String>) {
    if node["role"] == "image" {
        out.push(node["name"].as_str().unwrap_or_default().to_owned());
    }
    for child in node["children"].as_array().into_iter().flatten() {
        image_names(child, out);
    }
}

#[test]
fn an_agent_whose_models_no_worker_offers_has_the_servers_sentences_in_the_list_and_inspector() {
    const SENTENCES: [&str; 2] = [
        "No connected worker offers primary-model-v2. Checked: local, eu-hetzner-1.",
        "No connected worker offers primary-model-mini. Checked: local, eu-hetzner-1.",
    ];
    let (mut rt, _rx) = build_scene_runtime("agent-model-warning");
    let mut images = Vec::new();
    image_names(&rt.accessibility_json(), &mut images);
    assert!(images.contains(&SENTENCES.join(" ")), "{images:?}");
    assert!(rt.find("agent-model-warning-reviewer-agent").is_none());
    let (x, y) = rt
        .find("agent-model-warning-coding-agent")
        .expect("the agent's mark");
    rt.pointer_move(x, y);
    // The first frame starts the tooltip's delay, and the second one ends it.
    rt.frame(1.0 / 60.0);
    rt.frame(1.0);
    let tooltip = rt.help_tooltip().map(|(text, _)| text.to_owned());
    assert_eq!(tooltip, Some(SENTENCES.join(" ")));

    click(&mut rt, "agent-row-coding-agent");
    let texts = collect_visible_text(&rt);
    assert!(texts.contains(&SENTENCES.join("\n")), "{texts:?}");

    open_page(
        &mut rt.state,
        Route::AgentDetail {
            agent: "reviewer-agent".into(),
        },
    );
    refresh(&mut rt);
    assert!(rt.find("agent-model-warning").is_none());
}

#[test]
fn a_refused_agent_stays_readable_without_controls_the_server_refuses() {
    let (mut rt, _rx) = build_scene_runtime("agent-detail");
    let entity = rt.state.entity_editor.entity.as_mut().expect("agent");
    entity.can = Some(ConfigurationEntityCan {
        replace_configuration_entity: Can::refused(Message::default()),
        ..ConfigurationEntityCan::default()
    });
    refresh(&mut rt);
    let texts = collect_visible_text(&rt);
    for shown in [
        "Implement changes cleanly",
        "primary-model-v2",
        "Core / implement",
    ] {
        assert!(texts.iter().any(|t| t.contains(shown)), "{shown} {texts:?}");
    }
    for key in [
        "agent-persona-textarea-coding-agent",
        "agent-model-coding-agent-trigger",
        "entity-view-agent-coding-agent",
    ] {
        assert!(rt.find(key).is_none(), "{key}");
    }
}

#[test]
fn a_worker_lists_only_its_own_attempts() {
    let (mut rt, _rx) = build_scene_runtime("worker-detail");
    let mut elsewhere = rt.state.desk.running[0].clone();
    elsewhere.run.id = "run-elsewhere".into();
    elsewhere.attempt.worker = "local-worker".into();
    rt.state.desk.running.push(elsewhere);
    refresh(&mut rt);
    assert!(rt.find("worker-attempt-run-elsewhere").is_none());
    click(&mut rt, "worker-attempt-run-142");
    let drawer = rt.state.run_drawer.as_ref().expect("run drawer");
    assert_eq!(drawer.run_id, "run-142");
}
