//! Pre-flight version gating and `#1645` cookie-free local GitHub App setup polling.

use chrono::Utc;
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, info, warn};

use crate::api::client::{ApiError, UsineClient};
use crate::api::types::{ApiVersions, AuthSessionResponse, SetupManifestRequest};
use crate::auth_flow::{
    DESKTOP_APP_SETUP_RETURN, LoopbackCallbackKind, LoopbackCallbackServer,
    SETUP_MANIFEST_TTL_SECS, SetupCallback,
};
use crate::commands::{AppCommand, BackendEvent, SetupManifestState};
use crate::runtime::actor::{BootOutcome, RuntimeActor};
use crate::runtime::browser_auth::{RedactedToken, RedactedUrl};
use crate::runtime::fetch::InternalEvent;
use crate::runtime::refresh::{RefreshSlot, SlotOptions};
use crate::version_gate::{VersionGateState, evaluate_versions};

/// Active cookie-free GitHub App manifest flow awaiting creation callback or 2-second poll.
pub(super) struct PendingSetupManifest {
    pub expires_at_ms: i64,
    pub loopback_cancel: Option<oneshot::Sender<()>>,
}

pub(super) enum PreflightError {
    Blocked { versions: Option<ApiVersions> },
    Error(ApiError),
    Interrupted(BootOutcome),
}

pub(super) struct RemotePreflight {
    pub release: Option<String>,
    pub session: Option<(UsineClient, Result<AuthSessionResponse, ApiError>)>,
}

impl RuntimeActor {
    async fn boot_request<T>(
        &mut self,
        request: impl Future<Output = T>,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> Result<T, PreflightError> {
        let mut request = std::pin::pin!(request);
        loop {
            tokio::select! {
                result = &mut request => return Ok(result),
                cmd = cmd_rx.recv() => {
                    if let Some(outcome) = self.handle_boot_interrupt(cmd).await {
                        return Err(PreflightError::Interrupted(outcome));
                    }
                }
            }
        }
    }

    pub(super) async fn preflight_remote(
        &mut self,
        origin: &str,
        saved_token: Option<&RedactedToken>,
        cli_token: Option<String>,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> Result<RemotePreflight, PreflightError> {
        let public = self
            .build_public_client(origin)
            .map_err(PreflightError::Error)?;
        self.set_version_gate(VersionGateState::Checking);

        if let Some(token) = saved_token {
            return self
                .check_saved_session(origin, public, token, cmd_rx)
                .await;
        }

        let signed_in = cli_token
            .map(|token| public.with_device_token(token))
            .transpose()
            .map_err(PreflightError::Error)?;
        let result = self.boot_request(public.versions(), cmd_rx).await?;
        let versions = self.apply_versions_result(origin, result, signed_in.as_ref())?;
        let public = public.with_client_version(self.effective_client_version(origin));
        match self.boot_request(public.auth_info(), cmd_rx).await? {
            Ok(info) => self.sink.emit(BackendEvent::AuthInfoLoaded(info)),
            Err(err) => debug!(%origin, error = %err, "Failed to fetch /api/auth/info"),
        }
        let session = if let Some(client) = signed_in {
            let client = client.with_client_version(self.effective_client_version(origin));
            let result = self.boot_request(client.verify_session(), cmd_rx).await?;
            Some((client, result))
        } else {
            None
        };
        Ok(RemotePreflight {
            release: versions.map(|v| v.release),
            session,
        })
    }

    async fn check_saved_session(
        &mut self,
        origin: &str,
        public: UsineClient,
        token: &RedactedToken,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> Result<RemotePreflight, PreflightError> {
        // Use the embedded fingerprint until /versions identifies a release-only server.
        let header = (!self.options.allow_version_mismatch).then(|| {
            self.client_contract
                .unwrap_or(&self.client_version)
                .to_owned()
        });
        let client = public
            .with_device_token(token.as_str())
            .map_err(PreflightError::Error)?
            .with_client_version(header.clone());
        let info_client = self
            .remote_pool
            .public_client(origin)
            .map_err(PreflightError::Error)?
            .with_client_version(header.clone());

        let mut info = Box::pin(async move { info_client.auth_info().await });
        let mut info_result = None;
        let mut session_result = None;
        let mut session = Box::pin(client.verify_session());
        let versions = self.boot_request(async {
            let mut versions = std::pin::pin!(public.versions());
            loop {
                tokio::select! {
                    result = &mut versions => break result,
                    result = &mut session, if session_result.is_none() => session_result = Some(result),
                    result = &mut info, if info_result.is_none() => info_result = Some(result),
                }
            }
        }, cmd_rx).await?;
        let versions = self.apply_versions_result(origin, versions, Some(&client))?;
        let negotiated = self.effective_client_version(origin);
        let changed = negotiated != header;
        let generation = self.generation.clone();
        let current = self.current_gen();
        let sink = self.sink.clone();
        let public = public.with_client_version(negotiated.clone());
        let initial_header = header.clone();
        tokio::spawn(async move {
            let origin = public.base_url();
            let mut result = match info_result {
                Some(result) => result,
                None => info.await,
            };
            if changed && matches!(result, Err(ApiError::VersionMismatch { .. })) {
                info!(
                    %origin, old_header = ?initial_header, new_header = ?public.client_version(),
                    "Retrying /api/auth/info after HTTP 426"
                );
                result = public.auth_info().await;
            }
            if generation.load(std::sync::atomic::Ordering::Acquire) != current {
                debug!(%origin, "Discarding /api/auth/info from a superseded connection");
                return;
            }
            match result {
                Ok(info) => sink.emit(BackendEvent::AuthInfoLoaded(info)),
                Err(err) => debug!(%origin, error = %err, "Failed to fetch /api/auth/info"),
            }
        });

        let mut result = match session_result {
            Some(result) => result,
            None => self.boot_request(&mut session, cmd_rx).await?,
        };
        drop(session);
        let client = client.with_client_version(negotiated);
        if changed && matches!(result, Err(ApiError::VersionMismatch { .. })) {
            info!(
                %origin, old_header = ?header, new_header = ?client.client_version(),
                "Retrying /api/auth/session after HTTP 426"
            );
            result = self.boot_request(client.verify_session(), cmd_rx).await?;
        }
        Ok(RemotePreflight {
            release: versions.map(|v| v.release),
            session: Some((client, result)),
        })
    }

    /// Runs pre-flight `GET /api/versions` (and `GET /api/auth/info` when compatible) against a
    /// freshly started local loopback server right after `/api/ready`.
    pub(super) async fn preflight_local_version_and_auth_info(
        &mut self,
        base_url: &str,
    ) -> Result<Option<ApiVersions>, PreflightError> {
        let public_client = match self.build_public_client(base_url) {
            Ok(client) => client,
            Err(err) => return Err(PreflightError::Error(err)),
        };

        self.set_version_gate(VersionGateState::Checking);
        let versions_res = public_client.versions().await;
        let versions = self.apply_versions_result(base_url, versions_res, None)?;
        let public_client =
            public_client.with_client_version(self.effective_client_version(base_url));
        match public_client.auth_info().await {
            Ok(info) => self.sink.emit(BackendEvent::AuthInfoLoaded(info)),
            Err(err) => {
                debug!(base_url = %base_url, error = %err, "Failed to fetch local /api/auth/info")
            }
        }

        Ok(versions)
    }

    pub(super) fn set_version_gate(&mut self, gate: VersionGateState) {
        self.set_version_gate_for(gate, None);
    }

    /// Sets the version gate. `signed_in` is the client of the running connection when the gate is
    /// about its instance, which the saved sign-in of that connection can upgrade.
    pub(super) fn set_version_gate_for(
        &mut self,
        mut gate: VersionGateState,
        signed_in: Option<&UsineClient>,
    ) {
        if !gate.is_compatible() {
            self.verified_version = None;
        }
        // HTTP 426 echoes the request header, which may be a fingerprint.
        if let VersionGateState::Mismatched { client, .. } = &mut gate {
            client.clone_from(&self.client_version);
        }
        self.offer_instance_upgrade(&gate, signed_in);
        self.sink.emit(BackendEvent::VersionGateChanged(gate));
    }

    fn apply_versions_result(
        &mut self,
        origin: &str,
        res: Result<ApiVersions, ApiError>,
        signed_in: Option<&UsineClient>,
    ) -> Result<Option<ApiVersions>, PreflightError> {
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
                self.set_version_gate_for(gate.clone(), signed_in);
                if gate.blocks_connection() {
                    Err(PreflightError::Blocked {
                        versions: Some(versions),
                    })
                } else {
                    self.remember_version(origin, &versions);
                    Ok(Some(versions))
                }
            }
            Err(ApiError::VersionMismatch { server, client, .. }) => {
                let gate = VersionGateState::Mismatched { server, client };
                warn!(gate = ?gate, "GET /api/versions rejected with 426 version mismatch");
                self.set_version_gate_for(gate, signed_in);
                Err(PreflightError::Blocked { versions: None })
            }
            Err(ApiError::Http { status: 404, .. }) if self.options.allow_version_mismatch => {
                debug!("GET /api/versions returned 404; allowed by --allow-version-mismatch");
                self.set_version_gate(VersionGateState::Compatible);
                Ok(None)
            }
            Err(err) => Err(PreflightError::Error(err)),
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
        Ok(versions) => versions.map(|v| v.release),
        Err(PreflightError::Blocked { versions }) => {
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
        Err(PreflightError::Error(err)) => {
            actor.enter_terminal_error(err.to_string(), 0);
            return BootOutcome::Failed;
        }
        Err(PreflightError::Interrupted(outcome)) => return outcome,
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
    actor.spawn_initial_load(crate::runtime::actor::InitialReads::AfterOverview);
    BootOutcome::Started
}
