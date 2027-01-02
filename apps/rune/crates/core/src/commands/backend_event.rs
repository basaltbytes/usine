//! Asynchronous events emitted from the background Tokio actor into Rune UI state.

use serde_json::Value;

use crate::api::types::{
    ApiVersions, AuthInfoView, AuthSessionResponse, ComputerView, ConfigProblem,
    ConfigurationCapabilitiesView, ConfigurationEntityKey, ConfigurationEntityView,
    ConfigurationRevisionPage, ConfigurationRevisionView, ConfigurationView,
    ConfigurationWriteProgress, ConversationEventEntry, ConversationListEntry,
    ConversationStatusView, ConversationView, CreatedIssue, CreatedTokenResponse, DeskView,
    FactoryOverview, FileChangesView, GitHubIdentityView, InstanceTokenView, ItemView,
    LoopPreviewResponse, MemberView, Message, ModelCatalog, NeedView, PluginOperationView,
    PluginPreflightView, PluginsView, ProjectView, ProviderStatusView, PullRequestMergeCheckView,
    RepositoryLabelView, RunAgainResult, RunDetailView, RunGitHubChangesView, RunStatisticsView,
    RunSummaryView, SetupIdentityOutcome, SetupStateView, StandingGrantView, StandingGrantsView,
    StatisticsView, StatisticsWindow, SupervisorActionsView, TaskRunsPageView, TaskView,
    UpgradeView, WorkerPreflightView, WorkersResponse,
};
use crate::config::SavedConnection;
use crate::flow::{EntitySaveFailure, EntitySaveResult, LoopText};
use crate::keychain::KeychainStatus;
use crate::updater::UpdaterSnapshot;
use crate::version_gate::VersionGateState;
use crate::walkthrough::WalkthroughReviewState;

use super::{
    BrowserAuthState, ConfigurationEntityProbe, ConfigurationWriteError, ConversationCreateOrigin,
    FileComparison, InstanceUpgrade, LogLine, ReadError, ReviewOutcome, ServerSnapshot,
    SetupManifestState, TaskKey, ThisComputer, TokenView,
};

/// Who asked for a merge check. A check that the operator asked for can join one that waits, and
/// then answers the operator's latest request.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MergeOrigin {
    #[default]
    Automatic,
    /// The request of the [`AppCommand::CheckMerge`](super::AppCommand::CheckMerge) that asked.
    Operator(u64),
}

/// Asynchronous updates pushed from the Tokio actor into Rune UI state via `AppHandle::update`.
#[derive(Clone, Debug)]
#[allow(clippy::large_enum_variant)]
pub enum BackendEvent {
    ServerStatusChanged(ServerSnapshot),
    ServerLogLine(LogLine),
    OverviewLoaded(FactoryOverview),
    OverviewShellLoaded(FactoryOverview),
    /// A full read that a successful write overtook. Its attention lists are too old, so they are
    /// empty.
    OverviewLoadedWithoutAttention(FactoryOverview),
    AttentionLoaded {
        needs_you: Vec<NeedView>,
        dismissed_needs: Vec<NeedView>,
    },
    AttentionLoadFailed(String),
    DeskLoaded(DeskView),
    DeskLoadFailed(String),
    /// Lightweight `/api/views/projects/:project/board` view (omits folded history lane items).
    ProjectLoaded(ProjectView),
    /// Complete `/api/views/projects/:project` view (includes folded lanes, full runs, and labels).
    ProjectFullLoaded(ProjectView),
    ProjectLoadFailed {
        project: String,
        full: bool,
        error: ReadError,
    },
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
        offset: u64,
        error: String,
    },
    IssueCreated {
        project: String,
        result: Result<CreatedIssue, String>,
    },
    BoardMoveFinished {
        project: String,
        item_key: String,
        error: Option<String>,
    },
    DetailsReset,
    TaskLoaded {
        etag: Option<String>,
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
        error: ReadError,
    },
    TaskDescriptionFailed {
        key: TaskKey,
        number: u64,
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
        comparison: FileComparison,
        result: Result<FileChangesView, String>,
        stale_head: bool,
    },
    MergeCheckLoaded {
        task: TaskKey,
        pull_number: u64,
        merge: PullRequestMergeCheckView,
        origin: MergeOrigin,
    },
    MergeCheckFailed {
        task: TaskKey,
        pull_number: u64,
        error: String,
        origin: MergeOrigin,
    },
    /// The operator's check `request` won't run, because the page or its pull request closed while
    /// the check waited.
    MergeCheckDropped {
        task: TaskKey,
        pull_number: u64,
        request: u64,
    },
    MergePullFinished {
        task: TaskKey,
        pull_number: u64,
        error: Option<String>,
    },
    RunLoaded {
        detail: RunDetailView,
        append_tail: bool,
        prepend_earlier: bool,
        earlier_attempt_id: Option<String>,
    },
    EarlierTranscriptFailed {
        run_id: String,
        attempt_id: String,
        before: u64,
        error: String,
    },
    RunLoadFailed {
        run_id: String,
        error: String,
    },
    RunGitHubChangesLoaded {
        run_id: String,
        result: Result<RunGitHubChangesView, String>,
    },
    RunTextLoaded {
        task: TaskKey,
        run_id: String,
        part: String,
        result: Result<String, String>,
    },
    StepOutputLoaded {
        task: TaskKey,
        run_id: String,
        name: String,
        result: Result<Value, String>,
        pruned: bool,
    },
    ProjectBlobLoaded {
        task: TaskKey,
        sha: String,
        result: Result<String, String>,
    },
    WalkthroughReviewLoaded {
        run_id: String,
        name: String,
        /// The number in the command that asked.
        read: u64,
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
    AttentionActionFinished {
        target: super::AttentionTarget,
        /// Why the action failed. `None` when it succeeded.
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
        /// The project that the new run opens in.
        project: Option<String>,
        result: Result<RunAgainResult, String>,
        open_on_claim: bool,
    },
    ConfigurationLoaded(ConfigurationView),
    ConfigurationLoadFailed(String),
    CapabilitiesLoadFailed(String),
    AgentsLoadFailed(String),
    CapabilitiesLoaded(ConfigurationCapabilitiesView),
    ModelCatalogLoaded(ModelCatalog),
    ModelCatalogLoadFailed,
    AgentsLoaded(Vec<String>),
    FlowProjectLoaded {
        project: String,
        error: Option<String>,
        head_number: u64,
        project_entity: Option<ConfigurationEntityView>,
        loop_entities: Vec<ConfigurationEntityView>,
    },
    FlowEntityReloaded {
        project: String,
        entity: ConfigurationEntityView,
    },
    FlowEntityReloadFailed {
        project: String,
        key: ConfigurationEntityKey,
        error: String,
    },
    LoopTextSaved {
        request_id: u64,
        project: String,
        name: String,
        revision: u64,
        /// The loop's YAML at `revision`.
        text: LoopText,
    },
    LoopTextSaveFailed {
        request_id: u64,
        project: String,
        name: String,
        failure: EntitySaveFailure,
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
        request_id: u64,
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
    LoopDeleted {
        project: String,
        name: String,
    },
    AttachmentsRead {
        request: u64,
        result: Result<crate::api::types::Uploads, String>,
    },
    AttachmentPreview {
        conversation_id: String,
        id: String,
        result: Result<Vec<u8>, String>,
    },
    ConversationStatusLoaded(ConversationStatusView),
    /// [`ReadError::NotFound`] is an instance that doesn't know computers yet.
    ComputersLoaded(Result<Vec<ComputerView>, ReadError>),
    ThisComputerChanged(ThisComputer),
    UnreadConversationsLoaded(usize),
    ConversationsLoaded(Vec<ConversationListEntry>),
    ConversationsLoadFailed(String),
    ConversationLoaded(ConversationView),
    ConversationLoadFailed {
        conversation_id: String,
        error: ReadError,
    },
    TaskReviewLoaded {
        request: u64,
        result: Result<Option<ConversationView>, String>,
    },
    TaskReviewSent {
        request: u64,
        outcome: ReviewOutcome,
    },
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
        sequence: u64,
        conversation_id: String,
    },
    /// The app moved a turn, or sent its message again.
    TurnActionFinished {
        conversation_id: String,
        turn_id: String,
        error: Option<String>,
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
    /// The server archived a conversation for the current member, or returned it to their lists.
    ConversationArchiveChanged {
        conversation_id: String,
        archived: bool,
    },
    /// The request to set a conversation's archive to `archived` did not reach the server, or the
    /// server refused it.
    ConversationArchiveFailed {
        conversation_id: String,
        archived: bool,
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
        reader: crate::config::ReaderMemory,
        workspace: crate::config::WorkspaceMemory,
        /// `None` when the preferences are read again: the app then holds newer comments.
        review_comments: Option<crate::config::ReviewComments>,
        folded_lanes: std::collections::BTreeMap<String, bool>,
        folded_sidebar: std::collections::BTreeSet<String>,
    },
    /// Whether the comments on diff lines are safe on disk, after a save or a failed load.
    ReviewCommentsSaved(Result<(), String>),
    /// How the app shows itself outside its window, at start and after an edit of `config.json`.
    PresenceLoaded(crate::config::Presence),
    /// The theme ID in `config.json`, at start and after an edit of the file. No theme needs to
    /// have it.
    ThemeLoaded(Option<String>),
    /// The experimental features in `config.json`, at start and after an edit of the file.
    ExperimentalLoaded {
        flags: crate::config::Experimental,
        /// The key bindings from the same read. After an edit of these,
        /// [`Self::OperatorConfigLoaded`] follows and has them too.
        keymap: serde_json::Value,
    },
    /// The operator's own settings in `config.json`, or why the file could not be read.
    OperatorConfigLoaded(Result<crate::config::OperatorConfig, String>),
    /// Scripts of the desktop app that are new, changed, or asked for.
    PluginFilesLoaded(crate::plugins::PluginFiles),
    /// The files of a script of the desktop app are gone.
    PluginRemoved(String),
    /// A path that the app can show in the file manager.
    PathReady(std::path::PathBuf),
    /// The folder of a new plugin with this ID, or why there is none. Answers the
    /// [`super::AppCommand::CreateDesktopPlugin`] with the same `request`.
    DesktopPluginCreated {
        request: u64,
        id: String,
        result: Result<std::path::PathBuf, crate::plugins::NotCreated>,
    },
    /// What a service answered to a script, or why it didn't. Answers the
    /// [`super::AppCommand::PluginFetch`] with the same `request`.
    PluginFetched {
        plugin: String,
        request: u64,
        result: Result<crate::plugins::PluginResponse, crate::plugins::HttpError>,
    },
    ConversationEventsLoaded {
        conversation_id: String,
        events: Vec<ConversationEventEntry>,
        next: u64,
    },
    SetupReading,
    SetupLoadFailed(String),
    SetupLoaded {
        runtime_running: Option<bool>,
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
    EntityRevisionsLoaded(super::EntityRevisions),
    ConfigurationDraftChecked {
        request: String,
        result: Result<crate::api::types::ConfigurationDraftView, String>,
    },
    ConfigurationEntityProbed {
        kind: String,
        identifier: String,
        result: Result<ConfigurationEntityProbe, String>,
    },
    /// `save` is the ID in the command that wrote the entity, or `None` when no editor sent it.
    ConfigurationEntitySaved {
        kind: String,
        identifier: String,
        save: Option<String>,
        result: Result<ConfigurationRevisionView, ConfigurationWriteError>,
    },
    /// `save` is the ID in the command that deleted the entity.
    ConfigurationEntityDeleted {
        kind: String,
        identifier: String,
        save: Option<String>,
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
    /// How many runs the local server finishes a short step of before it stops, or `None` when it
    /// doesn't tell. Comes before the phase `Stopping`, and again when the number changes.
    StopWaitsForRuns(Option<usize>),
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
    /// `config.json` gives the running connection another ID, or its first one. The connection
    /// itself goes on, so what the window shows stays valid.
    RunningConnectionRelinked {
        id: String,
    },
    ConnectionsUpdated {
        connections: Vec<SavedConnection>,
        active_connection_id: Option<String>,
        running_connection_id: Option<String>,
        keychain_status: KeychainStatus,
    },
    AuthInfoLoaded(AuthInfoView),
    VersionGateChanged(VersionGateState),
    /// Comes before the `VersionGateChanged` of an instance that is too old, and after each step.
    InstanceUpgradeChanged(InstanceUpgrade),
    BrowserAuthStateChanged(BrowserAuthState),
    CurrentDeviceTokenLoaded(Option<TokenView>),
    SetupManifestStateChanged(SetupManifestState),
    SetupIdentityOutcomeLoaded(SetupIdentityOutcome),
    VersionsLoaded(ApiVersions),
    OperationResult {
        request_id: u64,
        operation: String,
        label: String,
        result: Result<Message, String>,
    },
    PluginsLoaded(Result<PluginsView, String>),
    PluginPreflightLoaded {
        name: String,
        result: Result<Option<PluginPreflightView>, String>,
    },
    PluginOperationsLoaded(Result<Vec<PluginOperationView>, String>),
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

    /// Minimized and covered windows still count as visible.
    fn is_visible(&self) -> bool {
        true
    }
}
