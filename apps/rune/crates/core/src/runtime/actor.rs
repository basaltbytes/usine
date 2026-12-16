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
    ServerSnapshot, TaskKey,
};
use crate::config::{
    DesktopPaths, LaunchOptions, PersistedConfig, lane_fold_key, resolve_instance_dir,
};
use crate::keychain::SecretStore;
use crate::runtime::ActorStartConfig;
use crate::runtime::browser_auth::PendingBrowserAuth;
use crate::runtime::connections::{ActiveTarget, VerifiedVersion, resolve_initial_target};
use crate::runtime::setup_flow::PendingSetupManifest;
use crate::runtime::fetch::{
    ActiveView, FetchCtx, InternalEvent, RevisionsFilter, build_avatar_http_client,
    fetch_owner_avatar, is_valid_github_owner,
};
use crate::runtime::invalidation::{RefreshPlan, plan_invalidation};
use crate::runtime::mutations::run_action_label;
use crate::runtime::refresh::{RefreshCoordinator, RefreshSlot, SlotOptions};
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
    pub(super) browser_auth_seq: u64,
    pub(super) pending_browser_auth: Option<PendingBrowserAuth>,
    pub(super) setup_manifest_seq: u64,
    pub(super) pending_setup_manifest: Option<PendingSetupManifest>,
    pub(super) setup_needs_installation: bool,
    pub(super) last_setup_tag: Option<String>,
    pub(super) pending_loop_checks: HashMap<String, JoinHandle<()>>,
    pub(super) review_saves: ReviewSaveQueue,
    pub(super) refreshes: RefreshCoordinator,
    pub(super) pending_sse_plan: Option<RefreshPlan>,
    pub(super) sse_flush_deadline: Option<tokio::time::Instant>,
    pub(super) overview_loaded: bool,
    pub(super) initial_load_pending: bool,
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
        if !*folded
            && let Some((proj, lane_id)) = key.split_once('/')
        {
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
        browser_auth_seq: 0,
        pending_browser_auth: None,
        setup_manifest_seq: 0,
        pending_setup_manifest: None,
        setup_needs_installation: false,
        last_setup_tag: None,
        pending_loop_checks: HashMap::new(),
        review_saves: ReviewSaveQueue::default(),
        refreshes: RefreshCoordinator::default(),
        pending_sse_plan: None,
        sse_flush_deadline: None,
        overview_loaded: false,
        initial_load_pending: false,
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
        folded_lanes: actor.persisted.folded_lanes.clone(),
    });
    actor.start_updater();

    if !actor.boot_loop(0, &mut cmd_rx).await {
        actor.shutdown().await;
        return;
    }

    let mut setup_poll_tick = tokio::time::interval(setup_poll_interval);
    setup_poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut config_write_poll_tick =
        tokio::time::interval(std::time::Duration::from_millis(750));
    config_write_poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        while let Some(cmd) = actor.deferred_commands.pop_front() {
            if !actor.handle_command(cmd, &mut cmd_rx).await {
                actor.shutdown().await;
                return;
            }
        }
        let sse_flush_fut = async {
            match actor.sse_flush_deadline {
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
            () = sse_flush_fut => {
                actor.flush_pending_sse_plan();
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
        let _ = tokio::signal::ctrl_c().await;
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
        self.pending_sse_plan = None;
        self.sse_flush_deadline = None;
        self.overview_loaded = false;
        self.initial_load_pending = false;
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
            client: Arc::clone(client),
            sink: Arc::clone(&self.sink),
            generation: Arc::clone(&self.generation),
            my_gen: self.current_gen(),
            internal_tx: self.internal_tx.clone(),
            allow_member_upgrade: !self.bootstrap_member_absent && !client.is_remote(),
        })
    }

    pub(super) fn record_view_intent(&mut self, cmd: &AppCommand) {
        match cmd {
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
            AppCommand::SetLaneFolded {
                project,
                lane_id,
                folded,
            } => {
                self.persist_lane_folded(project, lane_id, *folded);
            }
            AppCommand::OpenTask { repository, number } => {
                self.active_view.enter_task(TaskKey {
                    repository: repository.clone(),
                    number: *number,
                });
            }
            AppCommand::CloseTask => {
                self.active_view.task = None;
            }
            AppCommand::OpenRun { run_id } => {
                self.active_view.run_id = Some(run_id.clone());
                self.active_view.run_last_seq = 0;
            }
            AppCommand::CloseRun => {
                self.active_view.run_id = None;
                self.active_view.run_last_seq = 0;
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

    async fn handle_command(
        &mut self,
        cmd: AppCommand,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> bool {
        match cmd {
            AppCommand::Shutdown => return false,
            AppCommand::SwitchInstance(new_dir) => {
                self.prepare_switch_instance(new_dir).await;
                return self.boot_loop(0, cmd_rx).await;
            }
            AppCommand::RetryServer | AppCommand::RestartServer => {
                info!("Restarting local @usine/server on operator request");
                self.crash_window.reset();
                return self.boot_loop(0, cmd_rx).await;
            }
            AppCommand::EnterOverview => {
                self.active_view.enter_overview();
                self.dispatch_refresh_slot(RefreshSlot::Desk, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::Attention, SlotOptions::default());
                if !self.overview_loaded {
                    self.dispatch_refresh_slot(
                        RefreshSlot::Overview,
                        SlotOptions {
                            overview_full: true,
                            upgrade_member_if_ready: true,
                            ..SlotOptions::default()
                        },
                    );
                }
            }
            AppCommand::RefreshAll => {
                self.bootstrap_member_absent = false;
                if self.sse_task.is_none()
                    && let Some(client) = self.client.clone()
                {
                    self.seen_initial_sse_reset = false;
                    let gen_id = self.current_gen();
                    self.start_sse_stream(gen_id, client);
                }
                self.refresh_all_active(true);
            }
            AppCommand::SelectProject(project) => {
                self.active_view.enter_project(project.clone(), false);
                let unfolded = self.active_view.unfolded_lanes_for(&project);
                self.dispatch_refresh_slot(
                    RefreshSlot::Project(project.clone()),
                    SlotOptions::default(),
                );
                self.dispatch_refresh_slot(RefreshSlot::Desk, SlotOptions::default());
                for lane in unfolded {
                    self.dispatch_refresh_slot(
                        RefreshSlot::UnfoldedLane(project.clone(), lane),
                        SlotOptions::default(),
                    );
                }
            }
            AppCommand::SelectProjectFull(project) => {
                self.active_view.enter_project(project.clone(), true);
                self.dispatch_refresh_slot(
                    RefreshSlot::Project(project),
                    SlotOptions {
                        project_full: true,
                        ..SlotOptions::default()
                    },
                );
                self.dispatch_refresh_slot(RefreshSlot::Desk, SlotOptions::default());
            }
            AppCommand::LoadProject { project } => {
                self.dispatch_refresh_slot(
                    RefreshSlot::Project(project),
                    SlotOptions {
                        project_full: true,
                        ..SlotOptions::default()
                    },
                );
            }
            AppCommand::LoadConfiguration => {
                self.dispatch_refresh_slot(RefreshSlot::Configuration, SlotOptions::default());
            }
            AppCommand::RefreshConversations => {
                self.dispatch_refresh_slot(RefreshSlot::ConversationStatus, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::Conversations, SlotOptions::default());
            }
            AppCommand::LoadFoldedLane {
                project,
                lane,
                offset,
            } => {
                self.active_view
                    .unfolded_lanes
                    .insert((project.clone(), lane.clone()));
                if let Some(ctx) = self.fetch_ctx() {
                    if offset == 0 {
                        self.dispatch_refresh_slot(
                            RefreshSlot::UnfoldedLane(project, lane),
                            SlotOptions::default(),
                        );
                    } else {
                        tokio::spawn(async move {
                            ctx.fetch_folded_lane(&project, &lane, offset).await;
                        });
                    }
                } else {
                    self.sink.emit(BackendEvent::FoldedLaneLoadFailed {
                        project,
                        lane,
                        error: "Local server is not running".to_owned(),
                    });
                }
            }
            AppCommand::SetLaneFolded {
                project,
                lane_id,
                folded,
            } => {
                self.persist_lane_folded(&project, &lane_id, folded);
            }
            AppCommand::OpenTask { repository, number } => {
                let key = TaskKey { repository, number };
                self.active_view.enter_task(key.clone());
                if self.client.is_some() {
                    self.dispatch_refresh_slot(RefreshSlot::Task(key), SlotOptions::default());
                } else {
                    self.sink.emit(BackendEvent::TaskLoadFailed {
                        key,
                        error: "Local server is not running".to_owned(),
                    });
                }
            }
            AppCommand::CloseTask => {
                self.active_view.task = None;
            }
            AppCommand::LoadMoreTaskRuns {
                repository,
                number,
                offset,
            } => {
                let key = TaskKey { repository, number };
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.fetch_task_runs_page(key, offset).await;
                    });
                } else {
                    self.sink.emit(BackendEvent::TaskRunsPageLoaded {
                        key,
                        offset,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::LoadPullRequestFiles {
                project,
                repository,
                pull_number,
                scope,
                base,
                head,
            } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.fetch_pull_request_files(
                            project,
                            repository,
                            pull_number,
                            scope,
                            base,
                            head,
                        )
                        .await;
                    });
                } else {
                    self.sink.emit(BackendEvent::PullRequestFilesLoaded {
                        repository,
                        pull_number,
                        scope,
                        base,
                        head,
                        result: Err("Local server is not running".to_owned()),
                        stale_head: false,
                    });
                }
            }
            AppCommand::LoadTaskRunHistory { repository, number } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.fetch_task_run_history(repository, number).await;
                    });
                } else {
                    self.sink.emit(BackendEvent::TaskRunHistoryLoaded {
                        repository,
                        number,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::OpenRun { run_id } => {
                self.active_view.run_id = Some(run_id.clone());
                self.active_view.run_last_seq = 0;
                self.dispatch_refresh_slot(
                    RefreshSlot::Run(run_id.clone()),
                    SlotOptions {
                        full_reload: true,
                        ..SlotOptions::default()
                    },
                );
                self.dispatch_refresh_slot(
                    RefreshSlot::RunGitHubChanges(run_id),
                    SlotOptions::default(),
                );
            }
            AppCommand::CloseRun => {
                self.active_view.run_id = None;
                self.active_view.run_last_seq = 0;
            }
            AppCommand::LoadEarlierTranscript {
                run_id,
                attempt_id,
                before,
            } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.fetch_run_earlier(&run_id, &attempt_id, before).await;
                    });
                }
            }
            AppCommand::LoadRunText { run_id, part } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.fetch_run_text(run_id, part).await;
                    });
                } else {
                    self.sink.emit(BackendEvent::RunTextLoaded {
                        run_id,
                        part,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::LoadStepOutput { run_id, name } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.fetch_step_output(run_id, name).await;
                    });
                } else {
                    self.sink.emit(BackendEvent::StepOutputLoaded {
                        run_id,
                        name,
                        result: Err("Local server is not running".to_owned()),
                        pruned: false,
                    });
                }
            }
            AppCommand::LoadProjectBlob {
                project,
                repository,
                sha,
            } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.fetch_project_blob(project, repository, sha).await;
                    });
                } else {
                    self.sink.emit(BackendEvent::ProjectBlobLoaded {
                        sha,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::LoadWalkthroughReview { run_id, name } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.fetch_walkthrough_review(run_id, name).await;
                    });
                } else {
                    self.sink.emit(BackendEvent::WalkthroughReviewLoaded {
                        run_id,
                        name,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::SaveWalkthroughReview {
                run_id,
                name,
                seq,
                state,
            } => {
                self.enqueue_walkthrough_review_save(run_id, name, seq, state);
            }
            AppCommand::OpenLoops => {
                self.active_view.enter_loops(None);
                self.dispatch_refresh_slot(RefreshSlot::Configuration, SlotOptions::default());
            }
            AppCommand::FetchFlowProject { project } => {
                self.active_view.enter_loops(Some(project.clone()));
                self.dispatch_refresh_slot(
                    RefreshSlot::FlowProject(project),
                    SlotOptions::default(),
                );
            }
            AppCommand::ReloadFlowEntity {
                project,
                kind,
                identifier,
            } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.fetch_flow_entity(&project, &kind, &identifier).await;
                    });
                }
            }
            AppCommand::CheckLoopDraft {
                request_id,
                name,
                value,
                text,
            } => {
                if let Some(prev) = self.pending_loop_checks.remove(&name) {
                    prev.abort();
                }
                if let Some(ctx) = self.fetch_ctx() {
                    let key = name.clone();
                    let handle = tokio::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(280)).await;
                        ctx.check_loop_draft(request_id, name, value, text).await;
                    });
                    self.pending_loop_checks.insert(key, handle);
                }
            }
            AppCommand::PreviewLoop {
                name,
                value,
                item_key,
            } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.preview_loop(name, value, item_key).await;
                    });
                }
            }
            AppCommand::OpenConversations => {
                self.active_view.enter_conversations();
                self.dispatch_refresh_slot(RefreshSlot::ConversationStatus, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::Conversations, SlotOptions::default());
            }
            AppCommand::SelectConversation(id) => {
                self.active_view.conversation_id = Some(id);
                self.active_view.conversation_next_event = 0;
                self.dispatch_refresh_slot(RefreshSlot::ActiveConversation, SlotOptions::default());
            }
            AppCommand::LoadOwnerAvatar { owner } => {
                self.spawn_owner_avatar_fetch(owner);
            }
            AppCommand::OpenSetup => {
                self.active_view.enter_setup();
                self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
            }
            AppCommand::LoadSession => {
                self.dispatch_refresh_slot(RefreshSlot::Session, SlotOptions::default());
            }
            AppCommand::LoadStatistics { window } => {
                self.active_view.statistics_window = window;
                self.active_view.statistics_active = true;
                if self.client.is_some() {
                    self.dispatch_refresh_slot(RefreshSlot::Statistics, SlotOptions::default());
                } else {
                    self.sink.emit(BackendEvent::StatisticsLoaded {
                        window,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::LoadRunStatistics { window } => {
                self.active_view.run_statistics_window = window;
                self.active_view.run_statistics_active = true;
                if self.client.is_some() {
                    self.dispatch_refresh_slot(RefreshSlot::RunStatistics, SlotOptions::default());
                } else {
                    self.sink.emit(BackendEvent::RunStatisticsLoaded {
                        window,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::EnterConfigSection { section } => {
                self.active_view.enter_config_section(section.clone());
                match section {
                    ConfigSection::Configuration
                    | ConfigSection::InstanceSettings
                    | ConfigSection::ProjectConfiguration { .. } => {
                        self.dispatch_refresh_slot(
                            RefreshSlot::Configuration,
                            SlotOptions::default(),
                        );
                    }
                    ConfigSection::Workers => {
                        self.dispatch_refresh_slot(RefreshSlot::Workers, SlotOptions::default());
                        self.dispatch_refresh_slot(
                            RefreshSlot::Configuration,
                            SlotOptions::default(),
                        );
                    }
                    ConfigSection::Upgrades => {
                        self.dispatch_refresh_slot(RefreshSlot::Upgrade, SlotOptions::default());
                    }
                    ConfigSection::Members => {
                        self.dispatch_refresh_slot(RefreshSlot::Members, SlotOptions::default());
                        self.dispatch_refresh_slot(
                            RefreshSlot::GitHubIdentity,
                            SlotOptions::default(),
                        );
                    }
                    ConfigSection::Tokens => {
                        self.dispatch_refresh_slot(RefreshSlot::Tokens, SlotOptions::default());
                        self.dispatch_refresh_slot(
                            RefreshSlot::PluginOperations,
                            SlotOptions::default(),
                        );
                    }
                    ConfigSection::SupervisorPermissions => {
                        self.dispatch_refresh_slot(
                            RefreshSlot::SupervisorGrants,
                            SlotOptions::default(),
                        );
                        self.dispatch_refresh_slot(
                            RefreshSlot::SupervisorActions,
                            SlotOptions::default(),
                        );
                    }
                    ConfigSection::History { .. } => {
                        self.dispatch_refresh_slot(
                            RefreshSlot::ConfigRevisions,
                            SlotOptions::default(),
                        );
                    }
                    ConfigSection::Providers => {
                        self.dispatch_refresh_slot(RefreshSlot::Providers, SlotOptions::default());
                    }
                }
            }
            AppCommand::LoadConfigurationEntity { kind, identifier } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.fetch_configuration_entity(kind, identifier).await;
                    });
                } else {
                    self.sink.emit(BackendEvent::ConfigurationEntityLoaded {
                        kind,
                        identifier,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::ProbeConfigurationEntity { kind, identifier } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.probe_configuration_entity(kind, identifier).await;
                    });
                } else {
                    self.sink.emit(BackendEvent::ConfigurationEntityProbed {
                        kind,
                        identifier,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::PollConfigurationWrites => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.poll_configuration_writes().await;
                    });
                }
            }
            AppCommand::LoadConfigurationRevisions {
                project,
                kind,
                identifier,
                before,
            } => {
                if before.is_none() {
                    self.active_view.revisions_filter = RevisionsFilter {
                        project: project.clone(),
                        kind: kind.clone(),
                        identifier: identifier.clone(),
                    };
                    if self.client.is_some() {
                        self.dispatch_refresh_slot(
                            RefreshSlot::ConfigRevisions,
                            SlotOptions::default(),
                        );
                    } else {
                        self.sink.emit(BackendEvent::ConfigurationRevisionsLoaded {
                            project,
                            kind,
                            identifier,
                            before,
                            result: Err("Local server is not running".to_owned()),
                        });
                    }
                } else if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        ctx.fetch_configuration_revisions(project, kind, identifier, before)
                            .await;
                    });
                } else {
                    self.sink.emit(BackendEvent::ConfigurationRevisionsLoaded {
                        project,
                        kind,
                        identifier,
                        before,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::LoadConfigurationRevision { number } => {
                if let Some(ctx) = self.fetch_ctx() {
                    let project = self.active_view.revisions_filter.project.clone();
                    tokio::spawn(async move {
                        ctx.fetch_configuration_revision(number, project.as_deref())
                            .await;
                    });
                } else {
                    self.sink.emit(BackendEvent::ConfigurationRevisionLoaded {
                        number,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::LoadConfigurationRepositories => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(
                        RefreshSlot::ConfigRepositories,
                        SlotOptions::default(),
                    );
                } else {
                    self.sink.emit(BackendEvent::ConfigurationRepositoriesLoaded(Err(
                        "Local server is not running".to_owned(),
                    )));
                }
            }
            AppCommand::LoadRepositoryLabels { repository } => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(
                        RefreshSlot::RepoLabels(repository),
                        SlotOptions::default(),
                    );
                } else {
                    self.sink.emit(BackendEvent::RepositoryLabelsLoaded {
                        repository,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::LoadWorkers => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(RefreshSlot::Workers, SlotOptions::default());
                } else {
                    self.sink.emit(BackendEvent::WorkersLoaded(Err(
                        "Local server is not running".to_owned(),
                    )));
                }
            }
            AppCommand::LoadMembers => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(RefreshSlot::Members, SlotOptions::default());
                } else {
                    self.sink.emit(BackendEvent::MembersLoaded(Err(
                        "Local server is not running".to_owned(),
                    )));
                }
            }
            AppCommand::LoadGitHubIdentity => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(RefreshSlot::GitHubIdentity, SlotOptions::default());
                } else {
                    self.sink.emit(BackendEvent::GitHubIdentityLoaded(Err(
                        "Local server is not running".to_owned(),
                    )));
                }
            }
            AppCommand::LoadProviders => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(RefreshSlot::Providers, SlotOptions::default());
                } else {
                    self.sink.emit(BackendEvent::ProvidersLoaded(Err(
                        "Local server is not running".to_owned(),
                    )));
                }
            }
            AppCommand::LoadUpgrade => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(RefreshSlot::Upgrade, SlotOptions::default());
                } else {
                    self.sink.emit(BackendEvent::UpgradeLoaded(Err(
                        "Local server is not running".to_owned(),
                    )));
                }
            }
            AppCommand::LoadSupervisorGrants => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(
                        RefreshSlot::SupervisorGrants,
                        SlotOptions::default(),
                    );
                } else {
                    self.sink.emit(BackendEvent::SupervisorGrantsLoaded(Err(
                        "Local server is not running".to_owned(),
                    )));
                }
            }
            AppCommand::LoadSupervisorActions => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(
                        RefreshSlot::SupervisorActions,
                        SlotOptions::default(),
                    );
                } else {
                    self.sink.emit(BackendEvent::SupervisorActionsLoaded(Err(
                        "Local server is not running".to_owned(),
                    )));
                }
            }
            AppCommand::LoadTokens => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(RefreshSlot::Tokens, SlotOptions::default());
                } else {
                    self.sink.emit(BackendEvent::TokensLoaded(Err(
                        "Local server is not running".to_owned(),
                    )));
                }
            }
            AppCommand::LoadPlugins => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(RefreshSlot::Plugins, SlotOptions::default());
                } else {
                    self.sink.emit(BackendEvent::PluginsLoaded(Err(
                        "Local server is not running".to_owned(),
                    )));
                }
            }
            AppCommand::LoadPluginOperations => {
                if self.client.is_some() {
                    self.dispatch_refresh_slot(
                        RefreshSlot::PluginOperations,
                        SlotOptions::default(),
                    );
                } else {
                    self.sink
                        .emit(BackendEvent::PluginOperationsLoaded(Vec::new()));
                }
            }
            AppCommand::SetUrlSchemeRegistered(registered) => {
                self.url_scheme_registered = registered;
            }
            AppCommand::HandleIncomingUrl(url) => {
                self.handle_incoming_url(url);
            }
            AppCommand::AddLocalConnection { instance_dir, name } => {
                if self.apply_add_local_connection(instance_dir, name) {
                    return self.boot_loop(0, cmd_rx).await;
                }
            }
            AppCommand::AddRemoteConnection { origin, name } => {
                if self.apply_add_remote_connection(origin, name) {
                    return self.boot_loop(0, cmd_rx).await;
                }
            }
            AppCommand::SelectConnection { id } => {
                if self.apply_select_connection(&id) {
                    return self.boot_loop(0, cmd_rx).await;
                }
            }
            AppCommand::RenameConnection { id, name } => {
                self.apply_rename_connection(&id, name);
            }
            AppCommand::RemoveConnection { id } => {
                if self.apply_remove_connection(&id).await {
                    return self.boot_loop(0, cmd_rx).await;
                }
            }
            AppCommand::StartRemoteBrowserSignIn { connection_id } => {
                self.start_remote_browser_sign_in(connection_id);
            }
            AppCommand::StartSetupMemberSignIn => {
                self.start_setup_member_sign_in();
            }
            AppCommand::CancelBrowserSignIn => {
                self.cancel_browser_sign_in();
            }
            AppCommand::StartSetupManifest { name, organization } => {
                self.start_setup_manifest(name, organization);
            }
            AppCommand::CancelSetupManifest => {
                self.cancel_setup_manifest();
            }
            cmd @ (AppCommand::CheckForUpdates
            | AppCommand::DownloadUpdate
            | AppCommand::RestartToUpdate
            | AppCommand::RequestUpdateChannelSwitch(_)
            | AppCommand::CancelUpdateChannelSwitch
            | AppCommand::ConfirmUpdateChannelSwitch) => {
                self.handle_updater_command(cmd);
            }
            AppCommand::SignOut { revoke_remote } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        let is_remote = ctx.client.is_remote();
                        let error = if revoke_remote {
                            match ctx.client.sign_out().await {
                                Ok(_) => None,
                                Err(ApiError::Http { status: 401, .. }) => {
                                    ctx.client.clear_session();
                                    None
                                }
                                Err(err) => Some(err.to_string()),
                            }
                        } else {
                            ctx.client.clear_session();
                            None
                        };
                        let disconnected = error.is_none() || !revoke_remote;
                        ctx.send_internal(InternalEvent::SignedOutComplete {
                            generation: ctx.my_gen,
                            error,
                            disconnect_remote: is_remote && disconnected,
                            disconnected,
                        });
                    });
                } else {
                    self.delete_active_remote_keychain_token();
                    self.snapshot.member_login = None;
                    self.emit_snapshot();
                    self.sink.emit(BackendEvent::CurrentDeviceTokenLoaded(None));
                    self.sink.emit(BackendEvent::SignedOut {
                        error: None,
                        disconnected: true,
                    });
                }
            }
            mutation => {
                if matches!(
                    mutation,
                    AppCommand::SaveSetupIdentity { .. } | AppCommand::ActivateSetup
                ) {
                    self.bootstrap_member_absent = false;
                }
                let tracks_config_write = matches!(
                    mutation,
                    AppCommand::SaveConfigurationEntity { .. }
                        | AppCommand::RegisterConfigurationRepository { .. }
                        | AppCommand::DeleteConfigurationEntity { .. }
                        | AppCommand::RevertConfigurationRevision { .. }
                );
                if let Some(ctx) = self.fetch_ctx() {
                    if tracks_config_write {
                        self.config_save_in_flight = self.config_save_in_flight.saturating_add(1);
                    }
                    let view = self.active_view.clone();
                    tokio::spawn(async move {
                        ctx.execute_mutation(mutation, view).await;
                        if tracks_config_write {
                            ctx.send_internal(InternalEvent::ConfigWriteDone {
                                generation: ctx.my_gen,
                            });
                        }
                    });
                } else {
                    match mutation {
                        AppCommand::MoveItemLane {
                            project, item_key, ..
                        } => {
                            self.sink.emit(BackendEvent::BoardMoveFinished {
                                project,
                                item_key,
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::RunAction { run_id, action } => {
                            self.sink.emit(BackendEvent::RunActionFinished {
                                run_id,
                                label: run_action_label(&action).to_owned(),
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::RunAgainUnchanged {
                            item_key,
                            run_id,
                            open_on_claim,
                        } => {
                            self.sink.emit(BackendEvent::RunAgainFinished {
                                item_key,
                                run_id,
                                result: Err("Local server is not running".to_owned()),
                                open_on_claim,
                            });
                        }
                        AppCommand::MergePull {
                            repository,
                            pull_number,
                            ..
                        } => {
                            self.sink.emit(BackendEvent::MergePullFinished {
                                repository,
                                pull_number,
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::Intervene {
                            run_id,
                            attempt_id,
                            action,
                            ..
                        } => {
                            let clear_draft = matches!(
                                action,
                                crate::commands::InterveneKind::OperatorMessage(_)
                            );
                            self.sink.emit(BackendEvent::InterveneFinished {
                                run_id,
                                attempt_id,
                                clear_draft,
                                error: Some("Local server is not running".to_owned()),
                            });
                            self.sink.emit(BackendEvent::ActionFinished {
                                label: "Send intervention".to_owned(),
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::CreateConversation { origin, .. } => {
                            let message = "Local server is not running".to_owned();
                            match origin {
                                crate::commands::ConversationCreateOrigin::RunDrawer => {
                                    self.sink.emit(BackendEvent::ConversationCreateFailed {
                                        error: message.clone(),
                                    });
                                }
                                crate::commands::ConversationCreateOrigin::Page
                                | crate::commands::ConversationCreateOrigin::Panel => {
                                    self.sink.emit(BackendEvent::ConversationStartFailed {
                                        message: message.clone(),
                                        not_ready: true,
                                    });
                                }
                            }
                            self.sink.emit(BackendEvent::ActionFinished {
                                label: "Start conversation".to_owned(),
                                error: Some(message),
                            });
                        }
                        AppCommand::SendConversationMessage {
                            conversation_id, ..
                        } => {
                            let message = "Local server is not running".to_owned();
                            self.sink.emit(BackendEvent::ConversationPostFailed {
                                conversation_id,
                                message: message.clone(),
                            });
                            self.sink.emit(BackendEvent::ActionFinished {
                                label: "Send message".to_owned(),
                                error: Some(message),
                            });
                        }
                        AppCommand::CancelConversationTurn {
                            conversation_id,
                            turn_id,
                        } => {
                            let message = "Local server is not running".to_owned();
                            self.sink.emit(BackendEvent::ConversationTurnCancelFailed {
                                conversation_id,
                                turn_id,
                                message: message.clone(),
                            });
                            self.sink.emit(BackendEvent::ActionFinished {
                                label: "Cancel turn".to_owned(),
                                error: Some(message),
                            });
                        }
                        AppCommand::AnswerPermissionRequest {
                            conversation_id,
                            request_id,
                            ..
                        } => {
                            let message = "Local server is not running".to_owned();
                            self.sink.emit(BackendEvent::PermissionAnswerFailed {
                                conversation_id,
                                request_id,
                                message: message.clone(),
                            });
                            self.sink.emit(BackendEvent::ActionFinished {
                                label: "Answer permission request".to_owned(),
                                error: Some(message),
                            });
                        }
                        AppCommand::SaveConfigurationEntity {
                            kind, identifier, ..
                        } => {
                            self.sink.emit(BackendEvent::ConfigurationEntitySaved {
                                kind,
                                identifier,
                                result: Err(ConfigurationWriteError::offline(
                                    "Local server is not running",
                                )),
                            });
                        }
                        AppCommand::RegisterConfigurationRepository { repository } => {
                            self.sink.emit(BackendEvent::ConfigurationEntitySaved {
                                kind: "repository".to_owned(),
                                identifier: repository,
                                result: Err(ConfigurationWriteError::offline(
                                    "Local server is not running",
                                )),
                            });
                        }
                        AppCommand::DeleteConfigurationEntity {
                            kind, identifier, ..
                        } => {
                            self.sink.emit(BackendEvent::ConfigurationEntityDeleted {
                                kind,
                                identifier,
                                result: Err(ConfigurationWriteError::offline(
                                    "Local server is not running",
                                )),
                            });
                        }
                        AppCommand::RevertConfigurationRevision { number, .. } => {
                            self.sink.emit(BackendEvent::ConfigurationRevisionReverted {
                                number,
                                result: Err(ConfigurationWriteError::offline(
                                    "Local server is not running",
                                )),
                            });
                        }
                        AppCommand::RunWorkerPreflight { worker } => {
                            self.sink.emit(BackendEvent::WorkerPreflightFinished {
                                worker,
                                result: Err("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::DiscardWorkerLeftovers { worker } => {
                            self.sink.emit(BackendEvent::WorkerLeftoversDiscarded {
                                worker,
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::AddMember { login } => {
                            self.sink.emit(BackendEvent::MemberAdded {
                                login,
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::RemoveMember { id } => {
                            self.sink.emit(BackendEvent::MemberRemoved {
                                id,
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::StartUpgrade { .. } => {
                            self.sink.emit(BackendEvent::UpgradeStarted {
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::CancelUpgrade => {
                            self.sink.emit(BackendEvent::UpgradeCancelled {
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::RevokeStandingGrant { grant_id } => {
                            self.sink.emit(BackendEvent::StandingGrantRevoked {
                                grant_id,
                                result: Err("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::CreateToken(req) => {
                            self.sink.emit(BackendEvent::TokenCreated {
                                name: req.name,
                                result: Err("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::UpdateTokenScopes { id, .. } => {
                            self.sink.emit(BackendEvent::TokenScopesUpdated {
                                id,
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::RevokeToken { id } => {
                            self.sink.emit(BackendEvent::TokenRevoked {
                                id,
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                        AppCommand::CallOperation {
                            operation, label, ..
                        } => {
                            let message = "Local server is not running".to_owned();
                            self.sink.emit(BackendEvent::OperationResult {
                                operation,
                                label: label.clone(),
                                result: Err(message.clone()),
                            });
                            self.sink.emit(BackendEvent::ActionFinished {
                                label,
                                error: Some(message),
                            });
                        }
                        AppCommand::RunPluginPreflight { name } => {
                            self.sink.emit(BackendEvent::PluginPreflightLoaded {
                                name,
                                result: Err("Local server is not running".to_owned()),
                            });
                        }
                        _ => {
                            self.sink.emit(BackendEvent::ActionFinished {
                                label: "Server action".to_owned(),
                                error: Some("Local server is not running".to_owned()),
                            });
                        }
                    }
                }
            }
        }
        true
    }

    async fn handle_internal(
        &mut self,
        event: InternalEvent,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> bool {
        let current = self.current_gen();
        match event {
            InternalEvent::SseNotice { generation, notice } if generation == current => {
                self.handle_change_notice(notice);
            }
            InternalEvent::SseConnected {
                generation,
                connected,
            } if generation == current => {
                self.sink
                    .emit(BackendEvent::SseConnectionChanged(connected));
                if !connected {
                    self.had_sse_disconnect = true;
                } else if self.had_sse_disconnect {
                    self.had_sse_disconnect = false;
                    self.dispatch_refresh_slot(RefreshSlot::Session, SlotOptions::default());
                }
            }
            InternalEvent::RestartDue { generation } if generation == current => {
                let attempt = self.snapshot.restart_attempt;
                info!(attempt, "Executing scheduled server restart after backoff");
                return self.boot_loop(attempt, cmd_rx).await;
            }
            InternalEvent::RunSeqObserved {
                generation,
                run_id,
                max_seq,
            } if generation == current => {
                if self.active_view.run_id.as_deref() == Some(run_id.as_str()) {
                    self.active_view.run_last_seq = self.active_view.run_last_seq.max(max_seq);
                }
            }
            InternalEvent::ConversationFetched {
                generation,
                conversation_id,
                detail,
                events,
            } if generation == current => {
                if self.active_view.conversation_id.as_deref() == Some(conversation_id.as_str()) {
                    if let Some(view) = detail {
                        self.sink.emit(BackendEvent::ConversationLoaded(*view));
                    }
                    if let Some((evs, next)) = events {
                        self.active_view.conversation_next_event =
                            self.active_view.conversation_next_event.max(next);
                        self.sink.emit(BackendEvent::ConversationEventsLoaded {
                            conversation_id,
                            events: evs,
                            next,
                        });
                    }
                } else {
                    debug!(
                        conversation_id = %conversation_id,
                        active = ?self.active_view.conversation_id,
                        "Dropped stale conversation fetch for non-active thread"
                    );
                }
            }
            InternalEvent::ConversationSelected {
                generation,
                conversation_id,
            } if generation == current => {
                self.active_view.conversation_id = Some(conversation_id);
                self.active_view.conversation_next_event = 0;
            }
            InternalEvent::MemberUpgraded { generation, login } if generation == current => {
                self.bootstrap_member_absent = false;
                let changed = self.snapshot.member_login.as_deref() != Some(login.as_str());
                self.snapshot.member_login = Some(login);
                self.emit_snapshot();
                self.dispatch_refresh_slot(RefreshSlot::Session, SlotOptions::default());
                if changed && let Some(client) = self.client.clone() {
                    self.seen_initial_sse_reset = false;
                    self.start_sse_stream(current, client);
                }
            }
            InternalEvent::BootstrapMemberAbsent { generation } if generation == current => {
                self.bootstrap_member_absent = true;
            }
            InternalEvent::ProviderLoginsActive { generation, active } if generation == current => {
                self.provider_login_polling = active;
            }
            InternalEvent::TaskCanonicalized {
                generation,
                requested,
                canonical,
            } if generation == current => {
                if self.active_view.task.as_ref() == Some(&requested) {
                    self.active_view.task = Some(canonical);
                }
            }
            InternalEvent::SetupActivated { generation } if generation == current => {
                self.bootstrap_member_absent = false;
                self.dispatch_refresh_slot(RefreshSlot::Session, SlotOptions::default());
                self.dispatch_refresh_slot(
                    RefreshSlot::Overview,
                    SlotOptions {
                        overview_full: true,
                        upgrade_member_if_ready: true,
                        ..SlotOptions::default()
                    },
                );
                self.dispatch_refresh_slot(RefreshSlot::Desk, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::Capabilities, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::PluginOperations, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::Agents, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::ConversationStatus, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::Conversations, SlotOptions::default());
            }
            InternalEvent::WalkthroughReviewSaveDone {
                generation,
                run_id,
                name,
            } if generation == current => {
                self.on_walkthrough_review_save_done(run_id, name);
            }
            InternalEvent::RefreshSlotDone { generation, slot } if generation == current => {
                self.on_refresh_slot_done(slot);
            }
            InternalEvent::OverviewFetched {
                generation,
                needs_setup,
                full,
            } if generation == current => {
                if full {
                    self.overview_loaded = true;
                }
                if self.initial_load_pending {
                    self.initial_load_pending = false;
                    if needs_setup {
                        self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
                    } else {
                        self.dispatch_refresh_slot(
                            RefreshSlot::Capabilities,
                            SlotOptions::default(),
                        );
                        self.dispatch_refresh_slot(
                            RefreshSlot::PluginOperations,
                            SlotOptions::default(),
                        );
                        self.dispatch_refresh_slot(RefreshSlot::Agents, SlotOptions::default());
                        self.dispatch_refresh_slot(
                            RefreshSlot::ConversationStatus,
                            SlotOptions::default(),
                        );
                        self.dispatch_refresh_slot(
                            RefreshSlot::Conversations,
                            SlotOptions::default(),
                        );
                    }
                }
            }
            InternalEvent::OwnerAvatarDone { owner_key } => {
                self.in_flight_avatars.remove(&owner_key);
            }
            InternalEvent::UpdateChannelPersisted(channel) => {
                self.persisted.update_channel = Some(channel);
            }
            InternalEvent::SignedOutComplete {
                generation,
                error,
                disconnect_remote,
                disconnected,
            } if generation == current => {
                if disconnected {
                    self.delete_active_remote_keychain_token();
                    self.snapshot.member_login = None;
                    self.stop_sse_nowait();
                    self.clear_in_flight_review_saves();
                    self.clear_refresh_state();
                    self.sink.emit(BackendEvent::SseConnectionChanged(false));
                    self.sink.emit(BackendEvent::CurrentDeviceTokenLoaded(None));
                    if disconnect_remote {
                        self.client = None;
                        self.snapshot.phase = ServerPhase::Idle;
                    }
                    self.emit_snapshot();
                }
                self.sink.emit(BackendEvent::SignedOut {
                    error,
                    disconnected,
                });
            }
            InternalEvent::ConfigWriteDone { generation } if generation == current => {
                self.config_save_in_flight = self.config_save_in_flight.saturating_sub(1);
            }
            InternalEvent::RemoteUnauthorized { generation, message } if generation == current => {
                self.handle_remote_unauthorized(message);
            }
            InternalEvent::VersionMismatch {
                generation,
                server,
                client,
            } if generation == current => {
                self.handle_version_mismatch(server, client);
            }
            InternalEvent::IncomingCallbackUrl { generation, url } if generation == current => {
                self.handle_incoming_url(url.into_inner());
            }
            InternalEvent::BrowserAuthPrepared {
                generation,
                seq,
                prepared,
            } if generation == current => {
                self.on_browser_auth_prepared(seq, *prepared);
            }
            InternalEvent::BrowserAuthExchanged {
                generation,
                seq,
                exchanged,
            } if generation == current => {
                return self
                    .on_browser_auth_exchanged(seq, *exchanged, cmd_rx)
                    .await;
            }
            InternalEvent::SetupManifestPrepared {
                generation,
                seq,
                result,
            } if generation == current => {
                self.on_setup_manifest_prepared(seq, result);
            }
            InternalEvent::SetupStateObserved { generation, tag } if generation == current => {
                self.on_setup_state_observed(tag);
            }
            _ => {
                debug!("Ignoring stale internal event from previous generation");
            }
        }
        true
    }

    fn handle_change_notice(&mut self, notice: ChangeNotice) {
        if notice.reset && !self.seen_initial_sse_reset {
            self.seen_initial_sse_reset = true;
            debug!(revision = notice.revision, "Consumed initial SSE reset frame");
            return;
        }
        if self.client.is_none() {
            return;
        }

        let plan = plan_invalidation(&notice, &self.active_view);
        if plan.is_empty() {
            return;
        }

        if notice.reset {
            info!(
                revision = notice.revision,
                "SSE replay gap reset received; refreshing active views"
            );
            let mut combined = self.pending_sse_plan.take().unwrap_or_default();
            combined.merge(plan);
            self.sse_flush_deadline = None;
            self.dispatch_refresh_plan(combined, false, true);
            return;
        }

        match &mut self.pending_sse_plan {
            Some(existing) => existing.merge(plan),
            None => self.pending_sse_plan = Some(plan),
        }
        if self.sse_flush_deadline.is_none() {
            self.sse_flush_deadline = Some(tokio::time::Instant::now() + SSE_COALESCE_WINDOW);
        }
    }

    fn flush_pending_sse_plan(&mut self) {
        self.sse_flush_deadline = None;
        let Some(plan) = self.pending_sse_plan.take() else {
            return;
        };
        if !plan.is_empty() {
            self.dispatch_refresh_plan(plan, false, true);
        }
    }

    pub(super) fn dispatch_refresh_slot(&mut self, slot: RefreshSlot, options: SlotOptions) {
        let Some(ctx) = self.fetch_ctx() else {
            return;
        };
        if self.refreshes.request(slot.clone(), options) {
            self.spawn_refresh_slot(ctx, slot, options);
        }
    }

    fn on_refresh_slot_done(&mut self, slot: RefreshSlot) {
        let Some(next_options) = self.refreshes.complete(&slot) else {
            return;
        };
        let relevant = self.active_view.is_slot_relevant(&slot)
            || (matches!(slot, RefreshSlot::Setup)
                && (self.pending_setup_manifest.is_some() || self.setup_needs_installation));
        if let Some(ctx) = self.fetch_ctx()
            && relevant
        {
            self.spawn_refresh_slot(ctx, slot, next_options);
        } else {
            self.refreshes.release(&slot);
        }
    }

    fn spawn_refresh_slot(&self, ctx: FetchCtx, slot: RefreshSlot, options: SlotOptions) {
        let run_tail_after = match &slot {
            RefreshSlot::Run(run_id)
                if !options.full_reload
                    && self.active_view.run_id.as_deref() == Some(run_id.as_str())
                    && self.active_view.run_last_seq > 0 =>
            {
                Some(self.active_view.run_last_seq)
            }
            _ => None,
        };
        let active_conv = match &slot {
            RefreshSlot::ActiveConversation => self
                .active_view
                .conversation_id
                .clone()
                .map(|cid| (cid, self.active_view.conversation_next_event)),
            _ => None,
        };
        let project_full = match &slot {
            RefreshSlot::Project(project) => {
                options.project_full
                    || (self.active_view.board_or_tasks_open
                        && self.active_view.project.as_deref() == Some(project.as_str())
                        && self.active_view.project_full)
            }
            _ => false,
        };

        let overview_full = options.overview_full || !self.overview_loaded;
        let statistics_window = self.active_view.statistics_window;
        let run_statistics_window = self.active_view.run_statistics_window;
        let revisions_filter = self.active_view.revisions_filter.clone();

        tokio::spawn(async move {
            match &slot {
                RefreshSlot::Session => {
                    ctx.fetch_session().await;
                }
                RefreshSlot::Overview => {
                    let fetched = if overview_full {
                        ctx.fetch_overview(options.upgrade_member_if_ready).await
                    } else {
                        ctx.fetch_overview_shell(options.upgrade_member_if_ready)
                            .await
                    };
                    if let Some(overview) = fetched {
                        ctx.send_internal(InternalEvent::OverviewFetched {
                            generation: ctx.my_gen,
                            needs_setup: overview.is_needs_setup(),
                            full: overview_full,
                        });
                    }
                }
                RefreshSlot::Attention => {
                    ctx.fetch_attention().await;
                }
                RefreshSlot::Desk => {
                    ctx.fetch_desk().await;
                }
                RefreshSlot::Project(project) => {
                    ctx.fetch_project_for_view(project, project_full).await;
                }
                RefreshSlot::UnfoldedLane(project, lane) => {
                    ctx.fetch_folded_lane(project, lane, 0).await;
                }
                RefreshSlot::Task(key) => {
                    ctx.fetch_task(key.clone()).await;
                }
                RefreshSlot::Run(run_id) => {
                    ctx.fetch_run(run_id, run_tail_after).await;
                }
                RefreshSlot::RunGitHubChanges(run_id) => {
                    ctx.fetch_run_github_changes(run_id).await;
                }
                RefreshSlot::Capabilities => {
                    ctx.fetch_capabilities().await;
                }
                RefreshSlot::Agents => {
                    ctx.fetch_agents().await;
                }
                RefreshSlot::Configuration => {
                    ctx.fetch_configuration().await;
                }
                RefreshSlot::FlowProject(project) => {
                    ctx.fetch_flow_project(project).await;
                }
                RefreshSlot::ConversationStatus => {
                    ctx.fetch_conversation_status().await;
                }
                RefreshSlot::Conversations => {
                    ctx.fetch_conversations().await;
                }
                RefreshSlot::ActiveConversation => {
                    if let Some((cid, conv_after)) = active_conv {
                        ctx.fetch_conversation(&cid, conv_after).await;
                    }
                }
                RefreshSlot::Setup => {
                    ctx.fetch_setup().await;
                }
                RefreshSlot::Providers => {
                    ctx.fetch_providers().await;
                }
                RefreshSlot::Statistics => {
                    ctx.fetch_statistics(statistics_window).await;
                }
                RefreshSlot::RunStatistics => {
                    ctx.fetch_run_statistics(run_statistics_window).await;
                }
                RefreshSlot::Workers => {
                    ctx.fetch_workers().await;
                }
                RefreshSlot::Members => {
                    ctx.fetch_members().await;
                }
                RefreshSlot::GitHubIdentity => {
                    ctx.fetch_github_identity().await;
                }
                RefreshSlot::Upgrade => {
                    ctx.fetch_upgrade().await;
                }
                RefreshSlot::SupervisorGrants => {
                    ctx.fetch_supervisor_grants().await;
                }
                RefreshSlot::SupervisorActions => {
                    ctx.fetch_supervisor_actions().await;
                }
                RefreshSlot::Tokens => {
                    ctx.fetch_tokens().await;
                }
                RefreshSlot::ConfigRevisions => {
                    ctx.fetch_configuration_revisions(
                        revisions_filter.project,
                        revisions_filter.kind,
                        revisions_filter.identifier,
                        None,
                    )
                    .await;
                }
                RefreshSlot::ConfigRepositories => {
                    ctx.fetch_configuration_repositories().await;
                }
                RefreshSlot::RepoLabels(repository) => {
                    ctx.fetch_repository_labels(repository.clone()).await;
                }
                RefreshSlot::Plugins => {
                    ctx.fetch_plugins().await;
                }
                RefreshSlot::PluginOperations => {
                    ctx.fetch_plugin_operations().await;
                }
            }
            ctx.send_internal(InternalEvent::RefreshSlotDone {
                generation: ctx.my_gen,
                slot,
            });
        });
    }

    fn dispatch_refresh_plan(
        &mut self,
        plan: RefreshPlan,
        full_run_reload: bool,
        respect_route_focus: bool,
    ) {
        if self.client.is_none() {
            return;
        }
        let project_name = self.active_view.project.clone();
        let project_full = self.active_view.project_full;

        if plan.session {
            self.dispatch_refresh_slot(RefreshSlot::Session, SlotOptions::default());
        }
        if plan.overview || plan.overview_shell {
            self.dispatch_refresh_slot(
                RefreshSlot::Overview,
                SlotOptions {
                    overview_full: plan.overview,
                    upgrade_member_if_ready: true,
                    ..SlotOptions::default()
                },
            );
        }
        if plan.attention && !plan.overview {
            self.dispatch_refresh_slot(RefreshSlot::Attention, SlotOptions::default());
        }
        if plan.desk {
            self.dispatch_refresh_slot(RefreshSlot::Desk, SlotOptions::default());
        }
        if plan.statistics
            && (!respect_route_focus
                || ((self.active_view.overview_open
                    || self.active_view.is_configuration_active())
                    && self.active_view.statistics_active))
        {
            self.dispatch_refresh_slot(RefreshSlot::Statistics, SlotOptions::default());
        }
        if plan.run_statistics
            && (!respect_route_focus
                || (self.active_view.overview_open && self.active_view.run_statistics_active))
        {
            self.dispatch_refresh_slot(RefreshSlot::RunStatistics, SlotOptions::default());
        }
        if plan.project
            && (!respect_route_focus
                || self.active_view.board_or_tasks_open
                || self.active_view.task.is_some())
            && let Some(project) = project_name.clone()
        {
            self.dispatch_refresh_slot(
                RefreshSlot::Project(project),
                SlotOptions {
                    project_full: project_full && self.active_view.board_or_tasks_open,
                    ..SlotOptions::default()
                },
            );
        }
        if plan.unfolded_lanes
            && (!respect_route_focus || self.active_view.board_or_tasks_open)
            && !project_full
            && let Some(project) = project_name.as_deref()
        {
            for lane in self.active_view.unfolded_lanes_for(project) {
                self.dispatch_refresh_slot(
                    RefreshSlot::UnfoldedLane(project.to_owned(), lane),
                    SlotOptions::default(),
                );
            }
        }
        if plan.task
            && let Some(task_key) = self.active_view.task.clone()
        {
            self.dispatch_refresh_slot(RefreshSlot::Task(task_key), SlotOptions::default());
        }
        if plan.run_tail
            && let Some(run_id) = self.active_view.run_id.clone()
        {
            self.dispatch_refresh_slot(
                RefreshSlot::Run(run_id),
                SlotOptions {
                    full_reload: full_run_reload,
                    ..SlotOptions::default()
                },
            );
        }
        if plan.run_github_changes
            && let Some(run_id) = self.active_view.run_id.clone()
        {
            self.dispatch_refresh_slot(
                RefreshSlot::RunGitHubChanges(run_id),
                SlotOptions::default(),
            );
        }
        let mut fetched_capabilities = false;
        if plan.flow_project
            && (!respect_route_focus || self.active_view.loops_open)
            && let Some(project) = project_name
        {
            self.dispatch_refresh_slot(RefreshSlot::FlowProject(project), SlotOptions::default());
            fetched_capabilities = true;
        } else if plan.configuration
            && (!respect_route_focus
                || self.active_view.loops_open
                || self.active_view.is_configuration_active())
        {
            self.dispatch_refresh_slot(RefreshSlot::Configuration, SlotOptions::default());
            fetched_capabilities = true;
        }
        if plan.capabilities && !fetched_capabilities {
            self.dispatch_refresh_slot(RefreshSlot::Capabilities, SlotOptions::default());
        }
        if plan.plugins && (!respect_route_focus || self.active_view.is_configuration_active()) {
            self.dispatch_refresh_slot(RefreshSlot::Plugins, SlotOptions::default());
        }
        if plan.agents {
            self.dispatch_refresh_slot(RefreshSlot::Agents, SlotOptions::default());
        }
        if plan.workers && (!respect_route_focus || self.active_view.is_workers_active()) {
            self.dispatch_refresh_slot(RefreshSlot::Workers, SlotOptions::default());
        }
        if plan.upgrade && (!respect_route_focus || self.active_view.is_upgrades_active()) {
            self.dispatch_refresh_slot(RefreshSlot::Upgrade, SlotOptions::default());
        }
        if plan.config_revisions && (!respect_route_focus || self.active_view.is_history_active()) {
            self.dispatch_refresh_slot(RefreshSlot::ConfigRevisions, SlotOptions::default());
        }
        if plan.conversation_status {
            self.dispatch_refresh_slot(RefreshSlot::ConversationStatus, SlotOptions::default());
        }
        if plan.conversations {
            self.dispatch_refresh_slot(RefreshSlot::Conversations, SlotOptions::default());
        }
        if plan.active_conversation && self.active_view.conversation_id.is_some() {
            self.dispatch_refresh_slot(RefreshSlot::ActiveConversation, SlotOptions::default());
        }
        if plan.supervisor_grants
            && (!respect_route_focus || self.active_view.is_supervisor_permissions_active())
        {
            self.dispatch_refresh_slot(RefreshSlot::SupervisorGrants, SlotOptions::default());
        }
        if plan.supervisor_actions
            && (!respect_route_focus || self.active_view.is_supervisor_permissions_active())
        {
            self.dispatch_refresh_slot(RefreshSlot::SupervisorActions, SlotOptions::default());
        }
        if plan.setup && (!respect_route_focus || self.active_view.setup_open) {
            self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
        }
        if plan.providers && (!respect_route_focus || self.active_view.is_providers_active()) {
            self.dispatch_refresh_slot(RefreshSlot::Providers, SlotOptions::default());
        }
    }

    fn refresh_all_active(&mut self, full_run_reload: bool) {
        let has_unfolded = self.active_view.board_or_tasks_open
            && !self.active_view.project_full
            && self
                .active_view
                .project
                .as_deref()
                .is_some_and(|project| self.active_view.has_unfolded_lanes_for(project));
        let plan = RefreshPlan {
            session: true,
            overview: true,
            overview_shell: false,
            attention: false,
            desk: true,
            statistics: (self.active_view.overview_open
                || self.active_view.is_configuration_active())
                && self.active_view.statistics_active,
            run_statistics: self.active_view.overview_open && self.active_view.run_statistics_active,
            project: (self.active_view.board_or_tasks_open || self.active_view.task.is_some())
                && self.active_view.project.is_some(),
            unfolded_lanes: has_unfolded,
            task: self.active_view.task.is_some(),
            run_tail: self.active_view.run_id.is_some(),
            run_github_changes: self.active_view.run_id.is_some(),
            configuration: self.active_view.loops_open
                || self.active_view.is_configuration_active(),
            plugins: self.active_view.is_configuration_active(),
            capabilities: true,
            agents: true,
            flow_project: self.active_view.loops_open && self.active_view.project.is_some(),
            workers: self.active_view.is_workers_active(),
            upgrade: self.active_view.is_upgrades_active(),
            config_revisions: self.active_view.is_history_active(),
            conversation_status: true,
            conversations: true,
            active_conversation: self.active_view.conversation_id.is_some(),
            supervisor_grants: self.active_view.is_supervisor_permissions_active(),
            supervisor_actions: self.active_view.is_supervisor_permissions_active(),
            setup: self.active_view.setup_open,
            providers: self.active_view.is_providers_active(),
        };
        self.dispatch_refresh_plan(plan, full_run_reload, false);
        if self.active_view.is_members_active() {
            self.dispatch_refresh_slot(RefreshSlot::Members, SlotOptions::default());
            self.dispatch_refresh_slot(RefreshSlot::GitHubIdentity, SlotOptions::default());
        }
        if self.active_view.is_tokens_active() {
            self.dispatch_refresh_slot(RefreshSlot::Tokens, SlotOptions::default());
            self.dispatch_refresh_slot(RefreshSlot::PluginOperations, SlotOptions::default());
        }
    }

    fn spawn_owner_avatar_fetch(&mut self, owner: String) {
        if !is_valid_github_owner(&owner) {
            debug!(owner = %owner, "Ignored LoadOwnerAvatar for invalid GitHub owner");
            return;
        }
        let owner_key = owner.to_ascii_lowercase();
        if !self.in_flight_avatars.insert(owner_key.clone()) {
            return;
        }
        let client = match self.avatar_client.as_ref() {
            Some(existing) => existing.clone(),
            None => match build_avatar_http_client() {
                Ok(built) => {
                    self.avatar_client = Some(built.clone());
                    built
                }
                Err(err) => {
                    self.in_flight_avatars.remove(&owner_key);
                    debug!(owner = %owner, error = %err, "Failed to initialize avatar HTTP client");
                    return;
                }
            },
        };
        let sink = Arc::clone(&self.sink);
        let internal_tx = self.internal_tx.clone();
        tokio::spawn(async move {
            if let Some(bytes) = fetch_owner_avatar(&client, &owner).await {
                sink.emit(BackendEvent::OwnerAvatarLoaded { owner, bytes });
            }
            if internal_tx
                .send(InternalEvent::OwnerAvatarDone { owner_key })
                .is_err()
            {
                debug!("Runtime actor internal channel closed after avatar fetch");
            }
        });
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};

    use tokio::sync::{Notify, mpsc};

    use super::*;
    use crate::keychain::MemorySecretStore;
    use crate::version_gate::CLIENT_VERSION;

    struct RecordingSink {
        events: Mutex<Vec<BackendEvent>>,
    }

    impl RecordingSink {
        fn new() -> Self {
            Self {
                events: Mutex::new(Vec::new()),
            }
        }

        fn snapshot(&self) -> Vec<BackendEvent> {
            self.events.lock().expect("lock").clone()
        }
    }

    impl EventSink for RecordingSink {
        fn emit(&self, event: BackendEvent) {
            self.events.lock().expect("lock").push(event);
        }
    }

    fn review_state_with_stamp(stamp: &str) -> WalkthroughReviewState {
        WalkthroughReviewState {
            version: 1,
            walkthrough: "walkthroughs/pr.md".to_owned(),
            pr: Some(42),
            stamp: stamp.to_owned(),
            sections: BTreeMap::new(),
            files: BTreeMap::new(),
        }
    }

    #[tokio::test]
    async fn serializes_and_coalesces_walkthrough_review_saves_per_key_in_order() {
        let generation = Arc::new(AtomicU64::new(1));
        let sink = Arc::new(RecordingSink::new());
        let sink_dyn: Arc<dyn EventSink> = sink.clone();
        let (internal_tx, mut internal_rx) = mpsc::unbounded_channel();

        let started_order: Arc<Mutex<Vec<(String, String, String)>>> =
            Arc::new(Mutex::new(Vec::new()));
        let active_per_key: Arc<Mutex<HashMap<(String, String), usize>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let max_concurrency_per_key: Arc<Mutex<HashMap<(String, String), usize>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let gate_first = Arc::new(Notify::new());
        let first_entered = Arc::new(Notify::new());
        let gate_second_key = Arc::new(Notify::new());
        let second_key_entered = Arc::new(Notify::new());

        let mut queue = ReviewSaveQueue::default();

        let dispatch = |run_id: String,
                        name: String,
                        seq: u64,
                        state: WalkthroughReviewState,
                        gate: Option<Arc<Notify>>,
                        entered: Option<Arc<Notify>>| {
            let started_order = Arc::clone(&started_order);
            let active_per_key = Arc::clone(&active_per_key);
            let max_concurrency_per_key = Arc::clone(&max_concurrency_per_key);
            spawn_review_save_task(
                Arc::clone(&generation),
                1,
                Arc::clone(&sink_dyn),
                internal_tx.clone(),
                run_id,
                name,
                seq,
                state,
                move |rid, out_name, st| async move {
                    let key = (rid.clone(), out_name.clone());
                    {
                        let mut active = active_per_key.lock().expect("lock");
                        let count = active.entry(key.clone()).or_insert(0);
                        *count += 1;
                        let mut max_map = max_concurrency_per_key.lock().expect("lock");
                        let max_seen = max_map.entry(key.clone()).or_insert(0);
                        *max_seen = (*max_seen).max(*count);
                    }
                    started_order
                        .lock()
                        .expect("lock")
                        .push((rid, out_name, st.stamp));
                    if let Some(entered) = entered {
                        entered.notify_one();
                    }
                    if let Some(gate) = gate {
                        gate.notified().await;
                    }
                    {
                        let mut active = active_per_key.lock().expect("lock");
                        if let Some(count) = active.get_mut(&key) {
                            *count = count.saturating_sub(1);
                        }
                    }
                    None
                },
            );
        };

        // 1. Rapid burst for ("run-1", "wt"): seq 1 starts immediately; seq 2, 3, 4 coalesce to 4.
        let first = queue
            .enqueue("run-1", "wt", 1, review_state_with_stamp("stamp-1"))
            .expect("seq 1 dispatches immediately");
        dispatch(
            "run-1".to_owned(),
            "wt".to_owned(),
            first.0,
            first.1,
            Some(Arc::clone(&gate_first)),
            Some(Arc::clone(&first_entered)),
        );
        first_entered.notified().await;

        assert!(
            queue
                .enqueue("run-1", "wt", 2, review_state_with_stamp("stamp-2"))
                .is_none()
        );
        assert!(
            queue
                .enqueue("run-1", "wt", 3, review_state_with_stamp("stamp-3"))
                .is_none()
        );
        assert!(
            queue
                .enqueue("run-1", "wt", 4, review_state_with_stamp("stamp-4"))
                .is_none()
        );
        // Out-of-order stale seq 2 must NOT overwrite queued seq 4.
        assert!(
            queue
                .enqueue("run-1", "wt", 2, review_state_with_stamp("stamp-stale"))
                .is_none()
        );

        // 2. Different key ("run-2", "wt") runs concurrently while ("run-1", "wt") is paused.
        let other = queue
            .enqueue("run-2", "wt", 1, review_state_with_stamp("other-1"))
            .expect("different key dispatches concurrently");
        dispatch(
            "run-2".to_owned(),
            "wt".to_owned(),
            other.0,
            other.1,
            Some(Arc::clone(&gate_second_key)),
            Some(Arc::clone(&second_key_entered)),
        );
        second_key_entered.notified().await;

        // Release run-1 seq 1 and run-2 seq 1.
        gate_first.notify_one();
        gate_second_key.notify_one();

        // Drain completion signals just like RuntimeActor::handle_internal.
        let mut completed_count = 0usize;
        while completed_count < 3 {
            let ev = internal_rx.recv().await.expect("internal event");
            let InternalEvent::WalkthroughReviewSaveDone {
                generation: g,
                run_id,
                name,
            } = ev
            else {
                panic!("unexpected internal event: {ev:?}");
            };
            assert_eq!(g, 1);
            completed_count += 1;
            if let Some((next_seq, next_state)) = queue.complete(&run_id, &name) {
                dispatch(run_id, name, next_seq, next_state, None, None);
            }
        }

        // Verify per-key max concurrency was strictly 1 (never overlapping saves for same key).
        let max_map = max_concurrency_per_key.lock().expect("lock");
        assert_eq!(max_map.get(&("run-1".to_owned(), "wt".to_owned())), Some(&1));
        assert_eq!(max_map.get(&("run-2".to_owned(), "wt".to_owned())), Some(&1));

        // Verify run-1 executed ONLY seq 1 then seq 4 (2 and 3 were coalesced, stale 2 ignored).
        let run1_stamps: Vec<String> = started_order
            .lock()
            .expect("lock")
            .iter()
            .filter(|(rid, _, _)| rid == "run-1")
            .map(|(_, _, stamp)| stamp.clone())
            .collect();
        assert_eq!(run1_stamps, vec!["stamp-1", "stamp-4"]);

        // Verify BackendEvent::WalkthroughReviewSaved emitted monotonic seqs 1 then 4 for run-1.
        let run1_saved_seqs: Vec<u64> = sink
            .snapshot()
            .into_iter()
            .filter_map(|ev| match ev {
                BackendEvent::WalkthroughReviewSaved {
                    run_id,
                    seq,
                    error,
                    ..
                } if run_id == "run-1" => {
                    assert!(error.is_none());
                    Some(seq)
                }
                _ => None,
            })
            .collect();
        assert_eq!(run1_saved_seqs, vec![1, 4]);

        // After completion, a subsequent save dispatches immediately again.
        let next = queue.enqueue("run-1", "wt", 5, review_state_with_stamp("stamp-5"));
        assert!(matches!(next, Some((5, _))));
        assert!(
            queue
                .enqueue("run-1", "wt", 6, review_state_with_stamp("stamp-6"))
                .is_none()
        );
        // Clearing on restart reports latest pending seq 6 and unblocks the key.
        let drained = queue.clear_and_drain();
        assert_eq!(drained, vec![("run-1".to_owned(), "wt".to_owned(), 6)]);
        assert!(
            queue
                .enqueue("run-1", "wt", 7, review_state_with_stamp("stamp-7"))
                .is_some()
        );
    }

    #[tokio::test]
    async fn sse_notices_coalesce_within_window_and_route_intents_track_focus() {
        let sink = Arc::new(RecordingSink::new());
        let (internal_tx, _internal_rx) = mpsc::unbounded_channel();
        let root = std::env::temp_dir().join("usine-rune-actor-test");
        let paths = DesktopPaths::from_roots(
            root.join("config"),
            root.join("cache"),
            root.join("data"),
            root.join("instance"),
        );
        let client = Arc::new(UsineClient::new("http://127.0.0.1:1", "tok").expect("client"));

        let mut actor = RuntimeActor {
            options: LaunchOptions::default(),
            paths,
            persisted: PersistedConfig::default(),
            secret_store: Arc::new(MemorySecretStore::persistent()),
            client_version: CLIENT_VERSION.to_owned(),
            client_contract: None,
            supported_api_major: None,
            active_target: ActiveTarget::Local {
                connection_id: None,
                instance_dir: root.join("instance"),
            },
            instance_dir: root.join("instance"),
            sink,
            active_pid: Arc::new(AtomicU32::new(0)),
            generation: Arc::new(AtomicU64::new(1)),
            server: None,
            client: Some(client),
            snapshot: ServerSnapshot::idle(root.join("instance")),
            crash_window: CrashWindow::default(),
            sse_shutdown: None,
            sse_task: None,
            seen_initial_sse_reset: false,
            had_sse_disconnect: false,
            active_view: ActiveView::default(),
            internal_tx,
            allow_volatile_fallback: true,
            bootstrap_member_absent: false,
            provider_login_polling: false,
            url_scheme_registered: false,
            verified_version: None,
            browser_auth_seq: 0,
            pending_browser_auth: None,
            setup_manifest_seq: 0,
            pending_setup_manifest: None,
            setup_needs_installation: false,
            last_setup_tag: None,
            pending_loop_checks: HashMap::new(),
            review_saves: ReviewSaveQueue::default(),
            refreshes: RefreshCoordinator::default(),
            pending_sse_plan: None,
            sse_flush_deadline: None,
            overview_loaded: false,
            initial_load_pending: false,
            avatar_client: None,
            in_flight_avatars: HashSet::new(),
            config_save_in_flight: 0,
            deferred_commands: VecDeque::new(),
            headless: true,
            updater: None,
            preconnected_local: None,
            updater_override: None,
        };

        // Initial reset frame is consumed without arming a refresh.
        actor.handle_change_notice(ChangeNotice {
            revision: 1,
            reset: true,
            changes: Vec::new(),
        });
        assert!(actor.seen_initial_sse_reset);
        assert!(actor.pending_sse_plan.is_none());
        assert!(actor.sse_flush_deadline.is_none());

        // Irrelevant run notice on Overview does not arm a flush deadline.
        actor.handle_change_notice(ChangeNotice {
            revision: 2,
            reset: false,
            changes: vec![crate::api::types::ChangeTarget {
                kind: "run".to_owned(),
                id: "run-99".to_owned(),
                repository: None,
            }],
        });
        assert!(actor.pending_sse_plan.is_none());
        assert!(actor.sse_flush_deadline.is_none());

        // Burst of attention + activity notices coalesce into one pending plan with a fixed deadline.
        actor.handle_change_notice(ChangeNotice {
            revision: 3,
            reset: false,
            changes: vec![crate::api::types::ChangeTarget {
                kind: "attention".to_owned(),
                id: "instance".to_owned(),
                repository: None,
            }],
        });
        let first_deadline = actor.sse_flush_deadline.expect("deadline armed");

        actor.handle_change_notice(ChangeNotice {
            revision: 4,
            reset: false,
            changes: vec![crate::api::types::ChangeTarget {
                kind: "activity".to_owned(),
                id: "instance".to_owned(),
                repository: None,
            }],
        });
        assert_eq!(
            actor.sse_flush_deadline,
            Some(first_deadline),
            "subsequent notices inside the 250ms batch window must not starve the flush deadline"
        );
        let pending = actor.pending_sse_plan.as_ref().expect("coalesced plan");
        assert!(pending.attention);
        assert!(pending.desk);
        assert!(!pending.overview);
        assert_eq!(actor.refreshes.in_flight_count(), 0);

        // Route intent tracking across Board -> TaskDetail -> Overview.
        actor.record_view_intent(&AppCommand::SelectProject("alpha".to_owned()));
        assert!(!actor.active_view.overview_open);
        assert!(actor.active_view.board_or_tasks_open);
        assert!(!actor.active_view.project_full);

        actor.record_view_intent(&AppCommand::OpenTask {
            repository: "acme/alpha".to_owned(),
            number: 7,
        });
        assert!(!actor.active_view.overview_open);
        assert!(!actor.active_view.board_or_tasks_open);
        assert!(!actor.active_view.project_full);
        assert_eq!(
            actor.active_view.task,
            Some(TaskKey {
                repository: "acme/alpha".to_owned(),
                number: 7,
            })
        );

        // OpenRun stays neutral on route flags (shared by RunDrawer and RunDetail).
        actor.record_view_intent(&AppCommand::SelectProject("alpha".to_owned()));
        actor.record_view_intent(&AppCommand::OpenRun {
            run_id: "run-1".to_owned(),
        });
        assert!(actor.active_view.board_or_tasks_open);
        assert_eq!(actor.active_view.run_id.as_deref(), Some("run-1"));

        actor.record_view_intent(&AppCommand::EnterOverview);
        assert!(actor.active_view.overview_open);
        assert!(!actor.active_view.board_or_tasks_open);

        // Tasks (project_full = true) -> TaskDetail resets project_full while keeping Project slot relevant.
        actor.record_view_intent(&AppCommand::SelectProjectFull("alpha".to_owned()));
        assert!(actor.active_view.board_or_tasks_open);
        assert!(actor.active_view.project_full);
        assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Desk));

        actor.record_view_intent(&AppCommand::OpenTask {
            repository: "acme/alpha".to_owned(),
            number: 9,
        });
        assert!(!actor.active_view.board_or_tasks_open);
        assert!(!actor.active_view.project_full);
        assert!(
            actor
                .active_view
                .is_slot_relevant(&RefreshSlot::Project("alpha".to_owned()))
        );
        assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Desk));

        // Early shell-only OverviewFetched must NOT mark overview_loaded so full overview still fetches.
        let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
        let gen0 = actor.current_gen();
        assert!(!actor.overview_loaded);
        assert!(
            actor
                .handle_internal(
                    InternalEvent::OverviewFetched {
                        generation: gen0,
                        needs_setup: false,
                        full: false,
                    },
                    &mut cmd_rx,
                )
                .await
        );
        assert!(
            !actor.overview_loaded,
            "shell-only OverviewFetched must not set overview_loaded"
        );
        assert!(
            actor
                .handle_internal(
                    InternalEvent::OverviewFetched {
                        generation: gen0,
                        needs_setup: false,
                        full: true,
                    },
                    &mut cmd_rx,
                )
                .await
        );
        assert!(actor.overview_loaded);
    }

    #[tokio::test]
    async fn conversation_panel_creation_preserves_active_view_and_guards_stale_fetches() {
        use crate::api::types::{ConversationRecord, ConversationView};
        use crate::commands::ConversationCreateOrigin;

        let sink = Arc::new(RecordingSink::new());
        let (internal_tx, _internal_rx) = mpsc::unbounded_channel();
        let root = std::env::temp_dir().join("usine-rune-actor-conv-test");
        let paths = DesktopPaths::from_roots(
            root.join("config"),
            root.join("cache"),
            root.join("data"),
            root.join("instance"),
        );

        let mut actor = RuntimeActor {
            options: LaunchOptions::default(),
            paths,
            persisted: PersistedConfig::default(),
            secret_store: Arc::new(MemorySecretStore::persistent()),
            client_version: CLIENT_VERSION.to_owned(),
            client_contract: None,
            supported_api_major: None,
            active_target: ActiveTarget::Local {
                connection_id: None,
                instance_dir: root.join("instance"),
            },
            instance_dir: root.join("instance"),
            sink: sink.clone(),
            active_pid: Arc::new(AtomicU32::new(0)),
            generation: Arc::new(AtomicU64::new(1)),
            server: None,
            client: None,
            snapshot: ServerSnapshot::idle(root.join("instance")),
            crash_window: CrashWindow::default(),
            sse_shutdown: None,
            sse_task: None,
            seen_initial_sse_reset: true,
            had_sse_disconnect: false,
            active_view: ActiveView::default(),
            internal_tx,
            allow_volatile_fallback: true,
            bootstrap_member_absent: false,
            provider_login_polling: false,
            url_scheme_registered: false,
            verified_version: None,
            browser_auth_seq: 0,
            pending_browser_auth: None,
            setup_manifest_seq: 0,
            pending_setup_manifest: None,
            setup_needs_installation: false,
            last_setup_tag: None,
            pending_loop_checks: HashMap::new(),
            review_saves: ReviewSaveQueue::default(),
            refreshes: RefreshCoordinator::default(),
            pending_sse_plan: None,
            sse_flush_deadline: None,
            overview_loaded: true,
            initial_load_pending: false,
            avatar_client: None,
            in_flight_avatars: HashSet::new(),
            config_save_in_flight: 0,
            deferred_commands: VecDeque::new(),
            headless: true,
            updater: None,
            preconnected_local: None,
            updater_override: None,
        };
        let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
        let gen0 = actor.current_gen();

        // Start on a project board.
        actor.record_view_intent(&AppCommand::SelectProject("core".to_owned()));
        assert!(actor.active_view.board_or_tasks_open);
        assert!(!actor.active_view.conversations_open);

        // ConversationSelected (from slide-over panel creation) must preserve board_or_tasks_open.
        actor
            .handle_internal(
                InternalEvent::ConversationSelected {
                    generation: gen0,
                    conversation_id: "conv-b".to_owned(),
                },
                &mut cmd_rx,
            )
            .await;
        assert!(
            actor.active_view.board_or_tasks_open,
            "selecting/creating from panel must not clobber underlying route flags"
        );
        assert!(!actor.active_view.conversations_open);
        assert_eq!(actor.active_view.conversation_id.as_deref(), Some("conv-b"));

        // Reference preload slots (Project & Configuration) stay relevant while conversation is open.
        assert!(
            actor
                .active_view
                .is_slot_relevant(&RefreshSlot::Project("other-proj".to_owned()))
        );
        assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Configuration));

        // Stale ConversationFetched for conv-a must be dropped without emitting or advancing cursor.
        let make_conv = |id: &str| ConversationView {
            conversation: ConversationRecord {
                id: id.to_owned(),
                title: format!("Title {id}"),
                scope: serde_json::json!({ "_tag": "Instance" }),
                anchor: None,
                created_by: "operator".to_owned(),
                created_at: "2026-12-10T10:00:00Z".to_owned(),
            },
            messages: Vec::new(),
            turns: Vec::new(),
            requests: Vec::new(),
        };
        actor
            .handle_internal(
                InternalEvent::ConversationFetched {
                    generation: gen0,
                    conversation_id: "conv-a".to_owned(),
                    detail: Some(Box::new(make_conv("conv-a"))),
                    events: Some((Vec::new(), 99)),
                },
                &mut cmd_rx,
            )
            .await;
        assert!(sink.snapshot().is_empty());
        assert_eq!(actor.active_view.conversation_next_event, 0);

        // Matching ConversationFetched for conv-b emits and advances conversation_next_event.
        actor
            .handle_internal(
                InternalEvent::ConversationFetched {
                    generation: gen0,
                    conversation_id: "conv-b".to_owned(),
                    detail: Some(Box::new(make_conv("conv-b"))),
                    events: Some((Vec::new(), 42)),
                },
                &mut cmd_rx,
            )
            .await;
        assert_eq!(actor.active_view.conversation_next_event, 42);
        let events = sink.snapshot();
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::ConversationLoaded(c) if c.conversation.id == "conv-b"
        )));
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::ConversationEventsLoaded { conversation_id, next: 42, .. }
                if conversation_id == "conv-b"
        )));

        // Offline CreateConversation routes errors strictly by origin without cross-surface leakage.
        actor
            .handle_command(
                AppCommand::CreateConversation {
                    project: None,
                    title: None,
                    anchor: None,
                    body: "hi".to_owned(),
                    origin: ConversationCreateOrigin::Panel,
                },
                &mut cmd_rx,
            )
            .await;
        let after_panel = sink.snapshot();
        assert!(
            after_panel
                .iter()
                .any(|ev| matches!(ev, BackendEvent::ConversationStartFailed { .. })),
            "Panel origin failure must emit ConversationStartFailed"
        );
        assert!(
            !after_panel
                .iter()
                .any(|ev| matches!(ev, BackendEvent::ConversationCreateFailed { .. })),
            "Panel origin failure must NOT leak ConversationCreateFailed into RunDrawer"
        );

        let before_drawer_len = after_panel.len();
        actor
            .handle_command(
                AppCommand::CreateConversation {
                    project: Some("core".to_owned()),
                    title: None,
                    anchor: None,
                    body: "steer".to_owned(),
                    origin: ConversationCreateOrigin::RunDrawer,
                },
                &mut cmd_rx,
            )
            .await;
        let drawer_events = &sink.snapshot()[before_drawer_len..];
        assert!(
            drawer_events
                .iter()
                .any(|ev| matches!(ev, BackendEvent::ConversationCreateFailed { .. })),
            "RunDrawer origin failure must emit ConversationCreateFailed"
        );
        assert!(
            !drawer_events
                .iter()
                .any(|ev| matches!(ev, BackendEvent::ConversationStartFailed { .. })),
            "RunDrawer origin failure must NOT leak ConversationStartFailed into composer"
        );
    }

    #[tokio::test]
    async fn full_mode_sections_offline_errors_and_sse_reconnect_session_refresh_work() {
        use crate::api::types::{
            ConfigurationReplacement, ConfigurationWrite, CreateTokenRequest, StatisticsWindow,
        };

        let sink = Arc::new(RecordingSink::new());
        let (internal_tx, _internal_rx) = mpsc::unbounded_channel();
        let root = std::env::temp_dir().join("usine-rune-actor-fullmode-test");
        let paths = DesktopPaths::from_roots(
            root.join("config"),
            root.join("cache"),
            root.join("data"),
            root.join("instance"),
        );

        let mut actor = RuntimeActor {
            options: LaunchOptions::default(),
            paths,
            persisted: PersistedConfig::default(),
            secret_store: Arc::new(MemorySecretStore::persistent()),
            client_version: CLIENT_VERSION.to_owned(),
            client_contract: None,
            supported_api_major: None,
            active_target: ActiveTarget::Local {
                connection_id: None,
                instance_dir: root.join("instance"),
            },
            instance_dir: root.join("instance"),
            sink: sink.clone(),
            active_pid: Arc::new(AtomicU32::new(0)),
            generation: Arc::new(AtomicU64::new(1)),
            server: None,
            client: None,
            snapshot: ServerSnapshot::idle(root.join("instance")),
            crash_window: CrashWindow::default(),
            sse_shutdown: None,
            sse_task: None,
            seen_initial_sse_reset: true,
            had_sse_disconnect: false,
            active_view: ActiveView::default(),
            internal_tx,
            allow_volatile_fallback: true,
            bootstrap_member_absent: false,
            provider_login_polling: false,
            url_scheme_registered: false,
            verified_version: None,
            browser_auth_seq: 0,
            pending_browser_auth: None,
            setup_manifest_seq: 0,
            pending_setup_manifest: None,
            setup_needs_installation: false,
            last_setup_tag: None,
            pending_loop_checks: HashMap::new(),
            review_saves: ReviewSaveQueue::default(),
            refreshes: RefreshCoordinator::default(),
            pending_sse_plan: None,
            sse_flush_deadline: None,
            overview_loaded: true,
            initial_load_pending: false,
            avatar_client: None,
            in_flight_avatars: HashSet::new(),
            config_save_in_flight: 0,
            deferred_commands: VecDeque::new(),
            headless: true,
            updater: None,
            preconnected_local: None,
            updater_override: None,
        };
        let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
        let gen0 = actor.current_gen();

        // Full-mode section tracking and slot relevance.
        actor.record_view_intent(&AppCommand::EnterConfigSection {
            section: ConfigSection::Workers,
        });
        assert!(actor.active_view.is_workers_active());
        assert!(actor.active_view.is_configuration_active());
        assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Workers));
        assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Members));
        assert!(!actor.active_view.is_slot_relevant(&RefreshSlot::Tokens));

        actor.record_view_intent(&AppCommand::EnterConfigSection {
            section: ConfigSection::History {
                project: Some("core".to_owned()),
                kind: Some("loop".to_owned()),
                identifier: None,
            },
        });
        assert!(actor.active_view.is_history_active());
        assert_eq!(actor.active_view.revisions_filter.project.as_deref(), Some("core"));
        assert_eq!(actor.active_view.revisions_filter.kind.as_deref(), Some("loop"));
        assert!(actor.active_view.is_slot_relevant(&RefreshSlot::ConfigRevisions));

        actor.record_view_intent(&AppCommand::EnterOverview);
        assert!(actor.active_view.overview_open);
        assert!(actor.active_view.config_section.is_none());
        actor.record_view_intent(&AppCommand::LoadStatistics {
            window: StatisticsWindow::Days7,
        });
        assert!(actor.active_view.statistics_active);
        assert_eq!(actor.active_view.statistics_window, StatisticsWindow::Days7);
        assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Statistics));

        // Offline commands emit typed error events instead of hanging.
        actor
            .handle_command(
                AppCommand::SaveConfigurationEntity {
                    kind: "agent".to_owned(),
                    identifier: "dev".to_owned(),
                    replacement: ConfigurationReplacement {
                        expected: 1,
                        value: Some(serde_json::json!({})),
                        text: None,
                        message: None,
                        save: None,
                        position: None,
                    },
                },
                &mut cmd_rx,
            )
            .await;
        actor
            .handle_command(
                AppCommand::RevertConfigurationRevision {
                    number: 3,
                    write: ConfigurationWrite {
                        expected: 4,
                        message: None,
                        save: None,
                    },
                },
                &mut cmd_rx,
            )
            .await;
        actor
            .handle_command(
                AppCommand::CreateToken(CreateTokenRequest {
                    name: "cli".to_owned(),
                    scopes: Vec::new(),
                    operations: None,
                    plugin_operations: None,
                    expires_at: None,
                }),
                &mut cmd_rx,
            )
            .await;
        actor
            .handle_command(AppCommand::LoadPlugins, &mut cmd_rx)
            .await;
        actor
            .handle_command(AppCommand::LoadPluginOperations, &mut cmd_rx)
            .await;
        actor
            .handle_command(
                AppCommand::RunPluginPreflight {
                    name: "linear".to_owned(),
                },
                &mut cmd_rx,
            )
            .await;
        actor
            .handle_command(
                AppCommand::CallOperation {
                    operation: "linear.sync".to_owned(),
                    parameters: serde_json::Map::new(),
                    repository: None,
                    label: "Sync Linear".to_owned(),
                },
                &mut cmd_rx,
            )
            .await;
        actor
            .handle_command(
                AppCommand::SignOut {
                    revoke_remote: false,
                },
                &mut cmd_rx,
            )
            .await;

        let events = sink.snapshot();
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::ConfigurationEntitySaved {
                kind,
                identifier,
                result: Err(ConfigurationWriteError::Other { .. }),
            } if kind == "agent" && identifier == "dev"
        )));
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::ConfigurationRevisionReverted {
                number: 3,
                result: Err(ConfigurationWriteError::Other { .. }),
            }
        )));
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::TokenCreated { name, result: Err(_) } if name == "cli"
        )));
        assert!(
            events
                .iter()
                .any(|ev| matches!(ev, BackendEvent::PluginsLoaded(Err(_))))
        );
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::PluginOperationsLoaded(ops) if ops.is_empty()
        )));
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::PluginPreflightLoaded { name, result: Err(_) } if name == "linear"
        )));
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::OperationResult {
                operation,
                label,
                result: Err(_),
            } if operation == "linear.sync" && label == "Sync Linear"
        )));
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::SignedOut {
                error: None,
                disconnected: true
            }
        )));

        // SSE disconnect followed by reconnect tracks `had_sse_disconnect` and clears it on reconnect.
        actor
            .handle_internal(
                InternalEvent::SseConnected {
                    generation: gen0,
                    connected: false,
                },
                &mut cmd_rx,
            )
            .await;
        assert!(actor.had_sse_disconnect);

        actor
            .handle_internal(
                InternalEvent::SseConnected {
                    generation: gen0,
                    connected: true,
                },
                &mut cmd_rx,
            )
            .await;
        assert!(!actor.had_sse_disconnect);
    }

    #[tokio::test]
    async fn sign_out_error_preserves_client_and_providers_and_config_write_tracking() {
        let sink = Arc::new(RecordingSink::new());
        let (internal_tx, _internal_rx) = mpsc::unbounded_channel();
        let root = std::env::temp_dir().join("usine-rune-actor-signout-test");
        let paths = DesktopPaths::from_roots(
            root.join("config"),
            root.join("cache"),
            root.join("data"),
            root.join("instance"),
        );
        let options = LaunchOptions {
            origin: Some("http://127.0.0.1:4190".to_owned()),
            ..LaunchOptions::default()
        };
        let client = Arc::new(
            UsineClient::new_remote("http://127.0.0.1:4190", "test-device-token")
                .expect("valid remote loopback client"),
        );
        let mut actor = RuntimeActor {
            options,
            paths,
            persisted: PersistedConfig::default(),
            secret_store: Arc::new(MemorySecretStore::persistent()),
            client_version: CLIENT_VERSION.to_owned(),
            client_contract: None,
            supported_api_major: None,
            active_target: ActiveTarget::Remote {
                connection_id: None,
                origin: "http://127.0.0.1:4190".to_owned(),
                cli_token: None,
                cli_token_error: None,
            },
            instance_dir: root.join("instance"),
            sink: sink.clone(),
            active_pid: Arc::new(AtomicU32::new(0)),
            generation: Arc::new(AtomicU64::new(1)),
            server: None,
            client: Some(client),
            snapshot: ServerSnapshot {
                phase: ServerPhase::Ready,
                instance_dir: root.join("instance"),
                remote_origin: Some("http://127.0.0.1:4190".to_owned()),
                url: Some("http://127.0.0.1:4190".to_owned()),
                port: Some(4190),
                version: Some("0.9.0".to_owned()),
                pid: None,
                log_file: None,
                error: None,
                restart_attempt: 0,
                member_login: Some("operator".to_owned()),
            },
            crash_window: CrashWindow::default(),
            sse_shutdown: None,
            sse_task: None,
            seen_initial_sse_reset: true,
            had_sse_disconnect: false,
            active_view: ActiveView::default(),
            internal_tx,
            allow_volatile_fallback: true,
            bootstrap_member_absent: false,
            provider_login_polling: false,
            url_scheme_registered: false,
            verified_version: None,
            browser_auth_seq: 0,
            pending_browser_auth: None,
            setup_manifest_seq: 0,
            pending_setup_manifest: None,
            setup_needs_installation: false,
            last_setup_tag: None,
            pending_loop_checks: HashMap::new(),
            review_saves: ReviewSaveQueue::default(),
            refreshes: RefreshCoordinator::default(),
            pending_sse_plan: None,
            sse_flush_deadline: None,
            overview_loaded: true,
            initial_load_pending: false,
            avatar_client: None,
            in_flight_avatars: HashSet::new(),
            config_save_in_flight: 2,
            deferred_commands: VecDeque::new(),
            headless: true,
            updater: None,
            preconnected_local: None,
            updater_override: None,
        };
        let (_cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();

        // m3: ConfigWriteDone decrements `config_save_in_flight` saturating at 0.
        actor
            .handle_internal(InternalEvent::ConfigWriteDone { generation: 1 }, &mut cmd_rx)
            .await;
        assert_eq!(actor.config_save_in_flight, 1);
        actor
            .handle_internal(InternalEvent::ConfigWriteDone { generation: 1 }, &mut cmd_rx)
            .await;
        assert_eq!(actor.config_save_in_flight, 0);
        actor
            .handle_internal(InternalEvent::ConfigWriteDone { generation: 1 }, &mut cmd_rx)
            .await;
        assert_eq!(actor.config_save_in_flight, 0);

        // C1: Failed remote sign-out MUST NOT disconnect the client or drop ServerPhase::Ready.
        actor
            .handle_internal(
                InternalEvent::SignedOutComplete {
                    generation: 1,
                    error: Some("HTTP 500 server unreachable".to_owned()),
                    disconnect_remote: false,
                    disconnected: false,
                },
                &mut cmd_rx,
            )
            .await;
        assert!(actor.client.is_some());
        assert_eq!(actor.snapshot.phase, ServerPhase::Ready);
        assert_eq!(actor.snapshot.member_login.as_deref(), Some("operator"));

        // C1: Successful remote sign-out disconnects client and transitions to Idle.
        actor
            .handle_internal(
                InternalEvent::SignedOutComplete {
                    generation: 1,
                    error: None,
                    disconnect_remote: true,
                    disconnected: true,
                },
                &mut cmd_rx,
            )
            .await;
        assert!(actor.client.is_none());
        assert_eq!(actor.snapshot.phase, ServerPhase::Idle);
        assert_eq!(actor.snapshot.member_login, None);

        // C2: LoadProviders works independently and emits ProvidersLoaded(Err) when offline.
        actor.record_view_intent(&AppCommand::EnterConfigSection {
            section: ConfigSection::InstanceSettings,
        });
        assert!(actor.active_view.is_providers_active());
        assert!(actor.active_view.is_upgrades_active());
        assert!(actor.active_view.is_configuration_active());
        assert!(actor.active_view.is_slot_relevant(&RefreshSlot::Providers));
        actor
            .handle_command(AppCommand::LoadProviders, &mut cmd_rx)
            .await;

        let events = sink.snapshot();
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::SignedOut {
                error: Some(_),
                disconnected: false
            }
        )));
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::SignedOut {
                error: None,
                disconnected: true
            }
        )));
        assert!(events.iter().any(|ev| matches!(
            ev,
            BackendEvent::ProvidersLoaded(Err(_))
        )));
    }
}
