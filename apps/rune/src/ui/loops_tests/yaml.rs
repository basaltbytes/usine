//! Unsaved YAML in the loop drawer, while reads and saves arrive and the drawer changes.

use rune::{Key, KeyEvent, Runtime};
use serde_json::json;
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::ConfigurationEntityView;
use usine_rune_core::commands::{AppCommand, BackendEvent};
use usine_rune_core::flow::{EntitySave, EntitySaveStatus};

use super::drawer::click_in_drawer;
use super::read_only::{
    ID, REVIEW, apply, command_key, copied_yaml, form_saved, implement, next_revision, open_yaml,
    read, refresh, save_yaml, shows_text, yaml_tab,
};
use super::{build_loops_runtime, click_key, project_entity};
use crate::commands::ids;
use crate::state::AppState;

const FORM: &str = "drawer-mode-seg/segment0";
const YAML: &str = "drawer-mode-seg/segment1";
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

fn yaml_saved(revision: u64, text: &str) -> BackendEvent {
    BackendEvent::LoopTextSaved {
        project: "core".into(),
        name: ID.into(),
        revision,
        text: text.into(),
    }
}

fn yaml_refused(status: EntitySaveStatus) -> BackendEvent {
    BackendEvent::LoopTextSaveFailed {
        project: "core".into(),
        name: ID.into(),
        status,
    }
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
/// put the old text back.
#[test]
fn a_save_names_the_revision_that_the_edit_started_from() {
    for restored in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let old = implement(&rt);
        let edited = edit_yaml(&mut rt);
        let theirs = next_revision(&rt, "Add tests.");
        read_as_editor(&mut rt, theirs.clone());
        if restored {
            let mut entity = old.clone();
            entity.number = theirs.number + 1;
            read_as_editor(&mut rt, entity);
        }
        let save = save_yaml(&mut rt, &mut rx);
        assert_eq!(save, Some((old.number, old.text, edited.clone())));

        let conflict = EntitySaveStatus::Stale {
            expected: old.number,
            current: theirs.number,
            message: "The configuration changed.".into(),
        };
        apply(&mut rt, yaml_refused(conflict));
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
        assert_eq!(save, Some((old.number, old.text, edited)), "{event:?}");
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
    apply(&mut rt, yaml_saved(revision, &edited));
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
        apply(&mut rt, yaml_saved(revision, &edited));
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

    let failed = EntitySaveStatus::Failed {
        message: "service unavailable".into(),
    };
    apply(&mut rt, yaml_refused(failed));
    assert!(rt.find("drawer-failed-callout").is_some());
    let save = save_yaml(&mut rt, &mut rx);
    assert_eq!(save.map(|(.., text)| text), Some(edited));
}

/// Catches a deleted loop that looks like one whose read failed.
#[test]
fn a_deleted_loop_with_unsaved_changes_is_named() {
    for yaml in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        if yaml {
            edit_yaml(&mut rt);
        } else {
            press(&mut rt, "drawer-trig-without-rm-blocked");
        }
        let head = implement(&rt).number + 1;
        read_without_loops(&mut rt, head);
        assert!(!shows_text(&rt, DELETED), "{yaml}");

        let mut configuration = rt.state.configuration.clone().expect("a configuration");
        configuration.loops.retain(|entry| entry.name != ID);
        apply(&mut rt, BackendEvent::ConfigurationLoaded(configuration));
        read_without_loops(&mut rt, head);
        assert!(shows_text(&rt, DELETED), "{yaml}");
        assert!(rt.find("flow-loop-drawer").is_some(), "{yaml}");
        sent(&mut rx);
        press(&mut rt, "loops-save-btn");
        assert!(sent(&mut rx).is_empty(), "{yaml}");

        press(&mut rt, "discard-deleted-loop-core/implement");
        assert!(!shows_text(&rt, DELETED), "{yaml}");
        assert!(rt.find("flow-loop-drawer").is_none(), "{yaml}");
        assert!(!rt.state.loops_ui.has_unsaved_changes(), "{yaml}");
    }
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
        if read_first {
            read_as_editor(&mut rt, saved.clone());
            apply(&mut rt, form_saved(revision));
        } else {
            apply(&mut rt, form_saved(revision));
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
    apply(&mut rt, form_saved(revision));

    assert_eq!(rt.state.loops_ui.prompt_edit.text, "Add tests.");
    let edited = edit_yaml(&mut rt);
    let save = save_yaml(&mut rt, &mut rx);
    assert_eq!(save, Some((theirs.number, theirs.text, edited)));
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

/// Catches a revision that the form can't show and that closes the drawer, with or without an edit.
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
        let shown = edited.clone().unwrap_or(broken.text);
        assert_eq!(copied_yaml(&mut rt), Some(shown), "{edits}");
        assert_eq!(shows_text(&rt, UNSAVED), edits);
        if let Some(edited) = edited {
            let save = save_yaml(&mut rt, &mut rx);
            assert_eq!(save, Some((old.number, old.text.clone(), edited)));
        }

        let mut fixed = old;
        fixed.number = broken.number + 1;
        read_as_editor(&mut rt, fixed);
        assert!(rt.find("drawer-unreadable-callout").is_none(), "{edits}");
    }
}
