use rune::{Key, KeyEvent, Runtime, TextEdit};
use usine_rune_core::api::types::{ComputerView, Effort, HarnessReport};
use usine_rune_core::commands::{
    AppCommand, BackendEvent, CommandFailure, ComputerCommand, LinkState, SignInError, ThisComputer,
};
use usine_rune_core::config::OperatorConfig;
use usine_rune_core::server::LinkEndReason;

use crate::commands::CommandCall;
use crate::slots::SettingSection;
use crate::state::{AGENTS, AppState, BrainChange, Composer, OpenIn, PlaceId, Route};
use crate::ui::app_settings::SCROLL;
use crate::ui::scenes::computers::{claude, codex, not_installed, on_remote, signed_out};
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

/// Catches a page that shows the agents of the last visit, and a switch that does nothing or
/// that a press moves twice.
#[test]
fn the_switch_turns_this_computer_on_and_off() {
    let (mut rt, mut rx) = mount_scene("computer-signed-in", SIZE, |_| {});
    assert_eq!(asked(&mut rx), [ComputerCommand::Check { again: false }]);
    let focused = |rt: &Runtime<AppState>| {
        let mut elements = rt.elements().into_iter();
        elements.find(|element| element.focused)?.label
    };
    let switch = "Run my conversations on this computer";
    for _ in 0..200 {
        if focused(&rt).as_deref() == Some(switch) {
            break;
        }
        press(&mut rt, Key::Tab);
    }
    assert_eq!(focused(&rt).as_deref(), Some(switch));
    press(&mut rt, Key::Text(" ".to_owned()));
    assert_eq!(asked(&mut rx), [ComputerCommand::SetEnabled(false)]);
    change(&mut rt, |this| this.settings.enabled = false);
    press(&mut rt, Key::Text(" ".to_owned()));
    assert_eq!(asked(&mut rx), [ComputerCommand::SetEnabled(true)]);
}

const SMALL: (f32, f32) = (960.0, 620.0);

fn run(rt: &mut Runtime<AppState>, call: &str) {
    rt.update(|state, tx| {
        state.run_command(call, tx);
    });
    frame(rt);
}

/// How far below the top of the page's area **Supervisor** starts.
fn section_top(rt: &Runtime<AppState>) -> f32 {
    let top = |key: &str| {
        let shown = rt.presented(key);
        shown.unwrap_or_else(|| panic!("missing {key}")).0[1]
    };
    top(SettingSection::Supervisor.key()) - top(SCROLL)
}

/// Whether the whole element is in sight.
fn in_sight(rt: &Runtime<AppState>, key: &str) -> bool {
    let mut elements = rt.elements().into_iter();
    elements.any(|e| !e.exiting && e.key.as_deref() == Some(key) && e.visible == e.rect)
}

fn agent_page() -> Route {
    Route::AgentDetail {
        agent: "coding-agent".to_owned(),
    }
}

/// Opens the page of an agent, with an edit that isn't saved.
fn edit_agent(state: &mut AppState) {
    state.open_destination(agent_page().into(), OpenIn::Temporary);
    state.entity_editor.dirty = true;
}

/// Catches a command whose effect the member can't see: one that leaves another page on screen, one
/// that opens the page at its top or where it was left, and one that doesn't scroll an open page.
/// Catches a press on the switch that scrolls the page too.
#[test]
fn a_command_on_this_computer_shows_the_section() {
    let (mut rt, mut rx) = mount_scene("computer-signed-in", SMALL, |state| {
        on_remote(state, true, vec![signed_out(claude()), codex()]);
        state.show_tabs();
        state.open_destination(Route::Overview.into(), OpenIn::Normal);
    });
    asked(&mut rx);
    for call in [
        "computer.toggle",
        "computer.sign-in:claude",
        "computer.terminal-sign-in:claude",
    ] {
        assert_eq!(rt.state.route, Route::Overview);
        run(&mut rt, call);
        assert_eq!(rt.state.route, Route::AppSettings, "{call}");
        assert_eq!(section_top(&rt), 16.0, "{call}");
        // The tab goes back to this place, unless a command opens it.
        rt.update(|_, tx| tx.scroll_to_instant(SCROLL, 0.0, 600.0));
        frame(&mut rt);
        let left_at = section_top(&rt);
        assert!(left_at < 0.0, "{call}");
        run(&mut rt, "nav.overview");
        run(&mut rt, "settings.open");
        assert_eq!(section_top(&rt), left_at, "{call}");
        run(&mut rt, "nav.overview");
    }
    assert_eq!(asked(&mut rx)[0], ComputerCommand::SetEnabled(false));

    run(&mut rt, "settings.open");
    assert!(!in_sight(&rt, super::SWITCH));
    run(&mut rt, "computer.toggle");
    assert!(in_sight(&rt, super::SWITCH));
    let shown = section_top(&rt);
    click(&mut rt, super::SWITCH);
    assert_eq!(section_top(&rt), shown);
}

/// Catches a command that shows another agent than the one that it names, or leaves it out of sight,
/// one that can't hide its instructions, and instructions that still show when the member comes back.
#[test]
fn the_instructions_for_an_agent_show_until_the_member_leaves() {
    type Change = fn(HarnessReport) -> HarnessReport;
    let cases: [(&str, Change, bool); 3] = [
        ("computer.sign-in", signed_out, false),
        ("computer.terminal-sign-in", signed_out, true),
        ("computer.install", not_installed, true),
    ];
    for (command, change, instructs) in cases {
        let (mut rt, _rx) = mount_scene("computer-signed-in", SMALL, |state| {
            on_remote(state, true, vec![change(claude()), change(codex())]);
            state.open_destination(Route::Overview.into(), OpenIn::Temporary);
        });
        let shown = |rt: &Runtime<AppState>| {
            let shows = |agent: &&str| rt.find(&format!("computer-command-{agent}")).is_some();
            AGENTS.into_iter().filter(shows).collect::<Vec<_>>()
        };
        for agent in AGENTS {
            let call = format!("{command}:{agent}");
            let instructions: &[&str] = if instructs { &[agent] } else { &[] };
            run(&mut rt, &call);
            assert_eq!(rt.state.route, Route::AppSettings, "{call}");
            assert_eq!(shown(&rt), instructions, "{call}");
            run(&mut rt, &call);
            assert_eq!(shown(&rt), [""; 0], "{call} hides them again");

            // From the top the page scrolls down to the card, and from the end it scrolls up.
            for from in [0.0, 9999.0] {
                run(&mut rt, "nav.overview");
                run(&mut rt, "settings.open");
                assert_eq!(shown(&rt), [""; 0], "{call}");
                rt.update(|_, tx| tx.scroll_to_instant(SCROLL, 0.0, from));
                frame(&mut rt);
                run(&mut rt, &call);
                assert_eq!(shown(&rt), instructions, "{call}");
                let card = super::agent_key(agent);
                assert!(in_sight(&rt, &card), "{call} from {from}");
            }
            run(&mut rt, "nav.overview");
        }
    }
}

/// Catches instructions that come back by themselves after the agent didn't need them for a while.
#[test]
fn the_instructions_for_an_agent_go_once_it_is_ready() {
    type Change = fn(HarnessReport) -> HarnessReport;
    let cases: [(&str, Change); 2] = [
        ("computer.terminal-sign-in:codex", signed_out),
        ("computer.install:codex", not_installed),
    ];
    for (call, broken) in cases {
        let (mut rt, _rx) = mount_scene("computer-signed-in", SIZE, |state| {
            on_remote(state, true, vec![claude(), broken(codex())]);
        });
        let shown = |rt: &Runtime<AppState>| rt.find("computer-command-codex").is_some();
        run(&mut rt, call);
        assert!(shown(&rt), "{call}");
        for report in [codex(), broken(codex())] {
            change(&mut rt, |this| {
                this.check.reports = Some(vec![claude(), report]);
            });
            assert!(!shown(&rt), "{call}");
        }
        run(&mut rt, call);
        assert!(shown(&rt), "{call}");
    }
}

/// Catches a member who discards their edits for a command and then doesn't get what it shows, a
/// page that still opens after the member kept the edits, and a switch or a sign-in that waits for
/// the answer or that the answer repeats.
#[test]
fn a_command_goes_on_once_the_member_discards_their_edits() {
    let sign_in = ComputerCommand::SignIn {
        harness: "claude".to_owned(),
    };
    let cases = [
        (
            "computer.toggle",
            None,
            Some(ComputerCommand::SetEnabled(false)),
        ),
        ("computer.sign-in:claude", None, Some(sign_in)),
        (
            "computer.terminal-sign-in:claude",
            Some("computer-command-claude"),
            None,
        ),
        ("computer.remove:studio", Some("computer-keep-studio"), None),
    ];
    for (call, part, at_once) in cases {
        let (mut rt, mut rx) = mount_scene("computer-signed-in", SMALL, |state| {
            on_remote(state, true, vec![signed_out(claude()), codex()]);
            edit_agent(state);
        });
        let shows_part = |rt: &Runtime<AppState>| part.is_some_and(|key| rt.find(key).is_some());
        let at_once = Vec::from_iter(at_once);
        effects(&mut rx);
        run(&mut rt, call);
        assert_eq!(effects(&mut rx), at_once, "{call}");
        click(&mut rt, "leave-guard-stay-btn");
        assert_eq!(rt.state.route, agent_page(), "{call}");
        rt.state.entity_editor.dirty = false;
        run(&mut rt, "settings.open");
        assert!(!shows_part(&rt), "{call}");
        assert!(section_top(&rt) > 16.0, "{call}");

        edit_agent(&mut rt.state);
        frame(&mut rt);
        assert_eq!(effects(&mut rx), [], "{call}");
        run(&mut rt, call);
        assert_eq!(rt.state.route, agent_page(), "{call}");
        assert_eq!(effects(&mut rx), at_once, "{call}");
        click(&mut rt, "leave-guard-discard-btn");
        assert_eq!(rt.state.route, Route::AppSettings, "{call}");
        assert_eq!(section_top(&rt), 16.0, "{call}");
        assert_eq!(shows_part(&rt), part.is_some(), "{call}");
        assert_eq!(effects(&mut rx), [], "{call}");
    }
}

/// Catches a command that does nothing, or that opens a page without its effect, when the layout
/// leaves the section out, and an offer to remove a computer where no question can show.
#[test]
fn a_command_acts_in_place_when_the_layout_has_no_section() {
    let (mut rt, mut rx) = mount_scene("computer-signed-in", SIZE, |state| {
        on_remote(state, true, vec![signed_out(claude()), codex()]);
        state.open_destination(Route::Overview.into(), OpenIn::Temporary);
    });
    arrange(&mut rt, serde_json::json!({ "app_settings": ["theme"] }));
    effects(&mut rx);
    run(&mut rt, "computer.toggle");
    run(&mut rt, "computer.sign-in:claude");
    let sign_in = ComputerCommand::SignIn {
        harness: "claude".to_owned(),
    };
    assert_eq!(
        effects(&mut rx),
        [ComputerCommand::SetEnabled(false), sign_in]
    );
    assert_eq!(rt.state.route, Route::Overview);
    let remove = CommandCall::from("computer.remove:studio");
    assert!(!rt.state.commands.can_run(&remove, &rt.state));
}

/// What the app asked of this computer, other than to check its agents.
fn effects(rx: &mut Sent) -> Vec<ComputerCommand> {
    let mut asked = asked(rx);
    asked.retain(|command| !matches!(command, ComputerCommand::Check { .. }));
    asked
}

/// Reads `layout` from `config.json` again.
fn arrange(rt: &mut Runtime<AppState>, layout: serde_json::Value) {
    let config = OperatorConfig {
        layout,
        ..OperatorConfig::default()
    };
    rt.update(|state, tx| {
        state.apply_backend_event(BackendEvent::OperatorConfigLoaded(Ok(config)), tx);
    });
    frame(rt);
}

/// Whether the app asked to remove the computer `id` since the last call.
fn removes(rx: &mut Sent, id: &str) -> bool {
    asked(rx).contains(&ComputerCommand::Remove { id: id.to_owned() })
}

/// Catches a removal that a second command confirms though no one saw the question, because unsaved
/// edits or the layout kept the section away, or the member left it. The layout can also change
/// while the member decides about their edits, or while the question shows.
#[test]
fn a_removal_asks_again_when_the_question_was_not_on_screen() {
    let remove = |rt: &mut Runtime<AppState>, rx: &mut Sent| {
        run(rt, "computer.remove:studio");
        removes(rx, "studio")
    };
    let (mut rt, mut rx) = mount_scene("computer-signed-in", SIZE, edit_agent);
    for _ in 0..2 {
        assert!(!remove(&mut rt, &mut rx));
        assert!(rt.state.leave_guard.is_some());
        rt.state.keep_editing();
    }
    rt.state.entity_editor.dirty = false;
    assert!(!remove(&mut rt, &mut rx));
    assert_eq!(rt.state.route, Route::AppSettings);
    rt.state
        .open_destination(Route::Overview.into(), OpenIn::Temporary);
    assert!(!remove(&mut rt, &mut rx));
    assert!(remove(&mut rt, &mut rx));

    let (mut rt, mut rx) = mount_scene("computer-signed-in", SIZE, |state| {
        let layout = serde_json::json!({ "app_settings": ["theme"] });
        assert!(state.slots.set_layout(&layout).is_empty());
    });
    for _ in 0..2 {
        assert!(!remove(&mut rt, &mut rx));
        assert!(rt.find("computer-keep-studio").is_none());
    }

    let asks = |rt: &Runtime<AppState>| rt.find("computer-keep-studio").is_some();
    let without = || serde_json::json!({ "app_settings": ["theme"] });
    let tall = (SIZE.0, 1300.0);
    let (mut rt, mut rx) = mount_scene("computer-signed-in", tall, edit_agent);
    assert!(!remove(&mut rt, &mut rx));
    arrange(&mut rt, without());
    click(&mut rt, "leave-guard-discard-btn");
    assert_eq!(rt.state.route, Route::AppSettings);
    assert!(!remove(&mut rt, &mut rx));
    arrange(&mut rt, serde_json::json!({}));
    assert!(!asks(&rt));

    assert!(!remove(&mut rt, &mut rx));
    assert!(asks(&rt));
    arrange(&mut rt, without());
    assert!(!remove(&mut rt, &mut rx));
    arrange(&mut rt, serde_json::json!({}));
    assert!(!asks(&rt));
    assert!(!remove(&mut rt, &mut rx));
    assert!(remove(&mut rt, &mut rx));
}

/// Catches a question about one computer that a command on another one confirms, one out of sight,
/// one that outlives its computer, and an answer that counts for the next removal too.
#[test]
fn a_removal_is_confirmed_only_for_the_computer_in_the_question() {
    let (mut rt, mut rx) = mount_scene("computer-signed-in", SMALL, |_| {});
    let asks = |rt: &Runtime<AppState>| {
        let shows = |id: &&str| rt.find(&format!("computer-keep-{id}")).is_some();
        ["laptop", "studio"]
            .into_iter()
            .filter(shows)
            .collect::<Vec<_>>()
    };
    let list = |rt: &mut Runtime<AppState>, listed: &[ComputerView]| {
        let loaded = BackendEvent::ComputersLoaded(Ok(listed.to_vec()));
        rt.update(|state, tx| state.apply_backend_event(loaded, tx));
        frame(rt);
    };
    assert!(!in_sight(&rt, &super::row_key("studio")));
    for id in ["studio", "laptop"] {
        run(&mut rt, &format!("computer.remove:{id}"));
        assert_eq!(asks(&rt), [id]);
        assert!(in_sight(&rt, &super::row_key(id)), "{id}");
        assert!(!removes(&mut rx, id));
    }

    let both = rt.state.computers.listed.clone();
    let studio: Vec<_> = both.iter().filter(|c| c.id == "studio").cloned().collect();
    assert_eq!([both.len(), studio.len()], [2, 1]);
    list(&mut rt, &studio);
    list(&mut rt, &both);
    assert_eq!(asks(&rt), [""; 0]);

    // The computer goes and comes back while the member decides about their edits.
    edit_agent(&mut rt.state);
    frame(&mut rt);
    run(&mut rt, "computer.remove:laptop");
    list(&mut rt, &studio);
    click(&mut rt, "leave-guard-discard-btn");
    assert_eq!(rt.state.route, Route::AppSettings);
    list(&mut rt, &both);
    assert_eq!(asks(&rt), [""; 0]);
    run(&mut rt, "computer.remove:laptop");
    assert!(!removes(&mut rx, "laptop"));
    run(&mut rt, "computer.remove:laptop");
    assert!(removes(&mut rx, "laptop"));
    // The list still has the computer until the next read.
    run(&mut rt, "computer.remove:laptop");
    assert!(!removes(&mut rx, "laptop"));
    assert_eq!(asks(&rt), ["laptop"]);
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
    assert_eq!(status(&rt), "Not signed in");
    click(&mut rt, "settings-computer.sign-in_claude");
    let sign_in = ComputerCommand::SignIn {
        harness: "claude".to_owned(),
    };
    assert_eq!(asked(&mut rx), [sign_in]);

    change(&mut rt, |this| this.signing_in = Some("claude".to_owned()));
    assert_eq!(status(&rt), "Waiting for sign-in…");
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
            failure: CommandFailure::Ended,
        });
    });
    assert!(rt.find("computer-sign-in-error-claude").is_some());
    let failed = "The sign-in to Claude Code didn't finish. Try again, or sign in from a terminal.";
    assert!(shows(&rt, failed));

    change(&mut rt, |this| {
        this.sign_in_error = None;
        this.check.reports = Some(vec![claude(), signed_out(codex())]);
    });
    assert_eq!(status(&rt), "Signed in · Claude Max");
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
    assert_eq!(rt.state.computers.name_input.text, "Studio Mac");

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

/// Catches a field that keeps the old name after a rename in another app, that saves an old name
/// over the new one when the member only leaves it, also after Enter, or that doesn't take the old
/// name back, one that loses what the member types, and one with the name of another computer.
#[test]
fn the_name_follows_a_rename_in_another_app() {
    let (mut rt, mut rx) = mount_scene("computer-signed-in", SIZE, |state| {
        // The instance can list another computer first.
        state.computers.listed.reverse();
        assert_eq!(state.computers.listed[0].id, "studio");
    });
    let rename = |rt: &mut Runtime<AppState>, name: &str| {
        let mut listed = rt.state.computers.listed.clone();
        let this = rt.state.computers.this.id.clone();
        let own = listed.iter_mut().find(|computer| computer.id == this);
        own.expect("this computer").name = name.to_owned();
        rt.update(|state, tx| {
            state.apply_backend_event(BackendEvent::ComputersLoaded(Ok(listed)), tx);
        });
        frame(rt);
    };
    let field = |rt: &Runtime<AppState>| rt.state.computers.name_input.text.clone();
    let names = |rt: &Runtime<AppState>| {
        let listed = rt.state.computers.listed.iter();
        listed.map(|c| c.name.clone()).collect::<Vec<_>>()
    };
    rename(&mut rt, "Studio Mac");
    assert_eq!(field(&rt), "Studio Mac");
    change(&mut rt, |this| this.open_turns = 1);
    assert_eq!(field(&rt), "Studio Mac");

    click(&mut rt, "computer-name-input");
    rename(&mut rt, "Office Mac");
    assert_eq!(field(&rt), "Office Mac");
    asked(&mut rx);
    press(&mut rt, Key::Enter);
    assert_eq!(asked(&mut rx), []);

    rt.state.computers.name_input.text = "MacBook Pro ".to_owned();
    rename(&mut rt, "Desk Mac");
    assert_eq!(field(&rt), "MacBook Pro ");
    press(&mut rt, Key::Enter);
    let named = ComputerCommand::SetName("MacBook Pro".to_owned());
    assert_eq!(asked(&mut rx), [named]);
    assert_eq!(names(&rt), ["Studio", "MacBook Pro"]);
    change(&mut rt, |this| this.open_turns = 0);
    assert_eq!(field(&rt), "MacBook Pro");

    // The field still has the focus.
    rename(&mut rt, "Office Mac");
    press(&mut rt, Key::Tab);
    assert!(!rt.state.computers.name_input.focused);
    assert_eq!(asked(&mut rx), []);
    assert_eq!(field(&rt), "Office Mac");
    assert_eq!(names(&rt), ["Studio", "Office Mac"]);
}

/// Catches a default that names a model of another agent.
#[test]
fn a_new_default_agent_brings_its_own_model() {
    // The defaults are below the agents.
    let tall = (SIZE.0, 1100.0);
    let (mut rt, mut rx) = mount_scene("computer-signed-in", tall, |_| {});
    asked(&mut rx);
    click(&mut rt, "computer-default-agent");
    click(&mut rt, "codex");
    let asked = asked(&mut rx);
    // Nobody set an effort, so new conversations have the default one of their model.
    let defaults = ComputerCommand::SetDefaults {
        harness: "codex".to_owned(),
        model: "gpt-6-astra".to_owned(),
        effort: None,
    };
    assert_eq!(asked, [defaults]);
}

/// Catches a default model that must be one that the computer reports, and a change of the model that
/// saves an effort that the member didn't set or drops one that they set.
#[test]
fn a_default_model_can_be_any_and_leaves_a_set_effort() {
    let tall = (SIZE.0, 1100.0);
    for effort in [None, Effort::new("persistent")] {
        let (mut rt, mut rx) = mount_scene("computer-signed-in", tall, |state| {
            let settings = &mut state.computers.this.settings;
            settings.agent = Some("codex".to_owned());
            settings.effort.clone_from(&effort);
        });
        asked(&mut rx);
        click(&mut rt, "computer-default-model");
        rt.paste("gpt-next");
        frame(&mut rt);
        press(&mut rt, Key::Enter);
        let defaults = ComputerCommand::SetDefaults {
            harness: "codex".to_owned(),
            model: "gpt-next".to_owned(),
            effort,
        };
        assert_eq!(asked(&mut rx), [defaults]);
    }
}

/// Catches a computer that one press removes.
#[test]
fn a_computer_is_removed_after_a_confirmation() {
    // The list of computers is at the end of the settings.
    let tall = (SIZE.0, 1100.0);
    let (mut rt, mut rx) = mount_scene("computer-not-signed-in", tall, |_| {});
    asked(&mut rx);
    click(&mut rt, "settings-computer.remove_studio");
    click(&mut rt, "computer-keep-studio");
    click(&mut rt, "settings-computer.remove_studio");
    assert!(asked(&mut rx).is_empty(), "the member kept it once");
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

/// Catches a switch that doesn't say whether this computer reaches the instance, and a link that
/// stopped with a cause that only the log has.
#[test]
fn the_state_of_the_link_shows_below_its_switch() {
    let (mut rt, _rx) = mount_scene("computer-signed-in", SIZE, |_| {});
    let states = [
        (LinkState::Starting, "Connecting…"),
        (LinkState::Connected, "Connected"),
        (
            LinkState::Disconnected,
            "Not connected. Usine connects again by itself.",
        ),
    ];
    for (link, words) in states {
        change(&mut rt, |this| this.link = link);
        let state = accessibility_node(&rt, "computer-link-state");
        assert_eq!(state["name"], words);
    }
    let no_id = LinkState::NoId {
        file: "/data/computer-id".into(),
    };
    let broken = CommandFailure::BrokenPath {
        harness: "codex".to_owned(),
        path: "/opt/codex".into(),
    };
    let ended = |reason| LinkState::Ended {
        reason,
        message: "Internal words".to_owned(),
    };
    let problems = [
        (
            LinkState::Failed(CommandFailure::Ended),
            "Conversations can't run on this computer now. Usine tries again by itself.",
        ),
        (
            LinkState::Failed(broken),
            "There's no program at /opt/codex. Correct the path of Codex, or clear it.",
        ),
        (
            no_id,
            "Usine can't use the file with this computer's ID, /data/computer-id.",
        ),
        (
            ended(LinkEndReason::Replaced),
            "Another process connected as this computer, so this one stopped.",
        ),
        (
            ended(LinkEndReason::Limit),
            "You have the most computers that this instance allows.",
        ),
    ];
    for (link, words) in problems {
        change(&mut rt, |this| this.link = link);
        assert!(shows(&rt, words), "{words}");
        assert!(!shows(&rt, "Internal words"));
        assert!(rt.find("computer-link-state").is_none());
    }
    change(&mut rt, |this| {
        this.link = LinkState::Off;
        this.settings.enabled = false;
        this.removed = true;
    });
    let removed =
        "This computer was removed from the instance. Turn the switch on to add it again.";
    assert!(shows(&rt, removed));
}

/// Catches an agent that the check left out, whose row says nothing and offers nothing.
#[test]
fn an_agent_missing_from_the_check_says_so_and_can_be_checked_again() {
    let (mut rt, mut rx) = mount_scene("computer-signed-in", SIZE, |state| {
        state.computers.this.check.reports = Some(vec![claude()]);
    });
    asked(&mut rx);
    let status = accessibility_node(&rt, "computer-agent-status-codex");
    assert_eq!(status["name"], "Can't be checked");
    click(&mut rt, "computer-check-codex");
    assert_eq!(asked(&mut rx), [ComputerCommand::Check { again: true }]);
}

/// Catches an empty path that doesn't say which program runs, and a computer in the list without
/// its agent and plan.
#[test]
fn the_section_names_the_program_and_the_plan_of_each_computer() {
    let (rt, _rx) = mount_scene("computer-signed-in", SIZE, |_| {});
    let path = accessibility_node(&rt, "computer-path-codex").to_string();
    assert!(path.contains("/Users/ada/.local/bin/codex"), "{path}");
    assert!(shows(&rt, "Connected · Codex · ChatGPT Pro"));
}

/// Mounts this computer with a Codex that is signed in by the check here. The instance knows this
/// computer with the agents `known`, none of which can run.
fn mount_stale(known: Vec<HarnessReport>, reporting: bool) -> (Runtime<AppState>, Sent) {
    mount_scene("computer-signed-in", SIZE, |state| {
        on_remote(state, true, vec![signed_out(claude()), codex()]);
        state.computers.this.reporting = reporting;
        for computer in &mut state.computers.listed {
            if computer.id == state.computers.this.id {
                computer.available = false;
                computer.line = "Not signed in".to_owned();
                computer.harnesses.clone_from(&known);
            }
        }
    })
}

/// Catches a place that can't be chosen for an agent that Settings shows as signed in, while the
/// instance still has the report from before the sign-in, or from before the agent was installed.
#[test]
fn an_agent_that_signed_in_here_can_be_chosen_before_the_instance_knows() {
    let signed_out_there = vec![signed_out(claude()), signed_out(codex())];
    for known in [signed_out_there, vec![signed_out(claude())], vec![]] {
        let (mut rt, _rx) = mount_stale(known, true);
        let status = accessibility_node(&rt, "computer-agent-status-codex")["name"].clone();
        assert_eq!(status, "Signed in · ChatGPT Pro");
        rt.state.start_new_conversation_view(true);
        let composer = Composer::New;
        let this = PlaceId::Computer(rt.state.computers.this.id.clone());
        assert!(rt.state.run_on(&this), "this computer can be chosen");
        let place = rt.state.place_for(&composer).expect("a place");
        let agents = rt.state.agents_at(&place);
        let agents: Vec<_> = agents.iter().map(|agent| agent.harness.as_str()).collect();
        assert_eq!(agents, ["codex"]);
        let places = rt.state.places(&composer);
        let shown = places.iter().find(|place| place.id == this);
        assert_eq!(shown.expect("this computer").detail.line, codex().line);
    }
}

/// Catches a report of one agent that is taken for another one, and one from here that replaces the
/// models of an agent that the instance can run already.
#[test]
fn each_agent_has_the_report_of_the_side_that_can_run_it() {
    let (mut rt, _rx) = mount_stale(vec![claude(), signed_out(codex())], true);
    let mut other_models = claude();
    other_models.models.truncate(1);
    assert_ne!(other_models.models, claude().models);
    rt.state.computers.this.check.reports = Some(vec![other_models, codex()]);
    rt.state.start_new_conversation_view(true);
    let this = PlaceId::Computer(rt.state.computers.this.id.clone());
    assert!(rt.state.run_on(&this), "this computer can be chosen");
    let place = rt.state.place_for(&Composer::New).expect("a place");
    assert_eq!(rt.state.agents_at(&place), [claude(), codex()]);
    for harness in ["codex", "claude"] {
        assert!(
            rt.state
                .change_brain(&BrainChange::Agent(harness.to_owned()))
        );
        let place = rt.state.place_for(&Composer::New).expect("a place");
        assert_eq!(place.brain().expect("a brain").harness, harness);
    }
}

/// Catches a sign-in from an earlier check here that hides a newer refusal of the instance, such as
/// after the member signed out in a terminal.
#[test]
fn the_instance_decides_once_it_has_its_own_report() {
    let refused = |rt: &mut Runtime<AppState>| {
        rt.state.start_new_conversation_view(true);
        let this = PlaceId::Computer(rt.state.computers.this.id.clone());
        assert!(!rt.state.run_on(&this), "this computer can't be chosen");
        let places = rt.state.places(&Composer::New);
        let shown = places.iter().find(|place| place.id == this);
        assert_eq!(shown.expect("this computer").detail.line, "Not signed in");
    };
    let signed_out_there = vec![signed_out(claude()), signed_out(codex())];
    let (mut rt, _rx) = mount_stale(signed_out_there, true);
    change(&mut rt, |this| this.reporting = false);
    refused(&mut rt);
}
