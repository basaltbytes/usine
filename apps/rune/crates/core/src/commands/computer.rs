//! What the app knows about this computer, which can run the member's conversations, and what the
//! member asks of it.

use std::path::PathBuf;

use crate::api::types::{Effort, HarnessReport};
use crate::config::{ComputerSettings, Harnesses};
use crate::server::LinkEndReason;

/// Why `usine computer` failed on this computer, as far as the member can act on it. The app's log
/// has what the command wrote.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommandFailure {
    /// The app has no command that it can run.
    NoCommand,
    /// The path that the member gave for an agent has no program.
    BrokenPath {
        harness: String,
        path: PathBuf,
    },
    TimedOut,
    Ended,
}

/// The link of this computer to the instance of the open connection.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum LinkState {
    #[default]
    Off,
    Starting,
    Connected,
    /// The link closed, and opens again by itself.
    Disconnected,
    /// The link ended for good.
    Ended {
        reason: LinkEndReason,
        message: String,
    },
    /// The app can't read or save the file that has the ID of this computer, so it starts no link.
    NoId {
        file: PathBuf,
    },
    /// `usine computer` failed. The app tries again.
    Failed(CommandFailure),
}

/// What the last check of the agents on this computer found.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AgentCheck {
    pub running: bool,
    /// `None` before the first check.
    pub reports: Option<Vec<HarnessReport>>,
    pub error: Option<CommandFailure>,
}

/// Why the last sign-in of an agent failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignInError {
    pub harness: String,
    pub failure: CommandFailure,
}

/// This computer, as the open connection sees it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ThisComputer {
    /// The saved remote connection that the settings are for, or `None` when there is none.
    pub connection_id: Option<String>,
    /// The ID of this computer on the instance of the open connection, empty with
    /// [`LinkState::NoId`].
    pub id: String,
    pub default_name: String,
    pub settings: ComputerSettings,
    pub harnesses: Harnesses,
    pub check: AgentCheck,
    /// Whether the app has the instance of the open connection get its own report of the agents, and
    /// hasn't read it yet. The one that the app shows is older than `check` until then.
    pub reporting: bool,
    /// The agent whose sign-in waits for the member.
    pub signing_in: Option<String>,
    pub sign_in_error: Option<SignInError>,
    pub link: LinkState,
    /// Whether a member removed this computer from the instance, which turned the switch off.
    pub removed: bool,
    /// The turns that are open on this computer, for every connection.
    pub open_turns: u64,
}

impl ThisComputer {
    pub fn name(&self) -> &str {
        self.settings.name.as_deref().unwrap_or(&self.default_name)
    }

    pub fn reports(&self) -> &[HarnessReport] {
        self.check.reports.as_deref().unwrap_or_default()
    }

    /// Returns whether an agent here can run a turn, as the last check found.
    pub fn is_signed_in(&self) -> bool {
        self.reports().iter().any(|report| report.available)
    }
}

/// A change to this computer, which the app makes without the instance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComputerCommand {
    /// Checks the agents. Without `again`, only when no check ran yet.
    Check {
        again: bool,
    },
    /// Turns running the member's conversations on this computer on or off.
    SetEnabled(bool),
    /// Renames this computer. A blank name is the host name.
    SetName(String),
    /// Sets the binary of an agent, or goes back to the one on `PATH`.
    SetPath {
        harness: String,
        path: Option<PathBuf>,
    },
    /// Sets the agent, model, and effort of new conversations. Without an effort, they start with
    /// the default one of the model.
    SetDefaults {
        harness: String,
        model: String,
        effort: Option<Effort>,
    },
    /// Notes that the member answered the offer to use this computer.
    DeclineOffer,
    SignIn {
        harness: String,
    },
    CancelSignIn,
    /// Removes one of the member's computers from the instance.
    Remove {
        id: String,
    },
}
