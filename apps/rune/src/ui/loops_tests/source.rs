//! The source editor of a loop, beside the editor of the settings pages.

use rune::{Key, KeyEvent, Runtime, TextEdit, Tx};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    ConfigFileError, ConfigProblem, ConfigurationDraft, ConfigurationDraftView,
    ConfigurationEntityKey, ConfigurationEntityView, ConfigurationReplacement, EntityConfigProblem,
    FactoryOverview, PermissionGrant, PermissionScope, QuarantinedLoopView,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, ConfigurationWriteError};

use super::{build_loops_runtime, can, click_key, stored_entity};
use crate::state::{AppState, EditorSlot, EntityEditorState, PendingConnectionSwitch, Route};
use crate::ui::live_clock::poll_live_timers;
use crate::ui::loops::LoopsViewMode;
use crate::ui::on_key;
use crate::ui::tests::{open_page, run, shortcut};

const LOOP: &str = "core/implement";
const AGENT: &str = "coding-agent";
const LOOP_EDIT: &str = "---\nagent: coding-agent\n---\nEdited loop.";
const NEXT_EDIT: &str = "---\nagent: coding-agent\n---\nNext edit of the loop.";
const AGENT_EDIT: &str = "---\nharness: primary-harness\n---\nEdited agent.";
const SAVE: &str = "entity-save-loop-core_implement";
const SAVE_AGENT: &str = "entity-save-agent-coding-agent";
const TEXTAREA: &str = "entity-source-textarea-loop-core_implement";
const TEXTAREA_AGENT: &str = "entity-source-textarea-agent-coding-agent";
const NOTE: &str = "entity-commit-message-loop-core_implement";
const NOTE_AGENT: &str = "entity-commit-message-agent-coding-agent";
const ERROR_CARD: &str = "entity-invalid-card-loop-core_implement";
const STAY: &str = "leave-guard-stay-btn";
const DISCARD: &str = "leave-guard-discard-btn";

fn edit(ed: &mut EntityEditorState, text: &str) {
    ed.source_input = TextEdit::new(text);
    ed.changed();
}

/// Replaces the text of a field on screen, as the operator does.
fn paste(rt: &mut Runtime<AppState>, field: &str, text: &str) {
    click_key(rt, field);
    rt.key(shortcut('a'));
    rt.paste(text);
    rt.frame(0.1);
    rt.settle_all();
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
    rt.update(|s, _| s.editor_mut(slot).text_mode = true);
}

/// Opens the source of a loop with unsaved edits, while an agent has unsaved edits too.
fn both_edited() -> (Runtime<AppState>, UnboundedReceiver<AppCommand>) {
    let (mut rt, rx) = build_loops_runtime("loops-source");
    rt.state.show_tabs();
    let loops = rt.state.route.clone();
    open(&mut rt, EditorSlot::Settings, "agent", AGENT);
    rt.update(|s, _| {
        let Some(FactoryOverview::Ready { web_pages, .. }) = s.overview.as_mut() else {
            panic!("expected a ready factory");
        };
        *web_pages = "all".into();
    });
    show(&mut rt, &agent_page());
    paste(&mut rt, TEXTAREA_AGENT, AGENT_EDIT);
    paste(&mut rt, NOTE_AGENT, "Agent note");
    show(&mut rt, &loops);
    paste(&mut rt, TEXTAREA, LOOP_EDIT);
    paste(&mut rt, NOTE, "Loop note");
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

fn saved(kind: &str, identifier: &str, sent: &ConfigurationReplacement) -> BackendEvent {
    BackendEvent::ConfigurationEntitySaved {
        kind: kind.into(),
        identifier: identifier.into(),
        save: sent.save.clone(),
        result: Ok(serde_json::from_value(json!({ "number": 43 })).unwrap()),
    }
}

fn refused(kind: &str, identifier: &str, sent: &ConfigurationReplacement) -> BackendEvent {
    BackendEvent::ConfigurationEntitySaved {
        kind: kind.into(),
        identifier: identifier.into(),
        save: sent.save.clone(),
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
    assert_eq!(sent.text.as_deref(), Some(LOOP_EDIT));
    assert_eq!(sent.message.as_deref(), Some("Loop note"));
    assert!(sent.value.is_none());
    apply(&mut rt, saved("loop", LOOP, &sent));
    assert!(rt.find(TEXTAREA).is_none());
    assert!(rt.state.entity_editor.has_unsaved_changes());
    assert_eq!(rt.state.entity_editor.source_input.text, AGENT_EDIT);

    let (mut rt, mut rx) = both_edited();
    let loops = rt.state.route.clone();
    show(&mut rt, &agent_page());
    let (kind, identifier, sent) = save(&mut rt, &mut rx, SAVE_AGENT);
    assert_eq!((kind.as_str(), identifier.as_str()), ("agent", AGENT));
    assert_eq!(sent.text.as_deref(), Some(AGENT_EDIT));
    assert_eq!(sent.message.as_deref(), Some("Agent note"));
    assert!(sent.value.is_none());
    assert_eq!(sent.expected, 7);
    apply(&mut rt, saved("agent", AGENT, &sent));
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
    let (mut rt, mut rx) = both_edited();
    let (.., sent) = save(&mut rt, &mut rx, SAVE);
    apply(&mut rt, refused("loop", LOOP, &sent));
    assert!(rt.find(ERROR_CARD).is_some());
    assert!(rt.find(TEXTAREA).is_some());
    assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);
    assert!(rt.state.loops_ui.source.has_unsaved_changes());
    assert!(rt.state.entity_editor.write_error.is_none());
}

/// Catches a source that changes while the server has its save, that loses a refused save because
/// another page is on screen, and a save that pulls the operator back.
#[test]
fn a_save_ends_in_its_tab_while_another_page_shows() {
    let leave_during_save = || {
        let (mut rt, mut rx) = build_loops_runtime("loops-source");
        rt.state.show_tabs();
        paste(&mut rt, TEXTAREA, LOOP_EDIT);
        let (.., sent) = save(&mut rt, &mut rx, SAVE);
        paste(&mut rt, TEXTAREA, NEXT_EDIT);
        assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);
        let loops = rt.state.route.clone();
        rt.update(|s, _| open_page(s, Route::Overview));
        rt.frame(0.1);
        assert_eq!(rt.state.route, Route::Overview);
        assert!(rt.find(STAY).is_none());
        (rt, rx, loops, sent)
    };

    let (mut rt, mut rx, loops, sent) = leave_during_save();
    apply(&mut rt, refused("loop", LOOP, &sent));
    assert_eq!(rt.state.route, Route::Overview);
    rt.update(|s, _| open_page(s, loops));
    rt.frame(0.1);
    rt.settle_all();
    assert!(rt.find(ERROR_CARD).is_some());
    let (.., retry) = save(&mut rt, &mut rx, SAVE);
    assert_eq!(retry.text.as_deref(), Some(LOOP_EDIT));

    let (mut rt, _rx, _, sent) = leave_during_save();
    apply(&mut rt, saved("loop", LOOP, &sent));
    assert_eq!(rt.state.route, Route::Overview);
    assert!(is_closed(&rt.state.loops_ui.source));
}

/// Catches a command for another loop that closes the source before the server answers its save, or
/// that is lost once the save succeeds.
#[test]
fn opening_another_loop_during_a_save_waits_for_the_server() {
    let (mut rt, mut rx) = build_loops_runtime("loops-source");
    paste(&mut rt, TEXTAREA, LOOP_EDIT);
    let (.., sent) = save(&mut rt, &mut rx, SAVE);
    rt.update(|s, _| run(s, "loop.open:core/review"));
    rt.frame(0.1);
    assert!(rt.find(STAY).is_some());
    assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);

    apply(&mut rt, saved("loop", LOOP, &sent));
    assert!(is_closed(&rt.state.loops_ui.source));
    let drawer = rt.state.loops_ui.drawer_loop.as_deref();
    assert_eq!(drawer, Some("core/review"));
}

/// Catches a settings page that keeps the operator while its save is pending.
#[test]
fn leaving_a_settings_page_doesnt_wait_for_its_save() {
    let (mut rt, mut rx) = both_edited();
    rt.update(|s, _| s.loops_ui.source.reset());
    show(&mut rt, &agent_page());
    save(&mut rt, &mut rx, SAVE_AGENT);
    rt.update(|s, _| open_page(s, Route::Overview));
    assert_eq!(rt.state.route, Route::Overview);
}

/// Opens another page and closes the tab of **Loops** without its edits, then opens the source of
/// the loop again.
fn leave_and_reopen(rt: &mut Runtime<AppState>) {
    let loops = rt.state.route.clone();
    rt.state.show_tabs();
    rt.update(|s, _| open_page(s, Route::Overview));
    if rt.state.workspace.len() > 1 {
        rt.update(|s, _| run(s, "tab.close:1"));
        rt.frame(0.1);
        if rt.find(DISCARD).is_some() {
            click_key(rt, DISCARD);
        }
    }
    assert_eq!(rt.state.route, Route::Overview);
    rt.update(|s, _| open_page(s, loops));
    open(rt, EditorSlot::LoopSource, "loop", LOOP);
    rt.frame(0.1);
    rt.settle_all();
}

/// Asserts that the source still shows `NEXT_EDIT`, without an error.
fn keeps_next_edit(rt: &Runtime<AppState>) {
    assert!(matches!(rt.state.route, Route::Loops { .. }));
    assert!(rt.find(TEXTAREA).is_some());
    assert!(rt.find(ERROR_CARD).is_none());
    assert!(rt.state.loops_ui.source.dirty);
    assert_eq!(rt.state.loops_ui.source.source_input.text, NEXT_EDIT);
}

/// Catches the result of an earlier save that closes a draft made since then, opens the loop that
/// the draft holds back, or ends the save of the draft.
#[test]
fn a_late_save_keeps_the_next_draft() {
    for result in [saved, refused] {
        let reopened = || {
            let (mut rt, mut rx) = build_loops_runtime("loops-source");
            paste(&mut rt, TEXTAREA, LOOP_EDIT);
            let (.., old) = save(&mut rt, &mut rx, SAVE);
            leave_and_reopen(&mut rt);
            paste(&mut rt, TEXTAREA, NEXT_EDIT);
            (rt, rx, old)
        };

        let (mut rt, _rx, old) = reopened();
        apply(&mut rt, result("loop", LOOP, &old));
        keeps_next_edit(&rt);

        let (mut rt, _rx, old) = reopened();
        rt.update(|s, _| run(s, "loop.open:core/review"));
        rt.frame(0.1);
        apply(&mut rt, result("loop", LOOP, &old));
        keeps_next_edit(&rt);
        assert!(rt.find(STAY).is_some());

        let (mut rt, mut rx, old) = reopened();
        let (.., next) = save(&mut rt, &mut rx, SAVE);
        apply(&mut rt, result("loop", LOOP, &old));
        keeps_next_edit(&rt);
        assert!(rt.state.loops_ui.source.saving);
        apply(&mut rt, saved("loop", LOOP, &next));
        assert!(is_closed(&rt.state.loops_ui.source));
    }
}

/// Catches a source without edits, or a flow, that still shows the text from before a late save.
#[test]
fn a_late_save_updates_a_source_without_edits() {
    let (mut rt, mut rx) = build_loops_runtime("loops-source");
    paste(&mut rt, TEXTAREA, LOOP_EDIT);
    let (.., old) = save(&mut rt, &mut rx, SAVE);
    leave_and_reopen(&mut rt);
    while rx.try_recv().is_ok() {}
    apply(&mut rt, saved("loop", LOOP, &old));
    assert!(rt.find(TEXTAREA).is_some());
    let sent: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
    assert!(sent.iter().any(|command| matches!(
        command, AppCommand::LoadConfigurationEntity { kind, identifier }
            if kind == "loop" && identifier == LOOP
    )));
    assert!(
        sent.iter()
            .any(|command| matches!(command, AppCommand::FetchFlowProject { .. }))
    );
}

/// Catches the result of an earlier deletion that erases a draft made since then, a deletion that
/// erases text entered after its confirmation, one that leaves the source of the loop open, and a
/// refusal that is lost because another loop opened.
#[test]
fn a_late_deletion_keeps_the_next_draft() {
    let delete = |rt: &mut Runtime<AppState>, rx: &mut UnboundedReceiver<AppCommand>| {
        rt.update(|s, _| s.loops_ui.view_mode = LoopsViewMode::List);
        rt.frame(0.1);
        rt.settle_all();
        while rx.try_recv().is_ok() {}
        click_key(rt, "entity-delete-arm-loop-core_implement");
        rt.settle_all();
        click_key(rt, "entity-delete-confirm-loop-core_implement");
        let Ok(AppCommand::DeleteConfigurationEntity { write, .. }) = rx.try_recv() else {
            panic!("expected the deletion of the loop");
        };
        write.save
    };
    let deleted = |save: &Option<String>, refused: bool| BackendEvent::ConfigurationEntityDeleted {
        kind: "loop".into(),
        identifier: LOOP.into(),
        save: save.clone(),
        result: if refused {
            Err(ConfigurationWriteError::offline("Connection reset"))
        } else {
            Ok(serde_json::from_value(json!({ "number": 43 })).unwrap())
        },
    };

    for refused in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-source");
        let old = delete(&mut rt, &mut rx);
        leave_and_reopen(&mut rt);
        paste(&mut rt, TEXTAREA, NEXT_EDIT);
        rt.update(|s, _| run(s, "loop.open:core/review"));
        rt.frame(0.1);
        apply(&mut rt, deleted(&old, refused));
        keeps_next_edit(&rt);
        assert!(rt.state.loops_ui.source.write_error.is_none());
        assert!(rt.state.leave_guard.is_some());
    }

    let (mut rt, mut rx) = build_loops_runtime("loops-source");
    let old = delete(&mut rt, &mut rx);
    leave_and_reopen(&mut rt);
    apply(&mut rt, deleted(&old, false));
    assert!(is_closed(&rt.state.loops_ui.source));

    // The drawer of another loop shows once the server has deleted this one. A refusal stays on screen.
    for refused in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-source");
        let own = delete(&mut rt, &mut rx);
        rt.update(|s, _| run(s, "loop.open:core/review"));
        rt.frame(0.1);
        assert!(rt.find("loop-source-back").is_some());
        apply(&mut rt, deleted(&own, refused));
        assert_eq!(rt.find("loop-source-back").is_some(), refused);
        assert_eq!(rt.find("flow-loop-drawer").is_some(), !refused);
        assert_eq!(rt.state.loops_ui.source.write_error.is_some(), refused);
    }

    // The source takes no text that the deletion would erase, until the server refuses it.
    let delete_then_paste = || {
        let (mut rt, mut rx) = build_loops_runtime("loops-source");
        paste(&mut rt, TEXTAREA, LOOP_EDIT);
        let own = delete(&mut rt, &mut rx);
        paste(&mut rt, TEXTAREA, NEXT_EDIT);
        assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);
        (rt, own)
    };
    let (mut rt, own) = delete_then_paste();
    apply(&mut rt, deleted(&own, false));
    assert!(is_closed(&rt.state.loops_ui.source));

    let (mut rt, own) = delete_then_paste();
    apply(&mut rt, deleted(&own, true));
    assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);
    paste(&mut rt, TEXTAREA, NEXT_EDIT);
    assert_eq!(rt.state.loops_ui.source.source_input.text, NEXT_EDIT);
}

const BROKEN: &str = "core/broken";
const BROKEN_TEXTAREA: &str = "entity-source-textarea-loop-core_broken";

/// Returns a runtime on **Loops** with two loops that aren't loaded, `core/broken` and
/// `core/second`.
fn two_unloaded() -> (Runtime<AppState>, UnboundedReceiver<AppCommand>) {
    let (mut rt, rx) = build_loops_runtime("loops");
    let config = rt.state.configuration.as_mut().expect("configuration");
    config.quarantined_loops = [BROKEN, "core/second"]
        .map(|name| QuarantinedLoopView {
            name: name.into(),
            file: format!("loops/{name}.md"),
            ..Default::default()
        })
        .into();
    rt.invalidate();
    rt.frame(0.1);
    (rt, rx)
}

/// Opens the source of `core/broken` from the list.
fn open_broken(rt: &mut Runtime<AppState>) {
    click_key(rt, "loops-view-switch/segment1");
    rt.settle_all();
    click_key(rt, "open-quarantined-core_broken");
    apply(rt, loaded("loop", BROKEN));
    rt.settle_all();
    assert!(rt.find(BROKEN_TEXTAREA).is_some());
}

/// Catches a loop of a plugin that isn't loaded whose editor shows only a generic title.
#[test]
fn the_source_of_a_loop_says_that_its_plugin_isnt_loaded() {
    let (mut rt, _rx) = two_unloaded();
    open_broken(&mut rt);
    let message = "The plugin of sentry.issue isn't loaded.";
    rt.update(|s, _| {
        let entity = s.loops_ui.source.entity.as_mut().expect("loaded loop");
        entity.quarantine = Some(ConfigFileError {
            file: "projects/core/loops/broken.md".into(),
            stage: "plugin".into(),
            message: message.into(),
            ..Default::default()
        });
    });
    rt.frame(0.1);
    for expected in ["Plugin not loaded", message] {
        assert!(
            rt.elements()
                .iter()
                .any(|element| element.text.as_deref() == Some(expected)),
            "missing {expected}"
        );
    }
}

/// Delivers a read of the project that has none of the loops that aren't loaded.
fn read_project(rt: &mut Runtime<AppState>) {
    let read = BackendEvent::FlowProjectLoaded {
        project: "core".into(),
        error: None,
        head_number: 43,
        project_entity: Some(super::project_entity(&rt.state)),
        loop_entities: Vec::new(),
    };
    apply(rt, read);
    rt.settle_all();
}

/// Catches a read of the project that arrives after the operator opened the source of another loop,
/// and replaces it with the source that an earlier link asked for.
#[test]
fn a_late_project_read_keeps_a_newer_source() {
    let (mut rt, _rx) = two_unloaded();
    rt.update(|s, _| run(s, "loop.open:core/second"));
    rt.frame(0.1);
    open_broken(&mut rt);
    paste(&mut rt, BROKEN_TEXTAREA, NEXT_EDIT);
    read_project(&mut rt);
    assert!(rt.find(BROKEN_TEXTAREA).is_some());
    let source = &rt.state.loops_ui.source;
    assert_eq!(source.identifier, BROKEN);
    assert_eq!(source.source_input.text, NEXT_EDIT);
    assert!(source.dirty);

    // The link is forgotten, also when the newer source closes before the read arrives.
    let (mut rt, _rx) = two_unloaded();
    rt.update(|s, _| run(s, "loop.open:core/second"));
    rt.frame(0.1);
    open_broken(&mut rt);
    click_key(&mut rt, "loop-source-back");
    read_project(&mut rt);
    assert!(is_closed(&rt.state.loops_ui.source));

    // A loop can stop being loaded while its drawer is open under the source of another loop.
    let (mut rt, _rx) = two_unloaded();
    rt.update(|s, _| run(s, "loop.open:core/implement"));
    rt.frame(0.1);
    open_broken(&mut rt);
    paste(&mut rt, BROKEN_TEXTAREA, NEXT_EDIT);
    rt.update(|s, _| {
        s.loops_ui.stored_loops.remove(LOOP);
        let config = s.configuration.as_mut().expect("configuration");
        config.loops.retain(|entry| entry.name != LOOP);
    });
    read_project(&mut rt);
    assert_eq!(rt.state.loops_ui.source.identifier, BROKEN);
    assert_eq!(rt.state.loops_ui.source.source_input.text, NEXT_EDIT);
}

/// Catches a link to a loop that isn't loaded that takes the place of a source whose deletion is
/// pending, so that a refusal is lost, and one that opens nothing after the deletion.
#[test]
fn a_link_to_an_unloaded_loop_waits_for_a_pending_deletion() {
    let delete_then_follow = || {
        let (mut rt, mut rx) = two_unloaded();
        open_broken(&mut rt);
        while rx.try_recv().is_ok() {}
        click_key(&mut rt, "entity-delete-arm-loop-core_broken");
        rt.settle_all();
        click_key(&mut rt, "entity-delete-confirm-loop-core_broken");
        let Ok(AppCommand::DeleteConfigurationEntity { write, .. }) = rx.try_recv() else {
            panic!("expected the deletion of the loop");
        };
        rt.update(|s, _| run(s, "loop.open:core/second"));
        rt.frame(0.1);
        (rt, write.save)
    };
    let answer = |rt: &mut Runtime<AppState>, save: &Option<String>, refused: bool| {
        let result = if refused {
            Err(ConfigurationWriteError::offline("Connection reset"))
        } else {
            Ok(serde_json::from_value(json!({ "number": 43 })).unwrap())
        };
        let deleted = BackendEvent::ConfigurationEntityDeleted {
            kind: "loop".into(),
            identifier: BROKEN.into(),
            save: save.clone(),
            result,
        };
        apply(rt, deleted);
        rt.settle_all();
    };

    for read_first in [false, true] {
        let (mut rt, save) = delete_then_follow();
        if read_first {
            read_project(&mut rt);
            assert_eq!(rt.state.loops_ui.source.save_id, save);
        }
        answer(&mut rt, &save, true);
        assert!(rt.state.loops_ui.source.write_error.is_some());
        paste(&mut rt, BROKEN_TEXTAREA, NEXT_EDIT);
        read_project(&mut rt);
        assert_eq!(rt.state.loops_ui.source.identifier, BROKEN);
        assert_eq!(rt.state.loops_ui.source.source_input.text, NEXT_EDIT);
        assert!(rt.state.loops_ui.source.write_error.is_some());

        // The refusal ends the link: no later read opens its loop.
        let (mut rt, save) = delete_then_follow();
        if read_first {
            read_project(&mut rt);
        }
        answer(&mut rt, &save, true);
        click_key(&mut rt, "loop-source-back");
        read_project(&mut rt);
        assert!(is_closed(&rt.state.loops_ui.source));

        let (mut rt, save) = delete_then_follow();
        if read_first {
            read_project(&mut rt);
        }
        answer(&mut rt, &save, false);
        assert!(is_closed(&rt.state.loops_ui.source));
        read_project(&mut rt);
        assert_eq!(rt.state.loops_ui.source.identifier, "core/second");
        assert!(rt.find("loop-source-back").is_some());
    }
}

/// Catches a way out of an edited source that doesn't ask, and an answer that loses the text.
#[test]
fn back_asks_before_it_closes_an_edited_source() {
    let (mut rt, _rx) = build_loops_runtime("loops-source");
    rt.update(|s, _| edit(&mut s.loops_ui.source, LOOP_EDIT));
    rt.frame(0.1);
    let back = |rt: &mut Runtime<AppState>| {
        click_key(rt, "loop-source-back");
        assert!(rt.state.leave_guard.is_some());
        assert!(rt.find(STAY).is_some());
    };
    let kept = |rt: &mut Runtime<AppState>| {
        rt.frame(0.1);
        rt.settle_all();
        assert!(rt.state.leave_guard.is_none());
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

/// Catches a source that stays open after the operator opens **Loops** again, closes its tab, or
/// switches to another instance.
#[test]
fn a_source_closes_with_its_page() {
    let (mut rt, _rx) = build_loops_runtime("loops-source");
    let loops = rt.state.route.clone();
    rt.update(|s, _| open_page(s, loops.clone()));
    assert!(is_closed(&rt.state.loops_ui.source));

    let (mut rt, _rx) = build_loops_runtime("loops-source");
    rt.state.show_tabs();
    rt.update(|s, _| {
        edit(&mut s.loops_ui.source, LOOP_EDIT);
        open_page(s, Route::Overview);
    });
    rt.update(|s, _| run(s, "tab.close:1"));
    rt.frame(0.1);
    click_key(&mut rt, DISCARD);
    assert_eq!(rt.state.route, Route::Overview);
    assert!(is_closed(&rt.state.loops_ui.source));

    let (mut rt, _rx) = both_edited();
    let switch = PendingConnectionSwitch::SwitchInstance("/tmp/other".into());
    rt.update(|s, tx| s.request_connection_switch(switch, tx));
    rt.frame(0.1);
    assert_eq!(rt.state.loops_ui.source.source_input.text, LOOP_EDIT);
    click_key(&mut rt, DISCARD);
    assert!(is_closed(&rt.state.loops_ui.source));
    assert!(is_closed(&rt.state.entity_editor));
}

/// Catches a check that never runs, that runs on every key press, or that the other editor delays,
/// a check of the text in the other editor, and a result that goes to the wrong editor or replaces
/// the text.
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
                    draft: ConfigurationDraft::Source { text },
                } => Some((kind, identifier, text, request)),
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
        [
            (0.2, "loop", loop_id, LOOP_EDIT),
            (0.1, "agent", agent, AGENT_EDIT),
        ]
        .map(|(wait, kind, identifier, text)| {
            let wake = rt.next_wake().expect("a check is due").as_secs_f64();
            assert!((wake - wait).abs() < 0.01, "{kind} is due in {wake} s");
            rt.frame(wake + 0.001);
            let sent = requests();
            assert_eq!(sent.len(), 1, "{kind}: {sent:?}");
            let (sent_kind, sent_identifier, sent_text, request) = sent[0].clone();
            assert_eq!((&*sent_kind, &*sent_identifier), (kind, identifier));
            assert_eq!(sent_text, text);
            request
        })
    };
    let checked = |rt: &mut Runtime<AppState>, kind: &str, identifier: &str, request: &str| {
        let result = Ok(ConfigurationDraftView {
            key: ConfigurationEntityKey::new(kind, identifier),
            value: json!({ "name": identifier }),
            text: "Text from the server.".into(),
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
    for (slot, text) in [
        (EditorSlot::LoopSource, LOOP_EDIT),
        (EditorSlot::Settings, AGENT_EDIT),
    ] {
        assert!(rt.state.editor(slot).text_mode);
        assert_eq!(rt.state.editor(slot).source_input.text, text);
    }
    assert!(rt.find("entity-source-textarea-loop-core_review").is_some());
}

/// Catches a result that goes to an entity of another kind with the same name.
#[test]
fn a_result_goes_to_the_entity_of_its_kind() {
    for (kind, conflicts) in [("agent", [true, false]), ("loop", [false, true])] {
        let (mut rt, _rx) = build_loops_runtime("loops-source");
        open(&mut rt, EditorSlot::Settings, "agent", LOOP);
        rt.update(|s, _| {
            edit(&mut s.loops_ui.source, LOOP_EDIT);
            edit(&mut s.entity_editor, AGENT_EDIT);
        });
        apply(&mut rt, loaded(kind, LOOP));
        let changed = [EditorSlot::Settings, EditorSlot::LoopSource]
            .map(|slot| rt.state.editor(slot).conflict_latest.is_some());
        assert_eq!(changed, conflicts, "{kind}");
    }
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

/// Catches a loop's source that can be edited because the member can change the project.
#[test]
fn the_source_of_a_loop_follows_the_permission_of_the_loop() {
    for replaces in [true, false] {
        let (mut rt, _rx) = build_loops_runtime("loops-drawer");
        rt.state.session_loaded = true;
        let grant = |permission: &str| PermissionGrant {
            permission: permission.into(),
            scope: PermissionScope::Project {
                project: "core".into(),
            },
        };
        rt.state.session_permissions = vec![grant("read"), grant("maintain")];
        assert!(rt.state.loops_ui.can_edit());
        click_key(&mut rt, "drawer-actions-btn");
        click_key(&mut rt, "drawer-actions-menu-item-edit");
        let mut entity = stored_entity("loop", LOOP, &rt.state.loops_ui.stored_loops[LOOP].0);
        entity.can = Some(can(replaces, true));
        let event = BackendEvent::ConfigurationEntityLoaded {
            kind: "loop".into(),
            identifier: LOOP.into(),
            result: Ok(entity),
        };
        apply(&mut rt, event);
        rt.settle_all();
        let shown = rt.elements().into_iter().filter_map(|element| element.text);
        assert!(
            shown
                .into_iter()
                .any(|text| text.contains("tracker.get_issue"))
        );
        assert_eq!(rt.find(TEXTAREA).is_some(), replaces);
    }
}
