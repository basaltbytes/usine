//! Shortcuts of commands that choose what they act on when a call names no target.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use rune::PointerPress;

use super::controls::{offers_two_merges, opens_the_panel, says as answers};
use super::scripts::{SYNC, Said, acme, chord, hears, says};
use super::shared_keys::assert_item_shows;
use super::*;
use crate::commands::ids;
use crate::state::{MenuAnchor, RowItem, RunList};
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
    let anchor = MenuAnchor::Row {
        at: PointerPress { x: 160.0, y: 482.0 },
        row: None,
    };
    let of = RowItem::Conversation(conversation.to_owned());
    rt.state.open_row_menu(of, anchor);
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
        let of = RowItem::Run {
            id: run.id.clone(),
            list: RunList::History,
        };
        state.open_row_menu(of, MenuAnchor::Button);
    });
    bind(&mut rt, "run.retry");
    let page = rt.state.active_task.as_ref().expect("page");
    let run = &page.task.as_ref().expect("task").runs[0];
    let sentence = retry_description(&run.agent_brain, &rt.state);
    assert_item_shows(&rt, "retry", Some('j'));
    let mut elements = rt.elements().into_iter();
    let item = elements.find(|e| e.key.as_deref() == Some("retry"));
    let help = item.and_then(|item| item.help).expect("tooltip");
    let keys = chord("mod+j").label();
    assert_eq!(help, format!("{sentence} ({keys})"));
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
                rt.state.row_menu = None;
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

/// Catches an entry of a filter menu that offers a key without Cmd, Ctrl, or Alt, which the open
/// menu can take, that hides one with such a modifier, or that shows no key though a later one works.
#[test]
fn the_filter_menus_offer_only_keys_with_cmd_ctrl_or_alt() {
    let entries = [
        ("clear", "conversation.clear-filters"),
        ("unread", "conversation.toggle-filter:unread"),
        ("archived", "conversation.toggle-filter:archived"),
        ("scope-billing", "conversation.filter-project:billing"),
    ];
    let alt = Mods {
        alt: true,
        ..Mods::default()
    };
    let logo = Mods {
        logo: true,
        ..Mods::default()
    };
    let with = |key, mods| KeyEvent { key, mods };
    let taken = [
        "n",
        "b",
        "shift+n",
        "f5",
        "down",
        "enter",
        "escape",
        "hyper+u",
        "hyper+escape",
    ];
    for scene in ["sidebar-conversations-filtered", "inbox-filtered"] {
        for (row, call) in entries {
            let runs = |rt: &mut Runtime<AppState>, ev, case: &str| {
                let before = rt.state.conversation_ui.filter.clone();
                press(rt, ev);
                assert_ne!(rt.state.conversation_ui.filter, before, "{case}");
            };
            for keys in taken {
                let case = format!("{scene}: {call} on {keys}");
                let (rt, _sent) = open(scene, json!({ keys: call }));
                assert_eq!(shortcut_of(&rt, row), Value::Null, "{case}");
                let (mut rt, _sent) = open(scene, json!({ keys: call, "mod+j": call }));
                assert_eq!(marked(&rt, [row]), [true], "{case}, then mod+j");
                runs(&mut rt, shortcut('j'), &case);
            }
            for (keys, ev) in [
                ("alt+b", with(Key::Text("b".to_owned()), alt)),
                ("cmd+down", with(Key::Down, logo)),
                ("mod+down", with(Key::Down, shortcut('j').mods)),
                ("mod+enter", with(Key::Enter, shortcut('j').mods)),
            ] {
                let case = format!("{scene}: {call} on {keys}");
                let (mut rt, _sent) = open(scene, json!({ keys: call, "mod+j": call }));
                assert_eq!(shortcut_of(&rt, row), chord(keys).label(), "{case}");
                runs(&mut rt, ev, &case);
            }
        }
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
