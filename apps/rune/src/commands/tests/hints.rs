//! Shortcuts of commands that choose what they act on when a call names no target.

use std::cell::RefCell;
use std::rc::Rc;

use rune::PointerPress;

use super::controls::{offers_two_merges, opens_the_panel, says as answers};
use super::scripts::{Said, acme, chord, hears, says};
use super::*;
use crate::commands::ids;
use crate::state::ConversationMenu;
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

/// Catches a conversation that hides the key which acts on it because it is the open one, on the
/// button of its row or in its menu, and another conversation that shows that key.
#[test]
fn the_open_conversation_shows_the_keys_that_act_on_it() {
    let open_menu = |rt: &mut Runtime<AppState>, conversation: &str| {
        rt.state.conversation_ui.menu = Some(ConversationMenu::Row {
            id: conversation.to_owned(),
            at: PointerPress { x: 160.0, y: 482.0 },
        });
        rt.invalidate();
        frame(rt);
    };
    for (id, item, letter, archived) in [
        ("conversation.archive", "archive", "A", false),
        ("conversation.unarchive", "unarchive", "U", true),
        ("conversation.copy-link", "copy-link", "C", false),
    ] {
        let (mut rt, mut sent) = open("conversations", Value::Null);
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
            assert!(rt.state.toast_count() > 0, "{id}");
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

/// Catches an **Open run page** button that hides a key which names the run in the drawer, and one
/// that shows the key of another run.
#[test]
fn the_run_drawer_shows_the_key_that_opens_its_run() {
    for (call, shows) in [
        ("run.open-page", true),
        ("run.open-page:core/run-142", true),
        ("run.open-page:core/run-143", false),
    ] {
        let (mut rt, _sent) = open("run-drawer", json!({ "mod+j": call }));
        assert_eq!(marked(&rt, ["run-drawer-expand"]), [shows], "{call}");
        press(&mut rt, shortcut('j'));
        let run = match &rt.state.route {
            Route::RunDetail { run_id, .. } => run_id.as_str(),
            route => panic!("{call} opened {route:?}"),
        };
        assert_eq!(run == "run-142", shows, "{call}");
    }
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
