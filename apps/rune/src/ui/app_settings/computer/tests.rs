use rune::{Key, KeyEvent, Runtime, TextEdit};
use serde_json::json;
use usine_rune_core::commands::{
    AppCommand, BackendEvent, ComputerCommand, LinkState, SignInError, ThisComputer,
};
use usine_rune_core::server::LinkEndReason;

use crate::state::AppState;
use crate::ui::scenes::computers::{claude, codex, on_remote, signed_out};
use crate::ui::tests_layout::{accessibility_node, mount_scene};

type Sent = tokio::sync::mpsc::UnboundedReceiver<AppCommand>;

const SIZE: (f32, f32) = (1360.0, 860.0);

fn frame(rt: &mut Runtime<AppState>) {
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    rt.click(key);
    frame(rt);
}

fn press(rt: &mut Runtime<AppState>, key: Key) {
    rt.key(KeyEvent::from(key));
    frame(rt);
}

/// What the app asked of this computer.
fn asked(rx: &mut Sent) -> Vec<ComputerCommand> {
    let sent = std::iter::from_fn(|| rx.try_recv().ok());
    let asked = sent.filter_map(|command| match command {
        AppCommand::Computer(command) => Some(command),
        _ => None,
    });
    asked.collect()
}

/// Tells the app what changed on this computer.
fn change(rt: &mut Runtime<AppState>, change: impl FnOnce(&mut ThisComputer)) {
    let mut this = rt.state.computers.this.clone();
    change(&mut this);
    rt.update(|state, tx| {
        state.apply_backend_event(BackendEvent::ThisComputerChanged(this), tx);
    });
    frame(rt);
}

fn shows(rt: &Runtime<AppState>, words: &str) -> bool {
    rt.accessibility_json().to_string().contains(words)
}

/// Catches a dialog that shows the agents of the last visit, and a switch that does nothing or
/// that a press moves twice.
#[test]
fn the_switch_turns_this_computer_on_and_off() {
    let (mut rt, mut rx) = mount_scene("computer-signed-in", SIZE, |_| {});
    assert_eq!(asked(&mut rx), [ComputerCommand::Check { again: false }]);
    press(&mut rt, Key::Text(" ".to_owned()));
    assert_eq!(asked(&mut rx), [ComputerCommand::SetEnabled(false)]);
    change(&mut rt, |this| this.settings.enabled = false);
    press(&mut rt, Key::Text(" ".to_owned()));
    assert_eq!(asked(&mut rx), [ComputerCommand::SetEnabled(true)]);
}

/// Catches a row that keeps an old state of the sign-in, and one that hides why it failed.
#[test]
fn a_row_follows_the_sign_in_of_its_agent() {
    let (mut rt, mut rx) = mount_scene("computer-not-signed-in", SIZE, |state| {
        state.computers.this.signing_in = None;
        state.computers.help = None;
    });
    asked(&mut rx);
    let status = |rt: &Runtime<AppState>| {
        accessibility_node(rt, "computer-agent-status-claude")["name"].clone()
    };
    assert_eq!(status(&rt), json!("Not signed in"));
    click(&mut rt, "settings-computer.sign-in_claude");
    let sign_in = ComputerCommand::SignIn {
        harness: "claude".to_owned(),
    };
    assert_eq!(asked(&mut rx), [sign_in]);

    change(&mut rt, |this| this.signing_in = Some("claude".to_owned()));
    assert_eq!(status(&rt), json!("Waiting for sign-in…"));
    assert!(
        rt.find("settings-computer.sign-in_codex").is_none(),
        "one sign-in runs at a time"
    );
    click(&mut rt, "settings-computer.terminal-sign-in_claude");
    assert!(shows(&rt, "claude auth login"));
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    click(&mut rt, "computer-copy-claude");
    assert_eq!(clipboard.text().unwrap().as_str(), "claude auth login");
    click(&mut rt, "settings-computer.cancel-sign-in");
    assert_eq!(asked(&mut rx), [ComputerCommand::CancelSignIn]);

    change(&mut rt, |this| {
        this.signing_in = None;
        this.sign_in_error = Some(SignInError {
            harness: "claude".to_owned(),
            message: "The browser didn't open.".to_owned(),
        });
    });
    assert!(rt.find("computer-sign-in-error-claude").is_some());

    change(&mut rt, |this| {
        this.sign_in_error = None;
        this.check.reports = Some(vec![claude(), signed_out(codex())]);
    });
    assert_eq!(status(&rt), json!("Signed in · Claude Max"));
    assert!(rt.find("computer-command-claude").is_none());
}

/// Catches a field that loses what the member types when this computer changes, a name saved on
/// each letter, and one that saves an empty name.
#[test]
fn the_name_and_a_path_are_saved_when_their_field_is_left() {
    let (mut rt, mut rx) = mount_scene("computer-signed-in", SIZE, |_| {});
    asked(&mut rx);
    click(&mut rt, "computer-name-input");
    rt.state.computers.name_input.text = "Studio Mac".to_owned();
    change(&mut rt, |this| this.open_turns = 1);
    assert_eq!(rt.state.computers.name_input.text, "Studio Mac");
    assert!(asked(&mut rx).is_empty());
    press(&mut rt, Key::Enter);
    let named = ComputerCommand::SetName("Studio Mac".to_owned());
    assert_eq!(asked(&mut rx), [named]);

    rt.state.computers.name_input.text = "  ".to_owned();
    press(&mut rt, Key::Enter);
    assert!(asked(&mut rx).is_empty());
    assert_eq!(rt.state.computers.name_input.text, "MacBook Pro");

    let paths = &mut rt.state.computers.path_inputs;
    paths.insert("codex".to_owned(), TextEdit::new("/opt/codex".to_owned()));
    rt.update(|state, tx| {
        state.run_command(crate::commands::ids::COMPUTER_SAVE_PATH.on("codex"), tx);
    });
    let path = ComputerCommand::SetPath {
        harness: "codex".to_owned(),
        path: Some("/opt/codex".into()),
    };
    assert_eq!(asked(&mut rx), [path]);
}

/// Catches a default that names a model of another agent.
#[test]
fn a_new_default_agent_brings_its_own_model() {
    let (mut rt, mut rx) = mount_scene("computer-signed-in", SIZE, |_| {});
    asked(&mut rx);
    click(&mut rt, "computer-default-agent");
    click(&mut rt, "codex");
    let asked = asked(&mut rx);
    let [ComputerCommand::SetDefaults(brain)] = asked.as_slice() else {
        panic!("{asked:?}");
    };
    assert_eq!(
        [&*brain.harness, &*brain.model, &*brain.effort],
        ["codex", "gpt-6-astra", "medium"]
    );
}

/// Catches a computer that one press removes.
#[test]
fn a_computer_is_removed_after_a_confirmation() {
    let (mut rt, mut rx) = mount_scene("computer-not-signed-in", SIZE, |_| {});
    asked(&mut rx);
    click(&mut rt, "settings-computer.remove_studio");
    assert!(asked(&mut rx).is_empty());
    click(&mut rt, "settings-computer.remove_studio");
    let removed = ComputerCommand::Remove {
        id: "studio".to_owned(),
    };
    assert_eq!(asked(&mut rx), [removed]);
}

/// Catches a version that doesn't match and that nothing explains, or that sends the member to
/// update the wrong side.
#[test]
fn a_version_that_does_not_match_says_what_to_update() {
    let ended = |reason| LinkState::Ended {
        reason,
        message: "The versions differ.".to_owned(),
    };
    let (mut rt, _rx) = mount_scene("computer-signed-in", SIZE, |_| {});
    change(&mut rt, |this| {
        this.link = ended(LinkEndReason::UpdateInstance)
    });
    let instance = "This instance needs an update before conversations can run on a computer.";
    assert!(shows(&rt, instance));
    assert!(rt.find("settings-updates.open").is_none());

    change(&mut rt, |this| {
        this.link = ended(LinkEndReason::UpdateComputer)
    });
    let own = "Update Usine to run conversations on this computer.";
    assert!(shows(&rt, own));
    click(&mut rt, "settings-updates.open");
    assert!(rt.state.updates_modal_open);
}

/// Catches a switch on a connection whose conversations run here already.
#[test]
fn a_local_connection_has_nothing_to_set_up() {
    let (rt, _rx) = mount_scene("computer-signed-in", SIZE, |state| {
        on_remote(state, false, vec![claude()]);
        state.server.remote_origin = None;
        state.computers.this.connection_id = None;
    });
    assert!(shows(&rt, "Conversations already run on this computer."));
    assert!(rt.find("computer-name-input").is_none());
}

/// Catches an app that quits over a running conversation, or that asks when none runs.
#[test]
fn quitting_asks_only_while_a_conversation_runs_here() {
    let (mut rt, _rx) = mount_scene("computer-signed-in", SIZE, |state| {
        state.app_settings_open = false;
    });
    assert!(rt.state.can_quit());
    change(&mut rt, |this| this.open_turns = 1);
    assert!(!rt.state.can_quit());
    frame(&mut rt);
    assert!(shows(&rt, "A conversation is running on this computer"));
    click(&mut rt, "quit-keep-running");
    assert!(rt.find("quit-confirm").is_none());

    assert!(!rt.state.can_quit());
    frame(&mut rt);
    click(&mut rt, "quit-confirm");
    assert_eq!(rt.shell_request, Some(rune::Shell::Quit));
}
