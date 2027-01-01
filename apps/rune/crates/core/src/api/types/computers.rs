//! The member's computers, and where a supervisor turn runs.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use super::{AgentBrain, EFFORT_OPTION};

/// A model that a computer's agent offers.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct OfferedModel {
    pub id: String,
    pub label: String,
}

/// An agent of a computer (`@usine/api/computer/agents::AgentView`): what passive checks found, and
/// what the instance makes of it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessReport {
    pub harness: String,
    /// Whether the agent's binary runs.
    pub found: bool,
    pub version: Option<String>,
    pub minimum_version: String,
    pub meets_minimum: bool,
    pub signed_in: bool,
    /// The kind of account, such as `Claude Max`. It never names the account.
    pub sign_in: Option<String>,
    /// What the member does so that usine can use the agent, when signing in isn't enough.
    pub problem: Option<String>,
    #[serde(default)]
    pub models: Vec<OfferedModel>,
    /// Whether the agent can run a turn.
    pub available: bool,
    /// The agent and its sign-in, such as `Claude Code · Claude Max`, or why it can't run a turn.
    pub line: String,
    /// The program that a turn runs. Only the check of this computer has it.
    #[serde(default)]
    pub path: Option<String>,
}

/// One of the member's computers on the instance (`@usine/api/computer::ComputerView`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerView {
    pub id: String,
    pub name: String,
    pub connected: bool,
    pub last_seen: String,
    /// Whether an agent there can run a turn now.
    pub available: bool,
    /// The first agent that can run a turn, or why none can.
    pub line: String,
    #[serde(default)]
    pub harnesses: Vec<HarnessReport>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct ComputersView {
    pub computers: Vec<ComputerView>,
}

#[derive(Clone, Debug, Serialize)]
pub struct RenameComputerRequest {
    pub name: String,
}

/// The most characters of an effort (`@usine/core/agent/brain::Effort`).
const MAX_EFFORT: usize = 64;

/// How long an agent thinks, in the words of its harness, which gets this text as written.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Effort(String);

impl Effort {
    /// Returns `text` as the instance accepts it, or `None` when it's blank or too long.
    pub fn new(text: &str) -> Option<Self> {
        let text = text.trim();
        (1..=MAX_EFFORT)
            .contains(&text.chars().count())
            .then(|| Self(text.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// The agent, model, and effort that a member chose for a computer
/// (`@usine/core/agent/brain::BrainRecord`). Without an effort, the agent uses its own default.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct BrainSpec {
    pub harness: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
}

impl From<&AgentBrain> for BrainSpec {
    fn from(brain: &AgentBrain) -> Self {
        let effort = brain
            .options
            .iter()
            .find(|option| option.id == EFFORT_OPTION);
        Self {
            harness: brain.harness.clone(),
            model: brain.model.clone(),
            effort: effort.and_then(|option| Effort::new(option.value.as_str()?)),
        }
    }
}

/// Where a member asks a conversation's turns to run.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "_tag")]
pub enum PlaceChoice {
    #[default]
    Instance,
    Computer {
        computer: String,
        brain: BrainSpec,
    },
}

impl PlaceChoice {
    /// Returns the ID of the chosen computer, or `None` on the instance.
    pub fn computer(&self) -> Option<&str> {
        match self {
            Self::Instance => None,
            Self::Computer { computer, .. } => Some(computer),
        }
    }

    pub fn brain(&self) -> Option<&BrainSpec> {
        match self {
            Self::Instance => None,
            Self::Computer { brain, .. } => Some(brain),
        }
    }
}

/// Where a conversation's turns run (`@usine/core/computer::Place`). A record from before places,
/// or of a kind that this app doesn't know, counts as the instance.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "_tag")]
pub enum Place {
    #[default]
    Instance,
    Computer {
        computer: String,
        /// The computer's name when the member chose it.
        name: String,
        /// The member whose computer it is. Only their turns run on it.
        member: u64,
        brain: AgentBrain,
    },
}

impl<'de> Deserialize<'de> for Place {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct OnComputer {
            computer: String,
            name: String,
            member: u64,
            brain: AgentBrain,
        }
        let value = Value::deserialize(deserializer)?;
        if value.get("_tag").and_then(Value::as_str) != Some("Computer") {
            return Ok(Self::Instance);
        }
        let place = OnComputer::deserialize(value).map_err(serde::de::Error::custom)?;
        Ok(Self::Computer {
            computer: place.computer,
            name: place.name,
            member: place.member,
            brain: place.brain,
        })
    }
}

impl Place {
    pub fn is_computer(&self) -> bool {
        matches!(self, Self::Computer { .. })
    }

    /// Returns this place as the choice of a message that runs there again.
    pub fn choice(&self) -> PlaceChoice {
        match self {
            Self::Instance => PlaceChoice::Instance,
            Self::Computer {
                computer, brain, ..
            } => PlaceChoice::Computer {
                computer: computer.clone(),
                brain: brain.into(),
            },
        }
    }
}

/// Where a turn ran, and with which kind of account (`@usine/core/computer::RanOn`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RanOn {
    /// The computer's name when the turn started, or `None` on the instance.
    pub computer: Option<String>,
    pub sign_in: Option<String>,
}
