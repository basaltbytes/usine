//! Server boot, instance switching, SSE stream lifecycle, crash recovery, and shutdown.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use tokio::sync::{mpsc, watch};
use tracing::{debug, info, warn};

use crate::api::client::{ApiError, UsineClient};
use crate::api::sse::{ChangeStreamEvent, SseConfig, run_change_stream_with_events};
use crate::bootstrap::ensure_essential_instance;
use crate::commands::{AppCommand, BackendEvent, BrowserAuthState, ServerPhase, ServerSnapshot};
use crate::config::{
    ServerCompatibility, discover_server_entry_for_instance, display_origin_host, normalize_path,
    pick_loopback_port,
};
use crate::runtime::actor::{BootOutcome, RuntimeActor};
use crate::runtime::connections::ActiveTarget;
use crate::runtime::fetch::InternalEvent;
use crate::runtime::refresh::{RefreshSlot, SlotOptions};
use crate::runtime::setup_flow::PreflightOutcome;
use crate::server::{CrashDecision, ManagedServer, ServerError, ServerLaunchSpec};
use crate::shell_env::load_runtime_env;

impl RuntimeActor {
    /// Runs server boot, handling immediate connection switches and returning `false` on shutdown.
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
                BootOutcome::RebootActiveTarget => {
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
        match self.active_target.clone() {
            ActiveTarget::None => {
                self.stop_active_server().await;
                self.snapshot = ServerSnapshot::idle(self.instance_dir.clone());
                self.emit_snapshot();
                BootOutcome::Started
            }
            ActiveTarget::Remote {
                connection_id,
                origin,
                cli_token,
                cli_token_error,
            } => {
                self.connect_remote(
                    connection_id,
                    origin,
                    cli_token,
                    cli_token_error,
                    restart_attempt,
                    cmd_rx,
                )
                .await
            }
            ActiveTarget::Local { instance_dir, .. } => {
                self.instance_dir = instance_dir;
                #[cfg(test)]
                if let Some((base_url, admin_token)) = self.preconnected_local.clone() {
                    return crate::runtime::setup_flow::boot_preconnected_local_for_test(
                        self,
                        base_url,
                        admin_token,
                    )
                    .await;
                }
                self.boot_local_server(restart_attempt, cmd_rx).await
            }
        }
    }

    async fn boot_local_server(
        &mut self,
        restart_attempt: u32,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> BootOutcome {
        self.stop_active_server().await;
        let gen_id = self.bump_gen();
        self.seen_initial_sse_reset = false;
        self.had_sse_disconnect = false;
        self.bootstrap_member_absent = false;
        self.provider_login_polling = false;
        self.verified_version = None;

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

        let env_cache_path = self.paths.env_cache_file.clone();
        let env = {
            let mut env_fut = std::pin::pin!(load_runtime_env(&env_cache_path));
            loop {
                tokio::select! {
                    env = &mut env_fut => break env,
                    maybe_cmd = cmd_rx.recv() => {
                        if let Some(outcome) = self.handle_boot_interrupt(maybe_cmd).await {
                            return outcome;
                        }
                    }
                }
            }
        };

        let compat = ServerCompatibility {
            client_version: &self.client_version,
            client_contract: self.client_contract,
            supported_api_major: self.supported_api_major,
            allow_version_mismatch: self.options.allow_version_mismatch,
        };
        let server_entry = match discover_server_entry_for_instance(
            self.options.server_entry.as_deref(),
            Some(&self.instance_dir),
            &env,
            compat,
        ) {
            Ok(entry) => entry,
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

        let mut spec = match ServerLaunchSpec::for_server_entry(
            server_entry,
            self.instance_dir.clone(),
            port,
            env,
            self.paths.server_log_file.clone(),
        ) {
            Ok(spec) => spec,
            Err(err) => {
                self.enter_terminal_error(err.to_string(), restart_attempt);
                return BootOutcome::Failed;
            }
        };
        if self.allow_volatile_fallback {
            spec = spec.with_allow_volatile_instance();
        }

        self.snapshot.phase = ServerPhase::Starting;
        self.snapshot.port = Some(port);
        self.snapshot.url = Some(format!("http://127.0.0.1:{port}"));
        self.emit_snapshot();

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let mut start_fut = std::pin::pin!(ManagedServer::start(
            spec,
            Some(Arc::clone(&self.sink)),
            Some(cancel_rx),
        ));

        let mut interrupt_outcome: Option<BootOutcome> = None;

        let start_result = loop {
            tokio::select! {
                res = &mut start_fut => break res,
                maybe_cmd = cmd_rx.recv() => {
                    if let Some(outcome) = self.handle_boot_interrupt(maybe_cmd).await {
                        interrupt_outcome = Some(outcome);
                        if cancel_tx.send(true).is_err() {
                            debug!("Cancel channel closed during server startup");
                        }
                        if let Ok(server) = start_fut.await {
                            server.stop().await;
                        }
                        break Err(ServerError::Cancelled);
                    }
                }
            }
        };

        if let Some(outcome) = interrupt_outcome {
            return outcome;
        }

        match start_result {
            Ok(server) => {
                let base_url = server.base_url().to_owned();
                let preflight = self.preflight_local_version_and_auth_info(&base_url).await;
                let preflight_version = match preflight {
                    PreflightOutcome::Passed { versions, .. } => versions.map(|v| v.release),
                    PreflightOutcome::Blocked { versions, .. } => {
                        let log_file = server.log_file().to_path_buf();
                        let server_port = server.port();
                        let fallback_ver = server.version().map(ToOwned::to_owned);
                        server.stop().await;
                        self.active_pid.store(0, Ordering::SeqCst);
                        self.snapshot = ServerSnapshot {
                            phase: ServerPhase::Idle,
                            instance_dir: self.instance_dir.clone(),
                            remote_origin: None,
                            url: Some(base_url),
                            port: Some(server_port),
                            version: versions.map(|v| v.release).or(fallback_ver),
                            pid: None,
                            log_file: Some(log_file),
                            error: None,
                            restart_attempt: 0,
                            member_login: None,
                        };
                        self.emit_snapshot();
                        return BootOutcome::Failed;
                    }
                    PreflightOutcome::Error(err) => {
                        server.stop().await;
                        self.enter_terminal_error(err, restart_attempt);
                        return BootOutcome::Failed;
                    }
                    PreflightOutcome::Interrupted(outcome) => {
                        server.stop().await;
                        return outcome;
                    }
                };

                let client = match self.build_local_client(server.base_url(), server.admin_token())
                {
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
                    url: Some(base_url),
                    port: Some(server.port()),
                    version: preflight_version.or_else(|| server.version().map(ToOwned::to_owned)),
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
        connection_id: Option<String>,
        origin: String,
        cli_token: Option<String>,
        cli_token_error: Option<String>,
        restart_attempt: u32,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> BootOutcome {
        self.stop_active_server().await;
        let gen_id = self.bump_gen();
        self.seen_initial_sse_reset = false;
        self.had_sse_disconnect = false;
        self.bootstrap_member_absent = true;
        self.provider_login_polling = false;
        self.verified_version = None;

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

        if let Some(err) = cli_token_error {
            self.enter_terminal_error(err, restart_attempt);
            return BootOutcome::Failed;
        }

        let server_release = match self
            .preflight_remote_version_and_auth_info(&origin, cmd_rx)
            .await
        {
            PreflightOutcome::Passed { versions, .. } => versions.map(|v| v.release),
            PreflightOutcome::Blocked { versions, .. } => {
                self.snapshot = ServerSnapshot {
                    phase: ServerPhase::Idle,
                    instance_dir: self.instance_dir.clone(),
                    remote_origin: Some(host_label),
                    url: Some(origin),
                    port: None,
                    version: versions.map(|v| v.release),
                    pid: None,
                    log_file: None,
                    error: None,
                    restart_attempt: 0,
                    member_login: None,
                };
                self.emit_snapshot();
                return BootOutcome::Failed;
            }
            PreflightOutcome::Error(err) => {
                self.enter_terminal_error(
                    format!("Could not connect to {origin}: {err}"),
                    restart_attempt,
                );
                return BootOutcome::Failed;
            }
            PreflightOutcome::Interrupted(outcome) => return outcome,
        };

        let keychain_key = connection_id
            .as_deref()
            .map(|id| format!("connection:{id}"));
        let (token, from_keychain) = if let Some(tok) = cli_token {
            (tok, false)
        } else if let Some(ref key) = keychain_key {
            if self.secret_store.status().is_available() {
                self.snapshot.phase = ServerPhase::CheckingSavedSignIn;
                self.emit_snapshot();
            }
            match self.read_remote_keychain_token(key) {
                Ok(Some(tok)) if !tok.trim().is_empty() => (tok, true),
                Ok(_) => {
                    self.emit_remote_signed_out(host_label, origin, server_release, None);
                    return BootOutcome::Started;
                }
                Err(err) => {
                    warn!(key = %key, error = %err, "Failed to read remote token from secret store");
                    self.emit_connections_updated();
                    self.emit_remote_signed_out(host_label, origin, server_release, None);
                    return BootOutcome::Started;
                }
            }
        } else {
            self.emit_remote_signed_out(host_label, origin, server_release, None);
            return BootOutcome::Started;
        };

        let client = match self.build_remote_client(&origin, token) {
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
                        if let Some(outcome) = self.handle_boot_interrupt(maybe_cmd).await {
                            return outcome;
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
                info!(origin = %origin, login = ?login, "Connected to remote usine instance");
                self.snapshot = ServerSnapshot {
                    phase: ServerPhase::Ready,
                    instance_dir: self.instance_dir.clone(),
                    remote_origin: Some(host_label),
                    url: Some(origin),
                    port: None,
                    version: server_release,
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
                self.spawn_current_device_token_fetch();
                BootOutcome::Started
            }
            Err(ApiError::VersionMismatch {
                server,
                client: client_ver,
                ..
            }) => {
                self.handle_version_mismatch(server, client_ver);
                BootOutcome::Failed
            }
            Err(ApiError::Http { status: 401, .. }) => {
                warn!(origin = %origin, "Stored remote token rejected with HTTP 401; clearing");
                if from_keychain && let Some(ref key) = keychain_key {
                    if let Err(err) = self.delete_remote_keychain_token(key) {
                        warn!(key = %key, error = %err, "Failed to delete rejected remote token");
                    }
                    self.emit_connections_updated();
                }
                self.emit_remote_signed_out(
                    host_label,
                    origin,
                    server_release,
                    Some("Session expired. Please sign in again.".to_owned()),
                );
                BootOutcome::Failed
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

    fn emit_remote_signed_out(
        &mut self,
        host_label: String,
        origin: String,
        version: Option<String>,
        error: Option<String>,
    ) {
        self.snapshot = ServerSnapshot {
            phase: ServerPhase::Idle,
            instance_dir: self.instance_dir.clone(),
            remote_origin: Some(host_label),
            url: Some(origin),
            port: None,
            version,
            pid: None,
            log_file: None,
            error: None,
            restart_attempt: 0,
            member_login: None,
        };
        self.emit_snapshot();
        self.sink.emit(BackendEvent::CurrentDeviceTokenLoaded(None));
        self.sink.emit(BackendEvent::SignedOut {
            error,
            disconnected: true,
        });
        self.sink.emit(BackendEvent::BrowserAuthStateChanged(
            BrowserAuthState::Idle,
        ));
    }

    pub(super) fn spawn_initial_load(&mut self) {
        let Some(client) = self.client.as_ref() else {
            return;
        };
        let is_remote = client.is_remote();
        self.overview_loaded = false;
        self.initial_load_pending = true;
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
        let internal_tx = self.internal_tx.clone();
        let task = tokio::spawn(run_change_stream_with_events(
            client,
            SseConfig::default(),
            rx,
            move |event| {
                let mapped = match event {
                    ChangeStreamEvent::Connected(connected) => InternalEvent::SseConnected {
                        generation: gen_id,
                        connected,
                    },
                    ChangeStreamEvent::Notice(notice) => InternalEvent::SseNotice {
                        generation: gen_id,
                        notice,
                    },
                    ChangeStreamEvent::Unauthorized { message } => {
                        InternalEvent::RemoteUnauthorized {
                            generation: gen_id,
                            message,
                        }
                    }
                    ChangeStreamEvent::VersionMismatch { server, client, .. } => {
                        InternalEvent::VersionMismatch {
                            generation: gen_id,
                            server,
                            client,
                        }
                    }
                };
                if internal_tx.send(mapped).is_err() {
                    debug!("Actor closed while forwarding SSE stream event");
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
        let _ = self.apply_add_local_connection(normalized, None);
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
        self.stop_updater();
        self.cancel_pending_browser_auth_silent();
        self.cancel_pending_setup_manifest_silent();
        self.bump_gen();
        self.stop_active_server().await;
        info!("Background runtime actor shut down cleanly");
    }
}
