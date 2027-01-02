//! Application state, navigation routes, backend event reducer, and formatting helpers.

mod app;
mod app_settings;
mod attachments;
mod attention;
mod board;
mod catalog;
mod computers;
mod conversations;
mod destination;
mod dock_badge;
mod events;
mod experimental;
mod formatting;
mod hover_card;
pub(crate) mod login_item;
mod merge;
mod operations;
mod operator_config;
mod plugin_operations;
pub(crate) mod preview;
mod reader;
mod recent;
mod refresh;
pub(crate) mod review;
mod route;
mod row_menu;
mod run;
mod second_press;
mod settings;
mod sidebar;
mod task;
mod theme;
pub(crate) mod toasts_notify;
mod walkthrough_marks;
mod workspace;

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};

use rune::{El, Image, ImageCache, Provided, TextEdit, WindowHandle};
use rune_kit::diff::DiffState;
use rune_kit::shell::PaneState;
use rune_kit::{SelectState, ToastStack};
use tokio::sync::mpsc::UnboundedSender;

use usine_rune_core::api::types::{
    ApiVersions, AuthInfoView, ConfigurationCapabilitiesView, ConfigurationView,
    ConversationEventEntry, ConversationListEntry, ConversationStatusView, ConversationView,
    DeskView, FactoryOverview, InstanceCan, ModelCatalog, NeedView, PermissionGrant,
    PluginOperationView, PluginsView, ProjectView, ProviderStatusView, SetupIdentityRefusedRepo,
    SetupStateView,
};
use usine_rune_core::commands::{
    AppCommand, BrowserAuthState, InstanceUpgrade, LogLine, ReadError, ServerSnapshot,
    SetupManifestState, TokenView,
};
use usine_rune_core::config::{Experimental, SavedConnection};
use usine_rune_core::keychain::KeychainStatus;
use usine_rune_core::updater::UpdaterSnapshot;
use usine_rune_core::version_gate::VersionGateState;

use crate::commands::Commands;
use crate::plugins::PluginHost;
use crate::slots::Slots;
use crate::ui::shell::inspector::Inspector;

use crate::theme::UsineTheme;
use crate::ui::live_clock::LiveClockStore;
use crate::ui::overview::OriginCache;

pub use crate::ui::scenes::scenes;
pub use attachments::{Composer, DraftFiles};
pub use attention::{NeedAction, NeedStatus};
pub(crate) use attention::{may_approve, need_key, need_number};
pub use board::{
    BoardDragState, BoardMovePhase, BoardUiState, CardPlace, CardPlaces, FoldedLaneState,
    IssueDraft, IssueMenu, IssuePhase, LanePage, TaskRunHistoryCache, TrackedBoardMove,
};
pub(crate) use computers::AGENTS;
pub use computers::{
    AgentHelp, BrainChange, ComputersState, ControlHost, PlaceControl, PlaceId, PlaceOption,
    SupervisorPart,
};
pub use conversations::{
    ConversationFilter, ConversationList, ConversationPanelState, ConversationPanelView,
    ConversationUiState, ScopeFilter,
};
pub use destination::{ConversationTarget, Destination, PendingLeave, SwitchedIn};
pub use formatting::{
    age_label, clock_label, clock_seconds_label, day_time_label, duration_label_web, format_cost,
    format_duration_ms, format_int, format_tokens, full_time_label, machine_provider_label,
    relative_time,
};
pub(crate) use formatting::{ago_label, group_digits, relative_time_at};
pub use hover_card::{CardKind, HoverCards};
pub use merge::{MergeCheck, MergeConfirmation, MergeOffer, MergeRefusal, merge_button_key};
pub use operations::{OperationCall, OperationStatus};
pub use plugin_operations::PluginOperationsRead;
pub use preview::TaskPreview;
pub use route::{Route, TabKey};
pub use row_menu::{
    CancelRunConfirm, MenuAnchor, PageList, RowItem, RowMenu, RowSubmenu, RunList, TaskList,
};
use run::Copied;
pub(crate) use run::Subject;
pub use run::{
    AskedFrom, AttemptCacheFingerprint, CancelQuestion, DisclosureState, OutlineSelection,
    ReaderDocumentCacheKey, RunDrawerState, RunDrawerTab, RunEditFormState, RunEditIntent,
    RunState,
};
pub(crate) use second_press::REACH;
pub use second_press::SecondPress;
pub use settings::{
    AccessUiState, ConfigCatalogState, CreateEntityStep, EditorSlot, EntityEditorState,
    HistoryUiState, MembersUiState, PendingConnectionSwitch, StatisticsBreakdownTab,
    StatisticsUiState, TokenOperationsEditMode, TokensUiState, UpgradeUiState, WorkersUiState,
};
pub use sidebar::{
    CONVERSATIONS, INSTANCE, PROJECTS, SidebarUiState, folded_project, project_fold_key,
};
pub use task::{
    BlobLoadCache, CachedFileDiff, Pending, PrCompareChoice, PrFilesCache, PrFilesKey,
    RunTextCache, StepOutputCache, TaskState, TaskTab, WalkthroughDiffMode, WalkthroughUiState,
    compute_cached_file_diff,
};
pub(crate) use theme::Themes;
pub use theme::UnknownTheme;
pub use toasts_notify::{TOAST_ERROR_SECS, TOAST_INFO_SECS, ToastPayload};
pub use walkthrough_marks::{MarksRead, OutputKey, WalkthroughMarks};
pub use workspace::{OpenIn, Side, Tab, TabId, Workspace};

#[derive(Default)]
pub enum SetupRead {
    #[default]
    Idle,
    Checking,
    Failed(String),
}

/// Lifecycle state of an asynchronous GitHub owner avatar image fetch/decode.
#[derive(Clone, Debug)]
pub enum OwnerAvatarEntry {
    Pending,
    Buffered(Vec<u8>),
    Ready(Image),
}

/// Complete client state owned by Rune's UI thread.
pub struct AppState {
    /// The theme that the window shows. The root of the view provides it, so that memoized content
    /// is built again when it changes.
    pub theme: Provided<UsineTheme>,
    pub(crate) themes: Themes,
    pub(crate) theme_select: SelectState,
    /// The experimental features that are on. The root of the view provides them, as it does the
    /// theme.
    pub(crate) experimental: Provided<Experimental>,
    pub cmd_tx: Option<UnboundedSender<AppCommand>>,
    pub avatar_cache: Option<ImageCache>,
    /// Images whose decode [`AppState::poll_decodes`] hasn't reported yet.
    pub(super) decoding: Vec<Image>,
    pub owner_avatars: HashMap<String, OwnerAvatarEntry>,
    pub server: ServerSnapshot,
    pub logs: Vec<LogLine>,
    pub log_base_seq: u64,
    pub show_logs_in_boot: bool,
    pub sse_live: bool,
    pub session_can: Option<InstanceCan>,
    pub session_permissions: Vec<PermissionGrant>,
    pub session_operations: Option<Vec<String>>,
    pub session_loaded: bool,
    pub sign_out_confirm_open: bool,
    pub signing_out: bool,
    pub signed_out: bool,
    pub connections: Vec<SavedConnection>,
    pub active_connection_id: Option<String>,
    pub running_connection_id: Option<String>,
    pub connections_loaded: bool,
    pub explicit_cli_target: bool,
    pub keychain_status: KeychainStatus,
    pub auth_info: Option<AuthInfoView>,
    pub version_gate: VersionGateState,
    pub instance_upgrade: InstanceUpgrade,
    pub browser_auth: BrowserAuthState,
    pub current_device_token: Option<TokenView>,
    pub setup_manifest: SetupManifestState,
    pub setup_identity_refusal: Option<Vec<SetupIdentityRefusedRepo>>,
    pub connections_modal_open: bool,
    pub updater: UpdaterSnapshot,
    pub updates_modal_open: bool,
    /// Whether **App settings** take the place of a screen without the shell.
    pub(crate) app_settings_cover: bool,
    pub renaming_connection_id: Option<String>,
    pub rename_connection_input: TextEdit,
    pub add_remote_origin: TextEdit,
    pub add_remote_name: TextEdit,
    pub add_remote_error: Option<String>,
    pub setup_credentials: TextEdit,
    pub setup_read: SetupRead,
    pub setup_runtime_running: Option<bool>,
    pub confirming_replacement: Option<serde_json::Value>,
    pub setup_app_name: TextEdit,
    pub setup_app_org: TextEdit,
    pub last_opened_auth_url: Option<String>,
    pub last_opened_setup_url: Option<String>,
    pending_incoming_urls: Vec<String>,
    pub sidebar: PaneState,
    pub sidebar_ui: SidebarUiState,
    pub inspector: Inspector,
    /// The page on screen.
    pub route: Route,
    pub workspace: Workspace,
    /// What the dialog about unsaved edits holds back.
    pub leave_guard: Option<PendingLeave>,
    pub overview: Option<FactoryOverview>,
    pub desk: DeskView,
    /// Lightweight `X-Usine-View: board` project projections (used by Board and metadata lookups).
    pub projects: HashMap<String, ProjectView>,
    pub project_error: Option<ReadError>,
    /// Complete `X-Usine-View: full` project projections (used by Tasks and reference chips so
    /// board-only SSE refreshes never wipe folded/settled tasks).
    pub projects_full: HashMap<String, ProjectView>,
    pub folded_lanes: HashMap<(String, String), FoldedLaneState>,
    pub expanded_history_lanes: HashSet<String>,
    pub lane_move_open: Option<String>,
    pub board_ui: BoardUiState,
    reader_memory: usine_rune_core::config::ReaderMemory,
    recent: recent::Recent,
    /// The review marks of each walkthrough that a page has.
    pub walkthrough_marks: HashMap<OutputKey, WalkthroughMarks>,
    /// The number of the last read of review marks. It only grows, also when the marks are gone.
    last_marks_read: u64,
    pub active_task: Option<TaskState>,
    pub active_run: Option<RunState>,
    pub run_drawer: Option<RunDrawerState>,
    pub need_details_id: Option<String>,
    attention_first_seen: HashMap<String, String>,
    /// The active and the dismissed entries of a read that arrived before the first Overview.
    early_attention: Option<(Vec<NeedView>, Vec<NeedView>)>,
    /// The runs whose approval the server confirmed. No read brings back their approval entries.
    approved_runs: HashSet<String>,
    pub notification_tray_open: bool,
    pub pending_needs: Vec<NeedAction>,
    /// Why the last approval of an entry failed, by the key of the entry.
    approval_refusals: HashMap<String, String>,
    pub hover_cards: HoverCards,
    run_id_copied: Option<Copied>,
    pub tray_confirm_cancel: Option<String>,
    pub overview_confirm_cancel: Option<String>,
    pub row_menu: Option<RowMenu>,
    pub cancel_run_confirm: Option<CancelRunConfirm>,
    pub configuration: Option<ConfigurationView>,
    pub capabilities: ConfigurationCapabilitiesView,
    pub capabilities_revision: u64,
    /// The models and options that the forms and the composer suggest.
    pub model_catalog: ModelCatalog,
    /// Whether the first read of [`Self::model_catalog`] hasn't ended. A failed read ends it too.
    pub model_catalog_pending: bool,
    /// Changes with what [`Self::reference_catalog`] reads.
    pub(super) catalog_revision: u64,
    pub server_versions: Option<ApiVersions>,
    pub plugins: Option<PluginsView>,
    pub plugins_loading: bool,
    pub plugins_error: Option<String>,
    pub plugin_preflight_busy: HashSet<String>,
    pub plugin_operations: Vec<PluginOperationView>,
    pub plugin_operations_read: PluginOperationsRead,
    pub pending_operation_confirm: Option<OperationCall>,
    /// Whether [`Self::pending_operation_confirm`] is a button of an entry that needs attention.
    /// Then it closes with the entry.
    confirms_need: bool,
    pub(crate) operations: operations::Operations,
    review_requests: rune::machine::Seq,
    merge_requests: rune::machine::Seq,
    pub diff_comments: review::comments::DiffComments,
    pub agents: Vec<String>,
    pub refresh: refresh::RefreshStatus,
    pub loops_ui: crate::ui::loops::LoopsUiState,
    pub statistics: StatisticsUiState,
    pub entity_editor: EntityEditorState,
    pub history_ui: HistoryUiState,
    pub workers_ui: WorkersUiState,
    pub members_ui: MembersUiState,
    pub access_ui: AccessUiState,
    pub upgrade_ui: UpgradeUiState,
    pub tokens_ui: TokensUiState,
    pub config_catalog: ConfigCatalogState,
    pub conversation_status: Option<ConversationStatusView>,
    pub conversations: Vec<ConversationListEntry>,
    pub active_conversation: Option<ConversationView>,
    pub conversation_events: HashMap<String, Vec<ConversationEventEntry>>,
    pub conversation_panel: ConversationPanelState,
    pub conversation_ui: ConversationUiState,
    pub computers: ComputersState,
    pub composer_input: TextEdit,
    pub new_conversation_input: TextEdit,
    pub creating_conversation: bool,
    pub preloaded_reference_projects: HashSet<String>,
    pub preloaded_configuration: bool,
    pub setup: Option<SetupStateView>,
    pub providers: Option<ProviderStatusView>,
    pub providers_error: Option<String>,
    pub api_key_inputs: HashMap<String, TextEdit>,
    pub provider_code_input: TextEdit,
    /// The text filter of each project's **Tasks**.
    pub tasks_filter: HashMap<String, TextEdit>,
    pub tasks_repository_filter: HashMap<String, String>,
    pub tasks_pool_popover: Option<String>,
    pub commands: Commands,
    pub desktop_plugins: PluginHost,
    pub slots: Slots,
    pub palette_open: bool,
    pub palette_query: TextEdit,
    pub palette_index: usize,
    pub error_banner: Option<String>,
    /// Why changes are not being saved to `config.json`.
    pub config_error: Option<String>,
    pub toast_stack: ToastStack<ToastPayload>,
    pub last_clock: f64,
    pub second_press: SecondPress,
    pub toast_wake_dirty: bool,
    toast_hovered_ids: HashSet<u64>,
    toast_focused_ids: HashSet<u64>,
    pub notified_attention_ids: HashSet<String>,
    pub attention_seeded: bool,
    pub frame_remembered: bool,
    pub is_scene_fixture: bool,
    /// Fills the window in place of the app, for a scene that isn't one of its pages.
    pub(crate) scene_page: Option<fn(&AppState) -> El>,
    pub(crate) desk_loaded: bool,
    window: Option<WindowHandle>,
    dock_badge: dock_badge::DockBadge,
    pub(crate) menu_bar: crate::menu_bar::MenuBar,
    login_item: login_item::LoginItem,
    notifier: toasts_notify::Notifier,
    pub dismissed_expanded: bool,
    pub tray_dismissed_expanded: bool,
    pub live_clocks: LiveClockStore,
    pub(crate) overview_origins: OriginCache,
    pub deterministic_now_ms: Option<i64>,
    pub(crate) empty_diff_state: DiffState,
}
