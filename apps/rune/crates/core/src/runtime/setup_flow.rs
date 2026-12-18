//! Pre-flight version gating and `#1645` cookie-free local GitHub App setup polling.

use chrono::Utc;
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, info, warn};

use crate::api::client::ApiError;
use crate::api::types::{ApiVersions, SetupManifestRequest};
use crate::auth_flow::{
    DESKTOP_APP_SETUP_RETURN, LoopbackCallbackKind, LoopbackCallbackServer,
    SETUP_MANIFEST_TTL_SECS, SetupCallback,
};
use crate::commands::{AppCommand, BackendEvent, SetupManifestState};
use crate::runtime::actor::{BootOutcome, RuntimeActor};
use crate::runtime::browser_auth::RedactedUrl;
use crate::runtime::fetch::InternalEvent;
use crate::runtime::refresh::{RefreshSlot, SlotOptions};
use crate::version_gate::{VersionGateState, evaluate_versions};

/// Active cookie-free GitHub App manifest flow awaiting creation callback or 2-second poll.
pub(super) struct PendingSetupManifest {
    pub expires_at_ms: i64,
    pub loopback_cancel: Option<oneshot::Sender<()>>,
}

/// Outcome of pre-flight `GET /api/versions` + `GET /api/auth/info`.
pub(super) enum PreflightOutcome {
    Passed { versions: Option<ApiVersions> },
    Blocked { versions: Option<ApiVersions> },
    Error(String),
    Interrupted(BootOutcome),
}

enum VersionEvalOutcome {
    Passed { versions: Option<ApiVersions> },
    Blocked { versions: Option<ApiVersions> },
    Error(String),
}

impl RuntimeActor {
    /// Runs pre-flight `GET /api/versions` (and `GET /api/auth/info` when compatible) against a
    /// remote origin while remaining interruptible by commands on `cmd_rx`.
    pub(super) async fn preflight_remote_version_and_auth_info(
        &mut self,
        origin: &str,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> PreflightOutcome {
        let public_client = match self.build_public_client(origin) {
            Ok(client) => client,
            Err(err) => return PreflightOutcome::Error(err.to_string()),
        };

        self.set_version_gate(VersionGateState::Checking);

        let versions_res = {
            let mut fut = std::pin::pin!(public_client.versions());
            loop {
                tokio::select! {
                    res = &mut fut => break res,
                    maybe_cmd = cmd_rx.recv() => {
                        if let Some(outcome) = self.handle_boot_interrupt(maybe_cmd).await {
                            return PreflightOutcome::Interrupted(outcome);
                        }
                    }
                }
            }
        };

        let versions = match self.apply_versions_result(origin, versions_res) {
            VersionEvalOutcome::Passed { versions } => versions,
            VersionEvalOutcome::Blocked { versions } => {
                return PreflightOutcome::Blocked { versions };
            }
            VersionEvalOutcome::Error(msg) => return PreflightOutcome::Error(msg),
        };

        let public_client =
            public_client.with_client_version(self.effective_client_version(origin));
        let auth_info_res = {
            let mut fut = std::pin::pin!(public_client.auth_info());
            loop {
                tokio::select! {
                    res = &mut fut => break res,
                    maybe_cmd = cmd_rx.recv() => {
                        if let Some(outcome) = self.handle_boot_interrupt(maybe_cmd).await {
                            return PreflightOutcome::Interrupted(outcome);
                        }
                    }
                }
            }
        };
        match auth_info_res {
            Ok(info) => self.sink.emit(BackendEvent::AuthInfoLoaded(info)),
            Err(err) => debug!(origin = %origin, error = %err, "Failed to fetch /api/auth/info"),
        }

        PreflightOutcome::Passed { versions }
    }

    /// Runs pre-flight `GET /api/versions` (and `GET /api/auth/info` when compatible) against a
    /// freshly started local loopback server right after `/api/ready`.
    pub(super) async fn preflight_local_version_and_auth_info(
        &mut self,
        base_url: &str,
    ) -> PreflightOutcome {
        let public_client = match self.build_public_client(base_url) {
            Ok(client) => client,
            Err(err) => return PreflightOutcome::Error(err.to_string()),
        };

        self.set_version_gate(VersionGateState::Checking);
        let versions_res = public_client.versions().await;
        let versions = match self.apply_versions_result(base_url, versions_res) {
            VersionEvalOutcome::Passed { versions } => versions,
            VersionEvalOutcome::Blocked { versions } => {
                return PreflightOutcome::Blocked { versions };
            }
            VersionEvalOutcome::Error(msg) => return PreflightOutcome::Error(msg),
        };

        let public_client =
            public_client.with_client_version(self.effective_client_version(base_url));
        match public_client.auth_info().await {
            Ok(info) => self.sink.emit(BackendEvent::AuthInfoLoaded(info)),
            Err(err) => {
                debug!(base_url = %base_url, error = %err, "Failed to fetch local /api/auth/info")
            }
        }

        PreflightOutcome::Passed { versions }
    }

    pub(super) fn set_version_gate(&mut self, mut gate: VersionGateState) {
        if !gate.is_compatible() {
            self.verified_version = None;
        }
        // HTTP 426 echoes the request header, which may be a fingerprint.
        if let VersionGateState::Mismatched { client, .. } = &mut gate {
            client.clone_from(&self.client_version);
        }
        self.sink.emit(BackendEvent::VersionGateChanged(gate));
    }

    fn apply_versions_result(
        &mut self,
        origin: &str,
        res: Result<ApiVersions, ApiError>,
    ) -> VersionEvalOutcome {
        match res {
            Ok(versions) => {
                let gate = evaluate_versions(
                    &versions,
                    &self.client_version,
                    self.client_contract,
                    self.supported_api_major,
                    None,
                    self.options.allow_version_mismatch,
                );
                info!(
                    server_release = %versions.release,
                    api = %versions.api,
                    server_contract = ?versions.contract,
                    client_contract = ?self.client_contract,
                    client = %self.client_version,
                    gate = ?gate,
                    "Evaluated server /api/versions pre-flight gate"
                );
                self.sink
                    .emit(BackendEvent::VersionsLoaded(versions.clone()));
                self.set_version_gate(gate.clone());
                if gate.blocks_connection() {
                    VersionEvalOutcome::Blocked {
                        versions: Some(versions),
                    }
                } else {
                    self.remember_version(origin, &versions);
                    VersionEvalOutcome::Passed {
                        versions: Some(versions),
                    }
                }
            }
            Err(ApiError::VersionMismatch { server, client, .. }) => {
                let gate = VersionGateState::Mismatched { server, client };
                warn!(gate = ?gate, "GET /api/versions rejected with 426 version mismatch");
                self.set_version_gate(gate);
                VersionEvalOutcome::Blocked { versions: None }
            }
            Err(ApiError::Http { status: 404, .. }) if self.options.allow_version_mismatch => {
                debug!("GET /api/versions returned 404; allowed by --allow-version-mismatch");
                self.set_version_gate(VersionGateState::Compatible);
                VersionEvalOutcome::Passed { versions: None }
            }
            Err(err) => VersionEvalOutcome::Error(err.to_string()),
        }
    }

    pub(super) fn cancel_pending_setup_manifest_silent(&mut self) {
        self.setup_manifest_seq = self.setup_manifest_seq.wrapping_add(1);
        if let Some(pending) = self.pending_setup_manifest.take() {
            drop(pending.loopback_cancel);
        }
    }

    pub(super) fn cancel_setup_manifest(&mut self) {
        self.cancel_pending_setup_manifest_silent();
        self.sink.emit(BackendEvent::SetupManifestStateChanged(
            SetupManifestState::Idle,
        ));
    }

    pub(super) fn start_setup_manifest(&mut self, name: String, organization: Option<String>) {
        self.cancel_pending_setup_manifest_silent();
        self.active_view.enter_setup();
        let Some(client) = self.client.clone() else {
            self.sink.emit(BackendEvent::SetupManifestStateChanged(
                SetupManifestState::Failed {
                    message: "Local server is not running.".to_owned(),
                },
            ));
            return;
        };

        let seq = self.setup_manifest_seq;
        let my_gen = self.current_gen();
        let url_scheme_registered = self.url_scheme_registered;
        let internal_tx = self.internal_tx.clone();
        self.sink.emit(BackendEvent::SetupManifestStateChanged(
            SetupManifestState::Submitting,
        ));

        tokio::spawn(async move {
            let (return_to, loopback) = if url_scheme_registered {
                (DESKTOP_APP_SETUP_RETURN.to_owned(), None)
            } else {
                match LoopbackCallbackServer::bind("/setup-return", LoopbackCallbackKind::Setup)
                    .await
                {
                    Ok(server) => {
                        let url = server.return_url().to_owned();
                        (url, Some(server))
                    }
                    Err(err) => {
                        if internal_tx
                            .send(InternalEvent::SetupManifestPrepared {
                                generation: my_gen,
                                seq,
                                result: Err(format!("Failed to bind local setup callback: {err}")),
                            })
                            .is_err()
                        {
                            debug!("Runtime actor closed before setup manifest bind error");
                        }
                        return;
                    }
                }
            };

            let req = SetupManifestRequest {
                name,
                organization: organization
                    .map(|org| org.trim().to_owned())
                    .filter(|org| !org.is_empty()),
                return_to: Some(return_to),
            };
            let result = match client.create_setup_manifest(&req).await {
                Ok(resp) => match resp
                    .start
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
                {
                    Some(start_url) => Ok((start_url, loopback)),
                    None => Err(
                        "Server did not return a browser start URL for GitHub App setup."
                            .to_owned(),
                    ),
                },
                Err(ApiError::VersionMismatch {
                    server,
                    client: client_ver,
                    message,
                }) => {
                    if internal_tx
                        .send(InternalEvent::VersionMismatch {
                            generation: my_gen,
                            server,
                            client: client_ver,
                        })
                        .is_err()
                    {
                        debug!("Runtime actor closed before setup manifest version mismatch");
                    }
                    Err(message)
                }
                Err(err) => Err(err.to_string()),
            };

            if internal_tx
                .send(InternalEvent::SetupManifestPrepared {
                    generation: my_gen,
                    seq,
                    result,
                })
                .is_err()
            {
                debug!("Runtime actor closed before setup manifest prepared delivery");
            }
        });
    }

    pub(super) fn on_setup_manifest_prepared(
        &mut self,
        seq: u64,
        result: Result<(String, Option<LoopbackCallbackServer>), String>,
    ) {
        if seq != self.setup_manifest_seq {
            debug!("Dropping stale setup manifest preparation result");
            return;
        }
        match result {
            Ok((start_url, loopback)) => {
                let loopback_cancel = loopback.map(|server| {
                    let (cancel_tx, rx) = server.into_receiver();
                    let tx = self.internal_tx.clone();
                    let my_gen = self.current_gen();
                    tokio::spawn(async move {
                        if let Ok(url) = rx.await
                            && tx
                                .send(InternalEvent::IncomingCallbackUrl {
                                    generation: my_gen,
                                    url: RedactedUrl::new(url),
                                })
                                .is_err()
                        {
                            debug!("Runtime actor closed before loopback setup callback delivery");
                        }
                    });
                    cancel_tx
                });
                let expires_at_ms =
                    Utc::now().timestamp_millis() + (SETUP_MANIFEST_TTL_SECS as i64) * 1000;
                self.pending_setup_manifest = Some(PendingSetupManifest {
                    expires_at_ms,
                    loopback_cancel,
                });
                self.sink.emit(BackendEvent::SetupManifestStateChanged(
                    SetupManifestState::Waiting {
                        start_url,
                        expires_at_ms,
                    },
                ));
            }
            Err(message) => {
                self.sink.emit(BackendEvent::SetupManifestStateChanged(
                    SetupManifestState::Failed { message },
                ));
            }
        }
    }

    pub(super) fn handle_setup_callback(&mut self, callback: SetupCallback) {
        match callback {
            SetupCallback::Created => {
                if self.pending_setup_manifest.is_some()
                    && self
                        .last_setup_tag
                        .as_deref()
                        .is_some_and(|tag| tag != "NoApp")
                {
                    self.pending_setup_manifest = None;
                    self.sink.emit(BackendEvent::SetupManifestStateChanged(
                        SetupManifestState::Idle,
                    ));
                }
                self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
            }
            SetupCallback::Failed { error } => {
                self.cancel_pending_setup_manifest_silent();
                self.sink.emit(BackendEvent::SetupManifestStateChanged(
                    SetupManifestState::Failed { message: error },
                ));
            }
        }
    }

    pub(super) fn on_setup_state_observed(&mut self, tag: String) {
        self.setup_needs_installation = tag == "NeedsInstallation";
        let left_no_app = tag != "NoApp";
        self.last_setup_tag = Some(tag);
        if self.pending_setup_manifest.is_some() && left_no_app {
            self.pending_setup_manifest = None;
            self.sink.emit(BackendEvent::SetupManifestStateChanged(
                SetupManifestState::Idle,
            ));
        }
    }

    pub(super) fn should_poll_setup_or_providers(&self) -> bool {
        self.client.is_some()
            && (self.pending_setup_manifest.is_some()
                || self.setup_needs_installation
                || (self.provider_login_polling
                    && (self.active_view.setup_open || self.active_view.is_providers_active())))
    }

    pub(super) fn on_setup_poll_tick(&mut self) {
        if let Some(pending) = &self.pending_setup_manifest
            && Utc::now().timestamp_millis() >= pending.expires_at_ms
        {
            self.pending_setup_manifest = None;
            self.sink.emit(BackendEvent::SetupManifestStateChanged(
                SetupManifestState::Expired {
                    message: "The GitHub App creation request expired after 10 minutes. \
                              Start again to try once more."
                        .to_owned(),
                },
            ));
        }

        if self.pending_setup_manifest.is_some() || self.setup_needs_installation {
            self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
        } else if self.provider_login_polling {
            if self.active_view.setup_open {
                self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
            } else if self.active_view.is_providers_active() {
                self.dispatch_refresh_slot(RefreshSlot::Providers, SlotOptions::default());
            }
        }
    }
}

/// Starts an actor in tests against an already-running loopback HTTP server in local mode.
#[cfg(test)]
pub(super) async fn boot_preconnected_local_for_test(
    actor: &mut RuntimeActor,
    base_url: String,
    admin_token: String,
) -> BootOutcome {
    actor.stop_active_server().await;
    let gen_id = actor.bump_gen();
    actor.seen_initial_sse_reset = false;
    actor.had_sse_disconnect = false;
    actor.bootstrap_member_absent = false;
    actor.provider_login_polling = false;

    let preflight = actor.preflight_local_version_and_auth_info(&base_url).await;
    let version = match preflight {
        PreflightOutcome::Passed { versions } => versions.map(|v| v.release),
        PreflightOutcome::Blocked { versions } => {
            actor.snapshot = crate::commands::ServerSnapshot {
                phase: crate::commands::ServerPhase::Idle,
                instance_dir: actor.instance_dir.clone(),
                remote_origin: None,
                url: Some(base_url),
                port: None,
                version: versions.map(|v| v.release),
                pid: None,
                log_file: None,
                error: None,
                restart_attempt: 0,
                member_login: None,
            };
            actor.emit_snapshot();
            return BootOutcome::Failed;
        }
        PreflightOutcome::Error(err) => {
            actor.enter_terminal_error(err, 0);
            return BootOutcome::Failed;
        }
        PreflightOutcome::Interrupted(outcome) => return outcome,
    };

    let client = match actor.build_local_client(&base_url, &admin_token) {
        Ok(c) => std::sync::Arc::new(c),
        Err(err) => {
            actor.enter_terminal_error(err.to_string(), 0);
            return BootOutcome::Failed;
        }
    };
    actor.snapshot = crate::commands::ServerSnapshot {
        phase: crate::commands::ServerPhase::Ready,
        instance_dir: actor.instance_dir.clone(),
        remote_origin: None,
        url: Some(base_url),
        port: None,
        version,
        pid: None,
        log_file: None,
        error: None,
        restart_attempt: 0,
        member_login: None,
    };
    actor.client = Some(std::sync::Arc::clone(&client));
    actor.emit_snapshot();
    actor.start_sse_stream(gen_id, std::sync::Arc::clone(&client));
    actor.spawn_initial_load();
    BootOutcome::Started
}
