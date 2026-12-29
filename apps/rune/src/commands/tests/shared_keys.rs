//! A default key that several commands share.

use std::cell::RefCell;
use std::rc::Rc;

use super::presses::{PERSONA, command_enter, hold};
use super::scripts::{NOTHING, SYNC, Said, acme, chord, hears, says};
use super::*;
use crate::commands::{ids, page_call};
use crate::state::{MenuAnchor, RowItem, RunList};
use crate::ui::scenes::review::select;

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
    Some(rt.state.chord(id)?.label())
}

/// A page other than the Overview.
fn tasks() -> Route {
    Route::Tasks {
        project: "core".to_owned(),
    }
}

fn go(rt: &mut Runtime<AppState>, route: Route) {
    rt.update(|state, tx| assert!(state.run_command(page_call(&route), tx)));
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
    go(&mut rt, tasks());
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
    for route in [Route::Overview, tasks()] {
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
        assert_eq!(shortcut_of(rt, &key).as_str(), label.as_deref(), "{item}");
        let mut inside = rt.elements().into_iter().filter(|e| e.path.contains(&key));
        let shown = inside.find(|e| e.key.as_deref() == Some("shortcut"));
        assert_eq!(shown.and_then(|e| e.text), label, "{item}");
    }
}

/// A menu of a page: its scene, the button that opens it, and some of its items with the commands
/// that they run.
type PageMenu = (
    &'static str,
    Option<&'static str>,
    &'static [(&'static str, &'static str)],
);

const PAGE_MENUS: [PageMenu; 6] = [
    (
        "run-approval",
        Some("run-page-actions-more"),
        &[("run-page-more-cancel", "run.cancel")],
    ),
    (
        "task",
        Some("task-step-menu-btn-run-142"),
        &[
            ("edit-and-run-again", "run.edit-and-run-again"),
            ("run-again", "run.run-again"),
            ("open", "run.open:run-142"),
            ("open-run-page", "run.open-page:core/run-142"),
        ],
    ),
    (
        "task",
        Some("task-move-to-btn"),
        &[("task-move-lane-working", "task.move:working")],
    ),
    (
        "board",
        Some("card-menu-btn-acme/core#142"),
        &[("open-run", "run.open:run-142")],
    ),
    (
        "loops-menu",
        None,
        &[(
            "drawer-actions-menu-item-history",
            "history.open:loop/core/implement@core",
        )],
    ),
    (
        "sidebar-conversations-filtered",
        None,
        &[
            ("clear", "conversation.clear-filters"),
            ("unread", "conversation.toggle-filter:unread"),
            ("archived", "conversation.toggle-filter:archived"),
        ],
    ),
];

/// Catches a menu of a page that shows no key for a command that has one, on screen or to a screen
/// reader, or that shows the key of another command.
#[test]
fn the_menus_of_a_page_show_the_keys_of_their_commands() {
    let said = Said::default();
    for (scene, button, items) in PAGE_MENUS {
        let (mut rt, _sent) = open(scene, Value::Null);
        let commands = &mut rt.state.commands;
        let list = says(LIST, "List", &said).chord(chord("mod+j"));
        commands.register_for(acme(), list.when(|_, _| false));
        let shares = CommandCall::from(items[0].1);
        commands.register_for(
            acme(),
            match shares.target {
                Some(target) => {
                    Command::on_target(shares.id, |_, _, _| {}).chord_on(chord("mod+j"), target)
                }
                None => says(shares.id, "Acme", &said).chord(chord("mod+j")),
            },
        );
        rt.invalidate();
        frame(&mut rt);
        if let Some(button) = button {
            rt.click(button);
            frame(&mut rt);
        }
        for (index, (item, _)) in items.iter().enumerate() {
            assert_item_shows(&rt, item, (index == 0).then_some('j'));
        }

        let letters = ['u', 'j', 't', 'y'];
        let entries = letters.iter().zip(items);
        let keymap = entries.map(|(letter, (_, call))| (format!("mod+{letter}"), json!(call)));
        let config = OperatorConfig {
            keymap: Value::Object(keymap.collect()),
            ..Default::default()
        };
        load(&mut rt, Ok(config));
        for (letter, (item, _)) in letters.into_iter().zip(items) {
            assert_item_shows(&rt, item, Some(letter));
        }
    }
}

/// Catches a step of the task history that shows a key which acts on another run: the newest one,
/// or the one in the drawer.
#[test]
fn a_step_shows_no_key_that_acts_on_another_run() {
    let (mut rt, _sent) = open("task", json!({ "mod+j": "run.run-again" }));
    for (run, drawer, letter) in [
        ("run-142", None, Some('j')),
        ("run-143", None, None),
        ("run-142", Some("run-143"), None),
    ] {
        rt.update(|state, tx| {
            if let Some(drawer) = drawer {
                assert!(state.run_command(ids::RUN_OPEN.on(drawer), tx));
            }
            let of = RowItem::Run {
                id: run.to_owned(),
                list: RunList::History,
            };
            state.open_row_menu(of, MenuAnchor::Button);
        });
        frame(&mut rt);
        assert_item_shows(&rt, "run-again", letter);
    }
}

/// Registers a command that never applies on ⌘J, and `id` on the same key for one target.
fn share_on_target(rt: &mut Runtime<AppState>, id: CommandId, target: &str) {
    let commands = &mut rt.state.commands;
    let list = says(LIST, "List", &Said::default()).chord(chord("mod+j"));
    commands.register_for(acme(), list.when(|_, _| false));
    let command = Command::on_target(id, |_, _, _| {}).chord_on(chord("mod+j"), target);
    commands.register_for(acme(), command);
    rt.invalidate();
    frame(rt);
}

/// Catches a past run on a card that shows no key though it has one, or that shows the key of the
/// run beside it.
#[test]
fn a_past_run_on_a_card_shows_its_own_key() {
    let (mut rt, _sent) = open("board-menu-runs", Value::Null);
    share_on_target(&mut rt, ids::RUN_OPEN, "run-older");
    for (run, shows) in [("run-older", true), ("run-oldest", false)] {
        let key = format!("history-run-{run}");
        let label = shows.then(|| chord("mod+j").label());
        assert_eq!(shortcut_of(&rt, &key).as_str(), label.as_deref(), "{run}");
        let texts = texts_in(&rt, &key);
        assert_eq!(texts.last() == label.as_ref(), shows, "{run}");
    }
}

/// Catches a conversation whose menu hides the key of an entry behind its letter, that loses the
/// letter, or that shows the key of another conversation.
#[test]
fn the_menu_of_a_conversation_shows_its_own_key_beside_the_letter() {
    for scene in ["sidebar-conversation-menu", "inbox-menu"] {
        let (mut rt, _sent) = open(scene, Value::Null);
        rt.state.show_tabs();
        share_on_target(&mut rt, ids::CONVERSATION_OPEN, "conv-3");
        let both = format!("{} or O", chord("mod+j").label());
        for (conversation, open) in [("conv-3", both.as_str()), ("conv-2", "O")] {
            let menu = rt.state.row_menu.as_mut().expect("an open menu");
            menu.of = RowItem::Conversation(conversation.to_owned());
            rt.invalidate();
            frame(&mut rt);
            let shown = [("open", open), ("open-in-new-tab", "T"), ("archive", "A")];
            for (item, shown) in shown {
                assert_eq!(shortcut_of(&rt, item), shown, "{scene}: {conversation}");
                let texts = texts_in(&rt, item);
                assert_eq!(texts.last().map(String::as_str), Some(shown), "{scene}");
            }
        }
    }
}

/// Catches the menu of a conversation that offers a key which picks another entry, moves the
/// highlight, or goes to the list under the menu, and one that hides a key which works.
#[test]
fn the_menu_of_a_conversation_offers_the_keys_that_work_while_it_is_open() {
    let typed = |text: &str, shift| {
        let mut ev = letter(text);
        ev.mods.shift = shift;
        ev
    };
    let named = |key: Key, shift| {
        let mut ev = KeyEvent::from(key);
        ev.mods.shift = shift;
        ev
    };
    for scene in ["sidebar-conversation-menu", "inbox-menu"] {
        for (bound, offered, ev) in [
            (&["a"][..], None, typed("a", false)),
            (&["shift+a"], None, typed("A", true)),
            (&["j"], Some("j"), typed("j", false)),
            (&["f5"], Some("f5"), named(Key::Function(5), false)),
            (
                &["shift+f10"],
                Some("shift+f10"),
                named(Key::Function(10), true),
            ),
            (
                &["backspace"],
                Some("backspace"),
                named(Key::Backspace, false),
            ),
            (&["left"], Some("left"), named(Key::Left, false)),
            (&["down"], None, named(Key::Down, false)),
            (&["pagedown"], None, named(Key::PageDown, false)),
            (&["shift+down"], Some("shift+down"), named(Key::Down, true)),
            (&["shift+space"], Some("shift+space"), typed(" ", true)),
            (&["shift+tab"], None, named(Key::Tab, true)),
            (&["shift+escape"], None, named(Key::Escape, true)),
            (&["mod+j"], Some("mod+j"), shortcut('j')),
            (&["a", "mod+j"], Some("mod+j"), shortcut('j')),
        ] {
            let keymap = bound
                .iter()
                .map(|keys| ((*keys).to_owned(), json!("conversation.open:conv-3")));
            let (mut rt, mut sent) = open(scene, Value::Object(keymap.collect()));
            let shown = match offered {
                Some(keys) => format!("{} or O", chord(keys).label()),
                None => "O".to_owned(),
            };
            assert_eq!(shortcut_of(&rt, "open"), shown, "{scene}: {bound:?}");
            press(&mut rt, ev);
            let mut sent = sent_commands(&mut sent).into_iter();
            let opened =
                sent.any(|cmd| matches!(cmd, AppCommand::SelectConversation(id) if id == "conv-3"));
            assert_eq!(opened, offered.is_some(), "{scene}: {bound:?}");
        }
    }
}

/// Catches a key that runs past the edge of a card's menu, or that pushes a label out of its row.
#[test]
fn long_keys_fit_in_the_menu_of_a_card() {
    let long = "mod+alt+shift+cmd+backspace";
    for (run, menu, item, label, access) in [
        (
            "run-142",
            "task-menu-acme/core#142-menu",
            "open-run",
            "Open run",
            " or U",
        ),
        (
            "run-older",
            "run-history-sub-menu",
            "history-run-run-older",
            "core/implement",
            "",
        ),
    ] {
        let (rt, _sent) = open(
            "board-menu-runs",
            json!({ long: format!("run.open:{run}") }),
        );
        let shown = format!("{}{access}", chord(long).label());
        assert_eq!(shortcut_of(&rt, item), shown);
        let elements = rt.elements();
        let find = |key: &str| elements.iter().find(|e| e.key.as_deref() == Some(key));
        let row = find(item).expect("item");
        let surface = find(menu).expect("menu").rect;
        let inside = elements.iter().filter(|e| e.path.starts_with(&row.path));
        let texts: Vec<_> = inside.filter(|e| e.text.is_some()).collect();
        assert_eq!(texts[0].text.as_deref(), Some(label));
        let font = rt.state.theme.kit.ty.ui_compact;
        let (needed, _) = rune::text::measure(label, &[], font, None);
        assert!(
            texts[0].visible[2] >= needed - 0.5,
            "{:?}",
            texts[0].visible
        );
        for text in texts {
            let end = text.rect[0] + text.rect[2];
            assert!(
                end <= surface[0] + surface[2],
                "{:?} ends at {end}",
                text.text
            );
        }
    }
}

/// The texts of an element, in the order that they are drawn.
fn texts_in(rt: &Runtime<AppState>, key: &str) -> Vec<String> {
    let elements = rt.elements();
    let item = elements.iter().find(|e| e.key.as_deref() == Some(key));
    let item = item.unwrap_or_else(|| panic!("missing {key}"));
    let inside = elements.iter().filter(|e| {
        let rest = e.path.strip_prefix(&item.path);
        rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    });
    inside.filter_map(|e| e.text.clone()).collect()
}

/// Checks the letter that a menu item shows with ⌘ after its label, on screen and to a screen
/// reader. After it, an entry of a row's menu shows the letter that picks it.
pub(super) fn assert_item_shows(rt: &Runtime<AppState>, key: &str, letter: Option<char>) {
    let label = letter.map(|letter| chord(&format!("mod+{letter}")).label());
    let shown = shortcut_of(rt, key);
    let mut parts: Vec<&str> = shown
        .as_str()
        .map_or(Vec::new(), |s| s.split(" or ").collect());
    parts.retain(|part| part.chars().count() > 1);
    assert_eq!(parts, Vec::from_iter(label.as_deref()), "{key}: {shown}");
    let texts = texts_in(rt, key);
    match shown.as_str() {
        Some(shown) => {
            let last = texts.last().filter(|_| texts.len() > 1);
            let last = last.and_then(|text| text.chars().last());
            assert_eq!(last, shown.chars().last(), "{key}: {texts:?}");
        }
        None => assert_eq!(texts.len(), 1, "{key}: {texts:?}"),
    }
}

/// Catches a key of `tab.close` that no other command can share, and one that closes the window or a
/// tab because the command that shares it can't run.
#[test]
fn a_command_can_share_the_key_that_closes_a_tab() {
    let said = Said::default();
    let (mut rt, _sent) = open("tabs-unsaved", Value::Null);
    let applies = Rc::new(RefCell::new(true));
    let when = applies.clone();
    let command = says(SYNC, "Synced", &said).chord(chord("mod+w"));
    let command = command.when(move |_, _| *when.borrow());
    rt.state.commands.register_for(acme(), command);
    press(&mut rt, shortcut('1'));
    press(&mut rt, shortcut('w'));
    assert!(rt.find("leave-guard-stay-btn").is_some());
    assert_eq!(said.take(), NOTHING);

    // Behind the dialog, `tab.close` can't run.
    hold(&mut rt, &shortcut('w'));
    assert_eq!(said.take(), ["Synced"]);
    applies.replace(false);
    let mut taken = false;
    rt.update(|state, tx| taken = crate::ui::on_key(state, &shortcut('w'), tx));
    frame(&mut rt);
    assert!(taken);
    assert_eq!(said.take(), NOTHING);
    assert_eq!(rt.state.workspace.len(), 2);
    assert!(rt.find("leave-guard-stay-btn").is_some());
}

/// Catches a held key that goes on with another command once the first one changed the page.
#[test]
fn a_held_shared_key_stays_with_the_command_it_ran() {
    let said = Said::default();
    let (mut rt, _sent) = open("overview", Value::Null);
    let open_tasks = Command::new(LIST, "Open", |s, tx| s.run_command(page_call(&tasks()), tx));
    let open_tasks = open_tasks.when(|s, _| s.route == Route::Overview);
    let sync = says(SYNC, "Synced", &said).chord(chord("mod+j")).repeats();
    let commands = &mut rt.state.commands;
    commands.register_for(acme(), open_tasks.chord(chord("mod+j")).repeats());
    commands.register_for(acme(), sync.when(|s, _| s.route == tasks()));
    hold(&mut rt, &shortcut('j'));
    assert_eq!(rt.state.route, tasks());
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

/// A diff with a comment to a run, and the focus on the page.
fn reviewed_diff(keymap: Value) -> (Runtime<AppState>, Sent) {
    let (mut rt, mut sent) = open("task-files-comments-pending", keymap);
    rt.click("task-tab-files");
    rt.update(|_, tx| tx.blur());
    frame(&mut rt);
    sent_commands(&mut sent);
    (rt, sent)
}

fn sends_comments(sent: &mut Sent) -> bool {
    let mut sent = sent_commands(sent).into_iter();
    sent.any(|command| {
        matches!(command, AppCommand::SendReview(send)
            if matches!(send.message, AppCommand::Intervene { .. }))
    })
}

fn saves(sent: &mut Sent) -> bool {
    let mut sent = sent_commands(sent).into_iter();
    sent.any(|command| matches!(command, AppCommand::SaveConfigurationEntity { .. }))
}

/// Catches ⌘Enter that works on only one of its two pages, and `null` that takes it from one.
#[test]
fn command_enter_saves_in_the_editor_and_sends_in_the_diff() {
    for (keymap, runs) in [(Value::Null, true), (json!({ "mod+enter": null }), false)] {
        let (mut editor, mut sent) = open("agent-detail-unsaved", keymap.clone());
        editor.click(PERSONA);
        frame(&mut editor);
        press(&mut editor, command_enter());
        assert_eq!(saves(&mut sent), runs);

        let (mut diff, mut sent) = reviewed_diff(keymap);
        press(&mut diff, command_enter());
        assert_eq!(sends_comments(&mut sent), runs);
    }
}

/// Catches a plain key that works in the text of the box, behind the palette, or on the other
/// tabs.
#[test]
fn the_comment_key_opens_the_box_only_while_the_diff_has_the_keys() {
    let opens = |tab: Option<&str>, palette: bool| {
        let (mut rt, _sent) = reviewed_diff(Value::Null);
        select(&mut rt.state, 0, 117, 117);
        if let Some(tab) = tab {
            rt.click(tab);
        }
        rt.state.palette_open = palette;
        frame(&mut rt);
        press(&mut rt, letter("c"));
        rt.find("review-input").is_some()
    };
    assert!(opens(None, false));
    assert!(!opens(Some("task-tab-issue"), false));
    assert!(!opens(None, true));
}
