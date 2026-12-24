//! The source editor of a loop, beside the editor of the settings pages.

use rune::{Key, KeyEvent, Runtime, TextEdit, Tx};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    ConfigProblem, ConfigurationDraftView, ConfigurationEntityKey, ConfigurationEntityView,
    ConfigurationReplacement, EntityConfigProblem, FactoryOverview,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, ConfigurationWriteError};

use super::{build_loops_runtime, click_key};
use crate::state::{AppState, EditorSlot, EntityEditorState, PendingConnectionSwitch, Route};
use crate::ui::live_clock::poll_live_timers;
use crate::ui::on_key;
use crate::ui::tests::shortcut;

const LOOP: &str = "core/implement";
const AGENT: &str = "coding-agent";
const LOOP_EDIT: &str = "---\nagent: coding-agent\n---\nEdited loop.";
const AGENT_EDIT: &str = "---\nharness: primary-harness\n---\nEdited agent.";
const SAVE: &str = "entity-save-loop-core_implement";
const SAVE_AGENT: &str = "entity-save-agent-coding-agent";
const TEXTAREA: &str = "entity-source-textarea-loop-core_implement";
const ERROR_CARD: &str = "entity-invalid-card-loop-core_implement";
const STAY: &str = "entity-leave-guard-stay-btn";
const DISCARD: &str = "entity-leave-guard-discard-btn";

fn edit(ed: &mut EntityEditorState, text: &str) {
    ed.source_input = TextEdit::new(text);
    ed.changed();
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|s, tx| s.apply_backend_event(event, tx));
    rt.frame(0.1);
}

fn loaded(kind: &str, identifier: &str) -> BackendEvent {
    BackendEvent::ConfigurationEntityLoaded {
        kind: kind.into(),
        identifier: identifier.into(),
        result: Ok(ConfigurationEntityView {
            key: ConfigurationEntityKey::new(kind, identifier),
            value: Value::Null,
            text: "Stored text.".into(),
            number: 7,
            quarantine: None,
            can: None,
        }),
    }
}

/// Opens the stored source of an entity in `slot`.
fn open(rt: &mut Runtime<AppState>, slot: EditorSlot, kind: &str, identifier: &str) {
    rt.state.editor_mut(slot).open_for(kind, identifier, true);
    apply(rt, loaded(kind, identifier));
    rt.state.editor_mut(slot).text_mode = true;
}

/// Opens the source of a loop with unsaved edits, while an agent has unsaved edits too.
fn both_edited() -> (Runtime<AppState>, UnboundedReceiver<AppCommand>) {
    let (mut rt, rx) = build_loops_runtime("loops-source");
    open(&mut rt, EditorSlot::Settings, "agent", AGENT);
    rt.update(|s, _| {
        let Some(FactoryOverview::Ready { web_pages, .. }) = s.overview.as_mut() else {
            panic!("expected a ready factory");
        };
        *web_pages = "all".into();
        edit(&mut s.loops_ui.source, LOOP_EDIT);
        edit(&mut s.entity_editor, AGENT_EDIT);
    });
    rt.frame(0.1);
    (rt, rx)
}

/// Shows a page and keeps both editors open, which `navigate` doesn't do.
fn show(rt: &mut Runtime<AppState>, route: &Route) {
    rt.update(|s, _| s.route = route.clone());
    rt.frame(0.1);
    rt.settle_all();
}

fn agent_page() -> Route {
    Route::AgentDetail {
        agent: AGENT.into(),
    }
}

/// Clicks a Save button, and returns what it sent.
fn save(
    rt: &mut Runtime<AppState>,
    rx: &mut UnboundedReceiver<AppCommand>,
    button: &str,
) -> (String, String, ConfigurationReplacement) {
    while rx.try_recv().is_ok() {}
    click_key(rt, button);
    let saves: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok())
        .filter_map(|command| match command {
            AppCommand::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            } => Some((kind, identifier, replacement)),
            _ => None,
        })
        .collect();
    let [save] = saves.try_into().expect("one save");
    save
}

fn saved(kind: &str, identifier: &str) -> BackendEvent {
    BackendEvent::ConfigurationEntitySaved {
        kind: kind.into(),
        identifier: identifier.into(),
        result: Ok(serde_json::from_value(json!({ "number": 43 })).unwrap()),
    }
}

fn refused(kind: &str, identifier: &str) -> BackendEvent {
    BackendEvent::ConfigurationEntitySaved {
        kind: kind.into(),
        identifier: identifier.into(),
        result: Err(ConfigurationWriteError::ConfigurationInvalid {
            message: "Invalid configuration".into(),
            problems: vec![EntityConfigProblem {
                entity: ConfigurationEntityKey::new(kind, identifier),
                path: vec![json!("trigger")],
                message: "The trigger is missing".into(),
                expression: None,
                position: None,
            }],
        }),
    }
}

fn is_closed(ed: &EntityEditorState) -> bool {
    ed.kind.is_empty() && ed.source_input.text.is_empty() && !ed.dirty
}

/// Catches a save of the wrong editor, and a save result that goes to the editor that didn't save.
#[test]
fn a_save_changes_only_the_editor_that_holds_the_entity() {
    let (mut rt, mut rx) = both_edited();
    let (kind, identifier, sent) = save(&mut rt, &mut rx, SAVE);
    assert_eq!((kind.as_str(), identifier.as_str()), ("loop", LOOP));
    assert_eq!((sent.text.as_deref(), sent.value), (Some(LOOP_EDIT), None));
    apply(&mut rt, saved("loop", LOOP));
    assert!(rt.find(TEXTAREA).is_none());
    assert!(rt.state.entity_editor.has_unsaved_changes());
    assert_eq!(rt.state.entity_editor.source_input.text, AGENT_EDIT);

    let (mut rt, mut rx) = both_edited();
    let loops = rt.state.route.clone();
    show(&mut rt, &agent_page());
    let (kind, identifier, sent) = save(&mut rt, &mut rx, SAVE_AGENT);
    assert_eq!((kind.as_str(), identifier.as_str()), ("agent", AGENT));
    assert_eq!((sent.text.as_deref(), sent.value), (Some(AGENT_EDIT), None));
    assert_eq!(sent.expected, 7);
    apply(&mut rt, saved("agent", AGENT));
    assert!(!rt.state.entity_editor.dirty);
    show(&mut rt, &loops);
    assert!(rt.find(TEXTAREA).is_some());
    assert!(rt.state.loops_ui.source.has_unsaved_changes());
    assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);
}

/// Catches an editor that shows no step, or the step of a save that it didn't start.
#[test]
fn an_editor_shows_only_the_step_of_its_own_save() {
    let (mut rt, mut rx) = both_edited();
    let loops = rt.state.route.clone();
    let (.., loop_save) = save(&mut rt, &mut rx, SAVE);
    show(&mut rt, &agent_page());
    let (.., agent_save) = save(&mut rt, &mut rx, SAVE_AGENT);
    let writes = |writes: Value| {
        BackendEvent::ConfigurationWritesLoaded(serde_json::from_value(writes).unwrap())
    };
    let progress = |rt: &mut Runtime<AppState>, route: &Route| {
        show(rt, route);
        rt.elements()
            .into_iter()
            .filter(|el| !el.exiting)
            .filter_map(|el| el.text)
            .find(|text| text.starts_with("Still saving") || text.starts_with("Saving config"))
    };
    let agent_write = json!({ "save": agent_save.save, "expected": 7, "step": "worker-preflight" });
    let loop_write = json!({ "save": loop_save.save, "expected": 12, "step": "store" });

    apply(&mut rt, writes(json!([agent_write, loop_write])));
    assert_eq!(
        progress(&mut rt, &loops).as_deref(),
        Some("Still saving: storing the revision (store)")
    );
    assert_eq!(
        progress(&mut rt, &agent_page()).as_deref(),
        Some("Still saving: checking the workers (worker-preflight)")
    );
    apply(&mut rt, writes(json!([agent_write])));
    assert_eq!(
        progress(&mut rt, &loops).as_deref(),
        Some("Saving configuration…")
    );
}

/// Catches a refused save that drops the text, or that reports the error in another editor.
#[test]
fn a_refused_save_keeps_the_text_and_shows_the_error_in_the_source() {
    let (mut rt, _rx) = both_edited();
    click_key(&mut rt, SAVE);
    apply(&mut rt, refused("loop", LOOP));
    assert!(rt.find(ERROR_CARD).is_some());
    assert!(rt.find(TEXTAREA).is_some());
    assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);
    assert!(rt.state.loops_ui.source.has_unsaved_changes());
    assert!(rt.state.entity_editor.write_error.is_none());
}

/// Catches a source that closes before the server answers its save.
#[test]
fn leaving_during_a_save_waits_for_the_server() {
    let leave_during_save = || {
        let (mut rt, mut rx) = build_loops_runtime("loops-source");
        rt.update(|s, _| edit(&mut s.loops_ui.source, LOOP_EDIT));
        rt.frame(0.1);
        save(&mut rt, &mut rx, SAVE);
        let loops = rt.state.route.clone();
        rt.update(|s, _| s.request_navigate(Route::Overview));
        rt.frame(0.1);
        assert_eq!(rt.state.route, loops);
        assert!(rt.find(STAY).is_some());
        (rt, rx, loops)
    };

    let (mut rt, mut rx, loops) = leave_during_save();
    apply(&mut rt, refused("loop", LOOP));
    assert_eq!(rt.state.route, loops);
    click_key(&mut rt, STAY);
    rt.settle_all();
    assert!(rt.find(ERROR_CARD).is_some());
    let (.., retry) = save(&mut rt, &mut rx, SAVE);
    assert_eq!(retry.text.as_deref(), Some(LOOP_EDIT));

    let (mut rt, _rx, _) = leave_during_save();
    apply(&mut rt, saved("loop", LOOP));
    assert_eq!(rt.state.route, Route::Overview);
    assert!(rt.state.held_navigation().is_none());
    assert!(is_closed(&rt.state.loops_ui.source));
}

/// Catches a way out of an edited source that doesn't ask, and an answer that loses the text.
#[test]
fn back_asks_before_it_closes_an_edited_source() {
    let (mut rt, _rx) = build_loops_runtime("loops-source");
    rt.update(|s, _| edit(&mut s.loops_ui.source, LOOP_EDIT));
    rt.frame(0.1);
    let back = |rt: &mut Runtime<AppState>| {
        click_key(rt, "loop-source-back");
        assert!(rt.state.held_navigation().is_some());
        assert!(rt.find(STAY).is_some());
    };
    let kept = |rt: &mut Runtime<AppState>| {
        rt.frame(0.1);
        rt.settle_all();
        assert!(rt.state.held_navigation().is_none());
        assert!(rt.find(TEXTAREA).is_some());
        assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);
    };

    back(&mut rt);
    rt.key(shortcut('k'));
    assert!(!rt.state.palette_open);
    rt.key(KeyEvent::from(Key::Escape));
    kept(&mut rt);

    // The dialog handles Escape itself while it has the focus. The shell does otherwise.
    back(&mut rt);
    rt.update(|s, tx| assert!(on_key(s, &KeyEvent::from(Key::Escape), tx)));
    kept(&mut rt);

    back(&mut rt);
    click_key(&mut rt, STAY);
    kept(&mut rt);

    back(&mut rt);
    click_key(&mut rt, DISCARD);
    rt.settle_all();
    assert!(is_closed(&rt.state.loops_ui.source));
    assert!(rt.find("flow-loop-node-core/implement").is_some());
}

/// Catches a source that stays open after the operator leaves **Loops**, opens it again, or
/// switches to another instance.
#[test]
fn a_source_closes_with_its_page() {
    let (mut rt, _rx) = build_loops_runtime("loops-source");
    let loops = rt.state.route.clone();
    rt.update(|s, _| s.request_navigate(loops.clone()));
    assert!(is_closed(&rt.state.loops_ui.source));

    let (mut rt, _rx) = build_loops_runtime("loops-source");
    rt.update(|s, _| {
        edit(&mut s.loops_ui.source, LOOP_EDIT);
        s.request_navigate(Route::Overview);
    });
    rt.frame(0.1);
    assert_eq!(rt.state.route, loops);
    click_key(&mut rt, DISCARD);
    assert_eq!(rt.state.route, Route::Overview);
    assert!(is_closed(&rt.state.loops_ui.source));

    let (mut rt, _rx) = both_edited();
    rt.update(|s, _| {
        s.request_connection_switch(PendingConnectionSwitch::SwitchInstance("/tmp/other".into()));
    });
    rt.frame(0.1);
    assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);
    click_key(&mut rt, DISCARD);
    assert!(is_closed(&rt.state.loops_ui.source));
    assert!(is_closed(&rt.state.entity_editor));
}

/// Catches a check that never runs, that runs on every key press, or that the other editor delays,
/// and a result applied to the editor that is open instead of the one that asked for it.
#[test]
fn each_editor_checks_its_own_draft() {
    let (mut rt, mut rx) = build_loops_runtime("loops-source");
    rt.poll = Some(poll_live_timers);
    let mut requests = || {
        std::iter::from_fn(|| rx.try_recv().ok())
            .filter_map(|command| match command {
                AppCommand::CheckConfigurationDraft {
                    request,
                    kind,
                    identifier,
                    ..
                } => Some((kind, identifier, request)),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    // Edits the loop, then the agent 0.1 s later, and returns the request of each check.
    let mut check = |rt: &mut Runtime<AppState>, loop_id: &str, agent: &str| {
        open(rt, EditorSlot::LoopSource, "loop", loop_id);
        open(rt, EditorSlot::Settings, "agent", agent);
        rt.settle_all();
        rt.update(|s, _| edit(&mut s.loops_ui.source, LOOP_EDIT));
        rt.frame(0.0);
        rt.frame(0.1);
        rt.update(|s, _| edit(&mut s.entity_editor, AGENT_EDIT));
        rt.frame(0.0);
        assert_eq!(requests(), []);
        [(0.2, "loop", loop_id), (0.1, "agent", agent)].map(|(wait, kind, identifier)| {
            let wake = rt.next_wake().expect("a check is due").as_secs_f64();
            assert!((wake - wait).abs() < 0.01, "{kind} is due in {wake} s");
            rt.frame(wake + 0.001);
            let sent = requests();
            assert_eq!(sent.len(), 1, "{kind}: {sent:?}");
            let (sent_kind, sent_identifier, request) = sent[0].clone();
            assert_eq!((&*sent_kind, &*sent_identifier), (kind, identifier));
            request
        })
    };
    let checked = |rt: &mut Runtime<AppState>, kind: &str, identifier: &str, request: &str| {
        let result = Ok(ConfigurationDraftView {
            key: ConfigurationEntityKey::new(kind, identifier),
            value: Value::Null,
            text: String::new(),
            problems: vec![ConfigProblem {
                message: "Incomplete sequence".into(),
                ..Default::default()
            }],
        });
        let request = request.into();
        apply(
            rt,
            BackendEvent::ConfigurationDraftChecked { request, result },
        );
    };
    let problems = |rt: &Runtime<AppState>| {
        [EditorSlot::LoopSource, EditorSlot::Settings]
            .map(|slot| rt.state.editor(slot).draft_problems.len())
    };

    let [old_loop, old_agent] = check(&mut rt, LOOP, AGENT);
    let [new_loop, new_agent] = check(&mut rt, "core/review", "reviewer-agent");
    checked(&mut rt, "loop", LOOP, &old_loop);
    checked(&mut rt, "agent", AGENT, &old_agent);
    assert_eq!(problems(&rt), [0, 0]);
    checked(&mut rt, "loop", "core/review", &new_loop);
    assert_eq!(problems(&rt), [1, 0]);
    checked(&mut rt, "agent", "reviewer-agent", &new_agent);
    assert_eq!(problems(&rt), [1, 1]);
}

/// Catches a result that goes to an entity of another kind with the same name.
#[test]
fn a_result_goes_to_the_entity_of_its_kind() {
    let (mut rt, _rx) = build_loops_runtime("loops-source");
    open(&mut rt, EditorSlot::Settings, "agent", LOOP);
    rt.update(|s, _| edit(&mut s.loops_ui.source, LOOP_EDIT));
    apply(&mut rt, refused("agent", LOOP));
    assert!(rt.state.entity_editor.write_error.is_some());
    assert!(rt.state.loops_ui.source.write_error.is_none());
    apply(&mut rt, saved("agent", LOOP));
    assert!(rt.state.loops_ui.source.has_unsaved_changes());
    assert!(rt.find(TEXTAREA).is_some());
}

/// Catches a refresh warning about an entity that isn't on the page.
#[test]
fn only_the_entity_on_screen_warns_about_a_failed_read() {
    let (mut rt, _rx) = both_edited();
    let warning = |rt: &mut Runtime<AppState>, kind: &str, identifier: &str| {
        let failed = BackendEvent::ConfigurationEntityLoaded {
            kind: kind.into(),
            identifier: identifier.into(),
            result: Err("Connection reset".into()),
        };
        apply(rt, failed);
        let later = rt.clock() + 120.0;
        rt.state.poll_refresh(later, &mut Tx::at(later));
        rt.state.refresh.warning().map(str::to_owned)
    };
    assert_eq!(warning(&mut rt, "agent", AGENT), None);
    assert_eq!(
        warning(&mut rt, "loop", LOOP).as_deref(),
        Some("Connection reset")
    );
}
