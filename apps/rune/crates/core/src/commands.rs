//! Typed command & event channel shared between the Rune UI and the Tokio runtime actor.

use std::fmt;
use std::path::PathBuf;

use serde_json::{Map, Value};

use crate::api::client::ApiError;
use crate::api::types::{
    ApiVersions, AuthInfoView, AuthSessionResponse, ConfigProblem, ConfigurationCapabilitiesView,
    ConfigurationEntityKey, ConfigurationEntityView, ConfigurationReplacement,
    ConfigurationRevisionPage, ConfigurationRevisionView, ConfigurationView, ConfigurationWrite,
    ConfigurationWriteProgress, ConversationAnchorPayload, ConversationEventEntry,
    ConversationListEntry, ConversationStatusView, ConversationView, CreateTokenRequest,
    CreatedTokenResponse, DeskView, EntityConfigProblem, FactoryOverview, FileChangesScope,
    FileChangesView, GitHubIdentityView, InstanceTokenView, InterventionTarget, ItemView,
    LoopPreviewResponse, MemberView, Message, NeedView, PluginOperationView, PluginPreflightView,
    PluginsView, ProjectView, ProviderStatusView, PullRequestMergeCheckView, ReloadPreflightCause,
    RepositoryLabelView, RunAgainResult, RunDetailView, RunGitHubChangesView, RunStatisticsView,
    RunSummaryView, SetTokenScopesRequest, SetupIdentityOutcome, SetupStateView, StandingGrantView,
    StandingGrantsView, StatisticsView, StatisticsWindow, SupervisorActionsView, TaskRunsPageView,
    TaskView, UpgradeView, WorkerPreflightView, WorkersResponse,
};
use crate::config::SavedConnection;
use crate::flow::{EntitySave, EntitySaveResult};
use crate::keychain::KeychainStatus;
use crate::updater::UpdaterSnapshot;
use crate::version_gate::{UpdateChannel, VersionGateState};
use crate::walkthrough::WalkthroughReviewState;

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
    Available { head: u64 },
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
    ResolveFailure { attempt_id: String },
    ApplyCiLabels { attempt_id: String },
    PickOutcome { attempt_id: String, outcome: String },
    EditAndRetry { task: String, agent: String },
    RunAgain { task: String, agent: String },
}

#[derive(Clone, Debug)]
pub enum InterveneKind {
    Steer(String),
    OperatorMessage(String),
    Interrupt,
    Release,
}

/// Commands dispatched from UI interactions to the background Tokio actor.
#[derive(Clone)]
pub enum AppCommand {
    SwitchInstance(PathBuf),
    RetryServer,
    RestartServer,
    EnterOverview,
    RefreshAll,
    SelectProject(String),
    SelectProjectFull(String),
    /// Loads a project's full board, runs, and labels in the background (for inline reference chips)
    /// without switching the backend actor's active route.
    LoadProject {
        project: String,
    },
    /// Loads factory configuration in the background (for inline loop reference chips) without
    /// switching the backend actor's active route.
    LoadConfiguration,
    /// Refreshes conversation status and list in the background (e.g. when opening the slide-over
    /// `ConversationPanel` over another route).
    RefreshConversations,
    LoadFoldedLane {
        project: String,
        lane: String,
        offset: u64,
    },
    OpenTask {
        repository: String,
        number: u64,
    },
    CloseTask,
    LoadMoreTaskRuns {
        repository: String,
        number: u64,
        offset: u64,
    },
    LoadPullRequestFiles {
        project: String,
        repository: String,
        pull_number: u64,
        scope: FileChangesScope,
        base: String,
        head: String,
    },
    OpenRun {
        run_id: String,
    },
    CloseRun,
    LoadEarlierTranscript {
        run_id: String,
        attempt_id: String,
        before: u64,
    },
    LoadRunText {
        run_id: String,
        part: String,
    },
    LoadStepOutput {
        run_id: String,
        name: String,
    },
    LoadProjectBlob {
        project: String,
        repository: String,
        sha: String,
    },
    LoadWalkthroughReview {
        run_id: String,
        name: String,
    },
    SaveWalkthroughReview {
        run_id: String,
        name: String,
        seq: u64,
        state: WalkthroughReviewState,
    },
    LoadTaskRunHistory {
        repository: String,
        number: u64,
    },
    SetLaneFolded {
        project: String,
        lane_id: String,
        folded: bool,
    },
    OpenLoops,
    FetchFlowProject {
        project: String,
    },
    ReloadFlowEntity {
        project: String,
        kind: String,
        identifier: String,
    },
    CheckLoopDraft {
        request_id: u64,
        name: String,
        value: Option<Value>,
        text: Option<String>,
    },
    PreviewLoop {
        name: String,
        value: Option<Value>,
        item_key: Option<String>,
    },
    SaveFlowBatch {
        project: String,
        saves: Vec<EntitySave>,
    },
    CreateLoop {
        project: String,
        short_name: String,
        value: Value,
        message: Option<String>,
    },
    SaveLoopText {
        project: String,
        name: String,
        expected: u64,
        original_text: String,
        text: String,
        message: Option<String>,
    },
    DeleteLoop {
        project: String,
        name: String,
        expected: u64,
        original_value: Option<Value>,
        message: Option<String>,
    },
    OpenConversations,
    SelectConversation(String),
    OpenSetup,
    DismissNeed {
        id: String,
        revision: String,
    },
    UndoDismissNeed {
        id: String,
        revision: String,
    },
    ResetCycleBudget {
        ask_id: String,
    },
    MoveItemLane {
        project: String,
        repository: String,
        number: u64,
        item_key: String,
        to_lane: String,
    },
    CheckMerge {
        repository: String,
        pull_number: u64,
        head: Option<String>,
    },
    MergePull {
        repository: String,
        pull_number: u64,
        head: String,
    },
    RunAction {
        run_id: String,
        action: RunActionKind,
    },
    RunAgainUnchanged {
        item_key: Option<String>,
        run_id: String,
        open_on_claim: bool,
    },
    Intervene {
        run_id: String,
        attempt_id: String,
        target: Option<InterventionTarget>,
        action: InterveneKind,
    },
    ToggleLoopPause {
        loop_name: String,
        pause: bool,
    },
    CreateConversation {
        project: Option<String>,
        title: Option<String>,
        anchor: Option<ConversationAnchorPayload>,
        body: String,
        origin: ConversationCreateOrigin,
    },
    SendConversationMessage {
        conversation_id: String,
        body: String,
    },
    CancelConversationTurn {
        conversation_id: String,
        turn_id: String,
    },
    AnswerPermissionRequest {
        conversation_id: String,
        request_id: String,
        answer: PermissionAnswer,
    },
    MarkConversationRead {
        conversation_id: String,
        through: u64,
    },
    LoadOwnerAvatar {
        owner: String,
    },
    SaveSetupIdentity {
        identity: String,
    },
    ActivateSetup,
    SaveProviderKey {
        target: String,
        provider: String,
        key: String,
    },
    StartProviderLogin {
        target: String,
        provider: String,
    },
    SubmitProviderCode {
        id: String,
        code: String,
    },
    CancelProviderLogin {
        id: String,
    },
    DisconnectProvider {
        target: String,
        provider: String,
    },
    LoadSession,
    LoadStatistics {
        window: StatisticsWindow,
    },
    LoadRunStatistics {
        window: StatisticsWindow,
    },
    EnterConfigSection {
        section: ConfigSection,
    },
    LoadConfigurationEntity {
        kind: String,
        identifier: String,
    },
    ProbeConfigurationEntity {
        kind: String,
        identifier: String,
    },
    SaveConfigurationEntity {
        kind: String,
        identifier: String,
        replacement: ConfigurationReplacement,
    },
    /// Registers a repository entity against the authoritative current configuration head.
    RegisterConfigurationRepository {
        repository: String,
    },
    DeleteConfigurationEntity {
        kind: String,
        identifier: String,
        write: ConfigurationWrite,
    },
    PollConfigurationWrites,
    LoadConfigurationRevisions {
        project: Option<String>,
        kind: Option<String>,
        identifier: Option<String>,
        before: Option<u64>,
    },
    LoadConfigurationRevision {
        number: u64,
    },
    RevertConfigurationRevision {
        number: u64,
        write: ConfigurationWrite,
    },
    LoadConfigurationRepositories,
    LoadRepositoryLabels {
        repository: String,
    },
    LoadWorkers,
    RunWorkerPreflight {
        worker: String,
    },
    DiscardWorkerLeftovers {
        worker: String,
    },
    LoadMembers,
    AddMember {
        login: String,
    },
    RemoveMember {
        id: u64,
    },
    LoadGitHubIdentity,
    LoadProviders,
    LoadUpgrade,
    StartUpgrade {
        timing: String,
        version: Option<String>,
    },
    CancelUpgrade,
    LoadSupervisorGrants,
    RevokeStandingGrant {
        grant_id: String,
    },
    LoadSupervisorActions,
    LoadTokens,
    CreateToken(CreateTokenRequest),
    UpdateTokenScopes {
        id: String,
        request: SetTokenScopesRequest,
    },
    RevokeToken {
        id: String,
    },
    CallOperation {
        operation: String,
        parameters: Map<String, Value>,
        repository: Option<String>,
        label: String,
    },
    LoadPlugins,
    RunPluginPreflight {
        name: String,
    },
    LoadPluginOperations,
    SignOut {
        revoke_remote: bool,
    },
    SetUrlSchemeRegistered(bool),
    HandleIncomingUrl(String),
    AddLocalConnection {
        instance_dir: PathBuf,
        name: Option<String>,
    },
    AddRemoteConnection {
        origin: String,
        name: Option<String>,
    },
    SelectConnection {
        id: String,
    },
    RenameConnection {
        id: String,
        name: String,
    },
    RemoveConnection {
        id: String,
    },
    StartRemoteBrowserSignIn {
        connection_id: String,
    },
    StartSetupMemberSignIn,
    CancelBrowserSignIn,
    StartSetupManifest {
        name: String,
        organization: Option<String>,
    },
    CancelSetupManifest,
    CheckForUpdates,
    DownloadUpdate,
    RestartToUpdate,
    RequestUpdateChannelSwitch(UpdateChannel),
    CancelUpdateChannelSwitch,
    ConfirmUpdateChannelSwitch,
    Shutdown,
}

/// Asynchronous updates pushed from the Tokio actor into Rune UI state via `AppHandle::update`.
#[derive(Clone, Debug)]
#[allow(clippy::large_enum_variant)]
pub enum BackendEvent {
    ServerStatusChanged(ServerSnapshot),
    ServerLogLine(LogLine),
    OverviewLoaded(FactoryOverview),
    OverviewShellLoaded(FactoryOverview),
    AttentionLoaded {
        needs_you: Vec<NeedView>,
        dismissed_needs: Vec<NeedView>,
    },
    DeskLoaded(DeskView),
    /// Lightweight `/api/views/projects/:project/board` view (omits folded history lane items).
    ProjectLoaded(ProjectView),
    /// Complete `/api/views/projects/:project` view (includes folded lanes, full runs, and labels).
    ProjectFullLoaded(ProjectView),
    FoldedLaneLoaded {
        project: String,
        lane: String,
        offset: u64,
        items: Vec<crate::api::types::BoardTaskView>,
        next_offset: Option<u64>,
    },
    FoldedLaneLoadFailed {
        project: String,
        lane: String,
        error: String,
    },
    BoardMoveFinished {
        project: String,
        item_key: String,
        error: Option<String>,
    },
    TaskLoaded {
        key: TaskKey,
        task: TaskView,
        item: Option<ItemView>,
        merge: Option<PullRequestMergeCheckView>,
    },
    TaskItemLoaded {
        key: TaskKey,
        item: ItemView,
    },
    TaskLoadFailed {
        key: TaskKey,
        error: String,
    },
    TaskPrItemLoaded {
        key: TaskKey,
        pull_number: u64,
        item: ItemView,
    },
    TaskRunsPageLoaded {
        key: TaskKey,
        offset: u64,
        result: Result<TaskRunsPageView, String>,
    },
    TaskRunHistoryLoaded {
        repository: String,
        number: u64,
        result: Result<Vec<RunSummaryView>, String>,
    },
    PullRequestFilesLoaded {
        repository: String,
        pull_number: u64,
        scope: FileChangesScope,
        base: String,
        head: String,
        result: Result<FileChangesView, String>,
        stale_head: bool,
    },
    MergeCheckLoaded {
        repository: String,
        pull_number: u64,
        merge: PullRequestMergeCheckView,
    },
    MergePullFinished {
        repository: String,
        pull_number: u64,
        error: Option<String>,
    },
    RunLoaded {
        detail: RunDetailView,
        append_tail: bool,
        prepend_earlier: bool,
        earlier_attempt_id: Option<String>,
    },
    RunGitHubChangesLoaded {
        run_id: String,
        result: Result<RunGitHubChangesView, String>,
    },
    RunTextLoaded {
        run_id: String,
        part: String,
        result: Result<String, String>,
    },
    StepOutputLoaded {
        run_id: String,
        name: String,
        result: Result<Value, String>,
        pruned: bool,
    },
    ProjectBlobLoaded {
        sha: String,
        result: Result<String, String>,
    },
    WalkthroughReviewLoaded {
        run_id: String,
        name: String,
        result: Result<Option<WalkthroughReviewState>, String>,
    },
    WalkthroughReviewSaved {
        run_id: String,
        name: String,
        seq: u64,
        error: Option<String>,
    },
    InterveneFinished {
        run_id: String,
        attempt_id: String,
        clear_draft: bool,
        error: Option<String>,
    },
    RunActionFinished {
        run_id: String,
        label: String,
        error: Option<String>,
    },
    RunAgainFinished {
        item_key: Option<String>,
        run_id: String,
        result: Result<RunAgainResult, String>,
        open_on_claim: bool,
    },
    ConfigurationLoaded(ConfigurationView),
    CapabilitiesLoaded(ConfigurationCapabilitiesView),
    AgentsLoaded(Vec<String>),
    FlowProjectLoaded {
        project: String,
        head_number: u64,
        project_entity: Option<ConfigurationEntityView>,
        loop_entities: Vec<ConfigurationEntityView>,
    },
    FlowEntityReloaded {
        project: String,
        entity: ConfigurationEntityView,
    },
    LoopCheckLoaded {
        request_id: u64,
        name: String,
        problems: Vec<ConfigProblem>,
        error: Option<String>,
    },
    LoopPreviewLoaded {
        name: String,
        preview: Result<LoopPreviewResponse, String>,
    },
    FlowSaveFinished {
        project: String,
        results: Vec<EntitySaveResult>,
        summary: String,
    },
    LoopCreated {
        project: String,
        name: String,
        entity: ConfigurationEntityView,
    },
    LoopCreateFailed {
        project: String,
        message: String,
    },
    LoopTextSaved {
        project: String,
        entity: ConfigurationEntityView,
    },
    LoopDeleted {
        project: String,
        name: String,
    },
    ConversationStatusLoaded(ConversationStatusView),
    ConversationsLoaded(Vec<ConversationListEntry>),
    ConversationLoaded(ConversationView),
    ConversationCreated {
        conversation: ConversationView,
        origin: ConversationCreateOrigin,
    },
    ConversationCreateFailed {
        error: String,
    },
    ConversationStartFailed {
        message: String,
        not_ready: bool,
    },
    ConversationMessagePosted {
        conversation_id: String,
    },
    ConversationPostFailed {
        conversation_id: String,
        message: String,
    },
    PermissionAnswerFailed {
        conversation_id: String,
        request_id: String,
        message: String,
    },
    ConversationTurnCancelFailed {
        conversation_id: String,
        turn_id: String,
        message: String,
    },
    OwnerAvatarLoaded {
        owner: String,
        bytes: Vec<u8>,
    },
    PreferencesLoaded {
        folded_lanes: std::collections::BTreeMap<String, bool>,
    },
    ConversationEventsLoaded {
        conversation_id: String,
        events: Vec<ConversationEventEntry>,
        next: u64,
    },
    SetupLoaded {
        setup: SetupStateView,
        providers: Option<ProviderStatusView>,
    },
    ProvidersLoaded(Result<ProviderStatusView, String>),
    SseConnectionChanged(bool),
    SessionLoaded(AuthSessionResponse),
    StatisticsLoaded {
        window: StatisticsWindow,
        result: Result<StatisticsView, String>,
    },
    RunStatisticsLoaded {
        window: StatisticsWindow,
        result: Result<RunStatisticsView, String>,
    },
    ConfigurationEntityLoaded {
        kind: String,
        identifier: String,
        result: Result<ConfigurationEntityView, String>,
    },
    ConfigurationEntityProbed {
        kind: String,
        identifier: String,
        result: Result<ConfigurationEntityProbe, String>,
    },
    ConfigurationEntitySaved {
        kind: String,
        identifier: String,
        result: Result<ConfigurationRevisionView, ConfigurationWriteError>,
    },
    ConfigurationEntityDeleted {
        kind: String,
        identifier: String,
        result: Result<ConfigurationRevisionView, ConfigurationWriteError>,
    },
    ConfigurationWritesLoaded(Vec<ConfigurationWriteProgress>),
    ConfigurationRevisionsLoaded {
        project: Option<String>,
        kind: Option<String>,
        identifier: Option<String>,
        before: Option<u64>,
        result: Result<ConfigurationRevisionPage, String>,
    },
    ConfigurationRevisionLoaded {
        number: u64,
        result: Result<ConfigurationRevisionView, String>,
    },
    ConfigurationRevisionReverted {
        number: u64,
        result: Result<ConfigurationRevisionView, ConfigurationWriteError>,
    },
    ConfigurationRepositoriesLoaded(Result<Vec<String>, String>),
    RepositoryLabelsLoaded {
        repository: String,
        result: Result<Vec<RepositoryLabelView>, String>,
    },
    WorkersLoaded(Result<WorkersResponse, String>),
    WorkerPreflightFinished {
        worker: String,
        result: Result<WorkerPreflightView, String>,
    },
    WorkerLeftoversDiscarded {
        worker: String,
        error: Option<String>,
    },
    MembersLoaded(Result<Vec<MemberView>, String>),
    MemberAdded {
        login: String,
        error: Option<String>,
    },
    MemberRemoved {
        id: u64,
        error: Option<String>,
    },
    GitHubIdentityLoaded(Result<GitHubIdentityView, String>),
    UpgradeLoaded(Result<UpgradeView, String>),
    UpgradeStarted {
        error: Option<String>,
    },
    UpgradeCancelled {
        error: Option<String>,
    },
    SupervisorGrantsLoaded(Result<StandingGrantsView, String>),
    StandingGrantRevoked {
        grant_id: String,
        result: Result<StandingGrantView, String>,
    },
    SupervisorActionsLoaded(Result<SupervisorActionsView, String>),
    TokensLoaded(Result<Vec<InstanceTokenView>, String>),
    TokenCreated {
        name: String,
        result: Result<CreatedTokenResponse, String>,
    },
    TokenScopesUpdated {
        id: String,
        error: Option<String>,
    },
    TokenRevoked {
        id: String,
        error: Option<String>,
    },
    SignedOut {
        error: Option<String>,
        disconnected: bool,
    },
    ConnectionsUpdated {
        connections: Vec<SavedConnection>,
        active_connection_id: Option<String>,
        keychain_status: KeychainStatus,
    },
    AuthInfoLoaded(AuthInfoView),
    VersionGateChanged(VersionGateState),
    BrowserAuthStateChanged(BrowserAuthState),
    CurrentDeviceTokenLoaded(Option<TokenView>),
    SetupManifestStateChanged(SetupManifestState),
    SetupIdentityOutcomeLoaded(SetupIdentityOutcome),
    VersionsLoaded(ApiVersions),
    OperationResult {
        operation: String,
        label: String,
        result: Result<Message, String>,
    },
    PluginsLoaded(Result<PluginsView, String>),
    PluginPreflightLoaded {
        name: String,
        result: Result<Option<PluginPreflightView>, String>,
    },
    PluginOperationsLoaded(Vec<PluginOperationView>),
    ActionFinished {
        label: String,
        error: Option<String>,
    },
    UpdaterChanged(UpdaterSnapshot),
    UpdaterRestartRequested,
    ErrorBanner(Option<String>),
}

/// Sink abstraction so the Tokio runtime actor pushes events to `rune::AppHandle` in production
/// and to an in-memory channel in tests/smoke runs.
pub trait EventSink: Send + Sync + 'static {
    fn emit(&self, event: BackendEvent);
}

impl std::fmt::Debug for AppCommand {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SaveProviderKey { target, provider, .. } => f
                .debug_struct("SaveProviderKey")
                .field("target", target)
                .field("provider", provider)
                .field("key", &"[REDACTED]")
                .finish(),
            Self::SubmitProviderCode { id, .. } => f
                .debug_struct("SubmitProviderCode")
                .field("id", id)
                .field("code", &"[REDACTED]")
                .finish(),
            Self::SwitchInstance(dir) => f.debug_tuple("SwitchInstance").field(dir).finish(),
            Self::RetryServer => f.write_str("RetryServer"),
            Self::RestartServer => f.write_str("RestartServer"),
            Self::EnterOverview => f.write_str("EnterOverview"),
            Self::RefreshAll => f.write_str("RefreshAll"),
            Self::SelectProject(p) => f.debug_tuple("SelectProject").field(p).finish(),
            Self::SelectProjectFull(p) => f.debug_tuple("SelectProjectFull").field(p).finish(),
            Self::LoadProject { project } => f
                .debug_struct("LoadProject")
                .field("project", project)
                .finish(),
            Self::LoadConfiguration => f.write_str("LoadConfiguration"),
            Self::RefreshConversations => f.write_str("RefreshConversations"),
            Self::LoadFoldedLane {
                project,
                lane,
                offset,
            } => f
                .debug_struct("LoadFoldedLane")
                .field("project", project)
                .field("lane", lane)
                .field("offset", offset)
                .finish(),
            Self::OpenTask { repository, number } => f
                .debug_struct("OpenTask")
                .field("repository", repository)
                .field("number", number)
                .finish(),
            Self::CloseTask => f.write_str("CloseTask"),
            Self::LoadMoreTaskRuns {
                repository,
                number,
                offset,
            } => f
                .debug_struct("LoadMoreTaskRuns")
                .field("repository", repository)
                .field("number", number)
                .field("offset", offset)
                .finish(),
            Self::LoadPullRequestFiles {
                project,
                repository,
                pull_number,
                scope,
                base,
                head,
            } => f
                .debug_struct("LoadPullRequestFiles")
                .field("project", project)
                .field("repository", repository)
                .field("pull_number", pull_number)
                .field("scope", scope)
                .field("base", base)
                .field("head", head)
                .finish(),
            Self::OpenRun { run_id } => f.debug_struct("OpenRun").field("run_id", run_id).finish(),
            Self::CloseRun => f.write_str("CloseRun"),
            Self::LoadEarlierTranscript {
                run_id,
                attempt_id,
                before,
            } => f
                .debug_struct("LoadEarlierTranscript")
                .field("run_id", run_id)
                .field("attempt_id", attempt_id)
                .field("before", before)
                .finish(),
            Self::LoadRunText { run_id, part } => f
                .debug_struct("LoadRunText")
                .field("run_id", run_id)
                .field("part", part)
                .finish(),
            Self::LoadStepOutput { run_id, name } => f
                .debug_struct("LoadStepOutput")
                .field("run_id", run_id)
                .field("name", name)
                .finish(),
            Self::LoadProjectBlob {
                project,
                repository,
                sha,
            } => f
                .debug_struct("LoadProjectBlob")
                .field("project", project)
                .field("repository", repository)
                .field("sha", sha)
                .finish(),
            Self::LoadWalkthroughReview { run_id, name } => f
                .debug_struct("LoadWalkthroughReview")
                .field("run_id", run_id)
                .field("name", name)
                .finish(),
            Self::SaveWalkthroughReview {
                run_id,
                name,
                seq,
                state,
            } => f
                .debug_struct("SaveWalkthroughReview")
                .field("run_id", run_id)
                .field("name", name)
                .field("seq", seq)
                .field("stamp", &state.stamp)
                .finish(),
            Self::LoadTaskRunHistory { repository, number } => f
                .debug_struct("LoadTaskRunHistory")
                .field("repository", repository)
                .field("number", number)
                .finish(),
            Self::SetLaneFolded {
                project,
                lane_id,
                folded,
            } => f
                .debug_struct("SetLaneFolded")
                .field("project", project)
                .field("lane_id", lane_id)
                .field("folded", folded)
                .finish(),
            Self::OpenLoops => f.write_str("OpenLoops"),
            Self::FetchFlowProject { project } => f
                .debug_struct("FetchFlowProject")
                .field("project", project)
                .finish(),
            Self::ReloadFlowEntity {
                project,
                kind,
                identifier,
            } => f
                .debug_struct("ReloadFlowEntity")
                .field("project", project)
                .field("kind", kind)
                .field("identifier", identifier)
                .finish(),
            Self::CheckLoopDraft {
                request_id, name, ..
            } => f
                .debug_struct("CheckLoopDraft")
                .field("request_id", request_id)
                .field("name", name)
                .finish(),
            Self::PreviewLoop { name, item_key, .. } => f
                .debug_struct("PreviewLoop")
                .field("name", name)
                .field("item_key", item_key)
                .finish(),
            Self::SaveFlowBatch { project, saves } => f
                .debug_struct("SaveFlowBatch")
                .field("project", project)
                .field("saves_len", &saves.len())
                .finish(),
            Self::CreateLoop {
                project,
                short_name,
                ..
            } => f
                .debug_struct("CreateLoop")
                .field("project", project)
                .field("short_name", short_name)
                .finish(),
            Self::SaveLoopText {
                project,
                name,
                expected,
                ..
            } => f
                .debug_struct("SaveLoopText")
                .field("project", project)
                .field("name", name)
                .field("expected", expected)
                .finish(),
            Self::DeleteLoop {
                project,
                name,
                expected,
                ..
            } => f
                .debug_struct("DeleteLoop")
                .field("project", project)
                .field("name", name)
                .field("expected", expected)
                .finish(),
            Self::OpenConversations => f.write_str("OpenConversations"),
            Self::SelectConversation(id) => f.debug_tuple("SelectConversation").field(id).finish(),
            Self::OpenSetup => f.write_str("OpenSetup"),
            Self::DismissNeed { id, .. } => f.debug_struct("DismissNeed").field("id", id).finish(),
            Self::UndoDismissNeed { id, .. } => {
                f.debug_struct("UndoDismissNeed").field("id", id).finish()
            }
            Self::ResetCycleBudget { ask_id } => f
                .debug_struct("ResetCycleBudget")
                .field("ask_id", ask_id)
                .finish(),
            Self::MoveItemLane {
                project,
                repository,
                number,
                item_key,
                to_lane,
            } => f
                .debug_struct("MoveItemLane")
                .field("project", project)
                .field("repository", repository)
                .field("number", number)
                .field("item_key", item_key)
                .field("to_lane", to_lane)
                .finish(),
            Self::CheckMerge {
                repository,
                pull_number,
                head,
            } => f
                .debug_struct("CheckMerge")
                .field("repository", repository)
                .field("pull_number", pull_number)
                .field("head", head)
                .finish(),
            Self::MergePull {
                repository,
                pull_number,
                head,
            } => f
                .debug_struct("MergePull")
                .field("repository", repository)
                .field("pull_number", pull_number)
                .field("head", head)
                .finish(),
            Self::RunAction { run_id, action } => f
                .debug_struct("RunAction")
                .field("run_id", run_id)
                .field("action", action)
                .finish(),
            Self::RunAgainUnchanged {
                item_key,
                run_id,
                open_on_claim,
            } => f
                .debug_struct("RunAgainUnchanged")
                .field("item_key", item_key)
                .field("run_id", run_id)
                .field("open_on_claim", open_on_claim)
                .finish(),
            Self::Intervene {
                run_id,
                attempt_id,
                target,
                action,
            } => f
                .debug_struct("Intervene")
                .field("run_id", run_id)
                .field("attempt_id", attempt_id)
                .field("target", target)
                .field("action", action)
                .finish(),
            Self::ToggleLoopPause { loop_name, pause } => f
                .debug_struct("ToggleLoopPause")
                .field("loop_name", loop_name)
                .field("pause", pause)
                .finish(),
            Self::CreateConversation {
                project,
                title,
                anchor,
                origin,
                ..
            } => f
                .debug_struct("CreateConversation")
                .field("project", project)
                .field("title", title)
                .field("anchor", anchor)
                .field("origin", origin)
                .finish(),
            Self::SendConversationMessage {
                conversation_id, ..
            } => f
                .debug_struct("SendConversationMessage")
                .field("conversation_id", conversation_id)
                .finish(),
            Self::CancelConversationTurn {
                conversation_id,
                turn_id,
            } => f
                .debug_struct("CancelConversationTurn")
                .field("conversation_id", conversation_id)
                .field("turn_id", turn_id)
                .finish(),
            Self::AnswerPermissionRequest {
                conversation_id,
                request_id,
                answer,
            } => f
                .debug_struct("AnswerPermissionRequest")
                .field("conversation_id", conversation_id)
                .field("request_id", request_id)
                .field("answer", answer)
                .finish(),
            Self::MarkConversationRead {
                conversation_id,
                through,
            } => f
                .debug_struct("MarkConversationRead")
                .field("conversation_id", conversation_id)
                .field("through", through)
                .finish(),
            Self::LoadOwnerAvatar { owner } => f
                .debug_struct("LoadOwnerAvatar")
                .field("owner", owner)
                .finish(),
            Self::SaveSetupIdentity { identity } => f
                .debug_struct("SaveSetupIdentity")
                .field("identity", identity)
                .finish(),
            Self::ActivateSetup => f.write_str("ActivateSetup"),
            Self::StartProviderLogin { target, provider } => f
                .debug_struct("StartProviderLogin")
                .field("target", target)
                .field("provider", provider)
                .finish(),
            Self::CancelProviderLogin { id } => {
                f.debug_struct("CancelProviderLogin").field("id", id).finish()
            }
            Self::DisconnectProvider { target, provider } => f
                .debug_struct("DisconnectProvider")
                .field("target", target)
                .field("provider", provider)
                .finish(),
            Self::LoadSession => f.write_str("LoadSession"),
            Self::LoadStatistics { window } => f
                .debug_struct("LoadStatistics")
                .field("window", window)
                .finish(),
            Self::LoadRunStatistics { window } => f
                .debug_struct("LoadRunStatistics")
                .field("window", window)
                .finish(),
            Self::EnterConfigSection { section } => f
                .debug_struct("EnterConfigSection")
                .field("section", section)
                .finish(),
            Self::LoadConfigurationEntity { kind, identifier } => f
                .debug_struct("LoadConfigurationEntity")
                .field("kind", kind)
                .field("identifier", identifier)
                .finish(),
            Self::ProbeConfigurationEntity { kind, identifier } => f
                .debug_struct("ProbeConfigurationEntity")
                .field("kind", kind)
                .field("identifier", identifier)
                .finish(),
            Self::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            } => f
                .debug_struct("SaveConfigurationEntity")
                .field("kind", kind)
                .field("identifier", identifier)
                .field("expected", &replacement.expected)
                .finish(),
            Self::RegisterConfigurationRepository { repository } => f
                .debug_struct("RegisterConfigurationRepository")
                .field("repository", repository)
                .finish(),
            Self::DeleteConfigurationEntity {
                kind,
                identifier,
                write,
            } => f
                .debug_struct("DeleteConfigurationEntity")
                .field("kind", kind)
                .field("identifier", identifier)
                .field("expected", &write.expected)
                .finish(),
            Self::PollConfigurationWrites => f.write_str("PollConfigurationWrites"),
            Self::LoadConfigurationRevisions {
                project,
                kind,
                identifier,
                before,
            } => f
                .debug_struct("LoadConfigurationRevisions")
                .field("project", project)
                .field("kind", kind)
                .field("identifier", identifier)
                .field("before", before)
                .finish(),
            Self::LoadConfigurationRevision { number } => f
                .debug_struct("LoadConfigurationRevision")
                .field("number", number)
                .finish(),
            Self::RevertConfigurationRevision { number, write } => f
                .debug_struct("RevertConfigurationRevision")
                .field("number", number)
                .field("expected", &write.expected)
                .finish(),
            Self::LoadConfigurationRepositories => f.write_str("LoadConfigurationRepositories"),
            Self::LoadRepositoryLabels { repository } => f
                .debug_struct("LoadRepositoryLabels")
                .field("repository", repository)
                .finish(),
            Self::LoadWorkers => f.write_str("LoadWorkers"),
            Self::RunWorkerPreflight { worker } => f
                .debug_struct("RunWorkerPreflight")
                .field("worker", worker)
                .finish(),
            Self::DiscardWorkerLeftovers { worker } => f
                .debug_struct("DiscardWorkerLeftovers")
                .field("worker", worker)
                .finish(),
            Self::LoadMembers => f.write_str("LoadMembers"),
            Self::AddMember { login } => f.debug_struct("AddMember").field("login", login).finish(),
            Self::RemoveMember { id } => f.debug_struct("RemoveMember").field("id", id).finish(),
            Self::LoadGitHubIdentity => f.write_str("LoadGitHubIdentity"),
            Self::LoadProviders => f.write_str("LoadProviders"),
            Self::LoadUpgrade => f.write_str("LoadUpgrade"),
            Self::StartUpgrade { timing, version } => f
                .debug_struct("StartUpgrade")
                .field("timing", timing)
                .field("version", version)
                .finish(),
            Self::CancelUpgrade => f.write_str("CancelUpgrade"),
            Self::LoadSupervisorGrants => f.write_str("LoadSupervisorGrants"),
            Self::RevokeStandingGrant { grant_id } => f
                .debug_struct("RevokeStandingGrant")
                .field("grant_id", grant_id)
                .finish(),
            Self::LoadSupervisorActions => f.write_str("LoadSupervisorActions"),
            Self::LoadTokens => f.write_str("LoadTokens"),
            Self::CreateToken(req) => f
                .debug_struct("CreateToken")
                .field("name", &req.name)
                .field("scopes_len", &req.scopes.len())
                .finish(),
            Self::UpdateTokenScopes { id, request } => f
                .debug_struct("UpdateTokenScopes")
                .field("id", id)
                .field("scopes_len", &request.scopes.len())
                .finish(),
            Self::RevokeToken { id } => f.debug_struct("RevokeToken").field("id", id).finish(),
            Self::CallOperation {
                operation,
                repository,
                label,
                ..
            } => f
                .debug_struct("CallOperation")
                .field("operation", operation)
                .field("repository", repository)
                .field("label", label)
                .finish(),
            Self::LoadPlugins => f.write_str("LoadPlugins"),
            Self::RunPluginPreflight { name } => f
                .debug_struct("RunPluginPreflight")
                .field("name", name)
                .finish(),
            Self::LoadPluginOperations => f.write_str("LoadPluginOperations"),
            Self::SignOut { revoke_remote } => f
                .debug_struct("SignOut")
                .field("revoke_remote", revoke_remote)
                .finish(),
            Self::SetUrlSchemeRegistered(registered) => f
                .debug_tuple("SetUrlSchemeRegistered")
                .field(registered)
                .finish(),
            Self::HandleIncomingUrl(_) => {
                f.debug_tuple("HandleIncomingUrl").field(&"[REDACTED]").finish()
            }
            Self::AddLocalConnection { instance_dir, name } => f
                .debug_struct("AddLocalConnection")
                .field("instance_dir", instance_dir)
                .field("name", name)
                .finish(),
            Self::AddRemoteConnection { origin, name } => f
                .debug_struct("AddRemoteConnection")
                .field("origin", origin)
                .field("name", name)
                .finish(),
            Self::SelectConnection { id } => f
                .debug_struct("SelectConnection")
                .field("id", id)
                .finish(),
            Self::RenameConnection { id, name } => f
                .debug_struct("RenameConnection")
                .field("id", id)
                .field("name", name)
                .finish(),
            Self::RemoveConnection { id } => f
                .debug_struct("RemoveConnection")
                .field("id", id)
                .finish(),
            Self::StartRemoteBrowserSignIn { connection_id } => f
                .debug_struct("StartRemoteBrowserSignIn")
                .field("connection_id", connection_id)
                .finish(),
            Self::StartSetupMemberSignIn => f.write_str("StartSetupMemberSignIn"),
            Self::CancelBrowserSignIn => f.write_str("CancelBrowserSignIn"),
            Self::StartSetupManifest { name, organization } => f
                .debug_struct("StartSetupManifest")
                .field("name", name)
                .field("organization", organization)
                .finish(),
            Self::CancelSetupManifest => f.write_str("CancelSetupManifest"),
            Self::CheckForUpdates => f.write_str("CheckForUpdates"),
            Self::DownloadUpdate => f.write_str("DownloadUpdate"),
            Self::RestartToUpdate => f.write_str("RestartToUpdate"),
            Self::RequestUpdateChannelSwitch(channel) => f
                .debug_tuple("RequestUpdateChannelSwitch")
                .field(channel)
                .finish(),
            Self::CancelUpdateChannelSwitch => f.write_str("CancelUpdateChannelSwitch"),
            Self::ConfirmUpdateChannelSwitch => f.write_str("ConfirmUpdateChannelSwitch"),
            Self::Shutdown => f.write_str("Shutdown"),
        }
    }
}
