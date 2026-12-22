//! Agent and worker pages: content in the middle, properties in the inspector.

use rune::{Key, KeyEvent, Mods, Runtime};
use usine_rune_core::api::types::{Can, ConfigurationEntityCan, Message};
use usine_rune_core::commands::AppCommand;

use super::{build_scene_runtime, collect_visible_text};
use crate::state::{AppState, Route};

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

    click(&mut rt, "agent-model-input-coding-agent");
    rt.paste("-next");
    refresh(&mut rt);
    assert!(rt.find("entity-save-agent-coding-agent").is_some());

    rt.key(chord(Key::Enter, false));
    rt.frame(1.0 / 60.0);
    let saved = std::iter::from_fn(|| rx.try_recv().ok()).find_map(|cmd| match cmd {
        AppCommand::SaveConfigurationEntity { replacement, .. } => replacement.value,
        _ => None,
    });
    let model = saved.expect("saved agent")["model"].clone();
    assert!(
        model.as_str().is_some_and(|m| m.contains("-next")),
        "{model}"
    );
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
    rt.state.navigate(worker);
    refresh(&mut rt);
    assert_eq!(width(&rt, "inspector"), 360.0);

    rt.key(chord(Key::Command('i'), true));
    refresh(&mut rt);
    assert_eq!(width(&rt, "inspector"), 0.0);
    rt.state.navigate(Route::AgentDetail {
        agent: "coding-agent".into(),
    });
    refresh(&mut rt);
    assert_eq!(width(&rt, "inspector"), 0.0);
    click(&mut rt, "inspector-toggle");
    assert_eq!(width(&rt, "inspector"), 360.0);
}

#[test]
fn an_open_source_takes_no_form_edits_that_saving_would_drop() {
    let (mut rt, _rx) = build_scene_runtime("agent-detail");
    assert!(rt.find("agent-model-input-coding-agent").is_some());
    rt.state.entity_editor.text_mode = true;
    refresh(&mut rt);
    assert!(
        rt.find("entity-source-textarea-agent-coding-agent")
            .is_some()
    );
    assert!(rt.find("agent-model-input-coding-agent").is_none());
}

#[test]
fn used_by_names_the_project_and_opens_the_loop() {
    let (mut rt, _rx) = build_scene_runtime("agent-detail");
    let texts = collect_visible_text(&rt);
    assert!(texts.iter().any(|t| t == "Core / implement"), "{texts:?}");
    click(&mut rt, "agent-ref-loop-coding-agent-0");
    assert_eq!(rt.state.selected_loop.as_deref(), Some("core/implement"));
    assert_eq!(
        rt.state.route,
        Route::Loops {
            project: "core".into()
        }
    );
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
        "agent-model-input-coding-agent",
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
