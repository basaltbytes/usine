use rune::{Key, KeyEvent, Runtime};
use serde_json::{Value, json};
use usine_rune_core::api::types::{BrainSpec, PlaceChoice};
use usine_rune_core::commands::{AppCommand, BackendEvent, ComputerCommand, LinkState, ReadError};
use usine_rune_core::config::OperatorConfig;

use crate::state::{AppState, Composer, ConversationPanelView};
use crate::ui::scenes::computers::{claude, codex, on_remote};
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

/// Drops what the scene sent while it mounted.
fn mounted(scene: &str) -> (Runtime<AppState>, Sent) {
    let (rt, mut sent) = mount_scene(scene, SIZE, |_| {});
    while sent.try_recv().is_ok() {}
    (rt, sent)
}

fn sent(rx: &mut Sent) -> Vec<AppCommand> {
    std::iter::from_fn(|| rx.try_recv().ok()).collect()
}

fn name(rt: &Runtime<AppState>, key: &str) -> Value {
    accessibility_node(rt, key)["name"].clone()
}

fn brain(harness: &str, model: &str, effort: &str) -> BrainSpec {
    BrainSpec {
        harness: harness.to_owned(),
        model: model.to_owned(),
        effort: effort.to_owned(),
    }
}

fn send(rt: &mut Runtime<AppState>, words: &str) {
    rt.state.new_conversation_input.text = words.to_owned();
    frame(rt);
    click(rt, "conv-new-send");
}

/// Catches a choice that the message doesn't carry, a model of the agent before, and a place that
/// can't run being chosen.
#[test]
fn a_message_runs_at_the_chosen_place_with_its_agent_model_and_effort() {
    let (mut rt, mut rx) = mounted("conversations-runs-on");
    let studio = accessibility_node(&rt, "studio");
    assert_eq!(studio["description"], json!("Codex · ChatGPT Pro"));
    let desk = accessibility_node(&rt, "desk");
    assert_eq!(desk["description"], json!("Not connected"));
    let instance = accessibility_node(&rt, "instance");
    assert_eq!(
        instance["description"],
        json!("Not set up on this instance")
    );
    for refused in ["desk", "instance"] {
        click(&mut rt, refused);
        let place = rt.state.place_for(&Composer::New);
        assert_eq!(place.computer(), Some("laptop"), "{refused}");
    }

    rt.key(KeyEvent::from(Key::Escape));
    frame(&mut rt);
    click(&mut rt, "conv-agent");
    click(&mut rt, "codex");
    assert_eq!(name(&rt, "conv-model"), json!("Model: GPT-6 Astra"));
    click(&mut rt, "conv-effort");
    click(&mut rt, "xhigh");
    send(&mut rt, "What needs me?");
    let place = sent(&mut rx).into_iter().find_map(|command| match command {
        AppCommand::CreateConversation { place, .. } => Some(place),
        _ => None,
    });
    let chosen = PlaceChoice::Computer {
        computer: "laptop".to_owned(),
        brain: brain("codex", "gpt-6-astra", "xhigh"),
    };
    assert_eq!(place, Some(Some(chosen)));
    assert_eq!(rt.paint_keep_mismatches(), 0);
}

/// Catches a new conversation that ignores the switch or its defaults, and one that moves to this
/// computer before the member turned the switch on.
#[test]
fn a_new_conversation_starts_here_only_with_the_switch_on() {
    let starts = |enabled: bool| {
        let (mut rt, _rx) = mount_scene("conversations-new", SIZE, |state| {
            on_remote(state, enabled, vec![claude(), codex()]);
            let settings = &mut state.computers.this.settings;
            settings.agent = Some("claude".to_owned());
            settings.model = Some("claude-sonnet-5-6".to_owned());
            settings.effort = Some("low".to_owned());
        });
        // The computer reconnects after the app starts, and its conversations wait for it.
        rt.state.computers.this.link = LinkState::Starting;
        rt.state.place_for(&Composer::New)
    };
    assert_eq!(starts(false), PlaceChoice::Instance);
    let here = PlaceChoice::Computer {
        computer: "laptop".to_owned(),
        brain: brain("claude", "claude-sonnet-5-6", "low"),
    };
    assert_eq!(starts(true), here);
}

/// Catches a reply that moves a conversation without being asked, and a choice that is lost or
/// stays after the conversation moved.
#[test]
fn a_conversation_keeps_its_place_until_the_member_changes_it() {
    let (mut rt, mut rx) = mounted("conversations-usage-limit");
    let place = |rx: &mut Sent| {
        let mut sent = sent(rx).into_iter();
        sent.find_map(|command| match command {
            AppCommand::SendConversationMessage { place, .. } => Some(place),
            _ => None,
        })
        .expect("message")
    };
    let id = rt.state.conversations[0].conversation.id.clone();
    let reply = |rt: &mut Runtime<AppState>, words: &str| {
        rt.state.composer_input.text = words.to_owned();
        frame(rt);
        click(rt, "conv-send-btn");
        rt.state.conversation_ui.posting_pending.clear();
        frame(rt);
    };
    reply(&mut rt, "Go on");
    assert_eq!(place(&mut rx), None);

    click(&mut rt, "conv-runs-on");
    click(&mut rt, "instance");
    assert_eq!(name(&rt, "conv-runs-on"), json!("Runs on: Instance"));
    reply(&mut rt, "Go on there");
    assert_eq!(place(&mut rx), Some(PlaceChoice::Instance));

    let mut moved = rt.state.active_conversation.clone().expect("conversation");
    moved.conversation.place = Default::default();
    rt.update(|state, tx| {
        state.apply_backend_event(BackendEvent::ConversationLoaded(moved), tx);
    });
    assert_eq!(rt.state.place_to_reply(&id), None);
}

/// Catches an app that asks again after an answer, or that asks a member whose agents are signed
/// out.
#[test]
fn the_offer_shows_until_the_member_answers() {
    let (mut rt, mut rx) = mounted("conversations-computer-offer");
    let offer = accessibility_node(&rt, "computer-offer");
    let question = "Claude Code is signed in on this computer. Run your conversations with it?";
    assert!(offer.to_string().contains(question), "{offer}");
    click(&mut rt, "computer-offer-decline");
    let declined = |command: &AppCommand| {
        matches!(command, AppCommand::Computer(ComputerCommand::DeclineOffer))
    };
    assert!(sent(&mut rx).iter().any(declined));

    click(&mut rt, "computer-offer-use");
    let used = |command: &AppCommand| {
        matches!(
            command,
            AppCommand::Computer(ComputerCommand::SetEnabled(true))
        )
    };
    assert!(sent(&mut rx).iter().any(used));

    let mut answered = rt.state.computers.this.clone();
    answered.settings.answered = true;
    rt.update(|state, tx| {
        state.apply_backend_event(BackendEvent::ThisComputerChanged(answered), tx);
    });
    frame(&mut rt);
    assert!(rt.find("computer-offer").is_none());
}

/// Catches buttons that act on the wrong turn or place, and a message sent twice while the first
/// is on its way.
#[test]
fn a_failed_turn_runs_again_where_it_ran_or_on_the_instance() {
    let (mut rt, mut rx) = mounted("conversations-usage-limit");
    let again = |rx: &mut Sent| {
        let sent = sent(rx).into_iter();
        let again = sent.filter_map(|command| match command {
            AppCommand::RunTurnAgain {
                turn_id,
                body,
                place,
                ..
            } => Some((turn_id, body, place)),
            _ => None,
        });
        again.collect::<Vec<_>>()
    };
    click(&mut rt, "turn-try-again-turn-2");
    click(&mut rt, "turn-run-on-instance-turn-2");
    let sent = again(&mut rx);
    let [(turn, body, PlaceChoice::Computer { computer, brain })] = sent.as_slice() else {
        panic!("one message on the computer: {sent:?}");
    };
    assert_eq!((turn.as_str(), computer.as_str()), ("turn-2", "laptop"));
    assert_eq!(body, &json!("Which worker runs #142 now?"));
    assert_eq!(brain.effort, "high");

    let failed = BackendEvent::TurnActionFinished {
        conversation_id: rt.state.conversations[0].conversation.id.clone(),
        turn_id: "turn-2".to_owned(),
        error: Some("The supervisor isn't ready.".to_owned()),
    };
    rt.update(|state, tx| state.apply_backend_event(failed, tx));
    frame(&mut rt);
    assert_eq!(
        name(&rt, "turn-action-error-turn-2"),
        json!("The supervisor isn't ready.")
    );
    click(&mut rt, "turn-run-on-instance-turn-2");
    let sent = again(&mut rx);
    assert!(
        matches!(sent.as_slice(), [(_, _, PlaceChoice::Instance)]),
        "{sent:?}"
    );
    assert_eq!(rt.paint_keep_mismatches(), 0);
}

/// Catches a waiting turn that its member can't move, and one that another member moves.
#[test]
fn only_its_member_moves_a_waiting_turn() {
    let (mut rt, mut rx) = mounted("conversations-turn-waiting");
    click(&mut rt, "turn-run-on-instance-turn-2");
    let moves = |rx: &mut Sent| {
        let moved = |command: &AppCommand| matches!(command, AppCommand::MoveTurnToInstance { turn_id, .. } if turn_id == "turn-2");
        sent(rx).iter().filter(|command| moved(command)).count()
    };
    assert_eq!(moves(&mut rx), 1);

    let (rt, _rx) = mount_scene("conversations-turn-waiting", SIZE, |state| {
        let view = state.active_conversation.as_mut().expect("conversation");
        view.turns[1].member.login = "grace".to_owned();
    });
    assert!(rt.find("turn-run-on-instance-turn-2").is_none());
}

/// Catches a menu that hides the shortcut of a choice.
#[test]
fn a_choice_shows_the_shortcut_that_makes_it() {
    let (mut rt, _rx) = mounted("conversations-runs-on");
    let config = OperatorConfig {
        keymap: json!({ "f9": "conversation.run-on:studio" }),
        ..OperatorConfig::default()
    };
    let loaded = BackendEvent::OperatorConfigLoaded(Ok(config));
    rt.update(|state, tx| state.apply_backend_event(loaded, tx));
    frame(&mut rt);
    let studio = accessibility_node(&rt, "studio").to_string();
    assert!(studio.contains("F9"), "{studio}");
    let laptop = accessibility_node(&rt, "laptop").to_string();
    assert!(!laptop.contains("F9"), "{laptop}");
}

/// Catches a control that shows for a member without a choice: on an instance from before
/// computers, or on a local connection.
#[test]
fn a_member_with_only_the_instance_sees_no_control() {
    let (mut rt, _rx) = mounted("conversations-computer-offer");
    assert!(rt.find("conv-runs-on").is_some());
    rt.update(|state, tx| {
        state.apply_backend_event(BackendEvent::ComputersLoaded(Err(ReadError::NotFound)), tx);
    });
    frame(&mut rt);
    assert!(rt.find("conv-runs-on").is_none());
    assert!(rt.find("computer-offer").is_none());

    let (rt, _rx) = mounted("conversations-new");
    assert!(rt.find("conv-runs-on").is_none());
}

/// Catches a menu of the panel that stays open under a closed panel, or that Escape closes along
/// with the panel.
#[test]
fn escape_closes_the_menu_of_the_panel_and_leaves_the_panel() {
    let (mut rt, _rx) = mount_scene("computer-signed-in", SIZE, |state| {
        state.app_settings_open = false;
        state.toggle_conversation_panel();
        state.start_new_conversation_view(true);
    });
    click(&mut rt, "panel-conv-runs-on");
    assert!(rt.find("studio").is_some());
    rt.key(KeyEvent::from(Key::Escape));
    frame(&mut rt);
    assert!(rt.find("studio").is_none());
    assert_eq!(rt.state.conversation_panel.view, ConversationPanelView::New);
}
