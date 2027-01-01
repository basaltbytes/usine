use rune::{Key, KeyEvent, Runtime, rune_json};
use serde_json::{Value, json};
use usine_rune_core::api::types::{
    BrainOptionView, BrainSpec, Effort, ModelCatalog, Place, PlaceChoice,
};
use usine_rune_core::commands::{
    AppCommand, BackendEvent, CommandFailure, ComputerCommand, LinkState, ReadError,
};
use usine_rune_core::config::OperatorConfig;
use usine_rune_core::conversations::computers::TurnAction;
use usine_rune_core::server::LinkEndReason;

use crate::commands::ids;
use crate::state::{
    AppState, Composer, ConversationPanelView, Destination, OpenIn, PlaceId, Route,
};
use crate::ui::conversations::inbox::inbox_row_key;
use crate::ui::scenes::computers::{
    claude, codex, computer, on_remote, report, signed_out, without_supervisor,
};
use crate::ui::tests::shortcut;
use crate::ui::tests_design::keyed;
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

fn name(rt: &Runtime<AppState>, key: &str) -> rune_json::Value {
    accessibility_node(rt, key)["name"].clone()
}

fn notice(rt: &Runtime<AppState>) -> rune_json::Value {
    name(rt, "conv-place-notice")
}

/// A brain with `effort`, or without one for a blank text.
fn brain(harness: &str, model: &str, effort: &str) -> BrainSpec {
    BrainSpec {
        harness: harness.to_owned(),
        model: model.to_owned(),
        effort: Effort::new(effort),
    }
}

/// Types `text` in the list of the model or the effort of the composer, and takes the first entry.
fn enter(rt: &mut Runtime<AppState>, control: &str, text: &str) {
    click(rt, control);
    rt.paste(text);
    frame(rt);
    rt.key(KeyEvent::from(Key::Enter));
    frame(rt);
}

/// Returns what the open list of `control` offers: the name of each entry and its description.
fn offered(rt: &Runtime<AppState>, control: &str) -> Vec<Value> {
    let elements = rt.elements();
    let entries = (0..).map_while(|index| {
        let key = format!("{control}-option-{index}");
        rt.find(&key)?;
        let path = format!("{}/", keyed(&elements, &key).path);
        let texts = elements.iter().filter(|e| e.path.starts_with(&path));
        let texts: Vec<_> = texts.filter_map(|e| e.text.as_deref()).collect();
        Some(json!(texts))
    });
    entries.collect()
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
    let studio = accessibility_node(&rt, "computer_studio");
    assert_eq!(studio["description"], "Codex · ChatGPT Pro");
    let desk = accessibility_node(&rt, "computer_desk");
    assert_eq!(desk["description"], "Not connected");
    let instance = accessibility_node(&rt, "instance");
    assert_eq!(instance["description"], "Not set up on this instance");
    for refused in ["computer_desk", "instance"] {
        click(&mut rt, refused);
        // A shortcut names the place too, without the menu.
        rt.update(|state, tx| {
            let command = ids::CONVERSATION_RUN_ON.on(refused.replace('_', ":"));
            state.run_command(command, tx);
        });
        let id = PlaceId::parse(&refused.replace('_', ":")).expect("a place");
        assert!(!rt.state.run_on(&id), "{refused}");
        let place = rt.state.place_for(&Composer::New).expect("a place");
        assert_eq!(place.computer(), Some("laptop"), "{refused}");
    }

    rt.key(KeyEvent::from(Key::Escape));
    frame(&mut rt);
    click(&mut rt, "conv-agent");
    click(&mut rt, "codex");
    assert_eq!(name(&rt, "conv-model"), "Model: GPT-6 Astra");
    click(&mut rt, "conv-effort");
    assert_eq!(name(&rt, "conv-effort-option-0"), "Default (Low)");
    click(&mut rt, "conv-effort-option-4");
    assert_eq!(name(&rt, "conv-effort"), "Effort: Extra high");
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

/// Catches an effort that the catalog doesn't list and that the control hides or a reply on another
/// model loses, such as one that the member typed in `config.json`.
#[test]
fn a_reply_keeps_an_effort_that_the_catalog_does_not_list() {
    let (mut rt, mut rx) = mount_scene("conversations-usage-limit", SIZE, |state| {
        let conversation = state.active_conversation.as_mut().expect("conversation");
        let Place::Computer { brain, .. } = &mut conversation.conversation.place else {
            panic!("a conversation on a computer");
        };
        brain.options = vec![BrainOptionView::effort("ultra", "ultra")];
    });
    while rx.try_recv().is_ok() {}
    assert_eq!(name(&rt, "conv-effort"), "Effort: ultra");
    enter(&mut rt, "conv-model", "claude-sonnet-5-6");
    rt.state.composer_input.text = "Go on".to_owned();
    frame(&mut rt);
    click(&mut rt, "conv-send-btn");
    let place = sent(&mut rx).into_iter().find_map(|command| match command {
        AppCommand::SendConversationMessage { place, .. } => place,
        _ => None,
    });
    let expected = brain("claude", "claude-sonnet-5-6", "ultra");
    assert_eq!(place.as_ref().and_then(PlaceChoice::brain), Some(&expected));
}

/// Catches a composer that refuses an effort that the catalog doesn't list, one that suggests the
/// efforts of another model, and a change of the model that sets an effort or replaces a set one.
#[test]
fn the_effort_changes_only_when_the_member_changes_it() {
    let (mut rt, mut rx) = mount_scene("conversations-new", SIZE, |state| {
        let models = [("gpt-6.3-astra", "Astra"), ("gpt-6-sol", "Sol")];
        on_remote(state, true, vec![report("codex", &models)]);
    });
    assert_eq!(name(&rt, "conv-effort"), "Effort: Default (Low)");
    enter(&mut rt, "conv-model", "gpt-6-sol");
    assert_eq!(name(&rt, "conv-effort"), "Effort: Default (Medium)");

    // Only the other model lists "persistent", so this is an entry for the typed text.
    enter(&mut rt, "conv-effort", "persistent");
    assert_eq!(name(&rt, "conv-effort"), "Effort: persistent");
    enter(&mut rt, "conv-model", "gpt-6.3-astra");
    assert_eq!(name(&rt, "conv-effort"), "Effort: Persistent");
    enter(&mut rt, "conv-effort", "extra");
    assert_eq!(name(&rt, "conv-effort"), "Effort: Extra high");
    send(&mut rt, "What needs me?");
    let place = created(&mut rx).flatten().expect("a place");
    assert_eq!(
        place.brain(),
        Some(&brain("codex", "gpt-6.3-astra", "xhigh"))
    );
}

/// Catches a composer that offers only the models that the computer reports, and a message that
/// loses a model that the member typed, also after they change its effort or its agent.
#[test]
fn a_message_runs_with_a_model_that_the_computer_does_not_report() {
    let (mut rt, mut rx) = mount_scene("conversations-new", SIZE, |state| {
        let codex = report("codex", &[("gpt-own", "Own"), ("gpt-6-sol", "Sol here")]);
        on_remote(state, true, vec![codex, claude()]);
    });
    sent(&mut rx);
    click(&mut rt, "conv-model");
    let models = offered(&rt, "conv-model");
    assert_eq!(models[..2], [json!(["Own"]), json!(["Sol here"])]);
    assert!(models.contains(&json!(["GPT-6.3-Astra"])), "{models:?}");
    assert!(!models.contains(&json!(["GPT-6 Sol"])), "{models:?}");
    rt.key(KeyEvent::from(Key::Escape));
    frame(&mut rt);

    enter(&mut rt, "conv-model", " vendor/next:free ");
    assert_eq!(name(&rt, "conv-model"), "Model: vendor/next:free");
    enter(&mut rt, "conv-effort", "high");
    send(&mut rt, "What needs me?");
    let place = created(&mut rx).flatten().expect("a place");
    let entered = brain("codex", "vendor/next:free", "high");
    assert_eq!(place.brain(), Some(&entered));

    rt.state.conversation_ui.creating_pending = None;
    frame(&mut rt);
    click(&mut rt, "conv-agent");
    click(&mut rt, "claude");
    let place = rt.state.place_for(&Composer::New).expect("a place");
    let model = place.brain().map(|brain| brain.model.as_str());
    assert_eq!(model, Some(claude().models[0].id.as_str()));
}

/// Catches a reply that runs with the model of the conversation instead of the one that the member
/// typed.
#[test]
fn a_reply_runs_with_a_model_that_the_member_typed() {
    let (mut rt, mut rx) = mounted("conversations-usage-limit");
    enter(&mut rt, "conv-model", "claude-next");
    rt.state.composer_input.text = "Go on".to_owned();
    frame(&mut rt);
    click(&mut rt, "conv-send-btn");
    let place = sent(&mut rx).into_iter().find_map(|command| match command {
        AppCommand::SendConversationMessage { place, .. } => place,
        _ => None,
    });
    let expected = brain("claude", "claude-next", "high");
    assert_eq!(place.as_ref().and_then(PlaceChoice::brain), Some(&expected));
}

/// Catches an effort that is too long for the instance and that the list drops without a word.
#[test]
fn the_list_says_why_it_refuses_a_long_effort() {
    let (mut rt, _rx) = mount_scene("conversations-new", SIZE, |state| {
        on_remote(state, true, vec![codex()]);
    });
    let before = name(&rt, "conv-effort");
    let refusal = "An effort can have at most 64 characters.";
    let shown = |rt: &Runtime<AppState>| {
        let mut elements = rt.elements().into_iter();
        elements.any(|element| element.text.as_deref() == Some(refusal))
    };
    let longest = "é".repeat(64);
    click(&mut rt, "conv-effort");
    rt.paste(format!("{longest}é"));
    frame(&mut rt);
    assert!(shown(&rt));
    assert!(rt.find("conv-effort-option-typed").is_none());
    assert_eq!(name(&rt, "conv-effort"), before);
    rt.key(KeyEvent::from(Key::Backspace));
    frame(&mut rt);
    assert!(!shown(&rt));
    rt.key(KeyEvent::from(Key::Enter));
    frame(&mut rt);
    let effort = format!("Effort: {longest}");
    assert_eq!(name(&rt, "conv-effort"), effort.as_str());
}

/// The brain cases that the web app reads too.
const CASES: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/core/test/fixtures/model-options.json"
));

/// The model that each agent of the shared cases reports, as one that can run does.
const REPORTED: (&str, &str) = ("reported", "Reported");

/// Shows a new conversation here with `brain`, and with every agent of the shared cases. The
/// catalog arrives last, as from an instance that answers late.
fn with_brain(cases: &Value, brain: &Value) -> (Runtime<AppState>, Sent) {
    let [harness, model] = ["harness", "model"].map(|field| text(&brain[field]).to_owned());
    let catalog = cases["catalog"].as_object().expect("a catalog");
    let mut agents: Vec<&str> = catalog.keys().map(String::as_str).collect();
    if !agents.contains(&harness.as_str()) {
        agents.push(&harness);
    }
    let (mut rt, mut rx) = mount_scene("conversations-new", SIZE, |state| {
        let reports = agents.iter().map(|agent| report(agent, &[REPORTED]));
        on_remote(state, true, reports.collect());
        let settings = &mut state.computers.this.settings;
        settings.agent = Some(harness.clone());
        settings.model = Some(model);
        settings.effort = brain["effort"].as_str().and_then(Effort::new);
        state.model_catalog = ModelCatalog::default();
    });
    load_catalog(&mut rt, &cases["catalog"]);
    sent(&mut rx);
    (rt, rx)
}

fn text(value: &Value) -> &str {
    value.as_str().expect("a text")
}

fn load_catalog(rt: &mut Runtime<AppState>, catalog: &Value) {
    let catalog = serde_json::from_value(catalog.clone()).expect("a catalog");
    rt.update(|state, tx| {
        state.apply_backend_event(BackendEvent::ModelCatalogLoaded(catalog), tx);
    });
    frame(rt);
}

/// Catches a list of the composer that offers something else than the web app for the same catalog,
/// without what an effort is for, and one that sends another effort than the picked one or the one
/// that `Default` removes.
#[test]
fn the_composer_offers_what_the_web_app_offers() {
    let cases: Value = serde_json::from_str(CASES).expect("the shared cases");
    let controls = cases["controls"].as_array().expect("controls");
    assert!(!controls.is_empty());
    for case in controls {
        let title = &case["name"];
        let (mut rt, mut rx) = with_brain(&cases, &case["brain"]);
        let shown = format!("Effort: {}", case["shown"].as_str().expect("a text"));
        assert_eq!(name(&rt, "conv-effort"), shown.as_str(), "{title}");

        let labels = |models: &Value| {
            let catalog = &cases["catalog"][case["brain"]["harness"].as_str().expect("a text")];
            let listed = catalog["models"].as_array().into_iter().flatten();
            let listed: Vec<_> = listed.map(|model| json!([model["label"]])).collect();
            assert_eq!(models.as_array().map(Vec::len), Some(listed.len()));
            [vec![json!([REPORTED.1])], listed].concat()
        };
        click(&mut rt, "conv-model");
        assert_eq!(
            offered(&rt, "conv-model"),
            labels(&case["models"]),
            "{title}"
        );
        rt.key(KeyEvent::from(Key::Escape));
        frame(&mut rt);

        let choices = case["choices"].as_array().expect("choices");
        let expected = choices.iter().map(|choice| {
            let texts = [&choice["label"], &choice["description"]].into_iter();
            let texts = texts.filter(|text| !text.is_null()).cloned();
            Value::Array(texts.collect())
        });
        click(&mut rt, "conv-effort");
        let expected = std::iter::once(json!([case["default"]])).chain(expected);
        let expected: Vec<_> = expected.collect();
        assert_eq!(offered(&rt, "conv-effort"), expected, "{title}");
        let [harness, model] = ["harness", "model"].map(|field| text(&case["brain"][field]));
        let mut sends = |rt: &mut Runtime<AppState>, effort: &str| {
            send(rt, "What needs me?");
            let place = created(&mut rx).flatten().expect("a place");
            assert_eq!(
                place.brain(),
                Some(&brain(harness, model, effort)),
                "{title}"
            );
            rt.state.conversation_ui.creating_pending = None;
            frame(rt);
            click(rt, "conv-effort");
        };
        if let Some(last) = choices.last() {
            click(&mut rt, &format!("conv-effort-option-{}", choices.len()));
            sends(&mut rt, text(&last["id"]));
        }
        click(&mut rt, "conv-effort-option-0");
        sends(&mut rt, "");
    }
}

/// Catches a composer that changes the effort at another time than the web app does.
#[test]
fn a_change_in_the_composer_leaves_the_effort_that_the_web_app_leaves() {
    let cases: Value = serde_json::from_str(CASES).expect("the shared cases");
    let changes = cases["changes"].as_array().expect("changes");
    assert!(!changes.is_empty());
    for case in changes {
        let title = &case["name"];
        let (mut rt, mut rx) = with_brain(&cases, &case["brain"]);
        let [mut harness, mut model] =
            ["harness", "model"].map(|field| text(&case["brain"][field]));
        for (field, value) in case["change"].as_object().expect("a change") {
            if value.is_null() {
                click(&mut rt, "conv-effort");
                click(&mut rt, "conv-effort-option-0");
                continue;
            }
            let value = text(value);
            if field == "harness" {
                click(&mut rt, "conv-agent");
                click(&mut rt, value);
                // Another agent starts with a model that it reports.
                (harness, model) = (value, REPORTED.0);
            } else {
                enter(&mut rt, &format!("conv-{field}"), value);
                if field == "model" {
                    model = value;
                }
            }
        }
        send(&mut rt, "What needs me?");
        let place = created(&mut rx).flatten().expect("a place");
        let expected = brain(harness, model, case["effort"].as_str().unwrap_or_default());
        assert_eq!(place.brain(), Some(&expected), "{title}");
    }
}

/// Catches a catalog that arrives after the member chose the model and that sets an effort, or that
/// replaces the one that they set.
#[test]
fn a_late_catalog_changes_no_effort() {
    let cases: Value = serde_json::from_str(CASES).expect("the shared cases");
    let brain_json = json!({ "harness": "codex", "model": "gpt-quick" });
    for typed in ["", "off"] {
        let (mut rt, mut rx) = with_brain(&cases, &brain_json);
        rt.state.model_catalog = ModelCatalog::default();
        enter(&mut rt, "conv-model", "gpt-deep");
        assert_eq!(name(&rt, "conv-effort"), "Effort: Default");
        if !typed.is_empty() {
            enter(&mut rt, "conv-effort", typed);
        }
        load_catalog(&mut rt, &cases["catalog"]);
        send(&mut rt, "What needs me?");
        let place = created(&mut rx).flatten().expect("a place");
        assert_eq!(place.brain(), Some(&brain("codex", "gpt-deep", typed)));
    }
}

/// Catches a command of the palette that can't go back to the default effort.
#[test]
fn a_command_removes_a_set_effort() {
    let (mut rt, mut rx) = mounted("conversations-usage-limit");
    assert_eq!(name(&rt, "conv-effort"), "Effort: High");
    rt.key(shortcut('k'));
    frame(&mut rt);
    rt.paste("Effort: Default");
    frame(&mut rt);
    click(&mut rt, "palette-item-page-conversation.set-effort:default");
    rt.state.composer_input.text = "Go on".to_owned();
    frame(&mut rt);
    click(&mut rt, "conv-send-btn");
    let place = sent(&mut rx).into_iter().find_map(|command| match command {
        AppCommand::SendConversationMessage { place, .. } => place,
        _ => None,
    });
    let expected = brain("claude", "claude-opus-5-6", "");
    assert_eq!(place.as_ref().and_then(PlaceChoice::brain), Some(&expected));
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
            settings.effort = Effort::new("low");
            if !enabled {
                // The instance still lists the computer of a switch that is off now.
                let laptop = computer("laptop", "MacBook Pro", false, vec![claude()]);
                state.computers.listed.push(laptop);
            }
        });
        // The computer reconnects after the app starts, and its conversations wait for it.
        rt.state.computers.this.link = LinkState::Starting;
        rt.state.place_for(&Composer::New).expect("a place")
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
    assert_eq!(name(&rt, "conv-runs-on"), "Runs on: Instance");
    reply(&mut rt, "Go on there");
    assert_eq!(place(&mut rx), Some(PlaceChoice::Instance));

    let mut moved = rt.state.active_conversation.clone().expect("conversation");
    moved.conversation.place = Default::default();
    rt.update(|state, tx| {
        state.apply_backend_event(BackendEvent::ConversationLoaded(moved), tx);
    });
    assert_eq!(rt.state.place_to_reply(&id), None);
}

/// Catches an app that asks again after an answer, that asks a member whose agents are signed out,
/// or that takes the member away from the message that they write.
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
    assert_eq!(rt.state.route, Route::Conversations);

    // The command shows its effect, also while the offer is there.
    rt.key(shortcut('k'));
    frame(&mut rt);
    rt.paste("Run my conversations on this computer");
    frame(&mut rt);
    click(&mut rt, "palette-item-computer.toggle");
    assert!(sent(&mut rx).iter().any(used));
    assert_eq!(rt.state.route, Route::AppSettings);
    rt.state
        .open_destination(Route::Conversations.into(), OpenIn::Temporary);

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
    // A shortcut asks without the disabled buttons.
    rt.update(|state, tx| {
        state.run_command(ids::TURN_TRY_AGAIN, tx);
        state.run_command(ids::TURN_TRY_AGAIN.on("turn-2"), tx);
    });
    assert!(!rt.state.act_on_turn("turn-2", TurnAction::TryAgain));
    let sent = again(&mut rx);
    let [(turn, body, PlaceChoice::Computer { computer, brain })] = sent.as_slice() else {
        panic!("one message on the computer: {sent:?}");
    };
    assert_eq!((turn.as_str(), computer.as_str()), ("turn-2", "laptop"));
    assert_eq!(body, &json!("Which worker runs #142 now?"));
    assert_eq!(brain.effort, Effort::new("high"));

    let failed = BackendEvent::TurnActionFinished {
        conversation_id: rt.state.conversations[0].conversation.id.clone(),
        turn_id: "turn-2".to_owned(),
        error: Some("The supervisor isn't ready.".to_owned()),
    };
    rt.update(|state, tx| state.apply_backend_event(failed, tx));
    frame(&mut rt);
    assert_eq!(
        name(&rt, "turn-action-error-turn-2"),
        "The supervisor isn't ready."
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
        keymap: json!({ "f9": "conversation.run-on:computer:studio" }),
        ..OperatorConfig::default()
    };
    let loaded = BackendEvent::OperatorConfigLoaded(Ok(config));
    rt.update(|state, tx| state.apply_backend_event(loaded, tx));
    frame(&mut rt);
    let studio = accessibility_node(&rt, "computer_studio").to_string();
    assert!(studio.contains("F9"), "{studio}");
    let laptop = accessibility_node(&rt, "computer_laptop").to_string();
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
        state.toggle_conversation_panel();
        state.start_new_conversation_view(true);
    });
    click(&mut rt, "panel-conv-runs-on");
    assert!(rt.find("computer_studio").is_some());
    rt.key(KeyEvent::from(Key::Escape));
    frame(&mut rt);
    assert!(rt.find("computer_studio").is_none());
    assert_eq!(rt.state.conversation_panel.view, ConversationPanelView::New);
}

/// Catches a menu that is open again when the member returns to the tab of the conversation.
#[test]
fn selecting_another_tab_closes_the_menu() {
    let (mut rt, _rx) = mounted("conversations-runs-on");
    rt.state.show_tabs();
    rt.state.open_behind(Destination::Route(Route::Overview));
    frame(&mut rt);
    assert!(rt.find("computer_studio").is_some());

    rt.key(shortcut('2'));
    frame(&mut rt);
    assert_eq!(rt.state.route, Route::Overview);
    rt.key(shortcut('1'));
    frame(&mut rt);
    assert_eq!(rt.state.route, Route::Conversations);
    assert!(rt.find("computer_studio").is_none());
}

fn created(rx: &mut Sent) -> Option<Option<PlaceChoice>> {
    sent(rx).into_iter().find_map(|command| match command {
        AppCommand::CreateConversation { place, .. } => Some(place),
        _ => None,
    })
}

/// Catches a conversation that starts on the instance, or that the instance refuses, although the
/// member turned this computer on: while its agents are checked, whatever the instance has from an
/// earlier connection, and before the computer connects for the first time. Also catches a composer
/// that doesn't say why it waits, and one that waits for a check that failed, or for this computer
/// while it can't take the conversation.
#[test]
fn a_new_conversation_waits_for_this_computer_to_be_known() {
    let (mut rt, mut rx) = mount_scene("conversations-new", SIZE, |state| {
        on_remote(state, true, vec![claude()]);
        let before = computer("laptop", "MacBook Pro", false, vec![signed_out(claude())]);
        state.on_computers_loaded(Ok(vec![before]));
        state.computers.this.link = LinkState::Starting;
        state.computers.this.check.running = true;
        state.computers.this.check.reports = None;
    });
    sent(&mut rx);
    assert_eq!(name(&rt, "conv-runs-on"), "Runs on: This computer");
    send(&mut rt, "Too early");
    assert_eq!(created(&mut rx), None, "its agents are checked");
    assert_eq!(notice(&rt), "Checking this computer's agents…");

    // The instance knows another computer of the member, and not this one.
    let studio = || computer("studio", "Studio", true, vec![codex()]);
    rt.state.computers.listed = vec![studio()];
    let mut this = rt.state.computers.this.clone();
    this.check.running = false;
    this.check.reports = Some(vec![claude()]);
    let mut change = |rt: &mut Runtime<AppState>, link: LinkState| {
        this.link = link;
        let this = this.clone();
        rt.update(|state, tx| {
            state.apply_backend_event(BackendEvent::ThisComputerChanged(this), tx);
        });
        frame(rt);
    };
    for link in [LinkState::Starting, LinkState::Disconnected] {
        change(&mut rt, link);
        assert_eq!(name(&rt, "conv-runs-on"), "Runs on: This computer");
        let words = "You can send once this computer connects to the instance.";
        assert_eq!(notice(&rt), words);
        send(&mut rt, "Still too early");
        assert_eq!(created(&mut rx), None, "the instance doesn't know it");
        assert_eq!(rt.state.default_place_to_start(), None);
    }

    change(&mut rt, LinkState::Connected);
    assert!(rt.find("conv-place-notice").is_none());
    send(&mut rt, "Now");
    let place = created(&mut rx).expect("a message").expect("a place");
    assert_eq!(place.computer(), Some("laptop"));
    assert_eq!(
        rt.state.default_place_to_start().as_ref(),
        Some(&place),
        "a conversation beside a run"
    );

    // The instance knows this computer now, so a message waits for it there.
    let laptop = computer("laptop", "MacBook Pro", false, vec![claude()]);
    rt.state.computers.listed = vec![laptop, studio()];
    rt.state.conversation_ui.creating_pending = None;
    change(&mut rt, LinkState::Disconnected);
    assert!(rt.find("conv-place-notice").is_none());
    send(&mut rt, "Later");
    assert_eq!(created(&mut rx), Some(Some(place)));

    // Without an ID it's no place, and the instance's entry of it can't run a message either.
    let file = "/data/computer-id".into();
    change(&mut rt, LinkState::NoId { file });
    let places = rt.state.places(&Composer::New);
    let ids: Vec<_> = places.iter().map(|place| place.id.to_string()).collect();
    assert_eq!(ids, ["instance", "computer:laptop", "computer:studio"]);
    assert!(!places[1].detail.available);
    assert_eq!(rt.state.default_place(), Some(PlaceChoice::Instance));

    // Its link can't come back by itself.
    rt.state.computers.this.link = LinkState::Ended {
        reason: LinkEndReason::UpdateInstance,
        message: String::new(),
    };
    assert_eq!(rt.state.default_place(), Some(PlaceChoice::Instance));

    // While the first check runs, only a conversation that starts here waits. Once it failed, nothing
    // is left to wait for, and the instance knows the agents.
    let mut this = rt.state.computers.this.clone();
    this.check.reports = None;
    rt.state.computers.listed = vec![computer("laptop", "MacBook Pro", true, vec![claude()])];
    let ended = LinkState::Ended {
        reason: LinkEndReason::UpdateInstance,
        message: String::new(),
    };
    let (waits, instance, here) = (None, Some(None), Some(Some("laptop")));
    let failed = Some(CommandFailure::Ended);
    for (enabled, link, error, runs_on) in [
        (true, LinkState::Connected, None, waits),
        // The app starts no conversation here in these two cases, whatever the check finds.
        (false, LinkState::Off, None, instance),
        (true, ended, None, instance),
        (true, LinkState::Connected, failed, here),
    ] {
        let case = format!("enabled: {enabled}, {link:?}, {error:?}");
        this.settings.enabled = enabled;
        this.link = link;
        this.check.running = error.is_none();
        this.check.error = error;
        let this = this.clone();
        rt.update(|state, tx| {
            state.conversation_ui.creating_pending = None;
            state.apply_backend_event(BackendEvent::ThisComputerChanged(this), tx);
        });
        frame(&mut rt);
        let notice = rt.find("conv-place-notice").is_some();
        assert_eq!(notice, runs_on == waits, "{case}");
        send(&mut rt, "During or after the check");
        let sent = created(&mut rx);
        let place = sent
            .as_ref()
            .map(|place| place.as_ref().and_then(PlaceChoice::computer));
        assert_eq!(place, runs_on, "{case}");
    }
}

/// Catches a computer with the ID `instance` whose choice sends the message to the instance.
#[test]
fn a_computer_named_like_the_instance_is_its_own_place() {
    let (mut rt, _rx) = mount_scene("conversations-computer-offer", SIZE, |state| {
        let listed = computer("instance", "Homelab", true, vec![codex()]);
        state.on_computers_loaded(Ok(vec![listed]));
    });
    click(&mut rt, "conv-runs-on");
    click(&mut rt, "computer_instance");
    let place = rt.state.place_for(&Composer::New).expect("a place");
    assert_eq!(place.computer(), Some("instance"));
    assert_eq!(name(&rt, "conv-runs-on"), "Runs on: Homelab");
    assert!(rt.state.run_on(&PlaceId::Instance));
    let place = rt.state.place_for(&Composer::New);
    assert_eq!(place, Some(PlaceChoice::Instance));
}

/// Catches a conversation on the instance that moves to a computer by itself while the instance
/// can't run it, and a message that goes there anyway.
#[test]
fn a_conversation_on_an_instance_that_stopped_moves_only_when_asked() {
    let (mut rt, mut rx) = mount_scene("conversations-usage-limit", SIZE, |state| {
        let view = state.active_conversation.as_mut().expect("conversation");
        view.conversation.place = Place::default();
        without_supervisor(state);
    });
    sent(&mut rx);
    let id = rt.state.conversations[0].conversation.id.clone();
    let reply = Composer::Reply(id);
    assert_eq!(rt.state.place_for(&reply), Some(PlaceChoice::Instance));
    let status = rt.state.conversation_status.take();
    rt.state.computers.this.settings.enabled = false;
    // The app read no status yet, so the instance decides.
    assert!(rt.state.can_send_from(&reply));
    assert_eq!(rt.state.default_place(), Some(PlaceChoice::Instance));
    rt.state.conversation_status = status;
    let notice = "Choose another place for it under Runs on.";
    let shown = |rt: &Runtime<AppState>| rt.accessibility_json().to_string().contains(notice);
    assert!(rt.find("conv-place-notice").is_some());
    assert!(shown(&rt));
    let send = |rt: &mut Runtime<AppState>, rx: &mut Sent| {
        rt.state.composer_input.text = "Go on".to_owned();
        frame(rt);
        click(rt, "conv-send-btn");
        sent(rx).into_iter().find_map(|command| match command {
            AppCommand::SendConversationMessage { place, .. } => Some(place),
            _ => None,
        })
    };
    assert_eq!(send(&mut rt, &mut rx), None);

    click(&mut rt, "conv-runs-on");
    click(&mut rt, "computer_laptop");
    assert!(!shown(&rt));
    let place = send(&mut rt, &mut rx).expect("a message");
    assert_eq!(
        place.as_ref().and_then(PlaceChoice::computer),
        Some("laptop")
    );
}

/// Catches a conversation that can't leave a removed computer, also when it was the last one, and
/// one that hides its composer while the instance has no supervisor.
#[test]
fn a_conversation_on_a_removed_computer_can_move_to_the_instance() {
    let (mut rt, mut rx) = mount_scene("conversations-usage-limit", SIZE, |state| {
        state.computers.this.connection_id = None;
        state.on_computers_loaded(Ok(Vec::new()));
    });
    sent(&mut rx);
    assert_eq!(name(&rt, "conv-runs-on"), "Runs on: MacBook Pro");
    click(&mut rt, "conv-runs-on");
    let removed = accessibility_node(&rt, "computer_laptop");
    assert_eq!(removed["description"], "Not connected");
    assert_eq!(removed["states"], rune_json::json!(["disabled", "checked"]));
    click(&mut rt, "instance");
    let id = rt.state.conversations[0].conversation.id.clone();
    let place = rt.state.place_to_reply(&id);
    assert_eq!(place, Some(PlaceChoice::Instance));

    let (rt, _rx) = mount_scene("conversations-turn-waiting", SIZE, without_supervisor);
    assert!(rt.find("conv-send-btn").is_some());
}

/// Catches **Try again** on a turn that has an answer after it, and **Run on the instance** while
/// the instance takes no message.
#[test]
fn a_turn_runs_again_only_as_the_last_and_where_it_can() {
    let actions = |prepare: fn(&mut AppState)| {
        let (rt, _rx) = mount_scene("conversations-usage-limit", SIZE, prepare);
        ["turn-try-again-turn-2", "turn-run-on-instance-turn-2"].map(|key| rt.find(key).is_some())
    };
    assert_eq!(actions(|_| {}), [true, true]);
    assert_eq!(actions(without_supervisor), [true, false]);
    let answered = |state: &mut AppState| {
        let view = state.active_conversation.as_mut().expect("conversation");
        let mut last = view.turns[1].clone();
        last.id = "turn-3".to_owned();
        view.turns.push(last);
    };
    assert_eq!(actions(answered), [false, false]);
}

/// Catches a running answer that the window doesn't show, and a waiting one that it shows as
/// running.
#[test]
fn a_running_conversation_counts_once_and_shows_in_the_sidebar_and_the_inbox() {
    let running = |turn: Value, earlier: bool| {
        let (rt, _rx) = mount_scene("conversations-usage-limit", SIZE, |state| {
            state.conversations.truncate(1);
            let last = state.conversations[0].last_turn.as_mut().expect("turn");
            last.state = turn;
            state.conversations[0].running = earlier;
            // The link of this computer has the same turn open.
            state.computers.this.open_turns = 1;
            state.route = Route::Overview;
            state.toggle_conversation_panel();
        });
        let id = &rt.state.conversations[0].conversation.id;
        let row = accessibility_node(&rt, &format!("nav-conversation-{id}"));
        let marked = row["description"]
            .as_str()
            .is_some_and(|words| words.contains("Running"));
        let elements = rt.elements();
        let row = keyed(&elements, &inbox_row_key(id));
        let badge = elements.iter().any(|element| {
            element.path.starts_with(&row.path) && element.text.as_deref() == Some("Running")
        });
        assert_eq!(badge, marked, "the inbox and the sidebar agree");
        (
            rt.state.running_total() - rt.state.desk.running.len(),
            marked,
        )
    };
    let started = "2026-12-08T21:44:02Z";
    assert_eq!(
        running(json!({ "_tag": "Running", "startedAt": started }), true),
        (1, true)
    );
    // The instance leaves the field out when it is from before it.
    assert_eq!(
        running(json!({ "_tag": "Running", "startedAt": started }), false),
        (1, true)
    );
    assert_eq!(running(json!({ "_tag": "Queued" }), true), (1, true));
    let waiting = json!({
        "_tag": "Waiting", "computer": "laptop", "name": "MacBook Pro", "since": started,
    });
    assert_eq!(running(waiting, false), (0, false));
    assert_eq!(running(json!({ "_tag": "Queued" }), false), (0, false));
}

/// Catches an app that offers this computer to a member whose agents are signed out, or who has
/// nothing to answer, and a key or a script that accepts an offer that isn't there.
#[test]
fn only_an_offer_that_shows_can_be_accepted() {
    type Change = fn(&mut AppState);
    let cases: [(&str, bool, Change); 5] = [
        ("an offer", true, |state| {
            on_remote(state, false, vec![claude()]);
        }),
        ("no agent signed in", false, |state| {
            on_remote(state, false, vec![signed_out(claude())]);
        }),
        ("answered", false, |state| {
            on_remote(state, false, vec![claude()]);
            state.computers.this.settings.answered = true;
        }),
        ("an old instance", false, |state| {
            on_remote(state, false, vec![claude()]);
            state.computers.unsupported = true;
        }),
        ("on already", false, |state| {
            on_remote(state, true, vec![claude()]);
        }),
    ];
    for (case, offers, change) in cases {
        let (mut rt, mut rx) = mount_scene("conversations-new", SIZE, change);
        assert_eq!(rt.find("computer-offer").is_some(), offers, "{case}");
        sent(&mut rx);
        rt.update(|state, tx| {
            state.run_command("computer.accept", tx);
        });
        let accepted = sent(&mut rx).into_iter().filter(|command| {
            matches!(
                command,
                AppCommand::Computer(ComputerCommand::SetEnabled(true))
            )
        });
        assert_eq!(accepted.count(), usize::from(offers), "{case}");
    }
}
