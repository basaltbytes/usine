//! Held keys, repeated presses, and presses beside an open run drawer.

use super::*;

const PERSONA: &str = "agent-persona-textarea-coding-agent";

fn command_enter() -> KeyEvent {
    KeyEvent {
        key: Key::Enter,
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    }
}

/// Catches ⌘Enter that no longer saves the editor while a run is open beside it.
#[test]
fn command_enter_saves_the_editor_beside_a_run_drawer() {
    for drawer in [false, true] {
        let (mut rt, mut sent) = open("agent-detail-unsaved", Value::Null);
        if drawer {
            rt.update(|state, _| state.open_run_drawer("run-9".to_owned()));
            frame(&mut rt);
        }
        rt.click(PERSONA);
        frame(&mut rt);
        let field = rt.elements().into_iter().find(|e| e.focused);
        assert!(field.is_some_and(|e| e.path.contains(PERSONA)));
        sent_commands(&mut sent);
        press(&mut rt, command_enter());
        let saves = sent_commands(&mut sent)
            .into_iter()
            .filter(|cmd| matches!(cmd, AppCommand::SaveConfigurationEntity { .. }));
        assert_eq!(saves.count(), 1, "drawer: {drawer}");
    }
}

/// Catches a key that acts on the newest run of the task while the drawer shows another one.
#[test]
fn a_run_command_acts_on_the_run_in_the_drawer_only() {
    let (mut rt, _sent) = open("task", Value::Null);
    let offers = |rt: &Runtime<AppState>, area: &str| {
        let entries = rt.state.commands.entries(&rt.state).into_iter();
        let calls = entries.filter_map(|entry| Some(entry.call?.to_string()));
        calls.filter(|call| call.starts_with(area)).count()
    };
    assert!(offers(&rt, "run.") > 0);
    rt.update(|state, _| state.open_run_drawer("run-9".to_owned()));
    frame(&mut rt);
    assert_eq!(offers(&rt, "run."), 0, "the drawer still loads its run");
    assert!(offers(&rt, "task.move") > 0);
}
