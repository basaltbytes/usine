//! PKCE browser sign-in flow and incoming deep-link/loopback callback routing (`#1645`).

use std::fmt;

use chrono::Utc;
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, warn};
use zeroize::Zeroizing;

use crate::api::client::ApiError;
use crate::api::types::{
    ApiVersions, AppAuthRequestPayload, AppAuthTokenPayload, AuthInfoView, AuthSessionResponse,
};
use crate::auth_flow::{
    AUTH_REQUEST_TTL_SECS, AuthCallback, DESKTOP_APP_RETURN, LoopbackCallbackKind,
    LoopbackCallbackServer, PkcePair, authorize_url, default_device_token_name,
    parse_auth_callback, parse_setup_callback,
};
use crate::commands::{AppCommand, BackendEvent, BrowserAuthState};
use crate::config::{new_connection_id, normalize_origin};
use crate::runtime::actor::RuntimeActor;
use crate::runtime::connections::ActiveTarget;
use crate::runtime::fetch::InternalEvent;
use crate::runtime::refresh::{RefreshSlot, SlotOptions};
use crate::version_gate::{VersionGateState, evaluate_versions, version_header};

/// Secret bearer token wrapper whose `Debug` implementation never prints secret bytes.
pub(crate) struct RedactedToken(Zeroizing<String>);

impl RedactedToken {
    pub(crate) fn new(token: String) -> Self {
        Self(Zeroizing::new(token))
    }

    pub(crate) fn as_str(&self) -> &str {
        self.0.as_str()
    }
}

impl fmt::Debug for RedactedToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

/// Callback URL wrapper whose `Debug` implementation redacts query secrets (`?code=...`).
pub(crate) struct RedactedUrl(String);

impl RedactedUrl {
    pub(crate) fn new(url: String) -> Self {
        Self(url)
    }

    pub(crate) fn into_inner(self) -> String {
        self.0
    }
}

impl fmt::Debug for RedactedUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED_URL]")
    }
}

/// Active PKCE browser authorization request awaiting a return callback.
pub(super) struct PendingBrowserAuth {
    pub connection_id: String,
    pub saved_connection: bool,
    pub origin: String,
    pub request_id: String,
    pub pkce: PkcePair,
    pub device_token_name: String,
    pub enrolling_first_member: bool,
    pub expires_at_ms: i64,
    pub loopback_cancel: Option<oneshot::Sender<()>>,
}

/// Result of preparing a browser PKCE authorization request in a background task.
#[derive(Debug)]
pub(crate) struct BrowserAuthPreparedEvent {
    pub connection_id: String,
    /// Whether the sign-in is for a connection that `config.json` had when it started.
    pub saved_connection: bool,
    pub origin: String,
    pub enrolling_first_member: bool,
    pub preflight_versions: Option<ApiVersions>,
    pub preflight_gate: Option<VersionGateState>,
    pub preflight_auth_info: Option<AuthInfoView>,
    pub outcome: BrowserAuthPreparedOutcome,
}

#[derive(Debug)]
pub(crate) enum BrowserAuthPreparedOutcome {
    Ready {
        request_id: String,
        pkce: PkcePair,
        device_token_name: String,
        loopback: Option<LoopbackCallbackServer>,
    },
    VersionBlocked {
        gate: VersionGateState,
    },
    Failed(String),
}

/// Result of exchanging a browser PKCE authorization code in a background task.
#[derive(Debug)]
pub(crate) struct BrowserAuthExchangedEvent {
    pub connection_id: String,
    pub saved_connection: bool,
    pub origin: String,
    pub device_token_name: String,
    pub outcome: BrowserAuthExchangeOutcome,
}

#[derive(Debug)]
pub(crate) enum BrowserAuthExchangeOutcome {
    RemoteToken(RedactedToken),
    EnrolledFirstMember(Box<AuthSessionResponse>),
    VersionMismatch { server: String, client: String },
    Failed(String),
}

impl RuntimeActor {
    pub(super) fn cancel_pending_browser_auth_silent(&mut self) {
        self.browser_auth_seq = self.browser_auth_seq.wrapping_add(1);
        if let Some(pending) = self.pending_browser_auth.take() {
            drop(pending.loopback_cancel);
        }
    }

    pub(super) fn cancel_browser_sign_in(&mut self) {
        self.cancel_pending_browser_auth_silent();
        self.sink.emit(BackendEvent::BrowserAuthStateChanged(
            BrowserAuthState::Idle,
        ));
    }

    pub(super) fn start_remote_browser_sign_in(&mut self, connection_id: String) {
        self.cancel_pending_browser_auth_silent();
        let origin = self
            .config
            .values()
            .connection_by_id(&connection_id)
            .and_then(|conn| conn.origin().map(ToOwned::to_owned))
            .or_else(|| {
                if self.active_target.connection_id() == Some(connection_id.as_str())
                    || connection_id.is_empty()
                {
                    self.active_target.origin().map(ToOwned::to_owned)
                } else {
                    None
                }
            });

        let Some(origin) = origin else {
            self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                BrowserAuthState::Failed {
                    connection_id,
                    origin: String::new(),
                    message: "Remote connection not found.".to_owned(),
                },
            ));
            return;
        };

        let mut public_client = match self.build_public_client(&origin) {
            Ok(client) => client,
            Err(err) => {
                self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                    BrowserAuthState::Failed {
                        connection_id,
                        origin,
                        message: err.to_string(),
                    },
                ));
                return;
            }
        };

        let saved = self.config.values().connection_to(&origin, None);
        let saved_connection = saved.is_some();
        let seq = self.browser_auth_seq;
        let my_gen = self.current_gen();
        let already_verified = self.active_target.origin() == Some(origin.as_str())
            && self.verified_version_for(&origin).is_some();
        let url_scheme_registered = self.url_scheme_registered;
        let client_version = self.client_version.clone();
        let client_contract = self.client_contract;
        let supported_api_major = self.supported_api_major;
        let allow_mismatch = self.options.allow_version_mismatch;
        let internal_tx = self.internal_tx.clone();

        self.sink.emit(BackendEvent::BrowserAuthStateChanged(
            BrowserAuthState::Starting {
                connection_id: connection_id.clone(),
                origin: origin.clone(),
            },
        ));
        if !already_verified {
            self.set_version_gate(VersionGateState::Checking);
        }

        tokio::spawn(async move {
            let mut preflight_versions = None;
            let mut preflight_gate = None;
            let mut preflight_auth_info = None;

            if !already_verified {
                match public_client.versions().await {
                    Ok(versions) => {
                        let gate = evaluate_versions(
                            &versions,
                            &client_version,
                            client_contract,
                            supported_api_major,
                            None,
                            allow_mismatch,
                        );
                        let header = (!allow_mismatch).then(|| {
                            version_header(&versions, &client_version, client_contract).to_owned()
                        });
                        preflight_versions = Some(versions);
                        preflight_gate = Some(gate.clone());
                        if gate.blocks_connection() {
                            send_prepared(
                                &internal_tx,
                                my_gen,
                                seq,
                                BrowserAuthPreparedEvent {
                                    connection_id,
                                    saved_connection,
                                    origin,
                                    enrolling_first_member: false,
                                    preflight_versions,
                                    preflight_gate,
                                    preflight_auth_info: None,
                                    outcome: BrowserAuthPreparedOutcome::VersionBlocked { gate },
                                },
                            );
                            return;
                        }
                        public_client = public_client.with_client_version(header);
                        if let Ok(info) = public_client.auth_info().await {
                            preflight_auth_info = Some(info);
                        }
                    }
                    Err(ApiError::VersionMismatch { server, client, .. }) => {
                        let gate = VersionGateState::Mismatched { server, client };
                        preflight_gate = Some(gate.clone());
                        send_prepared(
                            &internal_tx,
                            my_gen,
                            seq,
                            BrowserAuthPreparedEvent {
                                connection_id,
                                saved_connection,
                                origin,
                                enrolling_first_member: false,
                                preflight_versions: None,
                                preflight_gate,
                                preflight_auth_info: None,
                                outcome: BrowserAuthPreparedOutcome::VersionBlocked { gate },
                            },
                        );
                        return;
                    }
                    Err(ApiError::Http { status: 404, .. }) if allow_mismatch => {
                        preflight_gate = Some(VersionGateState::Compatible);
                    }
                    Err(err) => {
                        send_prepared(
                            &internal_tx,
                            my_gen,
                            seq,
                            BrowserAuthPreparedEvent {
                                connection_id,
                                saved_connection,
                                origin: origin.clone(),
                                enrolling_first_member: false,
                                preflight_versions: None,
                                preflight_gate: None,
                                preflight_auth_info: None,
                                outcome: BrowserAuthPreparedOutcome::Failed(format!(
                                    "Could not connect to {origin}: {err}"
                                )),
                            },
                        );
                        return;
                    }
                }
            }

            let outcome = prepare_pkce_request(&public_client, url_scheme_registered).await;
            send_prepared(
                &internal_tx,
                my_gen,
                seq,
                BrowserAuthPreparedEvent {
                    connection_id,
                    saved_connection,
                    origin,
                    enrolling_first_member: false,
                    preflight_versions,
                    preflight_gate,
                    preflight_auth_info,
                    outcome,
                },
            );
        });
    }

    pub(super) fn start_setup_member_sign_in(&mut self) {
        self.cancel_pending_browser_auth_silent();
        self.active_view.enter_setup();
        let connection_id = self
            .active_target
            .connection_id()
            .unwrap_or("local")
            .to_owned();
        let Some(client) = self.client.clone().filter(|c| c.is_local_admin_mode()) else {
            self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                BrowserAuthState::Failed {
                    connection_id,
                    origin: String::new(),
                    message: "Local server is not running in setup mode.".to_owned(),
                },
            ));
            return;
        };

        let origin = normalize_origin(client.base_url());
        let seq = self.browser_auth_seq;
        let my_gen = self.current_gen();
        let url_scheme_registered = self.url_scheme_registered;
        let internal_tx = self.internal_tx.clone();

        self.sink.emit(BackendEvent::BrowserAuthStateChanged(
            BrowserAuthState::Starting {
                connection_id: connection_id.clone(),
                origin: origin.clone(),
            },
        ));

        tokio::spawn(async move {
            let outcome = prepare_pkce_request(&client, url_scheme_registered).await;
            send_prepared(
                &internal_tx,
                my_gen,
                seq,
                BrowserAuthPreparedEvent {
                    connection_id,
                    saved_connection: false,
                    origin,
                    enrolling_first_member: true,
                    preflight_versions: None,
                    preflight_gate: None,
                    preflight_auth_info: None,
                    outcome,
                },
            );
        });
    }

    pub(super) fn on_browser_auth_prepared(
        &mut self,
        seq: u64,
        prepared: BrowserAuthPreparedEvent,
    ) {
        if seq != self.browser_auth_seq {
            debug!("Dropping stale browser sign-in preparation result");
            return;
        }
        if let Some(versions) = prepared.preflight_versions {
            self.remember_version(&prepared.origin, &versions);
            self.sink.emit(BackendEvent::VersionsLoaded(versions));
        }
        if let Some(gate) = prepared.preflight_gate {
            self.set_version_gate(gate);
        }
        if let Some(info) = prepared.preflight_auth_info {
            self.sink.emit(BackendEvent::AuthInfoLoaded(info));
        }

        match prepared.outcome {
            BrowserAuthPreparedOutcome::VersionBlocked { gate } => {
                self.set_version_gate(gate);
                self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                    BrowserAuthState::Idle,
                ));
            }
            BrowserAuthPreparedOutcome::Failed(message) => {
                self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                    BrowserAuthState::Failed {
                        connection_id: prepared.connection_id,
                        origin: prepared.origin,
                        message,
                    },
                ));
            }
            BrowserAuthPreparedOutcome::Ready {
                request_id,
                pkce,
                device_token_name,
                loopback,
            } => {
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
                            debug!("Runtime actor closed before loopback auth callback delivery");
                        }
                    });
                    cancel_tx
                });

                let expires_at_ms =
                    Utc::now().timestamp_millis() + (AUTH_REQUEST_TTL_SECS as i64) * 1000;
                let auth_url = authorize_url(&prepared.origin, &request_id);

                self.pending_browser_auth = Some(PendingBrowserAuth {
                    connection_id: prepared.connection_id.clone(),
                    saved_connection: prepared.saved_connection,
                    origin: prepared.origin.clone(),
                    request_id: request_id.clone(),
                    pkce,
                    device_token_name,
                    enrolling_first_member: prepared.enrolling_first_member,
                    expires_at_ms,
                    loopback_cancel,
                });
                self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                    BrowserAuthState::Waiting {
                        connection_id: prepared.connection_id,
                        origin: prepared.origin,
                        request_id,
                        authorize_url: auth_url,
                        enrolling_first_member: prepared.enrolling_first_member,
                        expires_at_ms,
                    },
                ));
            }
        }
    }

    /// Routes an incoming custom-scheme (`usine-desktop://...`) or loopback callback URL.
    pub(super) fn handle_incoming_url(&mut self, url: String) {
        if let Some(auth_cb) = parse_auth_callback(&url) {
            self.handle_auth_callback(auth_cb);
            return;
        }
        if let Some(setup_cb) = parse_setup_callback(&url) {
            self.handle_setup_callback(setup_cb);
            return;
        }
        debug!("Ignoring unrecognized incoming callback URL");
    }

    fn handle_auth_callback(&mut self, callback: AuthCallback) {
        let Some(pending) = self.pending_browser_auth.as_ref() else {
            debug!("Ignoring browser auth callback with no pending request");
            return;
        };
        let cb_request_id = match &callback {
            AuthCallback::Approved { request, .. } | AuthCallback::Denied { request, .. } => {
                request.as_str()
            }
        };
        if cb_request_id != pending.request_id {
            debug!(
                expected = %pending.request_id,
                received = %cb_request_id,
                "Ignoring browser auth callback with mismatched request ID"
            );
            return;
        }

        let Some(pending) = self.pending_browser_auth.take() else {
            return;
        };
        drop(pending.loopback_cancel);

        match callback {
            AuthCallback::Denied { error, .. } => {
                self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                    BrowserAuthState::Failed {
                        connection_id: pending.connection_id,
                        origin: pending.origin,
                        message: format!("Sign-in was denied in the browser ({error})."),
                    },
                ));
            }
            AuthCallback::Approved { code, .. } => {
                if Utc::now().timestamp_millis() > pending.expires_at_ms {
                    self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                        BrowserAuthState::Failed {
                            connection_id: pending.connection_id,
                            origin: pending.origin,
                            message: "Sign-in request expired. Try again.".to_owned(),
                        },
                    ));
                    return;
                }

                self.browser_auth_seq = self.browser_auth_seq.wrapping_add(1);
                let seq = self.browser_auth_seq;
                let my_gen = self.current_gen();
                let internal_tx = self.internal_tx.clone();
                let connection_id = pending.connection_id.clone();
                let origin = pending.origin.clone();
                let device_token_name = pending.device_token_name.clone();
                let enrolling_first_member = pending.enrolling_first_member;
                let verifier = pending.pkce.verifier().to_owned();

                let public_client = match self.build_public_client(&origin) {
                    Ok(client) => client,
                    Err(err) => {
                        self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                            BrowserAuthState::Failed {
                                connection_id,
                                origin,
                                message: err.to_string(),
                            },
                        ));
                        return;
                    }
                };
                let local_client = if enrolling_first_member {
                    self.client.clone().filter(|c| c.is_local_admin_mode())
                } else {
                    None
                };

                self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                    BrowserAuthState::Exchanging {
                        connection_id: connection_id.clone(),
                        origin: origin.clone(),
                    },
                ));

                tokio::spawn(async move {
                    let payload = AppAuthTokenPayload { code, verifier };
                    let outcome = match public_client.exchange_app_auth_token(&payload).await {
                        Ok(resp) if enrolling_first_member => match local_client {
                            Some(local) => match local.adopt_member_token(resp.token).await {
                                Ok(session) => BrowserAuthExchangeOutcome::EnrolledFirstMember(
                                    Box::new(session),
                                ),
                                Err(ApiError::VersionMismatch { server, client, .. }) => {
                                    BrowserAuthExchangeOutcome::VersionMismatch { server, client }
                                }
                                Err(err) => BrowserAuthExchangeOutcome::Failed(err.to_string()),
                            },
                            None => BrowserAuthExchangeOutcome::Failed(
                                "Local server is no longer running.".to_owned(),
                            ),
                        },
                        Ok(resp) => {
                            BrowserAuthExchangeOutcome::RemoteToken(RedactedToken::new(resp.token))
                        }
                        Err(ApiError::VersionMismatch { server, client, .. }) => {
                            BrowserAuthExchangeOutcome::VersionMismatch { server, client }
                        }
                        Err(err) => BrowserAuthExchangeOutcome::Failed(err.to_string()),
                    };

                    if internal_tx
                        .send(InternalEvent::BrowserAuthExchanged {
                            generation: my_gen,
                            seq,
                            exchanged: Box::new(BrowserAuthExchangedEvent {
                                connection_id,
                                saved_connection: pending.saved_connection,
                                origin,
                                device_token_name,
                                outcome,
                            }),
                        })
                        .is_err()
                    {
                        debug!("Runtime actor closed before browser auth exchange delivery");
                    }
                });
            }
        }
    }

    pub(super) async fn on_browser_auth_exchanged(
        &mut self,
        seq: u64,
        exchanged: BrowserAuthExchangedEvent,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> bool {
        if seq != self.browser_auth_seq {
            debug!("Dropping stale browser auth exchange result");
            return true;
        }
        match exchanged.outcome {
            BrowserAuthExchangeOutcome::VersionMismatch { server, client } => {
                // The running connection can be to another instance, which its sign-in would upgrade.
                self.client = None;
                self.handle_version_mismatch(server, client);
                self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                    BrowserAuthState::Idle,
                ));
                true
            }
            BrowserAuthExchangeOutcome::Failed(message) => {
                self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                    BrowserAuthState::Failed {
                        connection_id: exchanged.connection_id,
                        origin: exchanged.origin,
                        message,
                    },
                ));
                true
            }
            BrowserAuthExchangeOutcome::EnrolledFirstMember(session) => {
                let login = session.member.as_ref().map(|m| m.login.clone());
                self.bootstrap_member_absent = false;
                self.snapshot.member_login = login;
                self.emit_snapshot();
                self.sink.emit(BackendEvent::SessionLoaded(*session));
                if let Some(client) = self.client.clone() {
                    self.seen_initial_sse_reset = false;
                    let gen_id = self.current_gen();
                    self.start_sse_stream(gen_id, client);
                }
                self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
                self.dispatch_refresh_slot(
                    RefreshSlot::Overview,
                    SlotOptions {
                        overview_full: true,
                        ..SlotOptions::default()
                    },
                );
                self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                    BrowserAuthState::Idle,
                ));
                true
            }
            BrowserAuthExchangeOutcome::RemoteToken(token) => {
                let signed_in = exchanged.connection_id.clone();
                let origin = exchanged.origin.clone();
                let saved_connection = exchanged.saved_connection;
                // The file can have changed during the sign-in, so this reads it before it decides
                // which connection the token belongs to.
                let found = self.keep_preference(move |config| {
                    let found = config.connection_to(&origin, Some(&signed_in));
                    found.map(|connection| connection.id.clone())
                });
                let known_id = found.as_ref().unwrap_or(&exchanged.connection_id).clone();
                let new_id = || (!saved_connection).then(new_connection_id);
                let Some(conn_id) = found.or_else(new_id) else {
                    warn!(
                        connection_id = %exchanged.connection_id,
                        "Discarded a sign-in, because no connection has its server any more"
                    );
                    self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                        BrowserAuthState::Failed {
                            connection_id: exchanged.connection_id,
                            origin: exchanged.origin,
                            message: "The sign-in wasn't saved, because no connection has this \
                                      server any more."
                                .to_owned(),
                        },
                    ));
                    return true;
                };
                if let Err(err) = self.store_token(&conn_id, &exchanged.origin, token.as_str()) {
                    warn!(
                        connection_id = %conn_id,
                        error = %err,
                        "Failed to store remote device token in secret store"
                    );
                    self.emit_connections_updated();
                    self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                        BrowserAuthState::Failed {
                            connection_id: known_id,
                            origin: exchanged.origin,
                            message: err.to_string(),
                        },
                    ));
                    return true;
                }
                let (id, origin) = (conn_id.clone(), exchanged.origin.clone());
                let token_name = Some(exchanged.device_token_name);
                self.keep_preference(move |config| {
                    let found = config.connection_to(&origin, Some(&id));
                    let id = match found {
                        Some(connection) => connection.id.clone(),
                        None if saved_connection => return,
                        None => {
                            config.upsert_remote_connection_as(id.clone(), origin.clone(), None)
                        }
                    };
                    config.set_remote_device_token_name(&id, token_name.clone());
                    config.set_active_connection(&id);
                });
                self.options.origin = None;
                self.options.token_file = None;
                self.active_target = ActiveTarget::Remote {
                    connection_id: Some(conn_id),
                    origin: exchanged.origin,
                    cli_token: None,
                    cli_token_error: None,
                };
                self.emit_connections_updated();
                self.sink.emit(BackendEvent::BrowserAuthStateChanged(
                    BrowserAuthState::Idle,
                ));
                self.boot_loop(0, cmd_rx).await
            }
        }
    }
}

fn send_prepared(
    tx: &mpsc::UnboundedSender<InternalEvent>,
    generation: u64,
    seq: u64,
    prepared: BrowserAuthPreparedEvent,
) {
    if tx
        .send(InternalEvent::BrowserAuthPrepared {
            generation,
            seq,
            prepared: Box::new(prepared),
        })
        .is_err()
    {
        debug!("Runtime actor closed before browser auth prepared delivery");
    }
}

async fn prepare_pkce_request(
    client: &crate::api::client::UsineClient,
    url_scheme_registered: bool,
) -> BrowserAuthPreparedOutcome {
    let pkce = match PkcePair::generate() {
        Ok(pair) => pair,
        Err(err) => return BrowserAuthPreparedOutcome::Failed(err),
    };
    let (return_to, loopback) = if url_scheme_registered {
        (DESKTOP_APP_RETURN.to_owned(), None)
    } else {
        match LoopbackCallbackServer::bind("/return", LoopbackCallbackKind::Auth).await {
            Ok(server) => {
                let url = server.return_url().to_owned();
                (url, Some(server))
            }
            Err(err) => {
                return BrowserAuthPreparedOutcome::Failed(format!(
                    "Failed to bind local sign-in callback: {err}"
                ));
            }
        }
    };

    let device_token_name = default_device_token_name();
    let payload = AppAuthRequestPayload {
        name: device_token_name.clone(),
        challenge: pkce.challenge.clone(),
        return_to,
        scopes: None,
        expires_at: None,
    };

    match client.create_app_auth_request(&payload).await {
        Ok(resp) => BrowserAuthPreparedOutcome::Ready {
            request_id: resp.request,
            pkce,
            device_token_name,
            loopback,
        },
        Err(ApiError::VersionMismatch { server, client, .. }) => {
            BrowserAuthPreparedOutcome::VersionBlocked {
                gate: VersionGateState::Mismatched { server, client },
            }
        }
        Err(err) => BrowserAuthPreparedOutcome::Failed(err.to_string()),
    }
}
