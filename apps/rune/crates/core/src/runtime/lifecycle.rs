//! Server boot, instance switching, SSE stream lifecycle, crash recovery, and shutdown.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use tokio::sync::{mpsc, watch};
use tracing::{debug, info, warn};

use crate::api::client::UsineClient;
use crate::api::sse::run_change_stream;
use crate::bootstrap::ensure_essential_instance;
use crate::commands::{AppCommand, BackendEvent, ServerPhase, ServerSnapshot};
use crate::config::{
    REMOTE_TOKEN_ENV, discover_server_entry, display_origin_host, normalize_path,
    pick_loopback_port,
};
use crate::runtime::actor::{BootOutcome, RuntimeActor};
use crate::runtime::fetch::{ActiveView, InternalEvent};
use crate::runtime::refresh::{RefreshSlot, SlotOptions};
use crate::server::{CrashDecision, ManagedServer, ServerError, ServerLaunchSpec};
use crate::shell_env::{load_runtime_env, resolve_node_binary};

impl RuntimeActor {
    /// Runs server boot, handling immediate `SwitchInstance` chains and returning `false` on shutdown.
    pub(super) async fn boot_loop(
        &mut self,
        mut restart_attempt: u32,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> bool {
        loop {
            match self.boot_current_instance(restart_attempt, cmd_rx).await {
                BootOutcome::Started | BootOutcome::Failed => return true,
                BootOutcome::SwitchInstance(new_dir) => {
                    self.prepare_switch_instance(new_dir).await;
                    restart_attempt = 0;
                }
                BootOutcome::Shutdown => return false,
            }
        }
    }

    async fn boot_current_instance(
        &mut self,
        restart_attempt: u32,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> BootOutcome {
        if let Some(origin) = self.options.origin.clone() {
            return self
                .connect_remote(origin, restart_attempt, cmd_rx)
                .await;
        }

        self.stop_active_server().await;
        let gen_id = self.bump_gen();
        self.seen_initial_sse_reset = false;
        self.had_sse_disconnect = false;
        self.bootstrap_member_absent = false;
        self.provider_login_polling = false;

        self.snapshot = ServerSnapshot {
            phase: ServerPhase::Bootstrapping,
            instance_dir: self.instance_dir.clone(),
            remote_origin: None,
            url: None,
            port: None,
            version: None,
            pid: None,
            log_file: Some(self.paths.server_log_file.clone()),
            error: None,
            restart_attempt,
            member_login: None,
        };
        self.emit_snapshot();

        if let Err(err) = ensure_essential_instance(&self.instance_dir) {
            self.enter_terminal_error(err.to_string(), restart_attempt);
            return BootOutcome::Failed;
        }

        let server_entry = match discover_server_entry(self.options.server_entry.as_deref()) {
            Ok(path) => path,
            Err(err) => {
                self.enter_terminal_error(err.to_string(), restart_attempt);
                return BootOutcome::Failed;
            }
        };

        let env_cache_path = self.paths.env_cache_file.clone();
        let env = {
            let mut env_fut = std::pin::pin!(load_runtime_env(&env_cache_path));
            loop {
                tokio::select! {
                    env = &mut env_fut => break env,
                    maybe_cmd = cmd_rx.recv() => {
                        match maybe_cmd {
                            None | Some(AppCommand::Shutdown) => return BootOutcome::Shutdown,
                            Some(AppCommand::SwitchInstance(new_dir)) => {
                                return BootOutcome::SwitchInstance(new_dir);
                            }
                            Some(other) => self.record_view_intent(&other),
                        }
                    }
                }
            }
        };
        let node_bin = match resolve_node_binary(&env) {
            Ok(path) => path,
            Err(err) => {
                self.enter_terminal_error(err.to_string(), restart_attempt);
                return BootOutcome::Failed;
            }
        };

        let port = match pick_loopback_port(self.options.preferred_port) {
            Ok(port) => port,
            Err(err) => {
                self.enter_terminal_error(err.to_string(), restart_attempt);
                return BootOutcome::Failed;
            }
        };

        self.snapshot.phase = ServerPhase::Starting;
        self.snapshot.port = Some(port);
        self.snapshot.url = Some(format!("http://127.0.0.1:{port}"));
        self.emit_snapshot();

        let mut spec = ServerLaunchSpec::for_usine_server(
            node_bin,
            server_entry,
            self.instance_dir.clone(),
            port,
            env,
            self.paths.server_log_file.clone(),
        );
        if self.allow_volatile_fallback {
            spec = spec.with_allow_volatile_instance();
        }

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let mut start_fut = std::pin::pin!(ManagedServer::start(
            spec,
            Some(Arc::clone(&self.sink)),
            Some(cancel_rx),
        ));

        let mut pending_switch: Option<PathBuf> = None;

        let start_result = loop {
            tokio::select! {
                res = &mut start_fut => break res,
                maybe_cmd = cmd_rx.recv() => {
                    match maybe_cmd {
                        None | Some(AppCommand::Shutdown) => {
                            if cancel_tx.send(true).is_err() {
                                debug!("Cancel channel closed during startup");
                            }
                            if let Ok(server) = start_fut.await {
                                server.stop().await;
                            }
                            return BootOutcome::Shutdown;
                        }
                        Some(AppCommand::SwitchInstance(new_dir)) => {
                            pending_switch = Some(new_dir);
                            if cancel_tx.send(true).is_err() {
                                debug!("Cancel channel closed during instance switch");
                            }
                            if let Ok(server) = start_fut.await {
                                server.stop().await;
                            }
                            break Err(ServerError::Cancelled);
                        }
                        Some(other) => {
                            self.record_view_intent(&other);
                        }
                    }
                }
            }
        };

        if let Some(new_dir) = pending_switch {
            return BootOutcome::SwitchInstance(new_dir);
        }

        match start_result {
            Ok(server) => {
                let client = match UsineClient::new(server.base_url(), server.admin_token()) {
                    Ok(client) => Arc::new(client),
                    Err(err) => {
                        server.stop().await;
                        self.enter_terminal_error(err.to_string(), restart_attempt);
                        return BootOutcome::Failed;
                    }
                };

                self.active_pid
                    .store(server.pid().unwrap_or(0), Ordering::SeqCst);
                self.snapshot = ServerSnapshot {
                    phase: ServerPhase::Ready,
                    instance_dir: self.instance_dir.clone(),
                    remote_origin: None,
                    url: Some(server.base_url().to_owned()),
                    port: Some(server.port()),
                    version: server.version().map(ToOwned::to_owned),
                    pid: server.pid(),
                    log_file: Some(server.log_file().to_path_buf()),
                    error: None,
                    restart_attempt: 0,
                    member_login: None,
                };
                self.server = Some(server);
                self.client = Some(Arc::clone(&client));
                self.emit_snapshot();

                self.start_sse_stream(gen_id, Arc::clone(&client));
                self.spawn_initial_load();
                BootOutcome::Started
            }
            Err(ServerError::Cancelled) => BootOutcome::Failed,
            Err(err) => {
                self.handle_server_failure(err.to_string(), gen_id);
                BootOutcome::Failed
            }
        }
    }

    async fn connect_remote(
        &mut self,
        origin: String,
        restart_attempt: u32,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> BootOutcome {
        self.stop_active_server().await;
        let gen_id = self.bump_gen();
        self.seen_initial_sse_reset = false;
        self.had_sse_disconnect = false;
        self.bootstrap_member_absent = true;
        self.provider_login_polling = false;

        let host_label = display_origin_host(&origin);
        self.snapshot = ServerSnapshot {
            phase: ServerPhase::Starting,
            instance_dir: self.instance_dir.clone(),
            remote_origin: Some(host_label.clone()),
            url: Some(origin.clone()),
            port: None,
            version: None,
            pid: None,
            log_file: None,
            error: None,
            restart_attempt,
            member_login: None,
        };
        self.emit_snapshot();

        let token = match self.options.resolve_remote_token() {
            Ok(Some(token)) => token,
            Ok(None) => {
                self.enter_terminal_error(
                    format!(
                        "{REMOTE_TOKEN_ENV} is required with --origin. Create a device token under Tokens in your usine instance and launch with: {REMOTE_TOKEN_ENV}=<token> usine-rune --origin {origin}"
                    ),
                    restart_attempt,
                );
                return BootOutcome::Failed;
            }
            Err(err) => {
                self.enter_terminal_error(err.to_string(), restart_attempt);
                return BootOutcome::Failed;
            }
        };

        let client = match UsineClient::new_remote(&origin, token) {
            Ok(client) => Arc::new(client),
            Err(err) => {
                self.enter_terminal_error(err.to_string(), restart_attempt);
                return BootOutcome::Failed;
            }
        };

        let verify_result = {
            let mut verify_fut = std::pin::pin!(client.verify_session());
            loop {
                tokio::select! {
                    res = &mut verify_fut => break res,
                    maybe_cmd = cmd_rx.recv() => {
                        match maybe_cmd {
                            None | Some(AppCommand::Shutdown) => return BootOutcome::Shutdown,
                            Some(AppCommand::SwitchInstance(new_dir)) => {
                                return BootOutcome::SwitchInstance(new_dir);
                            }
                            Some(other) => self.record_view_intent(&other),
                        }
                    }
                }
            }
        };

        match verify_result {
            Ok(session) => {
                if let Some(refusal) = session.refusal.clone() {
                    self.sink.emit(BackendEvent::SessionLoaded(session));
                    self.enter_terminal_error(refusal, restart_attempt);
                    return BootOutcome::Failed;
                }
                let login = session.member.as_ref().map(|m| m.login.clone());
                info!(
                    origin = %origin,
                    login = ?login,
                    "Connected to remote usine instance"
                );
                self.snapshot = ServerSnapshot {
                    phase: ServerPhase::Ready,
                    instance_dir: self.instance_dir.clone(),
                    remote_origin: Some(host_label),
                    url: Some(origin),
                    port: None,
                    version: None,
                    pid: None,
                    log_file: None,
                    error: None,
                    restart_attempt: 0,
                    member_login: login,
                };
                self.server = None;
                self.client = Some(Arc::clone(&client));
                self.emit_snapshot();
                self.sink.emit(BackendEvent::SessionLoaded(session));

                self.start_sse_stream(gen_id, Arc::clone(&client));
                self.spawn_initial_load();
                BootOutcome::Started
            }
            Err(err) => {
                warn!(origin = %origin, error = %err, "Failed to verify remote usine session");
                self.enter_terminal_error(
                    format!("Could not connect to {origin}: {err}"),
                    restart_attempt,
                );
                BootOutcome::Failed
            }
        }
    }

    fn spawn_initial_load(&mut self) {
        let Some(client) = self.client.as_ref() else {
            return;
        };
        let is_remote = client.is_remote();
        self.overview_loaded = false;
        self.initial_load_pending = true;
        if let Some(ctx) = self.fetch_ctx() {
            tokio::spawn(async move {
                ctx.fetch_versions().await;
            });
        }
        if !is_remote {
            self.dispatch_refresh_slot(RefreshSlot::Session, SlotOptions::default());
        }
        self.dispatch_refresh_slot(
            RefreshSlot::Overview,
            SlotOptions {
                overview_full: true,
                upgrade_member_if_ready: true,
                ..SlotOptions::default()
            },
        );
        self.dispatch_refresh_slot(RefreshSlot::Desk, SlotOptions::default());
        if self.active_view.board_or_tasks_open
            && let Some(project) = self.active_view.project.clone()
        {
            let full = self.active_view.project_full;
            self.dispatch_refresh_slot(
                RefreshSlot::Project(project.clone()),
                SlotOptions {
                    project_full: full,
                    ..SlotOptions::default()
                },
            );
            if !full {
                for lane in self.active_view.unfolded_lanes_for(&project) {
                    self.dispatch_refresh_slot(
                        RefreshSlot::UnfoldedLane(project.clone(), lane),
                        SlotOptions::default(),
                    );
                }
            }
        }
        if let Some(task_key) = self.active_view.task.clone() {
            self.dispatch_refresh_slot(RefreshSlot::Task(task_key), SlotOptions::default());
        }
        if let Some(run_id) = self.active_view.run_id.clone() {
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
        if self.active_view.loops_open {
            if let Some(project) = self.active_view.project.clone() {
                self.dispatch_refresh_slot(
                    RefreshSlot::FlowProject(project),
                    SlotOptions::default(),
                );
            } else {
                self.dispatch_refresh_slot(RefreshSlot::Configuration, SlotOptions::default());
            }
        }
        if self.active_view.conversation_id.is_some() {
            self.dispatch_refresh_slot(RefreshSlot::ActiveConversation, SlotOptions::default());
        }
        if self.active_view.setup_open {
            self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
        }
        if self.active_view.is_providers_active() {
            self.dispatch_refresh_slot(RefreshSlot::Providers, SlotOptions::default());
        }
        if (self.active_view.overview_open || self.active_view.is_configuration_active())
            && self.active_view.statistics_active
        {
            self.dispatch_refresh_slot(RefreshSlot::Statistics, SlotOptions::default());
        }
        if self.active_view.overview_open && self.active_view.run_statistics_active {
            self.dispatch_refresh_slot(RefreshSlot::RunStatistics, SlotOptions::default());
        }
        if self.active_view.is_configuration_active() {
            self.dispatch_refresh_slot(RefreshSlot::Configuration, SlotOptions::default());
        }
        if self.active_view.is_workers_active() {
            self.dispatch_refresh_slot(RefreshSlot::Workers, SlotOptions::default());
        }
        if self.active_view.is_upgrades_active() {
            self.dispatch_refresh_slot(RefreshSlot::Upgrade, SlotOptions::default());
        }
        if self.active_view.is_members_active() {
            self.dispatch_refresh_slot(RefreshSlot::Members, SlotOptions::default());
            self.dispatch_refresh_slot(RefreshSlot::GitHubIdentity, SlotOptions::default());
        }
        if self.active_view.is_tokens_active() {
            self.dispatch_refresh_slot(RefreshSlot::Tokens, SlotOptions::default());
            self.dispatch_refresh_slot(RefreshSlot::PluginOperations, SlotOptions::default());
        }
        if self.active_view.is_supervisor_permissions_active() {
            self.dispatch_refresh_slot(RefreshSlot::SupervisorGrants, SlotOptions::default());
            self.dispatch_refresh_slot(RefreshSlot::SupervisorActions, SlotOptions::default());
        }
        if self.active_view.is_history_active() {
            self.dispatch_refresh_slot(RefreshSlot::ConfigRevisions, SlotOptions::default());
        }
    }

    pub(super) fn start_sse_stream(&mut self, gen_id: u64, client: Arc<UsineClient>) {
        self.stop_sse_nowait();
        let (tx, rx) = watch::channel(false);
        let internal_tx_notice = self.internal_tx.clone();
        let internal_tx_conn = self.internal_tx.clone();

        let task = tokio::spawn(run_change_stream(
            client,
            rx,
            move |notice| {
                if internal_tx_notice
                    .send(InternalEvent::SseNotice {
                        generation: gen_id,
                        notice,
                    })
                    .is_err()
                {
                    debug!("Actor closed while forwarding SSE notice");
                }
            },
            move |connected| {
                if internal_tx_conn
                    .send(InternalEvent::SseConnected {
                        generation: gen_id,
                        connected,
                    })
                    .is_err()
                {
                    debug!("Actor closed while forwarding SSE connection state");
                }
            },
        ));

        self.sse_shutdown = Some(tx);
        self.sse_task = Some(task);
    }

    pub(super) fn stop_sse_nowait(&mut self) {
        if let Some(tx) = self.sse_shutdown.take()
            && tx.send(true).is_err()
        {
            debug!("SSE shutdown receiver already dropped");
        }
        if let Some(task) = self.sse_task.take() {
            task.abort();
        }
    }

    pub(super) async fn stop_active_server(&mut self) {
        self.stop_sse_nowait();
        self.client = None;
        self.clear_in_flight_review_saves();
        self.clear_refresh_state();
        self.sink.emit(BackendEvent::SseConnectionChanged(false));
        if let Some(server) = self.server.take() {
            server.stop().await;
        }
        self.active_pid.store(0, Ordering::SeqCst);
    }

    pub(super) async fn prepare_switch_instance(&mut self, raw_dir: PathBuf) {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let normalized = normalize_path(&raw_dir, &cwd);
        info!(
            from = %self.instance_dir.display(),
            to = %normalized.display(),
            "Switching active usine instance directory"
        );
        self.stop_active_server().await;
        self.options.origin = None;
        self.options.token_file = None;
        self.crash_window.reset();
        self.active_view = ActiveView::default();
        self.instance_dir = normalized.clone();
        self.persisted.record_instance(normalized);
        if let Err(err) = self.persisted.save(&self.paths.config_file) {
            warn!(
                path = %self.paths.config_file.display(),
                error = %err,
                "Failed to persist selected instance directory"
            );
        }
        self.sink.emit(BackendEvent::ErrorBanner(None));
    }

    pub(super) async fn handle_unexpected_exit(
        &mut self,
        exit: std::io::Result<std::process::ExitStatus>,
    ) {
        self.stop_sse_nowait();
        self.client = None;
        self.clear_in_flight_review_saves();
        self.clear_refresh_state();
        self.active_pid.store(0, Ordering::SeqCst);
        self.sink.emit(BackendEvent::SseConnectionChanged(false));

        let detail = if let Some(mut server) = self.server.take() {
            server.drain_logs(Duration::from_millis(150)).await;
            server.last_error_summary()
        } else {
            "server process disappeared".to_owned()
        };

        let status_desc = match exit {
            Ok(status) => status.to_string(),
            Err(err) => format!("wait failed: {err}"),
        };
        let message = format!("Local server exited unexpectedly ({status_desc}): {detail}");
        warn!(error = %message, "Managed @usine/server crashed");

        let gen_id = self.bump_gen();
        self.handle_server_failure(message, gen_id);
    }

    pub(super) fn handle_server_failure(&mut self, message: String, gen_id: u64) {
        match self.crash_window.record_crash(Instant::now()) {
            CrashDecision::Restart { attempt, backoff } => {
                info!(
                    attempt,
                    backoff_ms = backoff.as_millis() as u64,
                    "Scheduling automatic local server restart"
                );
                self.snapshot.phase = ServerPhase::Restarting;
                self.snapshot.pid = None;
                self.snapshot.restart_attempt = attempt;
                self.snapshot.error = Some(message);
                self.emit_snapshot();

                let tx = self.internal_tx.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(backoff).await;
                    if tx
                        .send(InternalEvent::RestartDue { generation: gen_id })
                        .is_err()
                    {
                        debug!("Actor closed before scheduled restart fired");
                    }
                });
            }
            CrashDecision::Exhausted { recent_crashes } => {
                warn!(
                    recent_crashes,
                    "Crash budget exhausted within rolling window; awaiting manual retry"
                );
                self.enter_terminal_error(message, recent_crashes as u32);
            }
        }
    }

    pub(super) fn enter_terminal_error(&mut self, message: String, restart_attempt: u32) {
        self.snapshot.phase = ServerPhase::Error;
        self.snapshot.pid = None;
        self.snapshot.restart_attempt = restart_attempt;
        self.snapshot.error = Some(message);
        self.emit_snapshot();
    }

    pub(super) async fn shutdown(&mut self) {
        self.snapshot.phase = ServerPhase::Stopping;
        self.emit_snapshot();
        self.bump_gen();
        self.stop_active_server().await;
        info!("Background runtime actor shut down cleanly");
    }
}
