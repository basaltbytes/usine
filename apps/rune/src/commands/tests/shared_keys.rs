//! A default key that several commands share.

use std::cell::RefCell;
use std::rc::Rc;

use super::presses::{PERSONA, command_enter, hold};
use super::scripts::{NOTHING, SYNC, Said, acme, chord, hears, says};
use super::*;

const LIST: CommandId = CommandId::new("acme.list");

/// Registers one command for the Overview and one for the other pages, both on ⌘J.
fn share_a_key(rt: &mut Runtime<AppState>, said: &Said) {
    let commands = &mut rt.state.commands;
    let list = says(LIST, "List", said).chord(chord("mod+j"));
    commands.register_for(acme(), list.when(|s, _| s.route == Route::Overview));
    let sync = says(SYNC, "Synced", said).chord(chord("mod+j"));
    commands.register_for(acme(), sync.when(|s, _| s.route != Route::Overview));
}

fn go(rt: &mut Runtime<AppState>, route: Route) {
    rt.update(|state, _| state.navigate(route));
    frame(rt);
}

/// Catches a key that always runs the command registered first, a second command that is reported
/// as a mistake, and one that shows no key.
#[test]
fn a_shared_key_runs_the_command_that_applies() {
    let said = Said::default();
    let (mut rt, _sent) = open("overview", Value::Null);
    share_a_key(&mut rt, &said);
    let commands = &rt.state.commands;
    assert_eq!(commands.unresolved_in_code(), []);
    for id in [LIST, SYNC] {
        assert_eq!(commands.chord(id.clone()), Some(chord("mod+j")), "{id}");
    }
    assert_eq!(hears(&mut rt, 'j', &said), ["List"]);
    go(&mut rt, Route::Workers);
    assert_eq!(hears(&mut rt, 'j', &said), ["Synced"]);
}

/// Catches a key that stops at a command which is unavailable, though its `when` holds.
#[test]
fn a_shared_key_passes_over_a_command_that_cannot_run() {
    let said = Said::default();
    let (mut rt, _sent) = open("overview", Value::Null);
    let commands = &mut rt.state.commands;
    let list = says(LIST, "List", &said).chord(chord("mod+j"));
    commands.register_for(acme(), list.available(|_| false));
    commands.register_for(acme(), says(SYNC, "Synced", &said).chord(chord("mod+j")));
    assert_eq!(hears(&mut rt, 'j', &said), ["Synced"]);
}

/// Catches a key of the operator that a default overrides on one of the pages.
#[test]
fn a_key_of_the_operator_hides_every_default_that_shares_it() {
    let said = Said::default();
    let (mut rt, mut sent) = open("overview", json!({ "mod+j": "view.refresh" }));
    share_a_key(&mut rt, &said);
    for route in [Route::Overview, Route::Workers] {
        go(&mut rt, route);
        sent_commands(&mut sent);
        assert_eq!(hears(&mut rt, 'j', &said), NOTHING);
        assert!(refreshed(&mut sent), "{:?}", rt.state.route);
    }
}

/// Catches a held key that goes on with another command once the first one changed the page.
#[test]
fn a_held_shared_key_stays_with_the_command_it_ran() {
    let said = Said::default();
    let (mut rt, _sent) = open("overview", Value::Null);
    let open_workers = Command::new(LIST, "Open", |s, _| s.navigate(Route::Workers));
    let open_workers = open_workers.when(|s, _| s.route == Route::Overview);
    let sync = says(SYNC, "Synced", &said).chord(chord("mod+j")).repeats();
    let commands = &mut rt.state.commands;
    commands.register_for(acme(), open_workers.chord(chord("mod+j")).repeats());
    commands.register_for(acme(), sync.when(|s, _| s.route == Route::Workers));
    hold(&mut rt, &shortcut('j'));
    assert_eq!(rt.state.route, Route::Workers);
    assert_eq!(said.take(), NOTHING);
    hold(&mut rt, &shortcut('j'));
    assert_eq!(said.take(), ["Synced"; 4], "a new press");
}

/// Catches a key in a field that runs the command of another surface, or that is swallowed when no
/// command applies. ⌥Enter adds a line to the field, and ⌘Enter leaves its text alone.
#[test]
fn a_field_keeps_a_shared_key_unless_the_command_around_it_applies() {
    let said = Said::default();
    let (mut rt, _sent) = open("agent-detail-unsaved", Value::Null);
    let save = CommandId::new("editor.save");
    let applies: Rc<RefCell<Vec<CommandId>>> = Rc::default();
    for (id, text) in [(SYNC, "Synced"), (save.clone(), "Saved")] {
        let applies = applies.clone();
        let command = says(id.clone(), text, &said)
            .chord(chord("mod+enter"))
            .chord(chord("alt+enter"))
            .when(move |_, _| applies.borrow().contains(&id));
        rt.state.commands.register_for(acme(), command);
    }
    rt.invalidate();
    frame(&mut rt);
    rt.click(PERSONA);
    frame(&mut rt);
    let mut option_enter = command_enter();
    option_enter.mods = Mods {
        alt: true,
        ..Mods::default()
    };
    let lines = |rt: &Runtime<AppState>| {
        let persona = rt.state.entity_editor.form_value["persona"].as_str();
        persona.expect("persona").matches('\n').count()
    };

    for ids in [vec![], vec![SYNC], vec![SYNC, save.clone()]] {
        let before = lines(&rt);
        applies.replace(ids.clone());
        press(&mut rt, option_enter.clone());
        assert_eq!(lines(&rt), before + 1, "{ids:?}");
        press(&mut rt, command_enter());
        assert_eq!(said.take(), NOTHING, "{ids:?}");
    }
    let before = lines(&rt);
    applies.replace(vec![save]);
    press(&mut rt, option_enter);
    press(&mut rt, command_enter());
    assert_eq!(said.take(), ["Saved", "Saved"]);
    assert_eq!(lines(&rt), before);
}
