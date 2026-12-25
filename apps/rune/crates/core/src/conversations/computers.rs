//! Where a member's messages can run, and what the app says about a turn on a computer. The web app
//! decides the same in `apps/web/src/lib/conversations/computers.ts`, from the same sentences.

use std::collections::HashMap;
use std::sync::LazyLock;

use chrono::{DateTime, TimeZone};
use serde::Deserialize;

use crate::api::types::{
    BrainSpec, ComputerView, ConversationStatusView, Effort, HarnessReport, Place, PlaceChoice,
    RanOn, TurnFailureView, TurnStateView,
};
use crate::transcript::elapsed_label;

/// A sentence of `packages/api/src/computer/sentences.json`, which both apps show.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Sentence {
    RunsOn,
    Instance,
    ThisComputer,
    Agent,
    Model,
    Effort,
    Ready,
    NotConnected,
    NotInstalled,
    NotSignedIn,
    NoModels,
    UpdateRequired,
    InstanceNotSetUp,
    ChoosePlace,
    RanOnComputer,
    RanOnComputerWith,
    RanOnInstance,
    Waiting,
    WaitingForPlace,
    Disconnected,
    LimitReached,
    TimeOnDay,
    RunOnInstance,
    TryAgain,
    Cancel,
    Computers,
    Connected,
    ConnectedWith,
    LastSeen,
    Remove,
    Rename,
    NoComputers,
    AgentClaude,
    AgentCodex,
}

#[derive(Default, Deserialize)]
struct Sentences(HashMap<Sentence, String>);

static SENTENCES: LazyLock<Sentences> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../../../packages/api/src/computer/sentences.json"
    ))
    .unwrap_or_else(|error| {
        tracing::error!(%error, "The sentences about computers can't be read");
        Sentences::default()
    })
});

impl Sentence {
    pub fn text(self) -> &'static str {
        SENTENCES.0.get(&self).map_or("", String::as_str)
    }

    /// Returns the sentence with each `{name}` of `values` in place.
    pub fn with(self, values: &[(&str, &str)]) -> String {
        let mut text = String::new();
        let mut rest = self.text();
        while let Some((before, after)) = rest.split_once('{') {
            let (name, after) = after.split_once('}').unwrap_or((after, ""));
            let value = values.iter().find(|(key, _)| *key == name);
            text.push_str(before);
            text.push_str(value.map_or("", |(_, value)| value));
            rest = after;
        }
        text + rest
    }
}

/// An effort that a member can choose, with the name that both apps show.
#[derive(Deserialize)]
pub struct EffortChoice {
    pub id: Effort,
    pub label: String,
}

static EFFORTS: LazyLock<Vec<EffortChoice>> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../../../packages/api/src/computer/efforts.json"
    ))
    .unwrap_or_else(|error| {
        tracing::error!(%error, "The names of the efforts can't be read");
        Vec::new()
    })
});

/// Returns the efforts that a member can choose for a turn on a computer.
pub fn effort_choices() -> &'static [EffortChoice] {
    &EFFORTS
}

/// Returns the name of `effort`, or its ID when no member can choose it.
pub fn effort_label(effort: Effort) -> &'static str {
    let mut choices = EFFORTS.iter();
    let choice = choices.find(|choice| choice.id == effort);
    choice.map_or_else(|| effort.id(), |choice| &choice.label)
}

/// Returns the name of an agent that a computer reports.
pub fn agent_label(harness: &str) -> &str {
    match harness {
        "claude" => Sentence::AgentClaude.text(),
        "codex" => Sentence::AgentCodex.text(),
        other => other,
    }
}

pub fn runnable_agents(harnesses: &[HarnessReport]) -> impl Iterator<Item = &HarnessReport> {
    harnesses.iter().filter(|report| report.available)
}

/// What the **Runs on** control says under a place, and whether a member can choose the place.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlaceDetail {
    pub line: String,
    pub available: bool,
}

/// Returns what the member reads about `computer`, whose turns `chosen` runs, if it can. Both the
/// line and whether a turn can run come from the instance.
pub fn computer_detail(computer: &ComputerView, chosen: Option<&str>) -> PlaceDetail {
    let mut agents = runnable_agents(&computer.harnesses);
    let agent = agents.find(|report| Some(report.harness.as_str()) == chosen);
    let line = match agent {
        Some(agent) if computer.available => &agent.line,
        _ => &computer.line,
    };
    PlaceDetail {
        line: line.clone(),
        available: computer.available,
    }
}

/// Returns what the member reads about the instance: nothing while it takes their messages.
pub fn instance_detail(status: Option<&ConversationStatusView>) -> PlaceDetail {
    let Some(status) = status else {
        return PlaceDetail {
            line: String::new(),
            available: false,
        };
    };
    if status.state == "setup-required" {
        return PlaceDetail {
            line: Sentence::InstanceNotSetUp.text().to_owned(),
            available: false,
        };
    }
    PlaceDetail {
        line: status.refusal.clone().unwrap_or_default(),
        available: status.refusal.is_none(),
    }
}

/// The agent, model, and effort that a member asks for. Each part can be open.
#[derive(Clone, Copy, Debug, Default)]
pub struct BrainWish<'a> {
    pub harness: Option<&'a str>,
    pub model: Option<&'a str>,
    pub effort: Option<Effort>,
}

impl<'a> From<&'a BrainSpec> for BrainWish<'a> {
    fn from(brain: &'a BrainSpec) -> Self {
        Self {
            harness: Some(&brain.harness),
            model: Some(&brain.model),
            effort: Some(brain.effort),
        }
    }
}

/// Returns `wish` as far as a computer with `harnesses` can run it: its agent and model when the
/// computer has them, or the first that it has. Returns `None` when no agent there can run.
pub fn brain_on(harnesses: &[HarnessReport], wish: BrainWish<'_>) -> Option<BrainSpec> {
    let find = |harness| runnable_agents(harnesses).find(|report| report.harness == harness);
    let agent = wish
        .harness
        .and_then(find)
        .or_else(|| runnable_agents(harnesses).next())?;
    let model = agent
        .models
        .iter()
        .find(|model| Some(model.id.as_str()) == wish.model)
        .or_else(|| agent.models.first())?;
    Some(BrainSpec {
        harness: agent.harness.clone(),
        model: model.id.clone(),
        effort: wish.effort.unwrap_or_default(),
    })
}

/// Returns where a message of `member` runs in a conversation at `place`, without a choice.
pub fn place_of(place: &Place, member: Option<u64>) -> PlaceChoice {
    match place {
        Place::Computer { member: owner, .. } if member != Some(*owner) => PlaceChoice::Instance,
        place => place.choice(),
    }
}

/// What a member can do about a turn that waits for a computer or failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnAction {
    RunOnInstance,
    Cancel,
    TryAgain,
}

impl TurnAction {
    pub fn label(self) -> &'static str {
        match self {
            Self::RunOnInstance => Sentence::RunOnInstance,
            Self::Cancel => Sentence::Cancel,
            Self::TryAgain => Sentence::TryAgain,
        }
        .text()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TurnNotice {
    pub line: String,
    pub actions: &'static [TurnAction],
}

/// Returns `at` as a local time such as `3:45 PM`, with its day when that isn't the day of `now`.
fn reset_time<Tz: TimeZone>(at: &str, now: &DateTime<Tz>) -> Option<String>
where
    Tz::Offset: std::fmt::Display,
{
    let at = DateTime::parse_from_rfc3339(at)
        .ok()?
        .with_timezone(&now.timezone());
    let time = at.format("%-I:%M %p").to_string();
    if at.date_naive() == now.date_naive() {
        return Some(time);
    }
    let day = at.format("%-d %b").to_string();
    Some(Sentence::TimeOnDay.with(&[("time", &time), ("day", &day)]))
}

/// Returns what a turn says that reached a usage limit.
pub fn limit_line<Tz: TimeZone>(
    message: &str,
    resets_at: Option<&str>,
    now: &DateTime<Tz>,
) -> String
where
    Tz::Offset: std::fmt::Display,
{
    match resets_at.and_then(|at| reset_time(at, now)) {
        Some(time) => Sentence::LimitReached.with(&[("time", &time)]),
        None => message.to_owned(),
    }
}

/// Returns what a turn waits for: its computer `name`, or a place on it when it is `full`.
pub fn waiting_line(name: &str, full: bool) -> String {
    let sentence = if full {
        Sentence::WaitingForPlace
    } else {
        Sentence::Waiting
    };
    sentence.with(&[("computer", name)])
}

/// Returns what a waiting turn, a turn that failed on a computer, or one that reached a usage limit
/// says, and what its member can do. Returns `None` for any other turn.
pub fn turn_notice<Tz: TimeZone>(
    place: &Place,
    state: &TurnStateView,
    now: &DateTime<Tz>,
) -> Option<TurnNotice>
where
    Tz::Offset: std::fmt::Display,
{
    let failure = match state {
        TurnStateView::Waiting { name, full, .. } => {
            return Some(TurnNotice {
                line: waiting_line(name, *full),
                actions: &[TurnAction::RunOnInstance, TurnAction::Cancel],
            });
        }
        TurnStateView::Failed { failure, .. } => failure,
        _ => return None,
    };
    match failure {
        TurnFailureView::LimitReached { message, resets_at } => Some(TurnNotice {
            line: limit_line(message, resets_at.as_deref(), now),
            actions: if place.is_computer() {
                &[TurnAction::TryAgain, TurnAction::RunOnInstance]
            } else {
                &[TurnAction::TryAgain]
            },
        }),
        TurnFailureView::TurnError { message } if place.is_computer() => Some(TurnNotice {
            line: message.clone(),
            actions: &[TurnAction::TryAgain],
        }),
        _ => None,
    }
}

/// Returns where a turn ran and with which kind of account.
pub fn ran_on_label(ran_on: &RanOn) -> String {
    match (&ran_on.computer, &ran_on.sign_in) {
        (None, _) => Sentence::RanOnInstance.text().to_owned(),
        (Some(computer), None) => Sentence::RanOnComputer.with(&[("computer", computer)]),
        (Some(computer), Some(sign_in)) => {
            Sentence::RanOnComputerWith.with(&[("computer", computer), ("signIn", sign_in)])
        }
    }
}

/// Returns what the list of computers says about `computer`: what it runs turns with, or how long
/// ago the instance last saw it.
pub fn connection_line<Tz: TimeZone>(computer: &ComputerView, now: &DateTime<Tz>) -> String {
    if computer.connected {
        return Sentence::ConnectedWith.with(&[("line", &computer.line)]);
    }
    let time = match elapsed_label(&computer.last_seen, now).as_str() {
        "now" => "just now".to_owned(),
        elapsed => format!("{elapsed} ago"),
    };
    Sentence::LastSeen.with(&[("time", &time)])
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use serde_json::Value;

    use super::*;

    /// The cases that `apps/web/src/lib/conversations/computers.test.ts` reads too.
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Cases {
        now: String,
        turns: Vec<TurnCase>,
        ran_on: Vec<RanOnCase>,
        instance: Vec<InstanceCase>,
        listed: Vec<ListedCase>,
    }

    #[derive(Deserialize)]
    struct TurnCase {
        name: String,
        place: String,
        state: Value,
        line: String,
        actions: Vec<TurnAction>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RanOnCase {
        ran_on: RanOn,
        line: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ListedCase {
        connected: bool,
        available: bool,
        line: String,
        last_seen: String,
        shows: String,
    }

    #[derive(Deserialize)]
    struct InstanceCase {
        state: String,
        refusal: Option<String>,
        line: String,
        available: bool,
    }

    fn brain() -> BrainSpec {
        BrainSpec {
            harness: "claude".to_owned(),
            model: "claude-opus-5-6".to_owned(),
            effort: Effort::High,
        }
    }

    fn laptop() -> Place {
        Place::Computer {
            computer: "laptop".to_owned(),
            name: "MacBook Pro".to_owned(),
            member: 7,
            brain: brain(),
        }
    }

    /// Catches a sentence that differs from the web app's for the same state.
    #[test]
    fn says_what_the_web_app_says() {
        let cases: Cases = serde_json::from_str(include_str!(
            "../../../../../../packages/api/test/fixtures/computer-sentences.json"
        ))
        .expect("shared cases");
        let now = DateTime::parse_from_rfc3339(&cases.now).expect("a time");
        let now = now.with_timezone(&Utc);
        for case in cases.turns {
            let place = if case.place == "computer" {
                laptop()
            } else {
                Place::Instance
            };
            let state = TurnStateView::from_value(&case.state);
            let notice = turn_notice(&place, &state, &now).expect("a notice");
            assert_eq!(notice.line, case.line, "{}", case.name);
            assert_eq!(notice.actions, case.actions, "{}", case.name);
        }
        for case in cases.ran_on {
            assert_eq!(ran_on_label(&case.ran_on), case.line);
        }
        for case in cases.listed {
            let computer = ComputerView {
                id: "laptop".to_owned(),
                name: "MacBook Pro".to_owned(),
                connected: case.connected,
                last_seen: case.last_seen,
                available: case.available,
                line: case.line,
                harnesses: Vec::new(),
            };
            assert_eq!(connection_line(&computer, &now), case.shows);
        }
        for case in cases.instance {
            let status = ConversationStatusView {
                state: case.state,
                reason: None,
                placement: None,
                tools: None,
                refusal: case.refusal,
            };
            let expected = PlaceDetail {
                line: case.line,
                available: case.available,
            };
            assert_eq!(instance_detail(Some(&status)), expected);
        }
    }

    /// Catches a sentence that the catalog lost or renamed: the app would show an empty label.
    #[test]
    fn reads_the_whole_catalog() {
        let raw: HashMap<String, String> = serde_json::from_str(include_str!(
            "../../../../../../packages/api/src/computer/sentences.json"
        ))
        .expect("catalog");
        assert_eq!(SENTENCES.0.len(), raw.len());
        assert_eq!(Sentence::AgentCodex as usize + 1, raw.len());
    }

    /// Catches an effort without a name, and a value that no agent has: a message with it is refused.
    #[test]
    fn names_the_efforts_and_reads_an_unknown_one_as_the_default() {
        let labels: Vec<&str> = effort_choices().iter().map(|c| c.label.as_str()).collect();
        assert_eq!(labels, ["Low", "Medium", "High", "Extra high", "Max"]);
        assert_eq!(effort_label(Effort::XHigh), "Extra high");
        assert_eq!(effort_label(Effort::Off), "off");
        let read = |json: &str| serde_json::from_str::<Effort>(json).expect("an effort");
        assert_eq!(read(r#""xhigh""#), Effort::XHigh);
        assert_eq!(read(r#""turbo""#), Effort::Medium);
        assert_eq!(read("3"), Effort::Medium);
        let json = serde_json::to_string(&Effort::XHigh).expect("json");
        assert_eq!(json, r#""xhigh""#);
    }

    /// Catches a choice of an agent that can't run, and a line that isn't the chosen agent's.
    #[test]
    fn shows_the_chosen_agent_while_the_computer_can_run_a_turn() {
        let signed_out = HarnessReport {
            available: false,
            line: "Not signed in".to_owned(),
            ..report("codex", &["gpt"])
        };
        let mut computer = ComputerView {
            id: "laptop".to_owned(),
            name: "MacBook Pro".to_owned(),
            connected: true,
            last_seen: String::new(),
            available: true,
            line: "claude line".to_owned(),
            harnesses: vec![
                report("claude", &["opus"]),
                report("gemini", &["pro"]),
                signed_out,
            ],
        };
        let line = |computer: &ComputerView, chosen| computer_detail(computer, chosen).line;
        assert_eq!(line(&computer, Some("gemini")), "gemini line");
        assert_eq!(line(&computer, Some("codex")), "claude line");
        assert_eq!(line(&computer, None), "claude line");
        computer.available = false;
        computer.line = "Not connected".to_owned();
        let offline = computer_detail(&computer, Some("gemini"));
        assert_eq!(offline.line, "Not connected");
        assert!(!offline.available);
    }

    fn report(harness: &str, models: &[&str]) -> HarnessReport {
        HarnessReport {
            harness: harness.to_owned(),
            found: true,
            version: Some("1.0.0".to_owned()),
            minimum_version: "1.0.0".to_owned(),
            meets_minimum: true,
            signed_in: true,
            sign_in: Some("Claude Max".to_owned()),
            problem: None,
            available: true,
            line: format!("{harness} line"),
            path: None,
            models: models
                .iter()
                .map(|id| crate::api::types::OfferedModel {
                    id: (*id).to_owned(),
                    label: (*id).to_owned(),
                })
                .collect(),
        }
    }

    /// Catches a turn that asks a computer for an agent or a model that it doesn't have.
    #[test]
    fn keeps_what_the_computer_has_and_replaces_the_rest() {
        let reports = [
            report("claude", &["opus", "sonnet"]),
            report("codex", &["gpt"]),
        ];
        let on = |harness, model, effort| {
            let wish = BrainWish {
                harness: Some(harness),
                model: Some(model),
                effort,
            };
            let brain = brain_on(&reports, wish).expect("a brain");
            [brain.harness, brain.model, brain.effort.id().to_owned()]
        };
        assert_eq!(
            on("claude", "sonnet", Some(Effort::High)),
            ["claude", "sonnet", "high"]
        );
        assert_eq!(on("codex", "sonnet", None), ["codex", "gpt", "medium"]);
        assert_eq!(on("gemini", "sonnet", None), ["claude", "sonnet", "medium"]);
        assert_eq!(brain_on(&[], BrainWish::default()), None);
    }

    /// Catches a message that asks for another member's computer, which the instance refuses.
    #[test]
    fn runs_another_members_message_on_the_instance() {
        let own = place_of(&laptop(), Some(7));
        assert_eq!(own.brain(), Some(&brain()));
        assert_eq!(place_of(&laptop(), Some(8)), PlaceChoice::Instance);
        assert_eq!(place_of(&laptop(), None), PlaceChoice::Instance);
    }

    /// Catches a conversation that doesn't open because its record has no place, or a new kind.
    #[test]
    fn reads_an_unknown_place_as_the_instance() {
        let read = |json: &str| serde_json::from_str::<Place>(json).expect("a place");
        assert_eq!(read(r#"{"_tag":"Cloud","region":"eu"}"#), Place::Instance);
        let text = serde_json::to_string(&laptop()).expect("json");
        assert_eq!(read(&text), laptop());
    }
}
