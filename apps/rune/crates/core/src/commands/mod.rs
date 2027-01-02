//! Typed command & event channel shared between the Rune UI and the Tokio runtime actor.

mod app_command;
mod backend_event;
mod computer;
mod debug;

use std::fmt;
use std::path::PathBuf;

use crate::api::client::ApiError;
use crate::api::types::{
    ConfigurationEntityKey, ConfigurationEntityView, EntityConfigProblem, InstanceTokenView,
    ReloadPreflightCause,
};

use crate::config::InstanceRef;

pub use app_command::{AppCommand, ReviewSend};
pub use computer::{
    AgentCheck, CommandFailure, ComputerCommand, LinkState, SignInError, ThisComputer,
};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum DetailKey {
    Task(TaskKey),
    Run(String),
}
pub use backend_event::{BackendEvent, EventSink, MergeOrigin};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AttentionTarget {
    Run(String),
    /// The answer of a session of this run, which [`InterveneKind::ReturnAnswer`] returns.
    Answer(String),
    Entry(crate::api::types::AttentionRef),
}

/// A missing resource has its own screen. Other failures can be retried.
#[derive(Clone, Debug)]
pub enum ReadError {
    NotFound,
    Failed(String),
}

impl ReadError {
    pub(crate) fn from_status(error: &ApiError, missing: u16) -> Self {
        match error {
            ApiError::Http { status, .. } if *status == missing => Self::NotFound,
            _ => Self::Failed(error.to_string()),
        }
    }

    pub(crate) fn from_api(error: &ApiError, missing_code: &str) -> Self {
        match error {
            ApiError::Http {
                code: Some(code), ..
            } if code == missing_code => Self::NotFound,
            _ => Self::Failed(error.to_string()),
        }
    }
}

/// Alias for [`InstanceTokenView`] used by desktop connection token metadata events.
pub type TokenView = InstanceTokenView;

/// Progress state of an interactive browser PKCE sign-in flow (`#1645`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum BrowserAuthState {
    #[default]
    Idle,
    Starting {
        connection_id: String,
        origin: String,
    },
    Waiting {
        connection_id: String,
        origin: String,
        request_id: String,
        authorize_url: String,
        enrolling_first_member: bool,
        expires_at_ms: i64,
    },
    Exchanging {
        connection_id: String,
        origin: String,
    },
    Failed {
        connection_id: String,
        origin: String,
        message: String,
    },
}

/// What the app can do about an instance that is too old for it, or the upgrade that it asked for.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum InstanceUpgrade {
    /// The app has no sign-in that the instance accepts.
    #[default]
    NoSignIn,
    Available,
    /// Reads what an upgrade does.
    Reading,
    /// Waits for the operator, or for the answer to the request once it is `sent`.
    Confirming {
        version: String,
        /// The server's sentence about the running attempts.
        effect: Option<String>,
        sent: bool,
    },
    Running {
        /// `None` when the instance gives no phase that the app knows.
        phase: Option<UpgradePhase>,
        message: Option<String>,
    },
    NotAdmin,
    NoNewerRelease,
    Failed {
        message: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpgradePhase {
    /// The upgrade starts when the running attempts finish.
    Waiting,
    Installing,
}

/// Progress state of cookie-free local GitHub App manifest creation (`POST /api/setup/manifest`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum SetupManifestState {
    #[default]
    Idle,
    Submitting,
    Waiting {
        start_url: String,
        expires_at_ms: i64,
    },
    Expired {
        message: String,
    },
    Failed {
        message: String,
    },
}

/// Lifecycle of a local server or remote connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ServerPhase {
    Idle,
    Bootstrapping,
    Starting,
    CheckingSavedSignIn,
    /// Connecting again to a remote instance that doesn't answer, as while it restarts.
    Reconnecting,
    Ready,
    Restarting,
    Error,
    Stopping,
}

impl ServerPhase {
    pub fn label(self) -> &'static str {
        match self {
            Self::Idle => "Idle",
            Self::Bootstrapping => "Preparing workspace",
            Self::Starting => "Starting local server",
            Self::CheckingSavedSignIn => "Checking saved sign-in",
            Self::Reconnecting => "Reconnecting",
            Self::Ready => "Running",
            Self::Restarting => "Restarting server",
            Self::Error => "Needs attention",
            Self::Stopping => "Stopping",
        }
    }
}

#[derive(Clone, Debug)]
pub struct ServerSnapshot {
    pub phase: ServerPhase,
    pub instance_dir: PathBuf,
    pub remote_origin: Option<String>,
    pub url: Option<String>,
    pub port: Option<u16>,
    pub version: Option<String>,
    pub pid: Option<u32>,
    pub log_file: Option<PathBuf>,
    pub error: Option<String>,
    pub restart_attempt: u32,
    pub member_login: Option<String>,
}

impl ServerSnapshot {
    /// The instance that it describes, whether or not a saved connection has it.
    pub fn instance(&self) -> Option<InstanceRef> {
        match &self.remote_origin {
            Some(_) => InstanceRef::remote(self.url.as_deref()?),
            None => InstanceRef::local(&self.instance_dir),
        }
    }

    pub fn idle(instance_dir: PathBuf) -> Self {
        Self {
            phase: ServerPhase::Idle,
            instance_dir,
            remote_origin: None,
            url: None,
            port: None,
            version: None,
            pid: None,
            log_file: None,
            error: None,
            restart_attempt: 0,
            member_login: None,
        }
    }
}

/// What came of a message with comments on diff lines.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReviewOutcome {
    Accepted,
    /// The server doesn't have it, for this reason.
    Refused(String),
    /// The server can have it: its answer didn't arrive, for this reason.
    Unconfirmed(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogStream {
    Stdout,
    Stderr,
    System,
}

#[derive(Clone, Debug)]
pub struct LogLine {
    pub stream: LogStream,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct TaskKey {
    pub repository: String,
    pub number: u64,
}

impl TaskKey {
    /// Whether both name the same issue or pull request. The case of the repository doesn't matter.
    pub fn same_as(&self, other: &Self) -> bool {
        self.number == other.number && self.repository.eq_ignore_ascii_case(&other.repository)
    }
}

/// The task validator covers the task view only. Its linked GitHub reads still
/// need their own refresh when the server returns 304.
#[derive(Clone, Debug)]
pub struct TaskValidator {
    pub etag: String,
    pub(crate) links: TaskLinks,
}

impl TaskValidator {
    pub fn new(etag: String, task: &crate::api::types::TaskView) -> Self {
        Self {
            etag,
            links: TaskLinks::from(task),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PullRevision {
    pub state: String,
    pub head: Option<String>,
}

/// The files that the page `task` compares. The answer carries it back to that page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileComparison {
    pub task: TaskKey,
    pub repository: String,
    pub pull_number: u64,
    pub scope: crate::api::types::FileChangesScope,
    pub base: String,
    pub head: String,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct TaskLinks {
    /// The number of the task, which can differ from the number that the page was opened under.
    pub number: Option<u64>,
    pub newest_pr_number: Option<u64>,
    pub open_prs: std::collections::HashMap<u64, PullRevision>,
}

impl From<&crate::api::types::TaskView> for TaskLinks {
    fn from(task: &crate::api::types::TaskView) -> Self {
        let pulls = task.items.iter().filter(|item| item.is_pull_request());
        Self {
            number: Some(task.number),
            newest_pr_number: pulls.clone().map(|item| item.number).max(),
            open_prs: pulls
                .filter(|item| item.is_open())
                .map(|item| {
                    (
                        item.number,
                        PullRevision {
                            state: item.state.clone(),
                            head: item.pull_request.as_ref().map(|pr| pr.head.clone()),
                        },
                    )
                })
                .collect(),
        }
    }
}

/// How an operator answers a supervisor turn's permission request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionAnswer {
    Once,
    Always,
    Deny,
}

/// Backward-compatible alias retained while UI callers migrate to [`PermissionAnswer`].
pub type EssentialPermissionAnswer = PermissionAnswer;

/// Which UI surface initiated [`AppCommand::CreateConversation`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConversationCreateOrigin {
    /// Full-page `Route::Conversations` new-conversation composer.
    Page,
    /// Slide-over `ConversationPanel` new-conversation composer.
    Panel,
    /// Floating `RunDrawer` supervisor steer footer.
    RunDrawer,
    /// A question in the Files tab, identified by its pending send.
    TaskReview(u64),
}

impl PermissionAnswer {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::Once => "once",
            Self::Always => "always",
            Self::Deny => "deny",
        }
    }

    pub fn as_wire(self) -> &'static str {
        self.as_wire_str()
    }
}

/// Active full-mode configuration or administration section tracked for SSE invalidation.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum ConfigSection {
    /// Instance-level configuration pages (agents, repositories, bindings).
    Configuration,
    /// Instance Settings page (`usine.yaml`, providers, upgrades, repositories).
    InstanceSettings,
    /// Workers page (`GET /api/workers` and preflights).
    Workers,
    /// Upgrades page (`GET /api/upgrade`).
    Upgrades,
    /// Members and GitHub identity page (`GET /api/members`, `GET /api/github`).
    Members,
    /// Instance tokens page (`GET /api/tokens`).
    Tokens,
    /// Supervisor standing grants and allowed calls (`GET /api/supervisor/grants`, `/actions`).
    SupervisorPermissions,
    /// Configuration revision history (`GET /api/configuration/revisions`).
    History {
        project: Option<String>,
        kind: Option<String>,
        identifier: Option<String>,
    },
    /// Project-level configuration pages (access, history, settings, new project).
    ProjectConfiguration { project: Option<String> },
    /// Provider connections page outside initial setup.
    Providers,
}

/// Result of probing whether a configuration entity already exists before creating a new one.
#[derive(Clone, Debug, PartialEq)]
pub enum ConfigurationEntityProbe {
    Exists(Box<ConfigurationEntityView>),
    Available {
        head: u64,
        template: Box<crate::api::types::ConfigurationDraftView>,
    },
}

/// The newest changes to an entity, newest first, at the time the editor read the configuration
/// head.
#[derive(Clone, Debug)]
pub struct EntityRevisions {
    pub key: ConfigurationEntityKey,
    pub head: u64,
    pub revisions: Vec<crate::api::types::ConfigurationRevisionSummary>,
}

/// Structured failure returned by configuration entity save, delete, and revision revert writes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConfigurationWriteError {
    StaleRevision {
        expected: u64,
        current: u64,
        message: String,
    },
    ConfigurationInvalid {
        message: String,
        problems: Vec<EntityConfigProblem>,
    },
    RestartRequired {
        message: String,
        blocks: Vec<String>,
        fields: Vec<String>,
    },
    ReloadPreflight {
        message: String,
        agents: Vec<String>,
        workers: Vec<String>,
        cause: ReloadPreflightCause,
    },
    FactoryConfig {
        message: String,
        file: String,
        stage: String,
    },
    ConfigurationRevertBlocked {
        message: String,
        entities: Vec<ConfigurationEntityKey>,
    },
    Other {
        status: Option<u16>,
        code: Option<String>,
        message: String,
    },
}

impl ConfigurationWriteError {
    pub fn from_api_error(err: &ApiError) -> Self {
        match err {
            ApiError::StaleRevision {
                expected,
                current,
                message,
            } => Self::StaleRevision {
                expected: *expected,
                current: *current,
                message: message.clone(),
            },
            ApiError::ConfigurationInvalid { message, problems } => Self::ConfigurationInvalid {
                message: message.clone(),
                problems: problems.clone(),
            },
            ApiError::RestartRequired {
                message,
                blocks,
                fields,
            } => Self::RestartRequired {
                message: message.clone(),
                blocks: blocks.clone(),
                fields: fields.clone(),
            },
            ApiError::ReloadPreflight {
                message,
                agents,
                workers,
                cause,
            } => Self::ReloadPreflight {
                message: message.clone(),
                agents: agents.clone(),
                workers: workers.clone(),
                cause: (**cause).clone(),
            },
            ApiError::FactoryConfig {
                message,
                file,
                stage,
            } => Self::FactoryConfig {
                message: message.clone(),
                file: file.clone(),
                stage: stage.clone(),
            },
            ApiError::ConfigurationRevertBlocked { message, entities } => {
                Self::ConfigurationRevertBlocked {
                    message: message.clone(),
                    entities: entities.clone(),
                }
            }
            ApiError::Http {
                status,
                code,
                message,
            } => Self::Other {
                status: Some(*status),
                code: code.clone(),
                message: message.clone(),
            },
            other => Self::Other {
                status: None,
                code: None,
                message: other.to_string(),
            },
        }
    }

    pub fn offline(message: impl Into<String>) -> Self {
        Self::Other {
            status: None,
            code: None,
            message: message.into(),
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::StaleRevision { message, .. }
            | Self::ConfigurationInvalid { message, .. }
            | Self::RestartRequired { message, .. }
            | Self::ReloadPreflight { message, .. }
            | Self::FactoryConfig { message, .. }
            | Self::ConfigurationRevertBlocked { message, .. }
            | Self::Other { message, .. } => message,
        }
    }
}

impl fmt::Display for ConfigurationWriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

#[derive(Clone, Debug)]
pub enum RunActionKind {
    Approve,
    Cancel,
    Retry,
    RetryWithCurrentAgent,
    ResolveFailure {
        attempt_id: String,
    },
    ApplyCiLabels {
        attempt_id: String,
    },
    PickOutcome {
        attempt_id: String,
        outcome: String,
    },
    EditAndRetry {
        task: String,
        agent: String,
    },
    RunAgain {
        task: String,
        agent: String,
        /// The project that the new run opens in.
        project: Option<String>,
    },
}

/// Its `Debug` leaves out the text of the operator, because a command can reach the log.
#[derive(Clone)]
pub enum InterveneKind {
    Steer(String),
    /// The text of the message box, which the box clears once it is sent. `release` ends the Hold of
    /// the session, so that the run doesn't wait after the message.
    Message {
        text: String,
        release: bool,
    },
    Interrupt,
    Release,
    ReturnAnswer,
    /// Lets a session that waits for the operator go on: tells it to continue, ends its Hold, or
    /// does both in this order.
    Resume {
        message: bool,
        release: bool,
    },
}
