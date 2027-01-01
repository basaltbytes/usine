//! Scenes of conversations that run on the member's computers.

use rune::TextEdit;
use rune_kit::ComboboxEvent;
use serde_json::json;
use usine_rune_core::api::types::{
    AgentBrain, BrainOptionView, ComputerView, ConversationStatusView, FactoryOverview,
    HarnessReport, OfferedModel, Place, RanOn,
};
use usine_rune_core::commands::{AgentCheck, LinkState, ThisComputer};
use usine_rune_core::config::ComputerSettings;
use usine_rune_core::conversations::computers::{Sentence, agent_label};

use super::desktop::{SCENE_NOW_MS, scene_connections};
use super::detail::scene_conversations;
use super::model_catalog;
use crate::menu_bar::QuitTo;
use crate::state::{AgentHelp, AppState, ControlHost, PlaceControl};

const LAPTOP: &str = "laptop";
const MEMBER: u64 = 7;

pub(crate) fn report(harness: &str, models: &[(&str, &str)]) -> HarnessReport {
    let sign_in = if harness == "claude" {
        "Claude Max"
    } else {
        "ChatGPT Pro"
    };
    HarnessReport {
        available: true,
        line: format!("{} · {sign_in}", agent_label(harness)),
        path: Some(format!("/Users/ada/.local/bin/{harness}")),
        harness: harness.to_owned(),
        found: true,
        version: Some("2.1.354".to_owned()),
        minimum_version: "2.1.311".to_owned(),
        meets_minimum: true,
        signed_in: true,
        sign_in: Some(sign_in.to_owned()),
        problem: None,
        models: models
            .iter()
            .map(|(id, label)| OfferedModel {
                id: (*id).to_owned(),
                label: (*label).to_owned(),
            })
            .collect(),
    }
}

pub(crate) fn claude() -> HarnessReport {
    report(
        "claude",
        &[
            ("claude-opus-5-6", "Opus 5.6"),
            ("claude-sonnet-5-6", "Sonnet 5.6"),
        ],
    )
}

pub(crate) fn codex() -> HarnessReport {
    report("codex", &[("gpt-6-astra", "GPT-6 Astra")])
}

pub(crate) fn signed_out(report: HarnessReport) -> HarnessReport {
    HarnessReport {
        signed_in: false,
        sign_in: None,
        models: Vec::new(),
        available: false,
        line: Sentence::NotSignedIn.text().to_owned(),
        ..report
    }
}

pub(crate) fn not_installed(report: HarnessReport) -> HarnessReport {
    HarnessReport {
        found: false,
        version: None,
        meets_minimum: false,
        line: Sentence::NotInstalled.text().to_owned(),
        path: None,
        ..signed_out(report)
    }
}

pub(crate) fn outdated(report: HarnessReport) -> HarnessReport {
    HarnessReport {
        version: Some("2.0.14".to_owned()),
        meets_minimum: false,
        models: Vec::new(),
        available: false,
        line: Sentence::UpdateRequired.text().to_owned(),
        ..report
    }
}

pub(crate) fn computer(
    id: &str,
    name: &str,
    connected: bool,
    harnesses: Vec<HarnessReport>,
) -> ComputerView {
    let first = harnesses.iter().find(|report| report.available);
    let first = first.or(harnesses.first()).filter(|_| connected);
    ComputerView {
        available: first.is_some_and(|report| report.available),
        line: first
            .map_or(Sentence::NotConnected.text(), |report| &report.line)
            .to_owned(),
        id: id.to_owned(),
        name: name.to_owned(),
        connected,
        last_seen: "2026-12-08T09:12:00Z".to_owned(),
        harnesses,
    }
}

/// Puts the app on a remote connection of a member whose computer is `MacBook Pro`, with the
/// agents that `reports` describes.
pub(crate) fn on_remote(state: &mut AppState, enabled: bool, reports: Vec<HarnessReport>) {
    let ready = ConversationStatusView {
        state: "ready".to_owned(),
        reason: None,
        placement: Some("container".to_owned()),
        tools: Some("read".to_owned()),
        refusal: None,
    };
    state.conversation_status = Some(ready);
    state.model_catalog = model_catalog();
    // A remote instance's runs go on without the app.
    state.server.pid = None;
    state.server.remote_origin = Some("usine.example.com".to_owned());
    state.server.member_login = Some("operator".to_owned());
    state.set_member(Some(MEMBER));
    let mut listed = vec![computer("studio", "Studio", true, vec![codex()])];
    if enabled {
        listed.insert(0, computer(LAPTOP, "MacBook Pro", true, reports.clone()));
    }
    state.on_computers_loaded(Ok(listed));
    let mut settings = ComputerSettings::default();
    settings.enabled = enabled;
    settings.answered = enabled;
    state.on_this_computer_changed(ThisComputer {
        connection_id: Some("conn-remote".to_owned()),
        id: LAPTOP.to_owned(),
        default_name: "MacBook Pro".to_owned(),
        settings,
        check: AgentCheck {
            running: false,
            reports: Some(reports),
            error: None,
        },
        link: if enabled {
            LinkState::Connected
        } else {
            LinkState::Off
        },
        ..ThisComputer::default()
    });
}

fn settings(state: &mut AppState, enabled: bool, reports: Vec<HarnessReport>) {
    scene_connections(state);
    state.connections_modal_open = false;
    on_remote(state, enabled, reports);
    super::app_settings::open(state);
}

pub(super) fn settings_signed_in(state: &mut AppState) {
    settings(state, true, vec![claude(), codex()]);
}

pub(super) fn settings_not_installed(state: &mut AppState) {
    settings(state, false, vec![claude(), not_installed(codex())]);
    state.computers.help = Some(("codex".to_owned(), AgentHelp::Install));
}

pub(super) fn settings_not_signed_in(state: &mut AppState) {
    settings(
        state,
        false,
        vec![signed_out(claude()), signed_out(codex())],
    );
    state.computers.this.signing_in = Some("claude".to_owned());
    state.computers.help = Some(("claude".to_owned(), AgentHelp::Terminal));
}

pub(super) fn settings_update_required(state: &mut AppState) {
    settings(state, false, vec![outdated(claude()), codex()]);
}

pub(crate) fn new_conversation(state: &mut AppState) {
    scene_conversations(state);
    on_remote(state, true, vec![claude(), codex()]);
    state.start_new_conversation_view(false);
}

pub(super) fn composer_open(state: &mut AppState) {
    new_conversation(state);
    let mut listed = state.computers.listed.clone();
    listed.push(computer("desk", "Office desktop", false, vec![claude()]));
    state.on_computers_loaded(Ok(listed));
    without_supervisor(state);
    state.computers.menu = Some((ControlHost::Page, PlaceControl::RunsOn));
}

/// Opens the list of `control`, whose chosen entry is the first one.
fn open_values(state: &mut AppState, control: PlaceControl) {
    let list = state.computers.value_list_mut(ControlHost::Page, control);
    list.step(ComboboxEvent::Toggle { current: Some("0") });
}

/// The models that the computer reports, and then the other ones of the catalog.
pub(super) fn model_open(state: &mut AppState) {
    new_conversation(state);
    on_remote(state, true, vec![codex()]);
    open_values(state, PlaceControl::Model);
}

/// The efforts of a model of the catalog.
pub(super) fn effort_open(state: &mut AppState) {
    new_conversation(state);
    let models = [("gpt-6.3-astra", "GPT-6.3-Astra")];
    on_remote(state, true, vec![report("codex", &models)]);
    open_values(state, PlaceControl::Effort);
}

/// The app started a moment ago, and the member wrote a message meanwhile.
pub(super) fn checking_agents(state: &mut AppState) {
    new_conversation(state);
    let this = &mut state.computers.this;
    this.link = LinkState::Starting;
    this.check = AgentCheck {
        running: true,
        ..AgentCheck::default()
    };
    state.new_conversation_input = TextEdit::new("What needs me?");
}

/// The instance takes no message of the member, who still sees their conversations.
pub(crate) fn without_supervisor(state: &mut AppState) {
    state.conversation_status = Some(ConversationStatusView {
        state: "setup-required".to_owned(),
        reason: Some("Podman or Docker isn't installed".to_owned()),
        placement: Some("container".to_owned()),
        tools: Some("read".to_owned()),
        refusal: None,
    });
    if let Some(FactoryOverview::Ready { web_pages, .. }) = &mut state.overview {
        // With only the essential pages, conversations wait for the instance's supervisor.
        *web_pages = "all".to_owned();
    }
}

pub(super) fn offer(state: &mut AppState) {
    scene_conversations(state);
    on_remote(state, false, vec![claude(), not_installed(codex())]);
    state.start_new_conversation_view(false);
}

fn on_laptop() -> Place {
    Place::Computer {
        computer: LAPTOP.to_owned(),
        name: "MacBook Pro".to_owned(),
        member: MEMBER,
        brain: AgentBrain {
            harness: "claude".to_owned(),
            model: "claude-opus-5-6".to_owned(),
            options: vec![BrainOptionView::effort("high", "High")],
        },
    }
}

/// The last turn of the conversation waits for the member's computer or failed there.
fn last_turn(state: &mut AppState, turn_state: serde_json::Value) {
    super::detail::scene_conversation_waiting_computer(state);
    on_remote(state, true, vec![claude(), codex()]);
    if let Some(conversation) = state.active_conversation.as_mut() {
        conversation.conversation.place = on_laptop();
        conversation.turns.truncate(2);
        conversation.messages.truncate(3);
        for turn in &mut conversation.turns {
            turn.member.login = "operator".to_owned();
            turn.place = on_laptop();
        }
        conversation.turns[0].ran_on = Some(RanOn {
            computer: Some("MacBook Pro".to_owned()),
            sign_in: Some("Claude Max".to_owned()),
        });
        conversation.turns[1].state = turn_state;
        state.conversations[0].last_turn = Some(conversation.turns[1].clone());
    }
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
}

pub(super) fn waiting(state: &mut AppState) {
    let turn = json!({
        "_tag": "Waiting",
        "computer": LAPTOP,
        "name": "MacBook Pro",
        "since": "2026-12-08T21:44:00Z"
    });
    last_turn(state, turn);
    state.computers.this.link = LinkState::Disconnected;
}

pub(super) fn usage_limit(state: &mut AppState) {
    let turn = json!({
        "_tag": "Failed",
        "startedAt": "2026-12-08T21:44:02Z",
        "endedAt": "2026-12-08T21:44:20Z",
        "failure": {
            "_tag": "LimitReached",
            "message": "You've hit your limit.",
            "resetsAt": "2026-12-10T19:45:00Z"
        }
    });
    last_turn(state, turn);
}

pub(super) fn quit(state: &mut AppState) {
    new_conversation(state);
    state.computers.this.open_turns = 1;
    state.ask_to_quit(QuitTo::End);
}
