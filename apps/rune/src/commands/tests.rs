use std::collections::HashSet;

use rune::{Key, KeyEvent, Mods, PhysicalKeyCode, Runtime, TextEdit};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use usine_rune_core::api::types::{FactoryOverview, NeedView};
use usine_rune_core::commands::{AppCommand, BackendEvent};
use usine_rune_core::config::OperatorConfig;

use super::{Command, CommandCall, CommandId};
use crate::registry::Owner;
use crate::state::{AppState, Route, scenes};
use crate::ui::tests::{build_scene_runtime, shortcut};

mod presses;
mod scripts;

type Sent = mpsc::UnboundedReceiver<AppCommand>;

/// Opens `scene` with a `keymap` read from `config.json`.
fn open(scene: &str, keymap: Value) -> (Runtime<AppState>, Sent) {
    let (mut rt, mut sent) = build_scene_runtime(scene);
    load(
        &mut rt,
        Ok(OperatorConfig {
            keymap,
            ..Default::default()
        }),
    );
    while sent.try_recv().is_ok() {}
    (rt, sent)
}

fn load(rt: &mut Runtime<AppState>, config: Result<OperatorConfig, String>) {
    rt.update(|state, tx| {
        state.apply_backend_event(BackendEvent::OperatorConfigLoaded(config), tx);
    });
    frame(rt);
}

fn frame(rt: &mut Runtime<AppState>) {
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn press(rt: &mut Runtime<AppState>, ev: KeyEvent) {
    rt.key(ev);
    frame(rt);
}

fn sent_commands(sent: &mut Sent) -> Vec<AppCommand> {
    std::iter::from_fn(|| sent.try_recv().ok()).collect()
}

fn letter(key: &str) -> KeyEvent {
    KeyEvent::from(Key::Text(key.to_owned()))
}

fn refreshed(sent: &mut Sent) -> bool {
    let mut sent = sent_commands(sent).into_iter();
    sent.any(|cmd| matches!(cmd, AppCommand::RefreshAll))
}

fn shortcut_of(rt: &Runtime<AppState>, key: &str) -> Value {
    fn find<'a>(node: &'a Value, key: &str) -> Option<&'a Value> {
        if node["key"] == key {
            return Some(node);
        }
        let children = node["children"].as_array()?;
        children.iter().find_map(|child| find(child, key))
    }
    let tree = rt.accessibility_json();
    let node = find(&tree, key).unwrap_or_else(|| panic!("missing {key}"));
    node["shortcut"].clone()
}

/// Catches an override that adds a chord but leaves the default command on it, and one that a
/// different spelling of the same keys slips past.
#[test]
fn a_rebound_chord_runs_its_new_command_and_no_longer_the_old_one() {
    let keymap = json!({ "Shift+Mod+P": "palette.open", "mod+k": "view.refresh" });
    let (mut rt, mut sent) = open("overview", keymap);
    press(&mut rt, shortcut('k'));
    assert!(!rt.state.palette_open);
    assert!(refreshed(&mut sent));

    let mut palette = shortcut('p');
    palette.mods.shift = true;
    press(&mut rt, palette);
    assert!(rt.state.palette_open);
}

/// Catches `null` read as a missing entry, which would leave the default in place.
#[test]
fn an_unbound_default_does_nothing_and_shows_no_hint() {
    let (mut rt, mut sent) = open("sidebar", json!({ "mod+r": null, "mod+n": null }));
    press(&mut rt, shortcut('r'));
    assert!(!refreshed(&mut sent));
    press(&mut rt, shortcut('n'));
    assert_ne!(rt.state.route, Route::Conversations);
    assert_eq!(shortcut_of(&rt, "nav-new-conversation"), Value::Null);
}

/// Catches a typo that drops the whole keymap, takes the default away from its chord, or goes
/// unreported.
#[test]
fn a_bad_entry_is_named_once_and_the_other_entries_still_work() {
    let keymap = json!({
        "mod+hyperspace": "palette.open",
        "mod+k": "palette.opne",
        "mod+u": 3,
        "mod+m": "task.move",
        "mod+r": "run.open:",
        "mod+1": "task.open:foo",
        "mod+j": "view.refresh",
    });
    let (mut rt, mut sent) = open("overview", keymap);
    assert_eq!(rt.state.toast_count(), 1);
    for skipped in [
        "mod+hyperspace",
        "palette.opne",
        "mod+u",
        "task.move",
        "no target after run.open:",
        "task.open can't use the target \"foo\"",
    ] {
        assert!(rt.state.has_error_toast(skipped), "{skipped}");
    }
    assert!(!rt.state.has_error_toast("mod+j"));
    press(&mut rt, shortcut('j'));
    assert!(refreshed(&mut sent));
    press(&mut rt, shortcut('r'));
    assert!(refreshed(&mut sent), "the default of a skipped entry");
    press(&mut rt, shortcut('k'));
    assert!(rt.state.palette_open);
}

/// Catches a file saved halfway through an edit, which would take every binding away.
#[test]
fn an_unreadable_file_leaves_the_keys_as_they_are() {
    let (mut rt, mut sent) = open("overview", json!({ "mod+j": "view.refresh" }));
    load(&mut rt, Err("expected `,` at line 4".to_owned()));
    assert!(rt.state.has_error_toast("line 4"));
    press(&mut rt, shortcut('j'));
    assert!(refreshed(&mut sent));
}

/// Catches a single-letter binding that eats the operator's typing.
#[test]
fn a_letter_binding_waits_until_no_field_has_focus() {
    let (mut rt, mut sent) = open("members", json!({ "j": "view.refresh" }));
    rt.click("members-add-login-input");
    press(&mut rt, letter("j"));
    assert_eq!(rt.state.members_ui.add_login.text, "j");
    assert!(!refreshed(&mut sent));

    rt.key(KeyEvent::from(Key::Escape));
    frame(&mut rt);
    press(&mut rt, letter("j"));
    assert_eq!(rt.state.members_ui.add_login.text, "j");
    assert!(refreshed(&mut sent));
}

/// Catches a hint that still reads a constant after its command moved to another chord.
#[test]
fn hints_show_the_chord_that_runs_the_command_now() {
    let keymap = json!({
        "mod+j": "palette.open",
        "mod+shift+n": "conversation.new",
        "mod+shift+s": "editor.save",
        "mod+shift+u": "sidebar.toggle",
        "f5": "view.refresh",
    });
    let (mut rt, _sent) = open("agent-detail-unsaved", keymap);
    let label = |chord: &str| Value::from(chord.parse::<rune::Chord>().expect("chord").label());
    for (key, chord) in [
        ("toolbar-palette", "mod+j"),
        ("nav-new-conversation", "mod+shift+n"),
        ("entity-save-agent-coding-agent", "mod+shift+s"),
        ("sidebar-toggle", "mod+shift+u"),
        ("toolbar-refresh", "f5"),
    ] {
        assert_eq!(shortcut_of(&rt, key), label(chord), "{key}");
    }
    press(&mut rt, shortcut('j'));
    assert_eq!(
        shortcut_of(&rt, "palette-item-view.refresh"),
        label("f5"),
        "palette"
    );
}

/// Catches a chord bound to a page's command that works only once the palette listed it, or that
/// still works under a dialog that covers the page.
#[test]
fn a_chord_runs_a_page_command_while_its_page_offers_it() {
    let (mut rt, mut sent) = open("task", json!({ "mod+m": "task.move:ready" }));
    let moves = |sent: &mut Sent| {
        let sent = std::iter::from_fn(|| sent.try_recv().ok());
        sent.filter(
            |cmd| matches!(cmd, AppCommand::MoveItemLane { to_lane, .. } if to_lane == "ready"),
        )
        .count()
    };
    let task = rt.state.active_task.as_mut().expect("task");
    task.confirm_merge_pr = Some((188, "head".to_owned()));
    rt.invalidate();
    frame(&mut rt);
    press(&mut rt, shortcut('m'));
    assert_eq!(moves(&mut sent), 0);

    press(&mut rt, KeyEvent::from(Key::Escape));
    press(&mut rt, shortcut('m'));
    assert_eq!(moves(&mut sent), 1);

    rt.update(|state, _| state.navigate(Route::Overview));
    frame(&mut rt);
    while sent.try_recv().is_ok() {}
    press(&mut rt, shortcut('m'));
    assert_eq!(moves(&mut sent), 0);
}

/// Catches a French keyboard losing ⌘1, because its digit row types digits with Shift.
#[test]
fn a_digit_chord_works_where_digits_need_shift() {
    let (mut rt, _sent) = open("board", Value::Null);
    let mut one = shortcut('1');
    one.mods = Mods {
        cmd: true,
        shift: true,
        ..Mods::default()
    };
    rt.key_with(one.clone(), PhysicalKeyCode::Digit1, Some('1'));
    frame(&mut rt);
    assert_ne!(rt.state.route, Route::Overview, "⇧⌘1 on a US keyboard");
    rt.key_with(one, PhysicalKeyCode::Digit1, Some('&'));
    frame(&mut rt);
    assert_eq!(rt.state.route, Route::Overview);
}

/// Catches a registry that is fixed at startup: a script adds its commands later, after the
/// operator already bound a key to one.
#[test]
fn a_command_registered_later_gets_its_keys_and_palette_row_and_loses_them_again() {
    let (mut rt, mut sent) = open("overview", json!({ "mod+j": "acme.sync" }));
    let sync = CommandId::new("acme.sync");
    let command = Command::new(sync.clone(), "Sync Acme", |state, _| {
        state.send(AppCommand::RefreshAll);
    });
    rt.state.commands.register(command);
    press(&mut rt, shortcut('j'));
    assert!(refreshed(&mut sent));
    press(&mut rt, shortcut('k'));
    assert!(rt.find("palette-item-acme.sync").is_some());
    press(&mut rt, KeyEvent::from(Key::Escape));

    rt.state.commands.unregister(&Owner::App, &sync);
    press(&mut rt, shortcut('j'));
    assert!(!refreshed(&mut sent));
    press(&mut rt, shortcut('k'));
    assert!(rt.find("palette-item-acme.sync").is_none());
}

/// Catches a chord that picks one of two controls it can't tell apart, and a palette row that runs
/// the control of its neighbour.
#[test]
fn a_chord_for_two_identical_commands_runs_neither_and_each_palette_row_runs_its_own() {
    let (mut rt, mut sent) = open("overview", Value::Null);
    let Some(FactoryOverview::Ready { needs_you, .. }) = &mut rt.state.overview else {
        panic!("overview")
    };
    // Only the first asks before it runs.
    let action = |label: &str, confirm: bool| json!({ "_tag": "Operation", "label": label, "operation": "source.repair", "confirm": confirm });
    needs_you.push(NeedView::from_raw(json!({
        "_tag": "SourceFailureNeed", "id": "sync",
        "notice": { "title": "Sync", "actions": [action("Ask", true), action("Repair", false)] }
    })));
    rt.invalidate();
    frame(&mut rt);
    let repair = |rt: &Runtime<AppState>| {
        let entries = rt.state.commands.entries(&rt.state);
        let entry = entries.into_iter().find(|e| e.title == "Repair · Sync");
        entry.and_then(|e| e.call).expect("page command")
    };
    let call = repair(&rt).to_string();
    let keymap = json!({ "mod+j": call });
    load(
        &mut rt,
        Ok(OperatorConfig {
            keymap,
            ..OperatorConfig::default()
        }),
    );
    let repaired = |sent: &mut Sent| {
        std::iter::from_fn(|| sent.try_recv().ok())
            .any(|cmd| matches!(cmd, AppCommand::CallOperation { .. }))
    };
    press(&mut rt, shortcut('j'));
    assert!(rt.state.pending_operation_confirm.is_none());
    assert!(!repaired(&mut sent));

    press(&mut rt, shortcut('k'));
    rt.state.palette_query = TextEdit::new("Repair · Sync");
    rt.state.palette_query.focused = true;
    rt.invalidate();
    frame(&mut rt);
    press(&mut rt, KeyEvent::from(Key::Enter));
    assert!(rt.state.pending_operation_confirm.is_none());
    assert!(repaired(&mut sent));
}

/// Catches two actions of a page under one ID and target: a key could run neither.
#[test]
fn every_page_action_has_its_own_id_and_target() {
    for (scene, _) in scenes() {
        let (rt, _sent) = build_scene_runtime(scene);
        let entries = rt.state.commands.entries(&rt.state);
        let mut calls = HashSet::new();
        for call in entries.into_iter().filter_map(|entry| entry.call) {
            assert!(calls.insert(call.clone()), "{scene}: {call} twice");
        }
    }
}

/// Catches a task that opens under the wrong repository when Overview knows no project for it.
#[test]
fn a_task_without_a_known_project_opens_in_its_repository() {
    let (mut rt, _sent) = open("overview", Value::Null);
    for (project, repository) in [("core", "acme/app"), ("acme/app", "acme/app")] {
        let task = super::task_target(project, repository, 7);
        rt.update(|state, tx| {
            assert!(state.run_command(task, tx));
        });
        let expected = Route::TaskDetail {
            project: project.to_owned(),
            repository: repository.to_owned(),
            number: 7,
        };
        assert_eq!(rt.state.route, expected);
    }
}

/// Catches a page action whose ID no key can name, because the registry doesn't declare it.
#[test]
fn every_command_that_the_palette_lists_can_be_bound() {
    for (scene, _) in scenes() {
        let (mut rt, _sent) = build_scene_runtime(scene);
        rt.state.palette_query = TextEdit::default();
        let entries = rt.state.commands.entries(&rt.state);
        let calls: Vec<CommandCall> = entries.into_iter().filter_map(|entry| entry.call).collect();
        for call in calls {
            let commands = &mut rt.state.commands;
            let mut skipped = commands.set_keymap(&json!({ "f9": call.to_string() }));
            skipped.extend(commands.unresolved());
            assert!(skipped.is_empty(), "{scene}: {skipped:?}");
        }
    }
}
