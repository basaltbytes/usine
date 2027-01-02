//! Commands dispatched from Rune UI interactions to the background Tokio actor.

use std::path::PathBuf;
use std::sync::Weak;

use serde_json::{Map, Value};

use crate::api::types::{
    Attachment, ConfigurationReplacement, ConfigurationWrite, ConversationAnchorPayload,
    CreateIssuePayload, CreateTokenRequest, InterventionTarget, PlaceChoice, SetTokenScopesRequest,
    StatisticsWindow, Uploads,
};
use crate::config::ReviewComments;
use crate::flow::{EntitySave, LoopText};
use crate::version_gate::UpdateChannel;
use crate::walkthrough::WalkthroughReviewState;

use super::{
    ComputerCommand, ConfigSection, ConversationCreateOrigin, FileComparison, InterveneKind,
    PermissionAnswer, RunActionKind, TaskKey,
};

/// A message with comments on diff lines.
#[derive(Clone)]
pub struct ReviewSend {
    pub request: u64,
    /// All comments, with those of the message as [`Sending`](crate::config::CommentState::Sending).
    pub comments: ReviewComments,
    /// The command that posts the message and answers `request`.
    pub message: AppCommand,
}

/// Commands dispatched from UI interactions to the background Tokio actor.
#[derive(Clone)]
pub enum AppCommand {
    SwitchInstance(PathBuf),
    RetryServer,
    RestartServer,
    /// Reads what an upgrade does to an instance that is too old for the app.
    ReadInstanceUpgrade,
    /// Upgrades that instance, after the operator confirmed it.
    UpgradeInstance,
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
    LoadTaskReview {
        request: u64,
        project: String,
        anchor: ConversationAnchorPayload,
        conversation_id: Option<String>,
    },
    SetTaskReviewConversation(Option<String>),
    CloseTaskReview,
    LoadFoldedLane {
        project: String,
        lane: String,
        offset: u64,
    },
    ForgetDetail(super::DetailKey),
    HoverDetail {
        key: super::DetailKey,
        hovered: bool,
    },
    WindowVisible(bool),
    OpenTask {
        validator: Option<super::TaskValidator>,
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
        comparison: FileComparison,
    },
    OpenRun {
        after: Option<u64>,
        run_id: String,
    },
    CloseRun,
    LoadEarlierTranscript {
        run_id: String,
        attempt_id: String,
        before: u64,
    },
    LoadRunText {
        /// The page that asks.
        task: TaskKey,
        run_id: String,
        part: String,
    },
    LoadStepOutput {
        /// The page that asks.
        task: TaskKey,
        run_id: String,
        name: String,
    },
    DownloadStepOutput {
        run_id: String,
        name: String,
        destination: PathBuf,
    },
    LoadProjectBlob {
        /// The page that asks.
        task: TaskKey,
        project: String,
        repository: String,
        sha: String,
    },
    LoadWalkthroughReview {
        run_id: String,
        name: String,
        /// The number of this read, which its answer repeats.
        read: u64,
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
    SaveReaderMemory(crate::config::ReaderMemory),
    SaveWorkspace(crate::config::WorkspaceMemory),
    SaveReviewComments(ReviewComments),
    /// Saves the comments, then posts the message. If the save fails, nothing goes out, and
    /// `TaskReviewSent` answers with a refusal.
    SendReview(Box<ReviewSend>),
    SetLaneFolded {
        project: String,
        lane_id: String,
        folded: bool,
    },
    SetSidebarFolded {
        key: String,
        folded: bool,
    },
    /// Saves one choice of how the app shows itself outside its window.
    ChangePresence(crate::config::PresenceChange),
    /// Saves the ID of the theme that the operator chose.
    SetTheme(String),
    /// Saves whether an experimental feature is on.
    SetExperimental {
        flag: crate::config::Flag,
        on: bool,
    },
    /// Reads the operator's own settings from `config.json` again.
    ReloadConfig,
    /// Reads `init.js` and the plugin folders of the desktop app again, or one of them, and starts
    /// them again.
    LoadDesktopPlugins {
        id: Option<String>,
    },
    /// Turns a script of the desktop app on or off.
    SetPluginEnabled {
        id: String,
        enabled: bool,
    },
    /// Saves that the user approved `permissions` for a plugin of the plugins folder. They replace
    /// the ones that the user approved before.
    ApproveDesktopPlugin {
        id: crate::plugins::PluginId,
        permissions: crate::plugins::Permissions,
    },
    /// Makes the file or the folder if needed. [`super::BackendEvent::PathReady`] answers.
    PreparePluginPath(crate::plugins::Reveal),
    /// Writes the folder of a new plugin. [`super::BackendEvent::DesktopPluginCreated`] answers.
    CreateDesktopPlugin {
        /// Comes back in the answer.
        request: u64,
        plugin: crate::plugins::NewPlugin,
        /// Why the window wouldn't show the plugin. The runtime then writes nothing.
        hidden: Option<String>,
    },
    /// Sends a request of a script to another service.
    /// [`super::BackendEvent::PluginFetched`] answers.
    PluginFetch {
        plugin: String,
        /// Comes back in the answer. No other request of this launch has it.
        request: u64,
        what: Box<crate::plugins::PluginRequest>,
        /// Gone once nobody waits for the answer. The request then follows no further redirect.
        wanted: Weak<()>,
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
    /// Writes the drafts of the **Loops** page. [`super::BackendEvent::FlowSaveFinished`] answers
    /// with the same `request_id`.
    SaveFlowBatch {
        request_id: u64,
        project: String,
        saves: Vec<EntitySave>,
    },
    CreateLoop {
        project: String,
        short_name: String,
        agent: String,
        item: String,
        message: Option<String>,
    },
    /// Writes the YAML of a loop. [`super::BackendEvent::LoopTextSaved`] or
    /// [`super::BackendEvent::LoopTextSaveFailed`] answers with the same `request_id`.
    SaveLoopText {
        request_id: u64,
        project: String,
        name: String,
        expected: u64,
        /// What the text is an edit of, at revision `expected`.
        original_text: LoopText,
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
    CheckSetup,
    DismissNeed {
        id: String,
        revision: String,
    },
    UndoDismissNeed {
        id: String,
        revision: String,
    },
    CreateIssue {
        project: String,
        draft: CreateIssuePayload,
    },
    MoveItemLane {
        project: String,
        repository: String,
        number: u64,
        item_key: String,
        to_lane: String,
    },
    CheckMerge {
        /// The page that asks.
        task: TaskKey,
        pull_number: u64,
        head: Option<String>,
        /// The number that the answer returns in [`MergeOrigin::Operator`](super::MergeOrigin::Operator).
        request: u64,
    },
    MergePull {
        /// The page that asks.
        task: TaskKey,
        repository: String,
        pull_number: u64,
        head: String,
        method: String,
    },
    RunAction {
        run_id: String,
        action: RunActionKind,
    },
    RunAgainUnchanged {
        loaded: Option<crate::api::types::EditAndRetryRequest>,
        item_key: Option<String>,
        run_id: String,
        /// The project that the new run opens in.
        project: Option<String>,
        open_on_claim: bool,
    },
    Intervene {
        run_id: String,
        attempt_id: String,
        target: Option<InterventionTarget>,
        action: InterveneKind,
        /// Answers with `TaskReviewSent` instead of the events of the run page.
        review_request: Option<u64>,
    },
    ToggleLoopPause {
        loop_name: String,
        pause: bool,
    },
    ReadAttachments {
        request: u64,
        paths: Vec<PathBuf>,
    },
    DownloadAttachment {
        conversation_id: String,
        file: Attachment,
        destination: Option<PathBuf>,
    },
    CreateConversation {
        uploads: Uploads,
        project: Option<String>,
        title: Option<String>,
        anchor: Option<ConversationAnchorPayload>,
        body: String,
        /// Where the turns run. `None` is the instance.
        place: Option<PlaceChoice>,
        origin: ConversationCreateOrigin,
    },
    SendConversationMessage {
        review_request: Option<u64>,
        uploads: Uploads,
        conversation_id: String,
        body: String,
        /// Where this turn and the later ones run. `None` keeps the conversation's place.
        place: Option<PlaceChoice>,
    },
    /// Runs a turn that waits for a computer on the instance.
    MoveTurnToInstance {
        conversation_id: String,
        turn_id: String,
    },
    /// Sends the message of a failed turn again, to run at `place`.
    RunTurnAgain {
        conversation_id: String,
        turn_id: String,
        body: Value,
        format: String,
        place: PlaceChoice,
    },
    /// Changes this computer, without the instance.
    Computer(ComputerCommand),
    /// Removes one of the member's computers from the instance.
    RemoveComputer {
        id: String,
    },
    /// Renames one of the member's computers on the instance.
    RenameComputer {
        id: String,
        name: String,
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
    /// Archives a conversation for the current member, or returns it to their lists.
    SetConversationArchived {
        conversation_id: String,
        archived: bool,
    },
    LoadOwnerAvatar {
        owner: String,
    },
    SaveSetupIdentity {
        identity: String,
    },
    RestoreSetup {
        credentials: String,
    },
    ReplaceSetupApp,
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
    CloseRunStatistics,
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
    CheckConfigurationDraft {
        request: String,
        kind: String,
        identifier: String,
        draft: crate::api::types::ConfigurationDraft,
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
    CheckUpgrade,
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
        request_id: u64,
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
    /// Saves the other channel than the one chosen last and follows it, without a confirmation. Two
    /// quick toggles end on the first channel.
    ToggleUpdateChannel,
    Shutdown,
}
