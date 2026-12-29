//! What a script host does through the registry: register, bind, and take everything back.

use std::cell::RefCell;
use std::rc::Rc;

use rune::Chord;

use super::*;
use crate::commands::{Outcome, Target};
use crate::slots::{Entry, StatusItem};
use crate::ui::tests_layout::accessibility_node;

pub(super) fn acme() -> Owner {
    Owner::Script("acme".to_owned())
}

pub(super) fn chord(keys: &str) -> Chord {
    keys.parse().expect("chord")
}

pub(super) const SYNC: CommandId = CommandId::new("acme.sync");

/// What the script's commands said when they ran.
pub(super) type Said = Rc<RefCell<Vec<String>>>;

pub(super) fn says(id: CommandId, text: &'static str, said: &Said) -> Command {
    let said = said.clone();
    Command::new(id, text, move |_, _| {
        said.borrow_mut().push(text.to_owned())
    })
}

/// Presses ⌘ and a letter, and returns what the script's commands said.
pub(super) fn hears(rt: &mut Runtime<AppState>, key: char, said: &Said) -> Vec<String> {
    press(rt, shortcut(key));
    said.take()
}

pub(super) const NOTHING: [&str; 0] = [];

/// Catches a reload of `config.json` that drops the keys a script set, a script whose keys go
/// before the operator's, and a default key that stays lost after the script leaves.
#[test]
fn keys_from_a_script_sit_between_the_defaults_and_the_operators_own() {
    let said = Said::default();
    let (mut rt, mut sent) = open("overview", Value::Null);
    let commands = &mut rt.state.commands;
    commands.register_for(acme(), says(SYNC, "Synced", &said));
    for keys in ["mod+r", "mod+j", "mod+u"] {
        commands.bind(acme(), chord(keys), SYNC);
    }
    let keymap = json!({ "mod+j": "palette.open", "mod+u": null });
    let config = OperatorConfig {
        keymap,
        ..Default::default()
    };
    load(&mut rt, Ok(config));
    assert_eq!(hears(&mut rt, 'r', &said), ["Synced"]);
    assert!(!refreshed(&mut sent));
    assert_eq!(hears(&mut rt, 'u', &said), NOTHING);
    assert_eq!(hears(&mut rt, 'j', &said), NOTHING);
    assert!(rt.state.palette_open);
    press(&mut rt, KeyEvent::from(Key::Escape));

    load(&mut rt, Ok(OperatorConfig::default()));
    assert_eq!(hears(&mut rt, 'j', &said), ["Synced"]);
    rt.state.commands.unbind(&acme(), &chord("mod+j"));
    assert_eq!(hears(&mut rt, 'j', &said), NOTHING);

    rt.state.remove_owner(&acme());
    assert_eq!(hears(&mut rt, 'r', &said), NOTHING);
    assert!(refreshed(&mut sent));
}

/// Catches a command of the app that is gone until a restart once a script that replaced it
/// unloads, and a reload that leaves the version of the old script on top.
#[test]
fn a_command_that_a_script_replaced_comes_back_when_the_script_leaves() {
    let said = Said::default();
    let (mut rt, mut sent) = open("overview", json!({ "mod+j": "view.refresh" }));
    let refresh = CommandId::new("view.refresh");
    let other = Owner::Script("other".to_owned());
    let commands = &mut rt.state.commands;
    commands.register_for(other.clone(), says(refresh.clone(), "Other", &said));
    commands.register_for(acme(), says(refresh.clone(), "First", &said));
    commands.register_for(acme(), says(refresh, "Second", &said));
    assert_eq!(hears(&mut rt, 'j', &said), ["Second"]);

    rt.state.remove_owner(&acme());
    assert_eq!(hears(&mut rt, 'j', &said), ["Other"]);
    assert!(!refreshed(&mut sent));
    rt.state.remove_owner(&other);
    press(&mut rt, shortcut('r'));
    assert!(refreshed(&mut sent), "with its default key");
}

/// Catches a default key that runs nothing for lack of a target and still keeps other commands
/// from having it.
#[test]
fn a_default_key_names_its_target_or_stays_free() {
    let said = Said::default();
    let (mut rt, _sent) = open("overview", Value::Null);
    let commands = &mut rt.state.commands;
    assert_eq!(commands.unresolved_in_code(), [], "the app's own defaults");
    let greet = CommandId::new("acme.greet");
    let hello = said.clone();
    let command = Command::on_target(greet.clone(), move |_, name, _| {
        hello.borrow_mut().push(format!("Hello {name}"));
    });
    let command = command
        .chord(chord("mod+j"))
        .chord_on(chord("mod+u"), "Ada");
    commands.register_for(acme(), command);
    commands.register_for(acme(), says(SYNC, "Synced", &said).chord(chord("mod+j")));

    let reported: Vec<String> = commands
        .unresolved_in_code()
        .iter()
        .map(ToString::to_string)
        .collect();
    assert_eq!(
        reported,
        [format!(
            "\"{}\" (acme.greet needs a target)",
            chord("mod+j").label()
        )]
    );
    assert_eq!(rt.state.chord(greet.on("Ada")), Some(chord("mod+u")));
    assert_eq!(hears(&mut rt, 'u', &said), ["Hello Ada"]);
    assert_eq!(hears(&mut rt, 'j', &said), ["Synced"]);
}

/// Catches an error at every start for a key or a layout entry that a script registers a moment
/// later, and a typo that is never reported.
#[test]
fn an_unknown_id_is_reported_only_once_the_scripts_had_their_turn() {
    let said = Said::default();
    let (mut rt, _sent) = open("overview", Value::Null);
    let keymap = json!({ "mod+j": "acme.sync", "mod+u": "acme.snyc" });
    let layout = json!({ "status_bar": ["acme.builds", "acme.bilds"] });
    assert_eq!(rt.state.commands.set_keymap(&keymap), []);
    assert_eq!(rt.state.slots.set_layout(&layout), []);

    let commands = &mut rt.state.commands;
    commands.register_for(acme(), says(SYNC, "Synced", &said));
    let entry = Entry::new("acme.builds", |_: &AppState| StatusItem::new("3 builds"));
    rt.state.slots.status_bar.register_for(acme(), entry);
    rt.update(|state, tx| state.report_unknown_ids(tx));
    assert_eq!(rt.state.toast_count(), 1);
    for unknown in ["no command acme.snyc", "\"acme.bilds\" (no such entry)"] {
        assert!(rt.state.has_error_toast(unknown), "{unknown}");
    }
    for known in ["acme.sync", "acme.builds"] {
        assert!(!rt.state.has_error_toast(known), "{known}");
    }
}

/// Catches a key of a script that opens its page in the place of the one on screen, and one that
/// runs an action which has no page as if it had.
#[test]
fn a_script_opens_only_pages_in_a_tab() {
    let (mut rt, mut sent) = open("overview", Value::Null);
    rt.state.show_tabs();
    let commands = &mut rt.state.commands;
    commands.bind(acme(), chord("mod+j"), "tab.open:nav.board:core");
    commands.bind(acme(), chord("mod+u"), "tab.open:view.refresh");
    assert_eq!(commands.unresolved_in_code().len(), 1);
    press(&mut rt, shortcut('u'));
    assert!(!refreshed(&mut sent));
    assert_eq!(rt.state.workspace.len(), 1);

    press(&mut rt, shortcut('j'));
    assert_eq!(rt.state.workspace.len(), 2);
    let board = Route::Board {
        project: "core".to_owned(),
    };
    assert_eq!(rt.state.route, board);
}

/// Catches an ID that registers but that no key can name, because its colon starts a target.
#[test]
fn an_id_with_a_colon_is_refused() {
    for id in ["acme:sync", ""] {
        assert!(CommandId::try_from(id.to_owned()).is_err(), "{id}");
    }
    assert_eq!(CommandId::try_from("acme.sync".to_owned()), Ok(SYNC));
}

/// Catches a key that is lost to what has focus because a command that did nothing took it.
#[test]
fn a_command_that_did_nothing_leaves_its_key() {
    fn takes(result: impl Outcome + Copy + 'static) -> bool {
        let (mut rt, _sent) = open("overview", Value::Null);
        let command = Command::new(SYNC, "Sync", move |_, _| result);
        rt.state.commands.register_for(acme(), command);
        let mut acted = false;
        rt.update(|state, tx| acted = state.run_command(SYNC, tx));
        acted
    }
    assert!(takes(()));
    assert!(!takes(false));
}

/// Catches a script that replaces a command of a page for its key only: the button and the palette
/// would still do what the app does.
#[test]
fn a_script_that_replaces_a_page_command_runs_from_its_key_control_and_palette_row() {
    let approve = CommandId::new("need.approve");
    let rows = |rt: &Runtime<AppState>| {
        let entries = rt.state.commands.entries(&rt.state).into_iter();
        let approvals = entries.filter(|entry| {
            let call = entry.call.as_ref();
            call.is_some_and(|call| call.id == CommandId::new("need.approve"))
        });
        approvals.collect::<Vec<_>>()
    };
    let approved = |sent: &mut Sent| !super::presses::approved(sent).is_empty();

    // With the target of the control.
    let said = Said::default();
    let (mut rt, mut sent) = super::presses::open_approvals();
    let heard = said.clone();
    let command = Command::on_target(approve.clone(), move |_, target, _| {
        heard.borrow_mut().push(target.to_owned());
    });
    rt.state.commands.register_for(acme(), command);
    rt.invalidate();
    frame(&mut rt);
    assert_eq!(hears(&mut rt, 'e', &said), ["review-1"], "key");
    rt.click("need-notice-action-review-2-0");
    assert_eq!(said.take(), ["review-2"], "control");
    let listed = rows(&rt);
    assert_eq!(listed.len(), 3);
    rt.update(|state, tx| state.run_entry(&listed[2], tx));
    assert_eq!(said.take(), ["review-3"], "palette");
    assert!(!approved(&mut sent));

    // Without one, also when the operator's key names it.
    let command = says(approve, "Approved elsewhere", &said);
    rt.state.commands.register_for(acme(), command);
    let keymap = json!({ "mod+e": "need.approve", "mod+j": "need.approve:review-1" });
    assert_eq!(rt.state.commands.set_keymap(&keymap), []);
    assert_eq!(rt.state.commands.unresolved(), []);
    rt.invalidate();
    frame(&mut rt);
    assert_eq!(hears(&mut rt, 'e', &said), ["Approved elsewhere"], "key");
    assert_eq!(hears(&mut rt, 'j', &said), ["Approved elsewhere"], "target");
    rt.click("need-notice-action-review-2-0");
    assert_eq!(said.take(), ["Approved elsewhere"], "control");
    let listed = rows(&rt);
    assert_eq!(listed.len(), 1);
    rt.update(|state, tx| state.run_entry(&listed[0], tx));
    assert_eq!(said.take(), ["Approved elsewhere"], "palette");
    assert!(!approved(&mut sent));

    rt.state.remove_owner(&acme());
    rt.invalidate();
    frame(&mut rt);
    rt.click("need-notice-action-review-2-0");
    assert!(approved(&mut sent), "the app's own again");
}

/// Catches a button that looks ready and does nothing, because the script's command that replaced
/// its own can't run for it, and a script's command that did nothing and lets the app's run too.
#[test]
fn a_control_is_disabled_while_the_command_that_replaced_its_own_cannot_run() {
    let approve = CommandId::new("need.approve");
    let can_press = |rt: &Runtime<AppState>, key: &str| {
        let states = &accessibility_node(rt, key)["states"];
        !states
            .as_array()
            .is_some_and(|s| s.contains(&"disabled".into()))
    };
    let said = Said::default();
    let (mut rt, mut sent) = super::presses::open_approvals();
    let replace = |rt: &mut Runtime<AppState>, command: Command| {
        rt.state.commands.register_for(acme(), command);
        rt.invalidate();
        frame(rt);
    };
    let key = "need-notice-action-review-2-0";
    assert!(can_press(&rt, key));
    replace(
        &mut rt,
        says(approve.clone(), "Approved", &said).available(|_| false),
    );
    assert!(!can_press(&rt, key), "unavailable");
    let only_first = |_: &AppState| {
        vec![Target {
            id: "review-1".to_owned(),
            title: "Review 1".to_owned(),
        }]
    };
    let command = Command::on_target(approve.clone(), |_, _, _| ());
    replace(&mut rt, command.targets(only_first));
    assert!(can_press(&rt, "need-notice-action-review-1-0"));
    assert!(!can_press(&rt, key), "not one of its targets");

    replace(&mut rt, Command::new(approve, "Approve", |_, _| false));
    assert!(can_press(&rt, key));
    sent_commands(&mut sent);
    rt.click(key);
    assert!(sent_commands(&mut sent).is_empty(), "the script's only");

    let (mut rt, _sent) = open("run", Value::Null);
    rt.click("run-page-actions-more");
    frame(&mut rt);
    let cancel = "run-page-more-cancel";
    assert!(can_press(&rt, cancel));
    replace(
        &mut rt,
        Command::on_target(CommandId::new("run.cancel"), |_, _, _| ()),
    );
    assert!(!can_press(&rt, cancel), "it names no target");
}

/// Catches a script that takes ⌘S from the Flow's Save because it replaces a command that the app
/// registered before it.
#[test]
fn a_replaced_command_does_not_hand_its_place_to_the_default_keys_of_a_script() {
    let said = Said::default();
    let (mut rt, mut sent) = open("loops-drawer", Value::Null);
    let commands = &mut rt.state.commands;
    let palette = says(CommandId::new("palette.open"), "Acme palette", &said);
    let palette = palette.chord(chord("mod+s")).chord(chord("mod+j"));
    commands.register_for(acme(), palette);
    rt.click("drawer-trig-without-rm-blocked");
    frame(&mut rt);
    sent_commands(&mut sent);
    assert_eq!(hears(&mut rt, 's', &said), NOTHING);
    let mut sent = sent_commands(&mut sent).into_iter();
    assert!(sent.any(|cmd| matches!(cmd, AppCommand::SaveFlowBatch { .. })));
    assert_eq!(hears(&mut rt, 'j', &said), ["Acme palette"]);
}
