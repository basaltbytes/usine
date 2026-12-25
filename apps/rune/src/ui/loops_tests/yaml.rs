//! Reads that arrive while the drawer of the Loops page has a save in progress.

use rune::{Key, KeyEvent, Runtime};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{ConfigurationEntityKey, ConfigurationEntityView};
use usine_rune_core::commands::{AppCommand, BackendEvent, ServerPhase};
use usine_rune_core::flow::{EntitySaveResult, EntitySaveStatus};

use super::read_only::{ID, apply, implement, next_revision, read, refresh};
use super::{build_loops_runtime, can, click_key, project_entity};
use crate::state::AppState;
use crate::ui::loops::{DrawerEditorMode, open_loop_drawer, state::close_loop_drawer};

struct Sent {
    save: String,
    expected: u64,
    original_text: String,
    text: String,
}

/// Returns the YAML saves sent since the last call.
fn sent_yaml(rx: &mut UnboundedReceiver<AppCommand>) -> Vec<Sent> {
    std::iter::from_fn(|| rx.try_recv().ok())
        .filter_map(|command| match command {
            AppCommand::SaveLoopText {
                save,
                expected,
                original_text,
                text,
                ..
            } => Some(Sent {
                save,
                expected,
                original_text,
                text,
            }),
            _ => None,
        })
        .collect()
}

fn yaml(rt: &Runtime<AppState>) -> &str {
    &rt.state.loops_ui.yaml_edit.text
}

fn open_yaml(rt: &mut Runtime<AppState>) {
    click_key(rt, "drawer-mode-seg/segment1");
    refresh(rt);
}

fn press(rt: &mut Runtime<AppState>, key: Key) {
    click_key(rt, "drawer-yaml-editor");
    rt.key(KeyEvent::from(key));
    refresh(rt);
}

/// Types `x` in the drawer's YAML and saves it.
fn save_an_edit(rt: &mut Runtime<AppState>, rx: &mut UnboundedReceiver<AppCommand>) -> Sent {
    open_yaml(rt);
    press(rt, Key::Text("x".into()));
    click_key(rt, "drawer-yaml-save-btn");
    refresh(rt);
    let mut sent = sent_yaml(rx);
    assert_eq!(sent.len(), 1);
    sent.remove(0)
}

fn read_allowed(rt: &mut Runtime<AppState>, entity: ConfigurationEntityView) {
    let project = project_entity(&rt.state);
    read(rt, Some(project), entity);
}

fn saved(sent: &Sent, revision: u64) -> BackendEvent {
    BackendEvent::LoopTextSaved {
        save: sent.save.clone(),
        project: "core".into(),
        name: ID.into(),
        revision,
        text: sent.text.clone(),
    }
}

/// Catches the answer to a form save that puts old YAML under a newer read, so that YAML the member
/// never edited can be saved over a later revision.
#[test]
fn a_form_save_leaves_no_yaml_to_save() {
    for (reads_first, read_revision, revision) in [
        (true, 13, 13),
        (true, 14, 13),
        (true, 13, 14),
        (false, 13, 13),
    ] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        click_key(&mut rt, "drawer-trig-without-rm-blocked");
        let mut project = project_entity(&rt.state);
        let mut entity = next_revision(&rt, "Implement the issue.");
        entity.number = read_revision;
        click_key(&mut rt, "loops-save-btn");
        let finished = BackendEvent::FlowSaveFinished {
            project: "core".into(),
            results: vec![EntitySaveResult {
                id: format!("loop:{ID}"),
                key: ConfigurationEntityKey::new("loop", ID),
                status: EntitySaveStatus::Saved { revision },
            }],
            summary: "Saved 1 change.".into(),
        };
        if reads_first {
            read(&mut rt, Some(project.clone()), entity.clone());
            apply(&mut rt, finished);
            if read_revision >= revision {
                assert_eq!(rt.state.loops_ui.prompt_edit.text, "Implement the issue.");
            }
        } else {
            apply(&mut rt, finished);
            read(&mut rt, Some(project.clone()), entity.clone());
        }
        open_yaml(&mut rt);
        assert_eq!(implement(&rt).number, revision.max(read_revision));
        assert_eq!(yaml(&rt), entity.text);
        assert!(!rt.state.loops_ui.has_unsaved_changes());

        let allowed = project.clone();
        project.can = Some(can(false, true));
        let next = next_revision(&rt, "Add regression tests.");
        read(&mut rt, Some(project), next.clone());
        assert_eq!(yaml(&rt), next.text);
        read(&mut rt, Some(allowed), next);
        assert!(rt.find("loops-save-btn").is_none());
        assert!(sent_yaml(&mut rx).is_empty());
    }
}

/// Catches a read before the answer to a YAML save that drops the edit undone since the save. The
/// server formats the YAML that it stores, so the read doesn't have the text that was sent.
#[test]
fn an_edit_undone_during_its_save_can_be_saved() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let unchanged = implement(&rt);
    let sent = save_an_edit(&mut rt, &mut rx);
    press(&mut rt, Key::Backspace);
    assert_eq!(yaml(&rt), unchanged.text);

    let formatted = next_revision(&rt, "Formatted.");
    assert_ne!(formatted.text, sent.text);
    for entity in [unchanged.clone(), formatted.clone()] {
        read_allowed(&mut rt, entity);
        assert_eq!(yaml(&rt), unchanged.text);
    }
    apply(&mut rt, saved(&sent, 13));
    assert_eq!(yaml(&rt), unchanged.text);

    click_key(&mut rt, "loops-save-btn");
    let again = sent_yaml(&mut rx).remove(0);
    assert_eq!(again.expected, 13);
    assert_eq!(again.original_text, formatted.text);
    assert_eq!(again.text, unchanged.text);
}

/// Catches a second YAML save that starts from the revision of the first one, and an answer to
/// another save that lets it through.
#[test]
fn a_yaml_save_waits_for_the_one_before() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let sent = save_an_edit(&mut rt, &mut rx);
    press(&mut rt, Key::Text("y".into()));
    let edited = yaml(&rt).to_owned();
    let other = BackendEvent::LoopTextSaveFailed {
        save: "other".into(),
    };
    apply(&mut rt, other);
    click_key(&mut rt, "drawer-yaml-save-btn");
    click_key(&mut rt, "loops-save-btn");
    assert!(sent_yaml(&mut rx).is_empty());

    apply(&mut rt, saved(&sent, 13));
    click_key(&mut rt, "loops-save-btn");
    let again = sent_yaml(&mut rx).remove(0);
    assert_eq!(again.expected, 13);
    assert_eq!(again.original_text, sent.text);
    assert_eq!(again.text, edited);
}

/// Catches YAML without edits that stays at an old revision after a save of it ended, and that the
/// member could then save over the change of someone else.
#[test]
fn yaml_without_edits_follows_the_loop_after_its_save_ends() {
    #[derive(Clone, Copy, Debug)]
    enum End {
        Refused,
        ServerStopped,
        SavedAfterReopening,
        Saved,
    }
    for end in [
        End::Refused,
        End::ServerStopped,
        End::SavedAfterReopening,
        End::Saved,
    ] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let sent = save_an_edit(&mut rt, &mut rx);
        if !matches!(end, End::Saved) {
            press(&mut rt, Key::Backspace);
        }
        if matches!(end, End::SavedAfterReopening) {
            close_loop_drawer(&mut rt.state);
            open_loop_drawer(&mut rt.state, ID);
            rt.state.loops_ui.drawer_mode = DrawerEditorMode::Yaml;
            refresh(&mut rt);
        }
        let entity = next_revision(&rt, "Add tests.");
        read_allowed(&mut rt, entity.clone());
        match end {
            End::Refused => {
                let save = sent.save.clone();
                apply(&mut rt, BackendEvent::LoopTextSaveFailed { save });
            }
            End::ServerStopped => {
                let mut server = rt.state.server.clone();
                assert_eq!(server.phase, ServerPhase::Ready);
                server.phase = ServerPhase::Starting;
                apply(&mut rt, BackendEvent::ServerStatusChanged(server));
            }
            End::SavedAfterReopening | End::Saved => apply(&mut rt, saved(&sent, 13)),
        }
        assert_eq!(yaml(&rt), entity.text, "{end:?}");
        assert_eq!(rt.state.loops_ui.prompt_edit.text, "Add tests.", "{end:?}");
        assert!(!rt.state.loops_ui.has_unsaved_changes(), "{end:?}");
        assert!(!rt.state.loops_ui.is_saving(), "{end:?}");
    }
}

/// Catches a refused YAML save that drops the text the member sent.
#[test]
fn a_refused_yaml_save_keeps_its_text() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let sent = save_an_edit(&mut rt, &mut rx);
    let save = sent.save.clone();
    apply(&mut rt, BackendEvent::LoopTextSaveFailed { save });
    assert_eq!(yaml(&rt), sent.text);
    click_key(&mut rt, "loops-save-btn");
    assert_eq!(sent_yaml(&mut rx).len(), 1);
}
