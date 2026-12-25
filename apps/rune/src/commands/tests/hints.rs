//! Shortcuts of commands that choose what they act on when a call names no target.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use rune::PointerPress;

use super::controls::{offers_two_merges, opens_the_panel, says as answers};
use super::scripts::{SYNC, Said, acme, chord, hears, says};
use super::shared_keys::assert_item_shows;
use super::*;
use crate::commands::ids;
use crate::state::{ConversationFilter, ConversationMenu};
use crate::ui::scenes::sample_run_summary;
use crate::ui::stall::retry_description;
use crate::ui::tests_layout::mount_scene;

/// Which of the controls `keys` show ⌘J.
fn marked<const N: usize>(rt: &Runtime<AppState>, keys: [&str; N]) -> [bool; N] {
    let label = json!(chord("mod+j").label());
    keys.map(|key| shortcut_of(rt, key) == label)
}

fn bind(rt: &mut Runtime<AppState>, call: &str) {
    let config = OperatorConfig {
        keymap: json!({ "mod+j": call }),
        ..Default::default()
    };
    load(rt, Ok(config));
}

/// Catches a **Merge** button that shows a key which passes another pull request to the script's
/// command in place of the app's, and one that hides the key though a press on it does the same.
#[test]
fn the_key_of_a_script_shows_on_the_pull_request_that_it_acts_on() {
    let buttons = ["task-merge-btn-188", "task-merge-btn-189"];
    let (mut rt, _sent) = mount_scene("task-refresh-failed", (1360.0, 860.0), offers_two_merges);
    let said = Said::default();
    let heard = said.clone();
    let command = Command::on_target(ids::TASK_MERGE, move |_, target, _| {
        heard.borrow_mut().push(target.to_owned());
    });
    let command = command.default_target(|_| Some("189".to_owned()));
    let commands = &mut rt.state.commands;
    commands.register_for(acme(), command.chord(chord("mod+j")));
    rt.invalidate();
    frame(&mut rt);
    assert_eq!(marked(&rt, buttons), [false, true]);
    assert_eq!(hears(&mut rt, 'j', &said), ["189"]);
    rt.click(buttons[1]);
    assert_eq!(said.take(), ["189"]);

    // This one ignores the pull request, so each button does the same as the key.
    let command = says(ids::TASK_MERGE, "Merged elsewhere", &said).chord(chord("mod+j"));
    rt.state.commands.register_for(acme(), command);
    rt.invalidate();
    frame(&mut rt);
    assert_eq!(marked(&rt, buttons), [true, true]);
    assert_eq!(hears(&mut rt, 'j', &said), ["Merged elsewhere"]);
    rt.click(buttons[1]);
    assert_eq!(said.take(), ["Merged elsewhere"]);
}

fn open_menu(rt: &mut Runtime<AppState>, conversation: &str) {
    rt.state.conversation_ui.menu = Some(ConversationMenu::Row {
        id: conversation.to_owned(),
        at: PointerPress { x: 160.0, y: 482.0 },
    });
    rt.invalidate();
    frame(rt);
}

/// Catches a conversation that hides the key which acts on it because it is the open one, on the
/// button of its row or in its menu, another conversation that shows that key, and a key that
/// copies the link of another conversation.
#[test]
fn the_open_conversation_shows_the_keys_that_act_on_it() {
    for (id, item, letter, archived) in [
        ("conversation.archive", "archive", "A", false),
        ("conversation.unarchive", "unarchive", "U", true),
        ("conversation.copy-link", "copy-link", "C", false),
    ] {
        let (mut rt, mut sent) = open("conversations", Value::Null);
        let clipboard = rune::clipboard::memory();
        rt.use_clipboard(&clipboard);
        rt.state.server.url = Some("http://127.0.0.1:4400".to_owned());
        rt.state.conversation_ui.filter.archived = archived;
        for entry in &mut rt.state.conversations {
            entry.archived = Some(archived);
        }
        bind(&mut rt, id);
        if item != "copy-link" {
            let rows =
                ["conv-1", "conv-2"].map(|c| format!("nav-filter-conversations-archive-{c}"));
            assert_eq!(
                marked(&rt, rows.each_ref().map(String::as_str)),
                [true, false],
                "{id}"
            );
        }
        let both = format!("{} or {letter}", chord("mod+j").label());
        for (conversation, shown) in [("conv-2", letter), ("conv-1", both.as_str())] {
            open_menu(&mut rt, conversation);
            assert_eq!(shortcut_of(&rt, item), shown, "{id} on {conversation}");
        }
        sent_commands(&mut sent);
        press(&mut rt, shortcut('j'));
        if item == "copy-link" {
            let copied = clipboard.text();
            let link = "http://127.0.0.1:4400/?conversation=conv-1";
            assert_eq!(copied.as_deref().map(String::as_str), Some(link));
            continue;
        }
        let acted = sent_commands(&mut sent)
            .into_iter()
            .find_map(|cmd| match cmd {
                AppCommand::SetConversationArchived {
                    conversation_id,
                    archived,
                } => Some((conversation_id, archived)),
                _ => None,
            });
        assert_eq!(acted, Some(("conv-1".to_owned(), !archived)), "{id}");
    }
}

/// Catches an **Open run page** button that hides a key which names the run in the drawer, with its
/// project or without, and one that shows the key of another run or of another project.
#[test]
fn the_run_drawer_shows_the_key_that_opens_its_run() {
    for (call, shows) in [
        ("run.open-page", true),
        ("run.open-page:run-142", true),
        ("run.open-page:core/run-142", true),
        ("run.open-page:web/run-142", false),
        ("run.open-page:core/run-143", false),
    ] {
        let (mut rt, _sent) = open("run-drawer", json!({ "mod+j": call }));
        assert_eq!(marked(&rt, ["run-drawer-expand"]), [shows], "{call}");
        press(&mut rt, shortcut('j'));
        let Route::RunDetail { project, run_id } = &rt.state.route else {
            panic!("{call} opened {:?}", rt.state.route);
        };
        let opened = (project.as_deref(), run_id.as_str());
        assert_eq!(opened == (Some("core"), "run-142"), shows, "{call}");
    }
}

/// Catches a script's command whose targets are read as those of the app's command that it covers:
/// for the script, `run-142` can be another item than `core/run-142`.
#[test]
fn a_script_decides_what_its_targets_mean() {
    let (mut rt, _sent) = open("run-drawer", Value::Null);
    let command = Command::on_target(ids::RUN_OPEN_PAGE, |_, _, _| {});
    let command = command.default_target(|_| Some("core/run-142".to_owned()));
    rt.state.commands.register_for(acme(), command);
    for (call, shows) in [
        ("run.open-page:run-142", false),
        ("run.open-page:core/run-142", true),
    ] {
        bind(&mut rt, call);
        assert_eq!(marked(&rt, ["run-drawer-expand"]), [shows], "{call}");
    }
}

/// Catches a run in a kept message that hides or keeps the key of a run of one project, after the
/// page of another project opened beside it, or that keeps showing the key that its command had
/// before the operator moved it to another one.
#[test]
fn a_run_shows_the_key_of_the_project_on_screen() {
    let run = "0123456789abcdef0123456789abcdef";
    let (mut rt, _sent) = mount_scene("conversations", (1360.0, 3600.0), opens_the_panel);
    let chip = "ref-run-panel-reply-turn-1-b0-01234567-3";
    bind(&mut rt, &format!("run.open:core/{run}"));
    for (project, shows) in [("web", false), ("core", true), ("web", false)] {
        rt.state.route = Route::Board {
            project: project.to_owned(),
        };
        rt.invalidate();
        frame(&mut rt);
        assert_eq!(marked(&rt, [chip]), [shows], "{project}");
    }

    rt.state.route = Route::Board {
        project: "core".to_owned(),
    };
    for keys in ["mod+j", "mod+u"] {
        let config = OperatorConfig {
            keymap: json!({ keys: format!("run.open:core/{run}") }),
            ..Default::default()
        };
        load(&mut rt, Ok(config));
        assert_eq!(shortcut_of(&rt, chip), chord(keys).label(), "{keys}");
    }
}

/// Catches a tooltip that leaves out the key that its row in the menu shows.
#[test]
fn retry_in_the_menu_of_a_step_shows_its_key_in_the_row_and_the_tooltip() {
    let (mut rt, _sent) = mount_scene("task-refresh-failed", (1360.0, 860.0), |state| {
        let page = state.active_task.as_mut().expect("page");
        let run = &mut page.task.as_mut().expect("task").runs[0];
        *run = sample_run_summary("run-142", "core/implement", "Failed");
        assert!(run.can.retry.allowed);
        page.step_menu_run = Some(run.id.clone());
    });
    bind(&mut rt, "run.retry");
    let page = rt.state.active_task.as_ref().expect("page");
    let run = &page.task.as_ref().expect("task").runs[0];
    let sentence = retry_description(&run.agent_brain, &rt.state);
    let row = format!("step-menu-retry-{}", run.id);
    assert_item_shows(&rt, &row, Some('j'));
    let mut elements = rt.elements().into_iter();
    let item = elements.find(|e| e.key.as_deref() == Some(row.as_str()));
    let help = item.and_then(|item| item.help).expect("tooltip");
    let keys = if cfg!(target_os = "macos") {
        "⌘ J"
    } else {
        "Ctrl J"
    };
    assert_eq!(help, format!("{sentence} {keys}"));
}

/// Catches controls of one item that show different keys, or a key that is shown first because of
/// how its binding is written, not because of its place in the keymap.
#[test]
fn every_control_shows_the_first_of_several_keys() {
    let first = chord("mod+j").label();
    for (scene, bare, named, button, row) in [
        (
            "task-refresh-failed",
            "task.merge",
            "task.merge:188",
            "task-merge-btn-188",
            "palette-item-page-task.merge:188",
        ),
        (
            "conversations",
            "conversation.archive",
            "conversation.archive:conv-1",
            "nav-filter-conversations-archive-conv-1",
            "palette-item-page-conversation.archive",
        ),
    ] {
        for [one, other] in [[bare, named], [named, bare]] {
            let (mut rt, _sent) = open(scene, json!({ "mod+j": one, "mod+u": other }));
            for entry in &mut rt.state.conversations {
                entry.archived = Some(false);
            }
            rt.invalidate();
            frame(&mut rt);
            assert_eq!(shortcut_of(&rt, button), first, "{one} before {other}");
            if scene == "conversations" {
                open_menu(&mut rt, "conv-1");
                let shown = shortcut_of(&rt, "archive");
                assert_eq!(shown, format!("{first} or A"), "{one} before {other}");
                rt.state.conversation_ui.menu = None;
            }
            press(&mut rt, shortcut('k'));
            assert_eq!(shortcut_of(&rt, row), first, "{one} before {other}");
        }
    }
}

/// Catches a control that shows the key of a script, or the default one, while the operator set
/// another key for the same command.
#[test]
fn a_control_shows_the_key_of_the_operator_before_those_of_scripts_and_the_default() {
    let (mut rt, _sent) = open("overview", Value::Null);
    assert_eq!(shortcut_of(&rt, "toolbar-refresh"), chord("mod+r").label());
    let commands = &mut rt.state.commands;
    commands.bind(acme(), chord("mod+b"), ids::VIEW_REFRESH);
    rt.invalidate();
    frame(&mut rt);
    assert_eq!(shortcut_of(&rt, "toolbar-refresh"), chord("mod+b").label());
    bind(&mut rt, "view.refresh");
    assert_eq!(shortcut_of(&rt, "toolbar-refresh"), chord("mod+j").label());
}

const FILTER_SCENES: [&str; 2] = ["sidebar-conversations-filtered", "inbox-filtered"];
const CLEAR: &str = "conversation.clear-filters";

/// Opens a filter menu whose two projects have `names`, with the filters of the scene or none.
fn filter_menu(scene: &str, names: [&str; 2], on: bool, keymap: Value) -> Runtime<AppState> {
    let (mut rt, _sent) = mount_scene(scene, (1360.0, 860.0), |state| {
        for (id, name) in ["core", "billing"].into_iter().zip(names) {
            let mut project = state.project_by_id(id).expect(id).clone();
            project.name = Some(name.to_owned());
            state.projects.insert(id.to_owned(), project);
        }
        if !on {
            state.conversation_ui.filter = Default::default();
        }
        // The clocks and the spinners of the page would wake an idle window.
        state.deterministic_now_ms = Some(0);
    });
    rt.set_system_reduced_motion(true);
    let config = OperatorConfig {
        keymap,
        ..Default::default()
    };
    load(&mut rt, Ok(config));
    rt
}

/// The filters that are on.
fn filters(rt: &Runtime<AppState>) -> ConversationFilter {
    rt.state.conversation_ui.filter.clone()
}

/// Catches an entry of a filter menu that offers a key which the open menu takes, that hides one
/// which works, or that shows no key though a later one works.
#[test]
fn the_filter_menus_offer_only_the_keys_that_work_while_they_are_open() {
    let with = |key: Key, mods: Mods| KeyEvent { key, mods };
    let plain = |key: Key| with(key, Mods::default());
    let shift = Mods {
        shift: true,
        ..Mods::default()
    };
    let primary = shortcut('j').mods;
    for scene in FILTER_SCENES {
        for (keys, works, ev) in [
            ("down", false, plain(Key::Down)),
            ("enter", false, plain(Key::Enter)),
            ("escape", false, plain(Key::Escape)),
            ("tab", false, plain(Key::Tab)),
            // Unread, Archived, Instance, the project Billing, and Clear filters.
            ("u", false, letter("u")),
            ("a", false, letter("a")),
            ("shift+a", false, with(Key::Text("A".to_owned()), shift)),
            ("i", false, letter("i")),
            ("b", false, letter("b")),
            ("c", false, letter("c")),
            ("o", true, letter("o")),
            ("j", true, letter("j")),
            ("shift+down", true, with(Key::Down, shift)),
            ("mod+down", true, with(Key::Down, primary)),
            ("mod+enter", true, with(Key::Enter, primary)),
            ("mod+escape", true, with(Key::Escape, primary)),
            ("mod+tab", true, with(Key::Tab, primary)),
        ] {
            let (mut rt, _sent) = open(scene, json!({ keys: CLEAR }));
            let shown = works.then(|| chord(keys).label());
            assert_eq!(shortcut_of(&rt, "clear"), json!(shown), "{scene}: {keys}");
            press(&mut rt, ev);
            assert_eq!(filters(&rt).is_on(), !works, "{scene}: {keys}");
            if works {
                continue;
            }
            let (mut rt, _sent) = open(scene, json!({ keys: CLEAR, "mod+j": CLEAR }));
            assert_eq!(marked(&rt, ["clear"]), [true], "{scene}: {keys}");
            press(&mut rt, shortcut('j'));
            assert!(!filters(&rt).is_on(), "{scene}: {keys}, then mod+j");
        }
    }
}

/// Catches a filter or a project that offers a letter which moves the highlight, and a menu that
/// judges the letter C without regard to whether it shows **Clear filters**.
#[test]
fn an_entry_with_a_check_offers_only_the_keys_that_work() {
    let unread = ("unread", "conversation.toggle-filter:unread");
    let billing = ("scope-billing", "conversation.filter-project:billing");
    for scene in FILTER_SCENES {
        for (row, call) in [unread, billing] {
            for (key, on, works) in [
                ("b", true, false),
                ("b", false, false),
                ("c", true, false),
                ("c", false, true),
            ] {
                let case = format!("{scene}: {call} on {key}, filters {on}");
                let names = ["West", "Billing"];
                let keymap = json!({ key: call, "mod+j": call });
                let mut rt = filter_menu(scene, names, on, keymap);
                let shown = chord(if works { key } else { "mod+j" }).label();
                assert_eq!(shortcut_of(&rt, row), shown, "{case}");
                let before = filters(&rt);
                press(&mut rt, letter(key));
                assert_eq!(filters(&rt) != before, works, "{case}");
                if !works {
                    press(&mut rt, shortcut('j'));
                    assert_ne!(filters(&rt), before, "{case}, then mod+j");
                }
            }
        }
    }
}

/// Catches a key judged by the character on its cap: with Shift it types another one, which the
/// keyboard layout decides.
#[test]
fn a_filter_menu_goes_by_the_character_that_a_key_types() {
    // On a US keyboard, then on a German one.
    let us = ("shift+3", "#", PhysicalKeyCode::Digit3, '3');
    let bang = ("shift+1", "!", PhysicalKeyCode::Digit1, '1');
    let german = ("shift+3", "§", PhysicalKeyCode::Digit3, '3');
    let shift = Mods {
        shift: true,
        ..Mods::default()
    };
    let type_key = |rt: &mut Runtime<AppState>, (_, typed, key, base): (&str, &str, _, _)| {
        let key_event = KeyEvent {
            key: Key::Text(typed.to_owned()),
            mods: shift,
        };
        rt.key_with(key_event, key, Some(base));
        frame(rt);
    };
    for scene in FILTER_SCENES {
        for (name, key, works) in [
            ("#Support", us, false),
            ("Billing", us, true),
            ("1Password", bang, true),
            ("3D", german, true),
        ] {
            let keymap = json!({ key.0: CLEAR, "mod+j": CLEAR });
            let mut rt = filter_menu(scene, ["Core", name], true, keymap);
            let shown = chord(if works { key.0 } else { "mod+j" }).label();
            assert_eq!(shortcut_of(&rt, "clear"), shown, "{scene}: {name}");
            type_key(&mut rt, key);
            assert_eq!(filters(&rt).is_on(), !works, "{scene}: {name}");
        }

        // Rune tells the layout only with a press, so the first one shows what the key types.
        for (name, shown) in [("§ 3", "mod+j"), ("#Support", "shift+3")] {
            let keymap = json!({ "shift+3": CLEAR, "mod+j": CLEAR });
            let mut rt = filter_menu(scene, ["Core", name], true, keymap);
            let opened = rt.state.conversation_ui.clone();
            type_key(&mut rt, german);
            rt.state.conversation_ui = opened;
            rt.invalidate();
            frame(&mut rt);
            let shown = chord(shown).label();
            assert_eq!(shortcut_of(&rt, "clear"), shown, "{scene}: {name}, German");
        }
    }
}

/// Catches a menu that offers a letter which goes on with the name being typed, one that keeps it
/// hidden after the name ends, and one that offers a letter only until then.
#[test]
fn a_filter_menu_offers_no_letter_that_goes_on_with_a_name() {
    for scene in FILTER_SCENES {
        // Core, Unread, and Archived.
        for (first, next) in [("c", "o"), ("u", "n"), ("a", "r")] {
            let case = format!("{scene}: {first}, then {next}");
            let opened = || {
                let keymap = json!({ next: CLEAR, "mod+j": CLEAR });
                filter_menu(scene, ["Core", "Billing"], true, keymap)
            };
            let own = chord(next).label();
            let other = chord("mod+j").label();

            let mut rt = opened();
            assert_eq!(shortcut_of(&rt, "clear"), own, "{case}");
            rt.key(letter(first));
            rt.frame(0.08);
            assert_eq!(shortcut_of(&rt, "clear"), other, "{case}");
            rt.key(letter(next));
            rt.frame(0.08);
            assert!(filters(&rt).is_on(), "{case}");
            press(&mut rt, shortcut('j'));
            assert!(!filters(&rt).is_on(), "{case}, then mod+j");

            // The name ends after a pause, or when an arrow moves the highlight.
            for arrow in [false, true] {
                let mut rt = opened();
                rt.key(letter(first));
                rt.frame(0.08);
                if arrow {
                    rt.key(KeyEvent::from(Key::Down));
                    rt.frame(0.08);
                } else {
                    rt.frame(0.9);
                    assert_eq!(shortcut_of(&rt, "clear"), other, "{case}, in the pause");
                    // An idle window draws no frame until something wakes it.
                    let end = rt.clock() + 0.2;
                    while let Some(wake) = rt.wake_deadline().filter(|wake| *wake < end) {
                        rt.frame(wake - rt.clock());
                    }
                }
                assert_eq!(shortcut_of(&rt, "clear"), own, "{case}, arrow {arrow}");
                rt.key(letter(next));
                rt.frame(0.08);
                assert!(!filters(&rt).is_on(), "{case}, arrow {arrow}");
            }
        }

        // No name starts with "cb", but Billing takes the letter once the pause is over.
        let keymap = json!({ "b": CLEAR, "mod+j": CLEAR });
        let mut rt = filter_menu(scene, ["Core", "Billing"], true, keymap);
        rt.key(letter("c"));
        rt.frame(0.08);
        assert_eq!(marked(&rt, ["clear"]), [true], "{scene}: c, then b");
    }
}

/// Catches a long list that reads the whole keymap again for each of its rows.
#[test]
fn a_list_reads_the_keymap_once_for_all_its_rows() {
    let (mut rt, _sent) = open("tasks", Value::Null);
    let reads = Rc::new(Cell::new(0));
    let count = reads.clone();
    let command = Command::on_target(SYNC, |_, _, _| {}).default_target(move |_| {
        count.set(count.get() + 1);
        None
    });
    let commands = &mut rt.state.commands;
    commands.register_for(acme(), command.chord(chord("mod+j")));
    rt.invalidate();
    frame(&mut rt);
    let elements = rt.elements().into_iter();
    let rows = elements.filter(|e| {
        let key = e.key.as_deref();
        key.is_some_and(|key| key.starts_with("tasks-table-row-"))
    });
    assert!(rows.count() > 1);
    rt.invalidate();
    reads.set(0);
    rt.frame(1.0 / 60.0);
    assert_eq!(reads.get(), 1);
}

/// Catches a link in a kept message that hides or keeps the key of its page, because the target
/// that a script's command chooses changed after the message was drawn.
#[test]
fn a_link_shows_the_key_while_the_command_chooses_its_page() {
    let (mut rt, _sent) = mount_scene("conversations", (1360.0, 3600.0), |state| {
        answers(state, "See [it](/projects/core/loops) after `core/review`.");
        opens_the_panel(state);
    });
    let chosen = Rc::new(RefCell::new("web"));
    let target = chosen.clone();
    let command = Command::on_target(ids::NAV_LOOPS, |_, _, _| {});
    let command = command.default_target(move |_| Some((*target.borrow()).to_owned()));
    let commands = &mut rt.state.commands;
    commands.register_for(acme(), command.chord(chord("mod+j")));
    let with_key = format!("/projects/core/loops ({})", chord("mod+j").label());
    for (project, shown) in [
        ("web", "/projects/core/loops"),
        ("core", with_key.as_str()),
        ("web", "/projects/core/loops"),
    ] {
        *chosen.borrow_mut() = project;
        rt.invalidate();
        frame(&mut rt);
        let mut elements = rt.elements().into_iter();
        let link = elements.find(|e| e.key.as_deref() == Some("md-link-0"));
        let help = link.and_then(|link| link.help);
        assert_eq!(help.as_deref(), Some(shown), "{project}");
    }
}
