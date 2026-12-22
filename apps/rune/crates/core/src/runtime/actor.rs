//! Main background Tokio actor loop, command dispatch, and SSE invalidation routing.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

use crate::api::client::{ApiError, UsineClient};
use crate::api::types::ChangeNotice;
use crate::commands::{
    AppCommand, BackendEvent, ConfigSection, ConfigurationWriteError, EventSink, ServerPhase,
    ServerSnapshot, TaskKey, TaskValidator,
};
use crate::config::{
    ConfigError, DesktopPaths, LaunchOptions, PersistedConfig, lane_fold_key, resolve_instance_dir,
};
use crate::keychain::SecretStore;
use crate::runtime::ActorStartConfig;
use crate::runtime::browser_auth::PendingBrowserAuth;
use crate::runtime::connections::{ActiveTarget, VerifiedVersion, resolve_initial_target};
use crate::runtime::fetch::{
    ActiveView, FetchCtx, InternalEvent, RevisionsFilter, build_avatar_http_client,
    fetch_owner_avatar, is_valid_github_owner,
};
use crate::runtime::invalidation::{RefreshPlan, plan_invalidation};
use crate::runtime::mutations::run_action_label;
use crate::runtime::refresh::{RefreshCoordinator, RefreshSlot, RefreshSource, SlotOptions};
use crate::runtime::setup_flow::PendingSetupManifest;
use crate::runtime::updates::UpdaterHandle;
#[cfg(test)]
use crate::runtime::updates::UpdaterTestOverride;
use crate::server::{CrashWindow, ManagedServer};
use crate::walkthrough::WalkthroughReviewState;

const SSE_COALESCE_WINDOW: std::time::Duration = std::time::Duration::from_millis(250);

struct InFlightReviewSave {
    active_seq: u64,
    pending: Option<(u64, WalkthroughReviewState)>,
}

/// Per-`(run_id, name)` serializer and latest-wins coalescer for walkthrough review saves.
#[derive(Default)]
pub(super) struct ReviewSaveQueue {
    in_flight: HashMap<(String, String), InFlightReviewSave>,
}

impl ReviewSaveQueue {
    pub(super) fn enqueue(
        &mut self,
        run_id: &str,
        name: &str,
        seq: u64,
        state: WalkthroughReviewState,
    ) -> Option<(u64, WalkthroughReviewState)> {
        let key = (run_id.to_owned(), name.to_owned());
        if let Some(slot) = self.in_flight.get_mut(&key) {
            if seq >= slot.active_seq
                && slot
                    .pending
                    .as_ref()
                    .is_none_or(|(queued_seq, _)| seq >= *queued_seq)
            {
                slot.pending = Some((seq, state));
            }
            None
        } else {
            self.in_flight.insert(
                key,
                InFlightReviewSave {
                    active_seq: seq,
                    pending: None,
                },
            );
            Some((seq, state))
        }
    }

    pub(super) fn complete(
        &mut self,
        run_id: &str,
        name: &str,
    ) -> Option<(u64, WalkthroughReviewState)> {
        let key = (run_id.to_owned(), name.to_owned());
        let next = self.in_flight.get_mut(&key).and_then(|slot| {
            let pending = slot.pending.take()?;
            slot.active_seq = pending.0;
            Some(pending)
        });
        if next.is_none() {
            self.in_flight.remove(&key);
        }
        next
    }

    pub(super) fn remove(&mut self, run_id: &str, name: &str) {
        self.in_flight.remove(&(run_id.to_owned(), name.to_owned()));
    }

    pub(super) fn clear_and_drain(&mut self) -> Vec<(String, String, u64)> {
        self.in_flight
            .drain()
            .map(|((run_id, name), slot)| {
                let latest_seq = slot
                    .pending
                    .map_or(slot.active_seq, |(pending_seq, _)| pending_seq);
                (run_id, name, latest_seq)
            })
            .collect()
    }
}

#[allow(clippy::too_many_arguments)]
fn spawn_review_save_task<F, Fut>(
    generation: Arc<AtomicU64>,
    my_gen: u64,
    sink: Arc<dyn EventSink>,
    internal_tx: mpsc::UnboundedSender<InternalEvent>,
    run_id: String,
    name: String,
    seq: u64,
    state: WalkthroughReviewState,
    persist: F,
) where
    F: FnOnce(String, String, WalkthroughReviewState) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = Option<String>> + Send + 'static,
{
    tokio::spawn(async move {
        let error = persist(run_id.clone(), name.clone(), state).await;
        if generation.load(Ordering::Acquire) == my_gen {
            sink.emit(BackendEvent::WalkthroughReviewSaved {
                run_id: run_id.clone(),
                name: name.clone(),
                seq,
                error,
            });
            if internal_tx
                .send(InternalEvent::WalkthroughReviewSaveDone {
                    generation: my_gen,
                    run_id,
                    name,
                })
                .is_err()
            {
                debug!("Runtime actor internal channel closed after walkthrough review save");
            }
        }
    });
}

pub(super) enum BootOutcome {
    Started,
    Failed,
    SwitchInstance(PathBuf),
    RebootActiveTarget,
    Shutdown,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum InitialReads {
    WithOverview,
    AfterOverview,
}

pub(super) struct RuntimeActor {
    pub(super) options: LaunchOptions,
    pub(super) paths: DesktopPaths,
    pub(super) persisted: PersistedConfig,
    pub(super) secret_store: Arc<dyn SecretStore>,
    pub(super) client_version: String,
    pub(super) client_contract: Option<&'static str>,
    pub(super) supported_api_major: Option<u64>,
    pub(super) active_target: ActiveTarget,
    pub(super) instance_dir: PathBuf,
    pub(super) sink: Arc<dyn EventSink>,
    pub(super) active_pid: Arc<AtomicU32>,
    pub(super) generation: Arc<AtomicU64>,
    pub(super) server: Option<ManagedServer>,
    pub(super) client: Option<Arc<UsineClient>>,
    pub(super) snapshot: ServerSnapshot,
    pub(super) crash_window: CrashWindow,
    pub(super) sse_shutdown: Option<watch::Sender<bool>>,
    pub(super) sse_task: Option<JoinHandle<()>>,
    pub(super) seen_initial_sse_reset: bool,
    pub(super) had_sse_disconnect: bool,
    pub(super) active_view: ActiveView,
    pub(super) internal_tx: mpsc::UnboundedSender<InternalEvent>,
    pub(super) allow_volatile_fallback: bool,
    pub(super) bootstrap_member_absent: bool,
    pub(super) provider_login_polling: bool,
    pub(super) url_scheme_registered: bool,
    pub(super) verified_version: Option<VerifiedVersion>,
    pub(super) remote_pool: crate::api::client::RemotePool,
    pub(super) browser_auth_seq: u64,
    pub(super) pending_browser_auth: Option<PendingBrowserAuth>,
    pub(super) setup_manifest_seq: u64,
    pub(super) pending_setup_manifest: Option<PendingSetupManifest>,
    pub(super) setup_needs_installation: bool,
    pub(super) last_setup_tag: Option<String>,
    pub(super) pending_loop_checks: HashMap<String, JoinHandle<()>>,
    pub(super) review_saves: ReviewSaveQueue,
    pub(super) refreshes: RefreshCoordinator,
    pending_sse_plan: refresh::RefreshBatch,
    pub(super) sse_flush_deadline: Option<tokio::time::Instant>,
    pub(super) overview_loaded: bool,
    pub(super) initial_reads: Option<InitialReads>,
    pub(super) avatar_client: Option<reqwest::Client>,
    pub(super) in_flight_avatars: HashSet<String>,
    pub(super) config_save_in_flight: usize,
    pub(super) deferred_commands: VecDeque<AppCommand>,
    pub(super) headless: bool,
    pub(super) updater: Option<UpdaterHandle>,
    #[cfg(test)]
    pub(super) preconnected_local: Option<(String, String)>,
    #[cfg(test)]
    pub(super) updater_override: Option<UpdaterTestOverride>,
}

pub(crate) async fn run_actor(
    config: ActorStartConfig,
    mut cmd_rx: mpsc::UnboundedReceiver<AppCommand>,
    active_pid: Arc<AtomicU32>,
) {
    let mut allow_volatile_fallback = false;
    let paths = match config.paths_override {
        Some(paths) => paths,
        None => DesktopPaths::discover().unwrap_or_else(|err| {
            warn!(error = %err, "Platform directories unavailable; falling back to temp directory");
            allow_volatile_fallback = true;
            let root = std::env::temp_dir().join("usine-rune");
            DesktopPaths::from_roots(
                root.join("config"),
                root.join("cache"),
                root.join("data"),
                root.join("instance"),
            )
        }),
    };
    let mut persisted = PersistedConfig::load_or_default(&paths.config_file);
    #[cfg_attr(not(test), allow(unused_mut))]
    let mut active_target = resolve_initial_target(&config.options, &mut persisted, &paths);
    #[cfg(test)]
    if matches!(active_target, ActiveTarget::None) && config.preconnected_local.is_some() {
        active_target = ActiveTarget::Local {
            connection_id: None,
            instance_dir: paths.default_instance_dir.clone(),
        };
    }
    let instance_dir = match &active_target {
        ActiveTarget::Local { instance_dir, .. } => instance_dir.clone(),
        _ => resolve_instance_dir(&config.options, &persisted, &paths),
    };
    let (internal_tx, mut internal_rx) = mpsc::unbounded_channel();

    let mut initial_view = ActiveView::default();
    for (key, folded) in &persisted.folded_lanes {
        if !*folded && let Some((proj, lane_id)) = key.split_once('/') {
            initial_view
                .unfolded_lanes
                .insert((proj.to_owned(), lane_id.to_owned()));
        }
    }

    let setup_poll_interval = config.setup_poll_interval;
    let mut actor = RuntimeActor {
        options: config.options,
        paths,
        persisted,
        secret_store: config.secret_store,
        client_version: config.client_version,
        client_contract: config.client_contract,
        supported_api_major: config.supported_api_major,
        active_target,
        instance_dir: instance_dir.clone(),
        sink: config.sink,
        active_pid,
        generation: Arc::new(AtomicU64::new(0)),
        server: None,
        client: None,
        snapshot: ServerSnapshot::idle(instance_dir),
        crash_window: CrashWindow::default(),
        sse_shutdown: None,
        sse_task: None,
        seen_initial_sse_reset: false,
        had_sse_disconnect: false,
        active_view: initial_view,
        internal_tx,
        allow_volatile_fallback,
        bootstrap_member_absent: false,
        provider_login_polling: false,
        url_scheme_registered: false,
        verified_version: None,
        remote_pool: Default::default(),
        browser_auth_seq: 0,
        pending_browser_auth: None,
        setup_manifest_seq: 0,
        pending_setup_manifest: None,
        setup_needs_installation: false,
        last_setup_tag: None,
        pending_loop_checks: HashMap::new(),
        review_saves: ReviewSaveQueue::default(),
        refreshes: RefreshCoordinator::default(),
        pending_sse_plan: Default::default(),
        sse_flush_deadline: None,
        overview_loaded: false,
        initial_reads: None,
        avatar_client: None,
        in_flight_avatars: HashSet::new(),
        config_save_in_flight: 0,
        deferred_commands: VecDeque::new(),
        headless: config.headless,
        updater: None,
        #[cfg(test)]
        preconnected_local: config.preconnected_local,
        #[cfg(test)]
        updater_override: config.updater_override,
    };

    actor.emit_snapshot();
    actor.emit_connections_updated();
    actor.sink.emit(BackendEvent::PreferencesLoaded {
        reader: crate::config::ReaderMemory::load(&actor.paths.data_dir),
        folded_lanes: actor.persisted.folded_lanes.clone(),
        folded_sidebar: actor.persisted.folded_sidebar.clone(),
    });
    actor.load_operator_config();
    actor.start_updater();

    if !actor.boot_loop(0, &mut cmd_rx).await {
        actor.shutdown().await;
        return;
    }

    let mut setup_poll_tick = tokio::time::interval(setup_poll_interval);
    setup_poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut config_write_poll_tick = tokio::time::interval(std::time::Duration::from_millis(750));
    config_write_poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        while let Some(cmd) = actor.deferred_commands.pop_front() {
            if !actor.handle_command(cmd, &mut cmd_rx).await {
                actor.shutdown().await;
                return;
            }
        }
        let hover_deadline = actor
            .refreshes
            .hover
            .as_ref()
            .map(|(_, deadline)| *deadline);
        let deadline = actor.next_refresh_deadline();
        let refresh_timer = async {
            match deadline {
                Some(deadline) => tokio::time::sleep_until(deadline).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            maybe_cmd = cmd_rx.recv() => {
                let Some(cmd) = maybe_cmd else {
                    info!("Command channel closed; shutting down runtime actor");
                    break;
                };
                if !actor.handle_command(cmd, &mut cmd_rx).await {
                    break;
                }
            }
            maybe_internal = internal_rx.recv() => {
                if let Some(ev) = maybe_internal
                    && !actor.handle_internal(ev, &mut cmd_rx).await
                {
                    break;
                }
            }
            () = wait_for_hover(hover_deadline) => actor.prefetch_hovered(),
            () = refresh_timer => {
                actor.flush_due_refreshes();
            }
            () = wait_for_termination_signal() => {
                info!("Received OS termination signal; shutting down managed local server");
                break;
            }
            _ = setup_poll_tick.tick(), if actor.should_poll_setup_or_providers() => {
                actor.on_setup_poll_tick();
            }
            _ = config_write_poll_tick.tick(), if actor.config_save_in_flight > 0 => {
                if let Some(ctx) = actor.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.poll_configuration_writes().await;
                    });
                }
            }
            exit = wait_for_server_exit(&mut actor.server) => {
                actor.handle_unexpected_exit(exit).await;
            }
        }
    }

    actor.shutdown().await;
}

async fn wait_for_hover(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

async fn wait_for_termination_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigint = signal(SignalKind::interrupt()).ok();
        let mut sigterm = signal(SignalKind::terminate()).ok();
        match (sigint.as_mut(), sigterm.as_mut()) {
            (Some(i), Some(t)) => {
                tokio::select! {
                    _ = i.recv() => {}
                    _ = t.recv() => {}
                }
            }
            (Some(i), None) => {
                let _ = i.recv().await;
            }
            (None, Some(t)) => {
                let _ = t.recv().await;
            }
            (None, None) => std::future::pending::<()>().await,
        }
    }
    #[cfg(not(unix))]
    {
        if let Err(err) = tokio::signal::ctrl_c().await {
            tracing::warn!(error = %err, "Failed to listen for Ctrl+C");
            std::future::pending::<()>().await;
        }
    }
}

async fn wait_for_server_exit(
    server: &mut Option<ManagedServer>,
) -> std::io::Result<std::process::ExitStatus> {
    match server.as_mut() {
        Some(running) => running.wait_for_exit().await,
        None => std::future::pending().await,
    }
}

impl RuntimeActor {
    pub(super) fn current_gen(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    pub(super) fn bump_gen(&mut self) -> u64 {
        let next = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.clear_in_flight_review_saves();
        self.clear_refresh_state();
        next
    }

    pub(super) fn clear_refresh_state(&mut self) {
        self.refreshes.clear();
        self.active_view.task_validator = None;
        self.active_view.run_last_seq = None;
        self.active_view.clear_task_pulls();
        self.pending_sse_plan = Default::default();
        self.sse_flush_deadline = None;
        self.overview_loaded = false;
        self.initial_reads = None;
        self.config_save_in_flight = 0;
    }

    pub(super) fn clear_in_flight_review_saves(&mut self) {
        for (run_id, name, seq) in self.review_saves.clear_and_drain() {
            self.sink.emit(BackendEvent::WalkthroughReviewSaved {
                run_id,
                name,
                seq,
                error: Some("Local server is not running".to_owned()),
            });
        }
    }

    fn enqueue_walkthrough_review_save(
        &mut self,
        run_id: String,
        name: String,
        seq: u64,
        state: WalkthroughReviewState,
    ) {
        let Some(ctx) = self.fetch_ctx() else {
            self.sink.emit(BackendEvent::WalkthroughReviewSaved {
                run_id,
                name,
                seq,
                error: Some("Local server is not running".to_owned()),
            });
            return;
        };

        if let Some((dispatch_seq, dispatch_state)) =
            self.review_saves.enqueue(&run_id, &name, seq, state)
        {
            Self::spawn_walkthrough_review_save(ctx, run_id, name, dispatch_seq, dispatch_state);
        }
    }

    fn on_walkthrough_review_save_done(&mut self, run_id: String, name: String) {
        let Some((next_seq, next_state)) = self.review_saves.complete(&run_id, &name) else {
            return;
        };
        if let Some(ctx) = self.fetch_ctx() {
            Self::spawn_walkthrough_review_save(ctx, run_id, name, next_seq, next_state);
        } else {
            self.review_saves.remove(&run_id, &name);
            self.sink.emit(BackendEvent::WalkthroughReviewSaved {
                run_id,
                name,
                seq: next_seq,
                error: Some("Local server is not running".to_owned()),
            });
        }
    }

    fn spawn_walkthrough_review_save(
        ctx: FetchCtx,
        run_id: String,
        name: String,
        seq: u64,
        state: WalkthroughReviewState,
    ) {
        let generation = Arc::clone(&ctx.generation);
        let my_gen = ctx.my_gen;
        let sink = Arc::clone(&ctx.sink);
        let internal_tx = ctx.internal_tx.clone();
        spawn_review_save_task(
            generation,
            my_gen,
            sink,
            internal_tx,
            run_id,
            name,
            seq,
            state,
            move |run_id, name, state| async move {
                ctx.save_walkthrough_review(&run_id, &name, seq, &state)
                    .await
            },
        );
    }

    pub(super) fn emit_snapshot(&self) {
        self.sink
            .emit(BackendEvent::ServerStatusChanged(self.snapshot.clone()));
    }

    pub(super) fn fetch_ctx(&self) -> Option<FetchCtx> {
        let client = self.client.as_ref()?;
        Some(FetchCtx {
            reads: self.refreshes.reads.clone(),
            client: Arc::clone(client),
            sink: Arc::clone(&self.sink),
            generation: Arc::clone(&self.generation),
            my_gen: self.current_gen(),
            internal_tx: self.internal_tx.clone(),
            allow_member_upgrade: !self.bootstrap_member_absent && !client.is_remote(),
        })
    }

    fn earlier_transcript_unavailable(&self, run_id: String, attempt_id: String, before: u64) {
        warn!(%run_id, %attempt_id, before, "Cannot load earlier transcript without a server");
        self.sink.emit(BackendEvent::EarlierTranscriptFailed {
            run_id,
            attempt_id,
            before,
            error: "Server is not running".to_owned(),
        });
    }

    pub(super) fn record_view_intent(&mut self, cmd: &AppCommand) {
        match cmd {
            AppCommand::WindowVisible(visible) => self.refreshes.hidden = !visible,
            AppCommand::EnterOverview => {
                self.active_view.enter_overview();
            }
            AppCommand::SelectProject(p) => {
                self.active_view.enter_project(p.clone(), false);
            }
            AppCommand::SelectProjectFull(p) => {
                self.active_view.enter_project(p.clone(), true);
            }
            AppCommand::LoadProject { .. }
            | AppCommand::LoadConfiguration
            | AppCommand::RefreshConversations => {}
            AppCommand::LoadFoldedLane { project, lane, .. } => {
                self.active_view
                    .unfolded_lanes
                    .insert((project.clone(), lane.clone()));
            }
            AppCommand::SaveReaderMemory(memory) => {
                if let Err(error) = memory.save(&self.paths.data_dir) {
                    warn!(%error, "Failed to save run reading positions");
                }
            }
            AppCommand::SetLaneFolded {
                project,
                lane_id,
                folded,
            } => {
                self.persist_lane_folded(project, lane_id, *folded);
            }
            AppCommand::SetSidebarFolded { key, folded } => {
                self.persist_sidebar_folded(key.clone(), *folded);
            }
            AppCommand::ReloadConfig => self.load_operator_config(),
            AppCommand::OpenTask {
                repository, number, ..
            } => {
                self.active_view.enter_task(TaskKey {
                    repository: repository.clone(),
                    number: *number,
                });
            }
            AppCommand::CloseTaskReview => self.active_view.task_review = None,
            AppCommand::SetTaskReviewConversation(id) => {
                if let Some(read) = &mut self.active_view.task_review {
                    read.conversation_id.clone_from(id);
                }
            }
            AppCommand::CloseTask => {
                self.active_view.task = None;
                self.active_view.task_validator = None;
                self.active_view.task_review = None;
            }
            AppCommand::LoadEarlierTranscript {
                run_id,
                attempt_id,
                before,
            } => {
                self.earlier_transcript_unavailable(run_id.clone(), attempt_id.clone(), *before);
            }
            AppCommand::OpenRun { run_id, .. } => {
                self.active_view.run_id = Some(run_id.clone());
                self.active_view.run_last_seq = None;
            }
            AppCommand::CloseRun => {
                self.active_view.run_id = None;
                self.active_view.run_last_seq = None;
            }
            AppCommand::OpenLoops => self.active_view.enter_loops(None),
            AppCommand::FetchFlowProject { project } => {
                self.active_view.enter_loops(Some(project.clone()));
            }
            AppCommand::OpenConversations => self.active_view.enter_conversations(),
            AppCommand::SelectConversation(id) => {
                self.active_view.conversation_id = Some(id.clone());
                self.active_view.conversation_next_event = 0;
            }
            AppCommand::OpenSetup => self.active_view.enter_setup(),
            AppCommand::EnterConfigSection { section } => {
                self.active_view.enter_config_section(section.clone());
            }
            AppCommand::LoadStatistics { window } => {
                self.active_view.statistics_window = *window;
                self.active_view.statistics_active = true;
            }
            AppCommand::CloseRunStatistics => self.active_view.run_statistics_active = false,
            AppCommand::LoadRunStatistics { window } => {
                self.active_view.run_statistics_window = *window;
                self.active_view.run_statistics_active = true;
            }
            AppCommand::LoadConfigurationRevisions {
                project,
                kind,
                identifier,
                before,
            } if before.is_none() => {
                self.active_view.revisions_filter = RevisionsFilter {
                    project: project.clone(),
                    kind: kind.clone(),
                    identifier: identifier.clone(),
                };
            }
            _ => {}
        }
    }

    /// Reads the operator's own settings from the file, which they edit while the app runs.
    pub(super) fn load_operator_config(&self) {
        let path = &self.paths.config_file;
        let config = match PersistedConfig::load(path) {
            Ok(config) => {
                info!(path = %path.display(), "Read operator config");
                Ok(config.operator)
            }
            Err(error) => {
                warn!(path = %path.display(), %error, "Failed to read operator config");
                Err(match error {
                    ConfigError::Json { source, .. } => source.to_string(),
                    error => error.to_string(),
                })
            }
        };
        self.sink.emit(BackendEvent::OperatorConfigLoaded(config));
    }

    fn persist_sidebar_folded(&mut self, key: String, folded: bool) {
        self.persisted.set_sidebar_folded(key, folded);
        if let Err(err) = self.persisted.save(&self.paths.config_file) {
            warn!(
                path = %self.paths.config_file.display(),
                error = %err,
                "Failed to persist sidebar fold preference"
            );
        }
    }

    fn persist_lane_folded(&mut self, project: &str, lane_id: &str, folded: bool) {
        let key = lane_fold_key(project, lane_id);
        self.persisted.set_lane_folded(key, folded);
        if let Err(err) = self.persisted.save(&self.paths.config_file) {
            warn!(
                path = %self.paths.config_file.display(),
                error = %err,
                "Failed to persist lane fold preference"
            );
        }
        if folded {
            self.active_view
                .unfolded_lanes
                .remove(&(project.to_owned(), lane_id.to_owned()));
        }
    }
}

mod commands;
mod dispatch;
mod events;
mod refresh;
mod task;

#[cfg(test)]
mod tests;
