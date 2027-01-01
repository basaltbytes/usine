//! Page commands that can't run: they open nothing and request nothing.

use usine_rune_core::api::types::{PermissionGrant, PermissionScope};

use super::*;

/// One call of each command that opens a page, a drawer, or the panel, while the panel is open.
const CALLS: &[&str] = &[
    "nav.agents",
    "nav.board:core",
    "task.open:core/acme/core#142",
    "run.open:core/run-7",
    "run.open-page:core/run-7",
    "loop.open:core/implement",
    "agent.open:coding-agent",
    "worker.open:local",
    "history.open:agent/coding-agent",
    "conversation.open:conv-1",
    "repository.open:acme/core",
    "repository.open:core/acme/core",
    "binding.open:ada",
    "binding.new",
    "rule.open:triage",
    "rule.new",
    "plugin.open:source-sync",
    "supervisor.open:conv-1",
    "supervisor.open-page",
];

/// Presses a key bound to `call`. Returns whether a page opened or the app requested anything.
fn key_acts(rt: &mut Runtime<AppState>, sent: &mut Sent, call: &str) -> bool {
    let chord = "mod+j".parse().expect("chord");
    rt.state.commands.bind(Owner::App, chord, call);
    let before = rt.state.route.clone();
    sent_commands(sent);
    press(rt, shortcut('j'));
    !sent_commands(sent).is_empty() || rt.state.route != before
}

fn with_panel() -> (Runtime<AppState>, Sent) {
    let (mut rt, sent) = open("sidebar", Value::Null);
    rt.state.toggle_conversation_panel();
    rt.invalidate();
    frame(&mut rt);
    (rt, sent)
}

/// Catches a target with an empty part that opens a page of nothing, or of a project named
/// `core/`.
#[test]
fn a_malformed_target_opens_nothing_and_no_key_can_name_it() {
    let (mut rt, mut sent) = open("agents", Value::Null);
    rt.state.show_tabs();
    let before = rt.state.route.clone();
    for call in [
        "task.open:acme/app#1",
        "task.open:core//acme/app#1",
        "task.open:core/acme/app#one",
        "run.open:",
        "run.open:/",
        "run.open:core/",
        "run.open:core//abc",
        "run.open-page:core/",
        "run.open-page:core//abc",
        "run.open-page:/core/abc",
        "loop.open:",
        "loop.open:core/",
        "loop.open:core//implement",
        "agent.open:",
        "worker.open:",
        "conversation.open:",
        "supervisor.open:",
        "repository.open:acme",
        "repository.open:core//app",
        "repository.open:core//acme/app",
        "repository.open:/acme/app",
        "binding.open:",
        "binding.open:core/",
        "binding.open:core//ada",
        "rule.open:",
        "rule.open:core//abc",
        "plugin.open:",
        "plugin.open:core//abc",
        "history.open:loop",
        "history.open:/implement",
        "history.open:loop/@core",
        "history.open:loop/core//implement",
        "history.open:loop/core/implement@core/",
        "page.open:builds",
        "page.open:Builds.a",
        "page.open:builds.A",
        "page.open:builds.a.b",
        "page.open:builds.",
        "page.open:.a",
        "page.open:builds.2",
        "page.open:builds.a-name-that-has-too-many-letters",
        "tab.open:",
        "tab.open:view.refresh",
        "tab.open:task.open:core//acme/app#1",
        "tab.open:tab.open:nav.overview",
        "tab.open-behind:palette.open",
    ] {
        rt.update(|state, tx| assert!(!state.run_command(call, tx), "{call}"));
        assert_eq!(rt.state.route, before, "{call}");
        assert!(sent_commands(&mut sent).is_empty(), "{call}");
        let commands = &mut rt.state.commands;
        let mut skipped = commands.set_keymap(&json!({ "mod+j": call }));
        skipped.extend(commands.unresolved());
        assert_eq!(skipped.len(), 1, "{call}");
    }
}

/// Catches a command that opens a page, or its form, for a member that can't use it.
#[test]
fn a_page_for_administrators_stays_closed_for_a_reader_of_a_project() {
    let (mut rt, mut sent) = open("agents", Value::Null);
    let calls = [
        "repository.open:acme/core",
        "binding.new",
        "binding.new:grace",
        "rule.open:triage",
        "rule.new",
        "plugin.open:source-sync",
    ];
    rt.state.session_loaded = true;
    rt.state.session_permissions = vec![PermissionGrant {
        permission: "read".to_owned(),
        scope: PermissionScope::Project {
            project: "core".to_owned(),
        },
    }];
    crate::ui::tests::run(&mut rt.state, "nav.board:core");
    rt.invalidate();
    frame(&mut rt);
    for call in calls {
        assert!(!key_acts(&mut rt, &mut sent, call), "{call}");
        assert!(!rt.state.entity_editor.creating, "{call}");
    }
    assert!(key_acts(
        &mut rt,
        &mut sent,
        "repository.open:core/acme/core"
    ));
}

/// Catches a command that requests data for a member without access to any project.
#[test]
fn no_page_opens_without_access_to_a_project() {
    let (mut rt, mut sent) = with_panel();
    rt.state.session_loaded = true;
    rt.state.session_permissions.clear();
    let before = rt.state.route.clone();
    sent_commands(&mut sent);
    for call in CALLS {
        rt.update(|state, tx| assert!(!state.run_command(*call, tx), "{call}"));
        assert_eq!(rt.state.route, before, "{call}");
        assert!(sent_commands(&mut sent).is_empty(), "{call}");
    }
}

/// Catches a key that changes the page under a dialog.
#[test]
fn a_dialog_keeps_its_page_until_it_closes() {
    for call in CALLS {
        let (mut rt, mut sent) = with_panel();
        rt.state.sign_out_confirm_open = true;
        rt.invalidate();
        frame(&mut rt);
        assert!(!key_acts(&mut rt, &mut sent, call), "{call}");
        rt.state.sign_out_confirm_open = false;
        rt.invalidate();
        frame(&mut rt);
        assert!(key_acts(&mut rt, &mut sent, call), "{call}");
    }
}
