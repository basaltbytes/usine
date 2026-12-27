//! Unsaved YAML in the loop drawer, while reads and saves arrive and the drawer changes.

use rune::{Key, KeyEvent, Mods, Runtime};
use serde_json::json;
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::ConfigurationEntityView;
use usine_rune_core::commands::{AppCommand, BackendEvent};
use usine_rune_core::flow::{EntitySave, EntitySaveFailure, LoopText};

use super::drawer::click_in_drawer;
use super::read_only::{
    ID, REVIEW, apply, command_key, copied_yaml, form_saved, implement, next_revision, open_yaml,
    read, refresh, running_save, save_yaml, shows_text, yaml_tab,
};
use super::{build_loops_runtime, click_key, project_entity, stored_entity};
use crate::commands::ids;
use crate::state::AppState;

const FORM: &str = "drawer-mode-seg/segment0";
const YAML: &str = "drawer-mode-seg/segment1";
const CARD: &str = "flow-loop-node-core/implement";
const UNSAVED: &str = "Unsaved YAML edits";
const DELETED: &str = "Loop implement was deleted. Your unsaved changes to it can't be saved.";

fn press(rt: &mut Runtime<AppState>, key: &str) {
    click_key(rt, key);
    refresh(rt);
}

/// Types in the YAML of the open loop, and returns the text.
fn edit_yaml(rt: &mut Runtime<AppState>) -> String {
    open_yaml(rt);
    rt.paste("# Mine\n");
    refresh(rt);
    assert!(shows_text(rt, UNSAVED));
    yaml_tab(rt).to_owned()
}

/// Delivers a read of the open loop to a member who can edit it.
fn read_as_editor(rt: &mut Runtime<AppState>, entity: ConfigurationEntityView) {
    let project = project_entity(&rt.state);
    read(rt, Some(project), entity);
}

/// Delivers a read of the page that has none of its loops.
fn read_without_loops(rt: &mut Runtime<AppState>, head_number: u64) {
    let event = BackendEvent::FlowProjectLoaded {
        project: "core".into(),
        error: Some("service unavailable".into()),
        head_number,
        project_entity: Some(project_entity(&rt.state)),
        loop_entities: Vec::new(),
    };
    apply(rt, event);
}

/// Returns the YAML of a loop after a save of `text` that made `revision`.
pub(super) fn sent_in(revision: u64, text: &str) -> LoopText {
    LoopText::Sent {
        text: text.into(),
        saved_in: revision,
    }
}

/// Returns the reply to the running save, which changed the loop.
fn yaml_saved(rt: &Runtime<AppState>, revision: u64, text: &str) -> BackendEvent {
    BackendEvent::LoopTextSaved {
        request_id: running_save(rt),
        project: "core".into(),
        name: ID.into(),
        revision,
        text: sent_in(revision, text),
    }
}

/// Returns the refusal of the running save.
fn yaml_refused(rt: &Runtime<AppState>, failure: EntitySaveFailure) -> BackendEvent {
    BackendEvent::LoopTextSaveFailed {
        request_id: running_save(rt),
        project: "core".into(),
        name: ID.into(),
        failure,
    }
}

fn unavailable() -> EntitySaveFailure {
    EntitySaveFailure::Failed {
        message: "service unavailable".into(),
    }
}

/// Delivers the configuration after another member deleted `core/implement`, and a read of the page
/// at `head_number`.
fn read_after_deletion(rt: &mut Runtime<AppState>, head_number: u64) {
    let mut configuration = rt.state.configuration.clone().expect("a configuration");
    configuration.loops.retain(|entry| entry.name != ID);
    apply(rt, BackendEvent::ConfigurationLoaded(configuration));
    read_without_loops(rt, head_number);
}

/// Returns whether the page's **Save** takes a press.
fn save_is_enabled(rt: &Runtime<AppState>) -> bool {
    rt.elements()
        .iter()
        .any(|element| element.key.as_deref() == Some("loops-save-btn") && element.focusable)
}

fn sent(rx: &mut UnboundedReceiver<AppCommand>) -> Vec<AppCommand> {
    std::iter::from_fn(|| rx.try_recv().ok()).collect()
}

/// Presses **Save** and returns the entities of the form save that the app sends.
fn save_form(
    rt: &mut Runtime<AppState>,
    rx: &mut UnboundedReceiver<AppCommand>,
) -> Vec<EntitySave> {
    sent(rx);
    press(rt, "loops-save-btn");
    let commands = sent(rx).into_iter();
    let saves = commands.filter_map(|command| match command {
        AppCommand::SaveFlowBatch { saves, .. } => Some(saves),
        _ => None,
    });
    saves.flatten().collect()
}

/// Catches a save that replaces another member's change without a conflict, also after that member
/// went back to an older text.
#[test]
fn a_save_names_the_revision_that_the_edit_started_from() {
    for restored in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let old = implement(&rt);
        let edited = edit_yaml(&mut rt);
        let mut theirs = next_revision(&rt, "Add tests.");
        read_as_editor(&mut rt, theirs.clone());
        if restored {
            theirs = next_revision(&rt, "From before.");
            theirs.text = format!("{}From before.", old.text);
            read_as_editor(&mut rt, theirs.clone());
        }
        let save = save_yaml(&mut rt, &mut rx);
        assert_eq!(
            save,
            Some((old.number, LoopText::Stored(old.text), edited.clone()))
        );

        let conflict = EntitySaveFailure::Stale {
            expected: old.number,
            current: theirs.number,
            message: "The configuration changed.".into(),
        };
        let refused = yaml_refused(&rt, conflict);
        apply(&mut rt, refused);
        assert!(rt.find("drawer-stale-callout").is_some());
        assert_eq!(copied_yaml(&mut rt), Some(edited));

        press(&mut rt, "drawer-reload-loop-btn");
        assert!(sent(&mut rx).iter().any(|command| matches!(command,
            AppCommand::ReloadFlowEntity { identifier, .. } if identifier == ID)));
        let reloaded = BackendEvent::FlowEntityReloaded {
            project: "core".into(),
            entity: theirs.clone(),
        };
        apply(&mut rt, reloaded);
        assert!(rt.find("drawer-stale-callout").is_none());
        assert_eq!(copied_yaml(&mut rt), Some(theirs.text));
        assert!(!rt.state.loops_ui.has_unsaved_changes());
    }
}

/// Catches a save that names another revision than the one that the text was read at: after a read of
/// the same text at a newer revision, and after a late read of an older one.
#[test]
fn an_edit_starts_from_the_newest_revision_of_its_text() {
    for late_read in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let old = implement(&rt);
        let mut newest = old.clone();
        newest.number += 1;
        if late_read {
            newest.text.push_str("Add tests.");
        }
        read_as_editor(&mut rt, newest.clone());
        if late_read {
            read_as_editor(&mut rt, old);
        }
        press(&mut rt, YAML);
        assert_eq!(copied_yaml(&mut rt), Some(newest.text.clone()));
        let edited = edit_yaml(&mut rt);
        let save = save_yaml(&mut rt, &mut rx);
        assert_eq!(
            save,
            Some((newest.number, LoopText::Stored(newest.text), edited))
        );
    }
}

/// Catches a next save that names the saved revision with the text of another one, or that passes the
/// text that was sent off as the stored one, which the server can have formatted.
#[test]
fn an_edit_during_a_save_starts_from_the_saved_revision() {
    #[derive(Clone, Copy, Debug)]
    enum Event {
        Reply,
        Read,
        LaterRead,
    }
    use Event::{LaterRead, Read, Reply};
    let cases: [(&[Event], bool); 5] = [
        (&[Reply, Read, LaterRead], true),
        (&[Read, Reply, LaterRead], true),
        (&[Read, LaterRead, Reply], false),
        (&[Reply, LaterRead], false),
        (&[LaterRead, Reply], false),
    ];
    for (order, knows_stored_text) in cases {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let old = implement(&rt);
        let edited = edit_yaml(&mut rt);
        assert!(save_yaml(&mut rt, &mut rx).is_some());
        click_key(&mut rt, "drawer-yaml-editor");
        command_key(&mut rt, 'z');
        refresh(&mut rt);
        assert_eq!(yaml_tab(&rt), old.text);

        let stored = next_revision(&rt, "Formatted.");
        let mut later = stored.clone();
        later.number += 1;
        let reply = yaml_saved(&rt, stored.number, &edited);
        for event in order {
            match event {
                Reply => apply(&mut rt, reply.clone()),
                Read => read_as_editor(&mut rt, stored.clone()),
                LaterRead => read_as_editor(&mut rt, later.clone()),
            }
        }

        assert_eq!(copied_yaml(&mut rt).as_ref(), Some(&old.text));
        let save = save_yaml(&mut rt, &mut rx);
        let base = if knows_stored_text {
            LoopText::Stored(stored.text)
        } else {
            sent_in(stored.number, &edited)
        };
        assert_eq!(save, Some((stored.number, base, old.text)), "{order:?}");
    }
}

/// Catches an edit during a save that changed only the formatting, and whose own save names text that
/// the saved revision doesn't have.
#[test]
fn an_edit_during_a_save_that_changes_nothing_starts_from_the_text_before_it() {
    for other_edits_loop in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let old = implement(&rt);
        edit_yaml(&mut rt);
        assert!(save_yaml(&mut rt, &mut rx).is_some());
        let edited = edit_yaml(&mut rt);
        let mut later = next_revision(&rt, "Add tests.");
        let saved = later.number;
        later.number += 1;
        if !other_edits_loop {
            later.text.clone_from(&old.text);
            later.value.clone_from(&old.value);
        }
        let reply = reformatted(&rt, saved, &old.text);
        apply(&mut rt, reply);
        read_as_editor(&mut rt, later);
        assert_eq!(copied_yaml(&mut rt).as_ref(), Some(&edited));
        let save = save_yaml(&mut rt, &mut rx);
        assert_eq!(save, Some((saved, LoopText::Stored(old.text), edited)));
    }
}

/// Returns the reply to the running save, which changed only the formatting of a loop with `stored`.
fn reformatted(rt: &Runtime<AppState>, revision: u64, stored: &str) -> BackendEvent {
    BackendEvent::LoopTextSaved {
        request_id: running_save(rt),
        project: "core".into(),
        name: ID.into(),
        revision,
        text: LoopText::Stored(stored.into()),
    }
}

/// Catches an unsaved edit that the app reports after a save that changed only the formatting.
#[test]
fn a_save_that_changes_nothing_shows_the_stored_text() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let old = implement(&rt);
    edit_yaml(&mut rt);
    assert!(save_yaml(&mut rt, &mut rx).is_some());
    let reply = reformatted(&rt, old.number + 1, &old.text);
    apply(&mut rt, reply);
    assert_eq!(yaml_tab(&rt), old.text);
    assert!(!rt.state.loops_ui.has_unsaved_changes());
}

/// Catches an edit that starts after **Edit as text** saved the loop, and whose save passes the text
/// that was sent off as the stored one, or names text that the saved revision doesn't have.
#[test]
fn an_edit_after_edit_as_text_starts_from_the_saved_revision() {
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Case {
        Changed,
        ChangedAndRead,
        Reformatted,
        ReformattedThenEdited,
    }
    use Case::{Changed, ChangedAndRead, Reformatted, ReformattedThenEdited};
    for case in [Changed, ChangedAndRead, Reformatted, ReformattedThenEdited] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let old = implement(&rt);
        press(&mut rt, "drawer-actions-btn");
        press(&mut rt, "drawer-actions-menu-item-edit");
        let loaded = BackendEvent::ConfigurationEntityLoaded {
            kind: "loop".into(),
            identifier: ID.into(),
            result: Ok(old.clone()),
        };
        apply(&mut rt, loaded);
        click_key(&mut rt, "entity-source-textarea-loop-core_implement");
        rt.paste("# Source\n");
        refresh(&mut rt);
        sent(&mut rx);
        press(&mut rt, "entity-save-loop-core_implement");
        let replacement = sent(&mut rx).into_iter().find_map(|command| match command {
            AppCommand::SaveConfigurationEntity { replacement, .. } => Some(replacement),
            _ => None,
        });
        let replacement = replacement.expect("a save of the source");
        let source = replacement.text.expect("the source");
        let stored = next_revision(&rt, "Formatted.");
        let changes = if matches!(case, Changed | ChangedAndRead) {
            json!([{ "key": old.key }])
        } else {
            json!([])
        };
        let revision = json!({ "number": stored.number, "changes": changes });
        let saved = BackendEvent::ConfigurationEntitySaved {
            kind: "loop".into(),
            identifier: ID.into(),
            save: replacement.save,
            result: Ok(serde_json::from_value(revision).unwrap()),
        };
        apply(&mut rt, saved);

        let edited = edit_yaml(&mut rt);
        if case == ChangedAndRead {
            read_as_editor(&mut rt, stored.clone());
        }
        let mut later = if case == Reformatted {
            old.clone()
        } else {
            stored.clone()
        };
        later.number = stored.number + 1;
        read_as_editor(&mut rt, later);
        assert_eq!(copied_yaml(&mut rt).as_ref(), Some(&edited));
        let save = save_yaml(&mut rt, &mut rx);
        let base = match case {
            Changed => sent_in(stored.number, &source),
            ChangedAndRead => LoopText::Stored(stored.text),
            Reformatted | ReformattedThenEdited => LoopText::Stored(old.text),
        };
        assert_eq!(save, Some((stored.number, base, edited)), "{case:?}");
    }
}

/// Catches a save of an edit that the drawer doesn't show, from the button or the shortcut.
#[test]
fn save_writes_what_the_drawer_shows() {
    let press_save: fn(&mut Runtime<AppState>) = |rt| press(rt, "loops-save-btn");
    let shortcut: fn(&mut Runtime<AppState>) = |rt| {
        rt.update(|s, tx| {
            s.run_command(ids::FLOW_SAVE, tx);
        });
    };
    for save in [press_save, shortcut] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let old = implement(&rt);
        let edited = edit_yaml(&mut rt);
        assert!(save_is_enabled(&rt));
        press(&mut rt, FORM);
        assert!(!save_is_enabled(&rt));
        sent(&mut rx);
        save(&mut rt);
        assert!(sent(&mut rx).is_empty());

        press(&mut rt, "drawer-trig-without-rm-blocked");
        assert!(save_is_enabled(&rt));
        sent(&mut rx);
        save(&mut rt);
        let commands = sent(&mut rx);
        assert!(
            matches!(&commands[..], [AppCommand::SaveFlowBatch { saves, .. }] if saves.len() == 1),
            "{commands:?}"
        );
        let saved = form_saved(&rt, ID, old.number + 1);
        apply(&mut rt, saved);
        assert!(!save_is_enabled(&rt));

        press(&mut rt, YAML);
        assert_eq!(copied_yaml(&mut rt).as_ref(), Some(&edited));
        sent(&mut rx);
        save(&mut rt);
        let commands = sent(&mut rx);
        assert!(
            matches!(&commands[..], [AppCommand::SaveLoopText { expected, original_text, text, .. }]
                if *expected == old.number && original_text.as_str() == old.text && *text == edited),
            "{commands:?}"
        );
    }
}

/// Catches YAML that nobody edited and that stays at an old revision, as unsaved text whose save
/// reverts the change of another member.
#[test]
fn yaml_without_an_edit_shows_the_last_read() {
    for form_draft in [false, true] {
        for tab_open in [false, true] {
            let case = format!("{form_draft}, {tab_open}");
            let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
            let old = implement(&rt);
            if form_draft {
                press(&mut rt, "drawer-trig-without-rm-blocked");
            }
            if tab_open {
                press(&mut rt, YAML);
            }
            let theirs = next_revision(&rt, "Add tests.");
            read_as_editor(&mut rt, theirs.clone());
            if !tab_open {
                press(&mut rt, YAML);
            }
            assert_eq!(copied_yaml(&mut rt), Some(theirs.text), "{case}");
            assert!(!shows_text(&rt, UNSAVED), "{case}");
            assert_eq!(rt.find("loops-save-btn").is_some(), form_draft, "{case}");
            if form_draft {
                let saves = save_form(&mut rt, &mut rx);
                assert_eq!(saves.len(), 1, "{case}");
                assert_eq!(saves[0].base.number, Some(old.number), "{case}");
            }
        }
    }
}

/// Catches unsaved YAML that is gone after a read, a failed read, or an edit of the form, while the
/// form shows.
#[test]
fn unsaved_yaml_outlives_the_form() {
    #[derive(Clone, Copy, Debug)]
    enum Event {
        SameRead,
        NextRead,
        FailedRead,
        OtherStream,
    }
    for event in [
        Event::SameRead,
        Event::NextRead,
        Event::FailedRead,
        Event::OtherStream,
    ] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let old = implement(&rt);
        let edited = edit_yaml(&mut rt);
        press(&mut rt, FORM);
        match event {
            Event::SameRead => read_as_editor(&mut rt, old.clone()),
            Event::NextRead => {
                let entity = next_revision(&rt, "Add tests.");
                read_as_editor(&mut rt, entity);
            }
            Event::FailedRead => {
                read_without_loops(&mut rt, old.number + 1);
                assert!(rt.find("flow-loop-drawer").is_some());
                assert!(!shows_text(&rt, DELETED));
                read_as_editor(&mut rt, old.clone());
            }
            Event::OtherStream => press(&mut rt, "drawer-stream/segment1"),
        }
        press(&mut rt, YAML);
        assert_eq!(copied_yaml(&mut rt).as_ref(), Some(&edited), "{event:?}");
        assert!(shows_text(&rt, UNSAVED), "{event:?}");
        let save = save_yaml(&mut rt, &mut rx);
        assert_eq!(
            save,
            Some((old.number, LoopText::Stored(old.text), edited)),
            "{event:?}"
        );
    }
}

/// Catches unsaved YAML that is discarded without a question when the drawer closes or shows another
/// loop, and a form draft that is discarded with it.
#[test]
fn the_drawer_asks_before_it_drops_yaml() {
    type Leave = fn(&mut Runtime<AppState>);
    let command: Leave = |rt| {
        rt.update(|s, tx| assert!(s.run_command("loop.open:core/review", tx)));
    };
    let escape: Leave = |rt| rt.key(KeyEvent::from(Key::Escape));
    let other: Leave = |rt| click_key(rt, "schedule-strip-core/nightly-audit");
    let same: Leave = |rt| click_key(rt, "flow-loop-header-core/implement");
    let close: Leave = |rt| click_key(rt, "drawer-close-btn");
    for (name, leave, opens) in [
        ("command", command, Some(REVIEW)),
        ("another loop", other, Some("core/nightly-audit")),
        ("Escape", escape, None),
        ("the same loop", same, None),
        ("Close", close, None),
    ] {
        for tab in [FORM, YAML] {
            let case = format!("{name}, {tab}");
            let (mut rt, _rx) = build_loops_runtime("loops-drawer");
            press(&mut rt, "drawer-trig-without-rm-blocked");
            let edited = edit_yaml(&mut rt);
            press(&mut rt, tab);

            leave(&mut rt);
            refresh(&mut rt);
            press(&mut rt, "leave-guard-stay-btn");
            assert_eq!(rt.state.loops_ui.drawer_loop.as_deref(), Some(ID), "{case}");
            assert_eq!(yaml_tab(&rt), edited, "{case}");

            leave(&mut rt);
            refresh(&mut rt);
            press(&mut rt, "leave-guard-discard-btn");
            assert_eq!(rt.state.loops_ui.drawer_loop.as_deref(), opens, "{case}");
            assert_eq!(rt.find("flow-loop-drawer").is_some(), opens.is_some());
            assert!(!rt.state.loops_ui.is_yaml_dirty(), "{case}");
            assert!(rt.state.loops_ui.drafts.loops.contains_key(ID), "{case}");
        }
    }
}

/// Catches a question about YAML that stays after its save, when nothing would be lost anymore.
#[test]
fn the_drawer_closes_once_its_yaml_is_saved() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let edited = edit_yaml(&mut rt);
    assert!(save_yaml(&mut rt, &mut rx).is_some());
    press(&mut rt, "drawer-close-btn");
    assert!(rt.find("leave-guard-stay-btn").is_some());
    let revision = implement(&rt).number + 1;
    let saved = yaml_saved(&rt, revision, &edited);
    apply(&mut rt, saved);
    assert!(rt.find("leave-guard-stay-btn").is_none());
    assert!(rt.find("flow-loop-drawer").is_none());
}

/// Catches a loop that takes the drawer from unsaved YAML because its creation ends.
#[test]
fn a_created_loop_leaves_unsaved_yaml_open() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    let edited = edit_yaml(&mut rt);
    let mut entity = next_revision(&rt, "Triage.");
    entity.key.identifier = "core/triage".into();
    entity.value["name"] = json!("core/triage");
    let created = BackendEvent::LoopCreated {
        project: "core".into(),
        name: "core/triage".into(),
        entity,
    };
    apply(&mut rt, created);
    assert!(rt.find("flow-loop-node-core/triage").is_some());
    assert_eq!(copied_yaml(&mut rt), Some(edited));
}

/// Catches an edit of the form that a save of the YAML drops, whether it came first or during the
/// save.
#[test]
fn a_form_draft_outlives_a_save_of_the_yaml() {
    for form_first in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let revision = implement(&rt).number + 1;
        if form_first {
            press(&mut rt, "drawer-trig-without-rm-blocked");
        }
        let edited = edit_yaml(&mut rt);
        let save = save_yaml(&mut rt, &mut rx);
        assert_eq!(save.map(|(.., text)| text).as_ref(), Some(&edited));
        press(&mut rt, FORM);
        if !form_first {
            press(&mut rt, "drawer-trig-without-rm-blocked");
        }
        let saved = yaml_saved(&rt, revision, &edited);
        apply(&mut rt, saved);
        let mut stored = implement(&rt);
        stored.number = revision;
        stored.text = edited;
        read_as_editor(&mut rt, stored);

        assert!(rt.find("drawer-trig-without-rm-blocked").is_none());
        let saves = save_form(&mut rt, &mut rx);
        assert_eq!(saves.len(), 1, "{form_first}");
        assert_eq!(saves[0].key.identifier, ID);
    }
}

/// Catches a second save of the same YAML while the server still writes the first one, and a save
/// that stays unavailable after the server refused one.
#[test]
fn the_yaml_is_saved_once_until_the_server_answers() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let edited = edit_yaml(&mut rt);
    assert!(save_yaml(&mut rt, &mut rx).is_some());
    assert_eq!(save_yaml(&mut rt, &mut rx), None);
    click_in_drawer(&mut rt, "drawer-yaml-save-btn");
    assert!(rt.find("leave-guard-stay-btn").is_none());
    rt.update(|s, tx| assert!(!s.run_command(ids::FLOW_SAVE, tx)));
    let commands = sent(&mut rx);
    assert!(
        !commands
            .iter()
            .any(|command| matches!(command, AppCommand::SaveLoopText { .. }))
    );

    let refused = yaml_refused(&rt, unavailable());
    apply(&mut rt, refused);
    assert!(rt.find("drawer-failed-callout").is_some());
    let save = save_yaml(&mut rt, &mut rx);
    assert_eq!(save.map(|(.., text)| text), Some(edited));
}

/// Catches the reply to a save from an earlier visit to the project that ends the running save, or
/// that the open loop takes for the reply to its own save.
#[test]
fn a_reply_from_an_earlier_visit_leaves_the_running_save() {
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Save {
        Form,
        Yaml(&'static str),
    }
    for earlier in [Save::Form, Save::Yaml(REVIEW), Save::Yaml(ID)] {
        for refused in [false, true] {
            for running in [Save::Form, Save::Yaml(ID)] {
                let case = format!("{earlier:?}, {refused}, {running:?}");
                let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
                let old = implement(&rt);
                let review =
                    stored_entity("loop", REVIEW, &rt.state.loops_ui.stored_loops[REVIEW].0);
                let project = project_entity(&rt.state);
                let open = |rt: &mut Runtime<AppState>, command: &str| {
                    rt.update(|s, tx| assert!(s.run_command(command, tx)));
                    refresh(rt);
                };

                let reply = if let Save::Yaml(name) = earlier {
                    if name == REVIEW {
                        open(&mut rt, "loop.open:core/review");
                    }
                    let edited = edit_yaml(&mut rt);
                    assert!(save_yaml(&mut rt, &mut rx).is_some());
                    let request_id = running_save(&rt);
                    let (project, name) = ("core".into(), name.into());
                    if refused {
                        BackendEvent::LoopTextSaveFailed {
                            request_id,
                            project,
                            name,
                            failure: unavailable(),
                        }
                    } else {
                        BackendEvent::LoopTextSaved {
                            request_id,
                            project,
                            name,
                            revision: old.number + 1,
                            text: sent_in(old.number + 1, &edited),
                        }
                    }
                } else {
                    press(&mut rt, "drawer-trig-without-rm-blocked");
                    assert_eq!(save_form(&mut rt, &mut rx).len(), 1);
                    let saved = if refused { REVIEW } else { ID };
                    form_saved(&rt, saved, old.number + 1)
                };

                open(&mut rt, "loop.open:billing/review");
                press(&mut rt, "leave-guard-discard-btn");
                open(&mut rt, "loop.open:core/implement");
                let read = BackendEvent::FlowProjectLoaded {
                    project: "core".into(),
                    error: None,
                    head_number: old.number,
                    project_entity: Some(project),
                    loop_entities: vec![old.clone(), review],
                };
                apply(&mut rt, read);
                assert!(rt.find("flow-loop-drawer").is_some());

                let edited = if running == Save::Form {
                    press(&mut rt, "drawer-stream/segment1");
                    assert_eq!(save_form(&mut rt, &mut rx).len(), 1, "{case}");
                    None
                } else {
                    let edited = edit_yaml(&mut rt);
                    assert!(save_yaml(&mut rt, &mut rx).is_some(), "{case}");
                    Some(edited)
                };
                apply(&mut rt, reply);
                assert!(!save_is_enabled(&rt), "{case}");
                assert!(rt.find("drawer-failed-callout").is_none(), "{case}");
                sent(&mut rx);
                press(&mut rt, "loops-save-btn");
                assert!(sent(&mut rx).is_empty(), "{case}");

                let Some(edited) = edited else {
                    assert!(rt.state.loops_ui.drafts.loops.contains_key(ID), "{case}");
                    let request_id = running_save(&rt);
                    let ended = BackendEvent::FlowSaveFinished {
                        request_id,
                        project: "core".into(),
                        results: Vec::new(),
                        summary: "Nothing was saved".into(),
                    };
                    apply(&mut rt, ended);
                    assert_eq!(save_form(&mut rt, &mut rx).len(), 1, "{case}");
                    continue;
                };
                let ended = yaml_refused(&rt, unavailable());
                apply(&mut rt, ended);
                let save = save_yaml(&mut rt, &mut rx);
                assert_eq!(
                    save,
                    Some((old.number, LoopText::Stored(old.text), edited)),
                    "{case}"
                );
            }
        }
    }
}

/// Catches a deleted loop that looks like one whose read failed, and one that the page still names
/// after its last unsaved change is discarded.
#[test]
fn a_deleted_loop_with_unsaved_changes_is_named() {
    type Discard = fn(&mut Runtime<AppState>);
    let banner: Discard = |rt| press(rt, "discard-deleted-loop-core/implement");
    let page: Discard = |rt| press(rt, "loops-discard-btn");
    let dialog: Discard = |rt| {
        press(rt, "drawer-close-btn");
        press(rt, "leave-guard-discard-btn");
    };
    for (name, yaml, discard) in [
        ("banner, form", false, banner),
        ("banner, YAML", true, banner),
        ("page, form", false, page),
        ("page, YAML", true, page),
        ("dialog, YAML", true, dialog),
    ] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        if yaml {
            edit_yaml(&mut rt);
        } else {
            press(&mut rt, "drawer-trig-without-rm-blocked");
        }
        let read = implement(&rt).number;
        read_without_loops(&mut rt, read + 1);
        assert!(!shows_text(&rt, DELETED), "{name}");

        // This read can be from before the loop was created.
        read_after_deletion(&mut rt, read);
        assert!(!shows_text(&rt, DELETED), "{name}");

        read_after_deletion(&mut rt, read + 1);
        assert!(shows_text(&rt, DELETED), "{name}");
        assert!(rt.find("flow-loop-drawer").is_some(), "{name}");
        assert!(!save_is_enabled(&rt), "{name}");
        sent(&mut rx);
        press(&mut rt, "loops-save-btn");
        assert!(sent(&mut rx).is_empty(), "{name}");

        assert!(rt.find(CARD).is_some(), "{name}");
        discard(&mut rt);
        assert!(!shows_text(&rt, DELETED), "{name}");
        assert!(rt.find("flow-loop-drawer").is_none(), "{name}");
        assert!(rt.find(CARD).is_none(), "{name}");
        assert!(!rt.state.loops_ui.has_unsaved_changes(), "{name}");
    }
}

/// Catches a message about unsaved changes to a deleted loop that stays after the member undid them,
/// and an undo that they can't take back.
#[test]
fn undoing_the_edit_of_a_deleted_loop_hides_the_message() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    let old = implement(&rt);
    let edited = edit_yaml(&mut rt);
    read_after_deletion(&mut rt, old.number + 1);
    assert!(shows_text(&rt, DELETED));

    click_key(&mut rt, "drawer-yaml-editor");
    command_key(&mut rt, 'z');
    refresh(&mut rt);
    assert_eq!(yaml_tab(&rt), old.text);
    assert!(!shows_text(&rt, DELETED));

    rt.key(KeyEvent {
        key: Key::Command('z'),
        mods: Mods {
            cmd: true,
            shift: true,
            ..Mods::default()
        },
    });
    refresh(&mut rt);
    assert_eq!(yaml_tab(&rt), edited);
    assert!(shows_text(&rt, DELETED));
}

/// Catches a deleted loop that stays open although nothing of it is unsaved.
#[test]
fn a_deleted_loop_without_unsaved_changes_closes() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    let head = implement(&rt).number + 1;
    read_after_deletion(&mut rt, head);
    assert!(rt.find("flow-loop-drawer").is_none());
    assert!(!shows_text(&rt, DELETED));
}

/// Catches a deleted loop that is sent with the other drafts, or that keeps them from being saved.
#[test]
fn a_save_leaves_out_a_deleted_loop() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let head = implement(&rt).number + 1;
    press(&mut rt, "drawer-trig-without-rm-blocked");
    rt.update(|s, tx| assert!(s.run_command("loop.open:core/review", tx)));
    refresh(&mut rt);
    press(&mut rt, "drawer-condition-input");
    rt.paste(" && true");
    refresh(&mut rt);
    read_after_deletion(&mut rt, head);
    assert!(shows_text(&rt, DELETED));

    let saves = save_form(&mut rt, &mut rx);
    let saved: Vec<_> = saves.iter().map(|save| &save.key.identifier).collect();
    assert_eq!(saved, [REVIEW]);
    let saved = form_saved(&rt, REVIEW, head + 1);
    apply(&mut rt, saved);
    assert!(shows_text(&rt, DELETED));
    assert!(!save_is_enabled(&rt));
    assert!(save_form(&mut rt, &mut rx).is_empty());
}

/// Catches YAML that a save of the member's own form makes stale, and that reverts it when saved.
#[test]
fn a_form_save_leaves_the_yaml_nothing_to_save() {
    for read_first in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        press(&mut rt, "drawer-trig-without-rm-blocked");
        assert_eq!(save_form(&mut rt, &mut rx).len(), 1);
        press(&mut rt, YAML);
        let saved = next_revision(&rt, "Without blocked.");
        let revision = saved.number;
        let reply = form_saved(&rt, ID, revision);
        if read_first {
            read_as_editor(&mut rt, saved.clone());
            apply(&mut rt, reply);
        } else {
            apply(&mut rt, reply);
            assert!(rt.find("loops-save-btn").is_none());
            read_as_editor(&mut rt, saved.clone());
        }
        assert_eq!(copied_yaml(&mut rt), Some(saved.text), "{read_first}");
        assert!(rt.find("loops-save-btn").is_none(), "{read_first}");
    }
}

/// Catches the reply to a form save that puts the old text back under its revision, over a later
/// read.
#[test]
fn a_late_reply_to_a_form_save_keeps_the_newer_read() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    press(&mut rt, "drawer-trig-without-rm-blocked");
    assert_eq!(save_form(&mut rt, &mut rx).len(), 1);
    let revision = implement(&rt).number + 1;
    let mut theirs = next_revision(&rt, "Add tests.");
    theirs.number = revision + 1;
    read_as_editor(&mut rt, theirs.clone());
    let saved = form_saved(&rt, ID, revision);
    apply(&mut rt, saved);

    assert_eq!(rt.state.loops_ui.prompt_edit.text, "Add tests.");
    let edited = edit_yaml(&mut rt);
    let save = save_yaml(&mut rt, &mut rx);
    assert_eq!(
        save,
        Some((theirs.number, LoopText::Stored(theirs.text), edited))
    );
}

/// Catches a read of the same text that moves the cursor or drops the undo history.
#[test]
fn a_read_of_the_same_text_leaves_the_editor() {
    let texts = [false, true].map(|reads| {
        let (mut rt, _rx) = build_loops_runtime("loops-drawer");
        open_yaml(&mut rt);
        rt.paste("x");
        rt.key(KeyEvent::from(Key::Backspace));
        rt.key(KeyEvent::from(Key::Left));
        refresh(&mut rt);
        if reads {
            let entity = implement(&rt);
            read_as_editor(&mut rt, entity);
        }
        rt.paste("y");
        refresh(&mut rt);
        let typed = yaml_tab(&rt).to_owned();
        command_key(&mut rt, 'z');
        command_key(&mut rt, 'z');
        refresh(&mut rt);
        (typed, yaml_tab(&rt).to_owned())
    });
    assert!(texts[0].1.contains('x'));
    assert_eq!(texts[0], texts[1]);
}

/// Returns whether the drawer says that **YAML** has an edit of an older revision.
fn advises_to_discard(rt: &Runtime<AppState>) -> bool {
    let elements = rt.elements();
    let mut texts = elements
        .iter()
        .filter_map(|element| element.text.as_deref());
    texts.any(|text| text.contains("YAML keeps your edit of revision"))
}

/// Catches a revision that the form can't show and that closes the drawer, with or without an edit,
/// and advice for an edit of an older revision that the member doesn't have.
#[test]
fn a_revision_that_the_form_cant_show_stays_open_as_yaml() {
    for edits in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let old = implement(&rt);
        let edited = edits.then(|| edit_yaml(&mut rt));
        let mut broken = next_revision(&rt, "Add tests.");
        broken.value["trigger"] = json!({ "on": 3 });
        read_as_editor(&mut rt, broken.clone());
        assert!(rt.find("drawer-unreadable-callout").is_some(), "{edits}");
        press(&mut rt, YAML);
        let shown = edited.clone().unwrap_or_else(|| broken.text.clone());
        assert_eq!(copied_yaml(&mut rt), Some(shown), "{edits}");
        assert_eq!(shows_text(&rt, UNSAVED), edits);
        assert_eq!(advises_to_discard(&rt), edits);
        if let Some(edited) = edited {
            let save = save_yaml(&mut rt, &mut rx);
            assert_eq!(
                save,
                Some((
                    old.number,
                    LoopText::Stored(old.text.clone()),
                    edited.clone()
                ))
            );
            click_in_drawer(&mut rt, "drawer-discard-yaml-btn");
            assert_eq!(yaml_tab(&rt), edited);
            let refused = yaml_refused(&rt, unavailable());
            apply(&mut rt, refused);
            assert_eq!(yaml_tab(&rt), edited);
            click_in_drawer(&mut rt, "drawer-discard-yaml-btn");
            assert_eq!(copied_yaml(&mut rt).as_ref(), Some(&broken.text));
        }
        assert!(rt.find("drawer-discard-yaml-btn").is_none(), "{edits}");

        // An edit of the shown revision has no newer source to go to.
        edit_yaml(&mut rt);
        assert!(rt.find("drawer-discard-yaml-btn").is_none(), "{edits}");
        assert!(!advises_to_discard(&rt), "{edits}");

        let mut fixed = old;
        fixed.number = broken.number + 1;
        read_as_editor(&mut rt, fixed);
        assert!(rt.find("drawer-unreadable-callout").is_none(), "{edits}");
    }
}
