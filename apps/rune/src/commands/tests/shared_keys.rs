//! A default key that several commands share.

use std::cell::RefCell;
use std::rc::Rc;

use super::presses::{PERSONA, command_enter, hold};
use super::scripts::{NOTHING, SYNC, Said, acme, chord, hears, says};
use super::*;

const LIST: CommandId = CommandId::new("acme.list");

/// Another spelling of `mod+j` on this platform.
const ALIAS: &str = if cfg!(target_os = "macos") {
    "cmd+j"
} else {
    "ctrl+j"
};

/// Registers one command for the Overview and one for the other pages, both on ⌘J, which each
/// spells its own way.
fn share_a_key(rt: &mut Runtime<AppState>, said: &Said) {
    let commands = &mut rt.state.commands;
    let list = says(LIST, "List", said).chord(chord("mod+j"));
    commands.register_for(acme(), list.when(|s, _| s.route == Route::Overview));
    let sync = says(SYNC, "Synced", said).chord(chord(ALIAS));
    commands.register_for(acme(), sync.when(|s, _| s.route != Route::Overview));
}

/// The key that the hints of a command show.
fn hint(rt: &Runtime<AppState>, id: CommandId) -> Option<String> {
    Some(rt.state.commands.chord(id)?.label())
}

fn go(rt: &mut Runtime<AppState>, route: Route) {
    rt.update(|state, _| state.navigate(route));
    frame(rt);
}

/// Catches a key that always runs the command registered first, a second command that is reported
/// as a mistake or lost because it spells the key another way, and one that shows no key.
#[test]
fn a_shared_key_runs_the_command_that_applies() {
    let said = Said::default();
    let (mut rt, _sent) = open("overview", Value::Null);
    share_a_key(&mut rt, &said);
    assert_eq!(rt.state.commands.unresolved_in_code(), []);
    for id in [LIST, SYNC] {
        assert_eq!(hint(&rt, id.clone()), Some(chord("mod+j").label()), "{id}");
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

/// Catches a hint for a default that a script's key hides, one that stays lost once the script
/// frees the key, and a command that doesn't show the key that the script gave it.
#[test]
fn a_key_of_a_script_hides_the_hints_of_every_default_that_shares_it() {
    let said = Said::default();
    let (mut rt, mut sent) = open("overview", Value::Null);
    share_a_key(&mut rt, &said);
    let refresh = CommandId::new("view.refresh");
    let bound = refresh.clone();
    rt.state.commands.bind(acme(), chord("mod+j"), bound);
    assert_eq!(hint(&rt, refresh.clone()), Some(chord("mod+j").label()));
    assert_eq!(hears(&mut rt, 'j', &said), NOTHING);
    assert!(refreshed(&mut sent));
    for id in [LIST, SYNC] {
        assert_eq!(hint(&rt, id.clone()), None, "{id}");
    }
    rt.state.commands.unbind(&acme(), &chord("mod+j"));
    assert_eq!(hint(&rt, refresh), Some(chord("mod+r").label()));
    for id in [LIST, SYNC] {
        assert_eq!(hint(&rt, id.clone()), Some(chord("mod+j").label()), "{id}");
    }
}

/// Catches a palette row that shows the second key of its command, because another command that
/// was registered before it shares that key.
#[test]
fn a_command_shows_the_first_key_it_declares() {
    let said = Said::default();
    let (mut rt, _sent) = open("overview", Value::Null);
    let commands = &mut rt.state.commands;
    commands.register_for(acme(), says(LIST, "List", &said).chord(chord("mod+j")));
    let sync = says(SYNC, "Synced", &said).chord(chord("mod+u"));
    commands.register_for(acme(), sync.chord(chord("mod+j")));
    press(&mut rt, shortcut('k'));
    for (id, keys) in [(LIST, "mod+j"), (SYNC, "mod+u")] {
        let shown = shortcut_of(&rt, &format!("palette-item-{id}"));
        assert_eq!(shown, chord(keys).label(), "{id}");
    }
}

/// Catches an account menu that shows no key for a command that has one, on screen or to a screen
/// reader, or that shows the key of another command.
#[test]
fn the_account_menu_shows_the_keys_of_its_commands() {
    let said = Said::default();
    let (mut rt, _sent) = open("sidebar-account-menu", Value::Null);
    for id in ["nav.tokens", "connections.open"] {
        let command = says(CommandId::new(id), "Acme", &said).chord(chord("mod+j"));
        rt.state.commands.register_for(acme(), command);
    }
    rt.invalidate();
    frame(&mut rt);
    let shared = [Some("j"), Some("j"), None, None];
    assert_account_menu_shows(&rt, shared);

    let keymap = json!({
        "mod+j": "nav.tokens",
        "mod+u": "connections.open",
        "mod+t": "updates.open",
    });
    let config = OperatorConfig {
        keymap,
        ..Default::default()
    };
    load(&mut rt, Ok(config));
    let distinct = [Some("j"), Some("u"), Some("t"), None];
    assert_account_menu_shows(&rt, distinct);
}

/// Checks the letter that each item of the account menu shows with ⌘, from the first item to the
/// last.
fn assert_account_menu_shows(rt: &Runtime<AppState>, letters: [Option<&str>; 4]) {
    let items = ["tokens", "connections", "updates", "sign-out"];
    for (item, letter) in items.into_iter().zip(letters) {
        let key = format!("sidebar-account-menu-item-{item}");
        let label = letter.map(|letter| chord(&format!("mod+{letter}")).label());
        assert_eq!(shortcut_of(rt, &key), json!(label), "{item}");
        let inside = rt.elements().into_iter().filter(|e| e.path.contains(&key));
        let caps = inside.filter_map(|e| e.text.filter(|text| text.chars().count() == 1));
        let caps: Vec<_> = caps.filter(|text| text != "⌘").collect();
        let expected: Vec<_> = letter.map(str::to_uppercase).into_iter().collect();
        assert_eq!(caps, expected, "{item}");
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

/// The commands of [`share_in_a_field`] whose `when` holds.
type Applies = Rc<RefCell<Vec<CommandId>>>;

const SAVE: CommandId = CommandId::new("editor.save");

/// Focuses a field that lets the keys of [`SAVE`] through. [`SYNC`], registered before it, has the
/// same keys: ⌘Enter, which leaves the text of the field alone, and ⌥Enter, which adds a line.
fn share_in_a_field(said: &Said) -> (Runtime<AppState>, Applies) {
    let (mut rt, _sent) = open("agent-detail-unsaved", Value::Null);
    let applies = Applies::default();
    for (id, text) in [(SYNC, "Synced"), (SAVE, "Saved")] {
        let applies = applies.clone();
        let command = says(id.clone(), text, said)
            .chord(chord("mod+enter"))
            .chord(chord("alt+enter"))
            .when(move |_, _| applies.borrow().contains(&id));
        rt.state.commands.register_for(acme(), command);
    }
    rt.invalidate();
    frame(&mut rt);
    rt.click(PERSONA);
    frame(&mut rt);
    (rt, applies)
}

fn option_enter() -> KeyEvent {
    let mut enter = command_enter();
    enter.mods = Mods {
        alt: true,
        ..Mods::default()
    };
    enter
}

fn lines(rt: &Runtime<AppState>) -> usize {
    let persona = rt.state.entity_editor.form_value["persona"].as_str();
    persona.expect("persona").matches('\n').count()
}

/// Catches a key in a field that runs the command of another surface, or that is swallowed when no
/// command applies.
#[test]
fn a_field_keeps_a_shared_key_unless_the_command_around_it_applies() {
    let said = Said::default();
    let (mut rt, applies) = share_in_a_field(&said);
    for ids in [vec![], vec![SYNC], vec![SYNC, SAVE]] {
        let before = lines(&rt);
        applies.replace(ids.clone());
        press(&mut rt, option_enter());
        assert_eq!(lines(&rt), before + 1, "{ids:?}");
        press(&mut rt, command_enter());
        assert_eq!(said.take(), NOTHING, "{ids:?}");
    }
    let before = lines(&rt);
    applies.replace(vec![SAVE]);
    press(&mut rt, option_enter());
    press(&mut rt, command_enter());
    assert_eq!(said.take(), ["Saved", "Saved"]);
    assert_eq!(lines(&rt), before);
}

/// Catches a held key that saves and then adds lines to the field, and a new press that still
/// counts as the command of the press before it.
#[test]
fn a_field_gets_no_repeats_of_a_press_that_ran_a_command() {
    let said = Said::default();
    let (mut rt, applies) = share_in_a_field(&said);
    let before = lines(&rt);
    applies.replace(vec![SAVE]);
    hold(&mut rt, &option_enter());
    assert_eq!(said.take(), ["Saved"]);
    assert_eq!(lines(&rt), before);

    applies.replace(vec![SYNC]);
    press(&mut rt, option_enter());
    assert_eq!(said.take(), NOTHING);
    assert_eq!(lines(&rt), before + 1);
}

/// Catches a field that loses the repeats of one key to the command that another key ran.
#[test]
fn a_field_gets_the_repeats_once_the_modifier_changes() {
    let said = Said::default();
    let (mut rt, applies) = share_in_a_field(&said);
    let before = lines(&rt);
    applies.replace(vec![SAVE]);
    press(&mut rt, command_enter());
    rt.repeat_key(option_enter());
    frame(&mut rt);
    assert_eq!(said.take(), ["Saved"]);
    assert_eq!(lines(&rt), before + 1);
}
