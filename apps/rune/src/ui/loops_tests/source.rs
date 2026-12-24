//! The source editor of a loop, beside the editor of the settings pages.

use rune::{Runtime, TextEdit, Tx};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    ConfigProblem, ConfigurationDraftView, ConfigurationEntityKey, ConfigurationEntityView,
    EntityConfigProblem,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, ConfigurationWriteError};

use super::{build_loops_runtime, click_key};
use crate::state::{AppState, EditorSlot, EntityEditorState, Route};
use crate::ui::settings::editor::{dispatch_entity_save, poll_draft};

const LOOP: &str = "core/implement";
const AGENT: &str = "coding-agent";
const LOOP_EDIT: &str = "---\nagent: coding-agent\n---\nEdited loop.";
const AGENT_EDIT: &str = "---\nharness: primary-harness\n---\nEdited agent.";
const SAVE: &str = "entity-save-loop-core_implement";
const TEXTAREA: &str = "entity-source-textarea-loop-core_implement";

fn edit(ed: &mut EntityEditorState, text: &str) {
    ed.source_input = TextEdit::new(text);
    ed.changed();
}

/// Opens the source of a loop with unsaved edits, while an agent has unsaved edits too.
fn both_edited() -> (Runtime<AppState>, UnboundedReceiver<AppCommand>) {
    let (mut rt, rx) = build_loops_runtime("loops-source");
    rt.update(|s, _| {
        edit(&mut s.loops_ui.source, LOOP_EDIT);
        let ed = &mut s.entity_editor;
        ed.open_for("agent", AGENT, true);
        ed.loading = false;
        ed.text_mode = true;
        ed.entity = Some(ConfigurationEntityView {
            key: ConfigurationEntityKey::new("agent", AGENT),
            value: Value::Null,
            text: "Stored agent.".into(),
            number: 7,
            quarantine: None,
            can: None,
        });
        edit(ed, AGENT_EDIT);
    });
    rt.frame(0.1);
    (rt, rx)
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|s, tx| s.apply_backend_event(event, tx));
    rt.frame(0.1);
}

fn saved(kind: &str, identifier: &str) -> BackendEvent {
    BackendEvent::ConfigurationEntitySaved {
        kind: kind.into(),
        identifier: identifier.into(),
        result: Ok(serde_json::from_value(json!({ "number": 43 })).unwrap()),
    }
}

fn save_agent(rt: &mut Runtime<AppState>) {
    rt.update(|s, _| dispatch_entity_save(s, "agent", AGENT, None, Some(AGENT_EDIT.into())));
}

/// Catches a save result that goes to the editor that didn't save.
#[test]
fn a_save_changes_only_the_editor_that_holds_the_entity() {
    let (mut rt, _rx) = both_edited();
    click_key(&mut rt, SAVE);
    assert!(rt.state.loops_ui.source.saving);
    assert!(!rt.state.entity_editor.saving);
    apply(&mut rt, saved("loop", LOOP));
    assert!(rt.find(TEXTAREA).is_none());
    assert!(rt.state.entity_editor.has_unsaved_changes());
    assert_eq!(rt.state.entity_editor.source_input.text, AGENT_EDIT);

    let (mut rt, _rx) = both_edited();
    save_agent(&mut rt);
    assert!(!rt.state.loops_ui.source.saving);
    apply(&mut rt, saved("agent", AGENT));
    assert!(!rt.state.entity_editor.dirty);
    assert!(!rt.state.entity_editor.saving);
    assert!(rt.find(TEXTAREA).is_some());
    assert!(rt.state.loops_ui.source.has_unsaved_changes());
    assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);
}

/// Catches an editor that shows the step of a save that it didn't start.
#[test]
fn an_editor_shows_only_the_step_of_its_own_save() {
    let (mut rt, _rx) = both_edited();
    click_key(&mut rt, SAVE);
    save_agent(&mut rt);
    let save = rt.state.entity_editor.save_id.clone().unwrap();
    let writes = json!([{ "save": save, "expected": 7, "step": "worker-preflight" }]);
    apply(
        &mut rt,
        BackendEvent::ConfigurationWritesLoaded(serde_json::from_value(writes).unwrap()),
    );
    let step = |slot| rt.state.editor(slot).save_progress.as_deref();
    assert_eq!(step(EditorSlot::Settings), Some("worker-preflight"));
    assert_eq!(step(EditorSlot::LoopSource), None);
}

/// Catches a refused save that drops the text, or that reports the error in another editor.
#[test]
fn a_refused_save_keeps_the_text_and_shows_the_error_in_the_source() {
    let (mut rt, _rx) = both_edited();
    click_key(&mut rt, SAVE);
    apply(
        &mut rt,
        BackendEvent::ConfigurationEntitySaved {
            kind: "loop".into(),
            identifier: LOOP.into(),
            result: Err(ConfigurationWriteError::ConfigurationInvalid {
                message: "Invalid loop configuration".into(),
                problems: vec![EntityConfigProblem {
                    entity: ConfigurationEntityKey::new("loop", LOOP),
                    path: vec![json!("trigger")],
                    message: "The trigger is missing".into(),
                    expression: None,
                    position: None,
                }],
            }),
        },
    );
    assert!(rt.find("entity-invalid-card-loop-core_implement").is_some());
    assert!(rt.find(TEXTAREA).is_some());
    assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);
    assert!(rt.state.loops_ui.source.has_unsaved_changes());
    assert!(rt.state.entity_editor.write_error.is_none());
}

/// Catches a source that stays open after the operator leaves **Loops**.
#[test]
fn leaving_loops_with_an_edited_source_asks_first_and_discard_closes_it() {
    let (mut rt, _rx) = build_loops_runtime("loops-source");
    let loops = rt.state.route.clone();
    rt.update(|s, _| {
        edit(&mut s.loops_ui.source, LOOP_EDIT);
        s.request_navigate(Route::Overview);
    });
    rt.frame(0.1);
    assert_eq!(rt.state.route, loops);
    click_key(&mut rt, "entity-leave-guard-stay-btn");
    assert_eq!(rt.state.route, loops);
    assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);

    rt.update(|s, _| s.request_navigate(Route::Overview));
    rt.frame(0.1);
    click_key(&mut rt, "entity-leave-guard-discard-btn");
    assert_eq!(rt.state.route, Route::Overview);

    rt.update(|s, _| s.request_navigate(loops.clone()));
    rt.frame(0.1);
    rt.settle_all();
    assert_eq!(rt.state.route, loops);
    assert!(rt.find(TEXTAREA).is_none());
    assert!(rt.find("flow-loop-node-core/implement").is_some());
}

/// Catches a check applied to the editor that is open instead of the one that asked for it.
#[test]
fn a_check_that_ends_after_another_entity_opened_changes_neither_editor() {
    let (mut rt, mut rx) = both_edited();
    let mut check = |rt: &mut Runtime<AppState>, now: f64| {
        poll_draft(&mut rt.state, now, &mut Tx::at(now));
        poll_draft(&mut rt.state, now + 0.4, &mut Tx::at(now + 0.4));
        std::iter::from_fn(|| rx.try_recv().ok())
            .filter_map(|cmd| match cmd {
                AppCommand::CheckConfigurationDraft {
                    request,
                    identifier,
                    ..
                } => Some((identifier, request)),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    let checked = |rt: &mut Runtime<AppState>, request: &str| {
        let result = Ok(ConfigurationDraftView {
            key: ConfigurationEntityKey::new("loop", LOOP),
            value: Value::Null,
            text: String::new(),
            problems: vec![ConfigProblem {
                message: "Incomplete sequence".into(),
                ..Default::default()
            }],
        });
        apply(
            rt,
            BackendEvent::ConfigurationDraftChecked {
                request: request.into(),
                result,
            },
        );
    };
    let problems = |rt: &Runtime<AppState>| {
        [EditorSlot::LoopSource, EditorSlot::Settings]
            .map(|slot| rt.state.editor(slot).draft_problems.len())
    };

    let late = check(&mut rt, 1.0);
    assert_eq!(late.len(), 2);
    for (ed, kind, identifier) in [
        (&mut rt.state.loops_ui.source, "loop", "core/review"),
        (&mut rt.state.entity_editor, "agent", "reviewer-agent"),
    ] {
        ed.open_for(kind, identifier, true);
        ed.text_mode = true;
        edit(ed, "Another entity.");
    }
    let current = check(&mut rt, 2.0);
    for (_, request) in &late {
        checked(&mut rt, request);
    }
    assert_eq!(problems(&rt), [0, 0]);

    let (_, request) = current.iter().find(|(id, _)| id == "core/review").unwrap();
    checked(&mut rt, request);
    assert_eq!(problems(&rt), [1, 0]);
}
