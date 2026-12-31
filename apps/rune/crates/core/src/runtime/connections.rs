//! Multi-connection management and remote session cleanup.

use std::fmt;
use std::path::{Path, PathBuf};

use tracing::{debug, info, warn};

use crate::api::client::{ApiError, UsineClient, validate_remote_base_url};
use crate::api::types::{ApiVersions, InstanceTokenView};
use crate::commands::{BackendEvent, BrowserAuthState, ServerPhase, ServerSnapshot};
use crate::config::{
    ConfigFile, LaunchOptions, MovedConnection, PersistedConfig, SavedConnection,
    new_connection_id, normalize_origin, normalize_path, same_origin,
};
use crate::runtime::actor::{BootOutcome, RuntimeActor};
use crate::runtime::fetch::ActiveView;
use crate::updater::ConnectedInstance;
use crate::version_gate::{ApiContract, VersionGateState, version_header};

/// Active local or remote connection target currently driven by [`RuntimeActor`].
#[derive(Clone, PartialEq, Eq)]
pub(super) enum ActiveTarget {
    Local {
        connection_id: Option<String>,
        instance_dir: PathBuf,
    },
    Remote {
        connection_id: Option<String>,
        origin: String,
        /// Supplied via `--token-file` or `USINE_TOKEN`; kept in process memory only and never
        /// written to the OS keychain or `config.json`.
        cli_token: Option<String>,
        /// Deferred error from reading `--token-file` on launch.
        cli_token_error: Option<String>,
    },
    None,
}

impl fmt::Debug for ActiveTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Local {
                connection_id,
                instance_dir,
            } => f
                .debug_struct("ActiveTarget::Local")
                .field("connection_id", connection_id)
                .field("instance_dir", instance_dir)
                .finish(),
            Self::Remote {
                connection_id,
                origin,
                cli_token,
                cli_token_error,
            } => f
                .debug_struct("ActiveTarget::Remote")
                .field("connection_id", connection_id)
                .field("origin", origin)
                .field("cli_token", &cli_token.as_ref().map(|_| "[REDACTED]"))
                .field("cli_token_error", cli_token_error)
                .finish(),
            Self::None => f.write_str("ActiveTarget::None"),
        }
    }
}

impl ActiveTarget {
    pub(super) fn from_saved(conn: &SavedConnection) -> Self {
        if let Some(dir) = conn.instance_dir() {
            Self::Local {
                connection_id: Some(conn.id.clone()),
                instance_dir: dir.to_path_buf(),
            }
        } else if let Some(origin) = conn.origin() {
            Self::Remote {
                connection_id: Some(conn.id.clone()),
                origin: normalize_origin(origin),
                cli_token: None,
                cli_token_error: None,
            }
        } else {
            Self::None
        }
    }

    pub(super) fn connection_id(&self) -> Option<&str> {
        match self {
            Self::Local { connection_id, .. } | Self::Remote { connection_id, .. } => {
                connection_id.as_deref()
            }
            Self::None => None,
        }
    }

    pub(super) fn origin(&self) -> Option<&str> {
        match self {
            Self::Remote { origin, .. } => Some(origin.as_str()),
            Self::Local { .. } | Self::None => None,
        }
    }

    pub(super) fn is_remote(&self) -> bool {
        matches!(self, Self::Remote { .. })
    }

    /// Follows this connection to the ID that an edit gave it, where its token is too.
    fn follow(&mut self, moved: &[MovedConnection]) {
        if let Self::Remote {
            connection_id: Some(id),
            origin,
            ..
        } = self
            && let Some(to) = moved
                .iter()
                .find(|conn| conn.id == *id && same_origin(&conn.origin, origin))
        {
            *id = to.to.clone();
        }
    }

    /// Points this target at its entry in `config` when that entry has another ID, or is new.
    fn relink(&mut self, config: &PersistedConfig) {
        let (connection_id, found) = match self {
            Self::Local {
                connection_id: Some(id),
                ..
            } if config.connection_by_id(id).is_some() => return,
            Self::Local {
                connection_id,
                instance_dir,
            } => (connection_id, connection_to_dir(config, instance_dir)),
            Self::Remote {
                connection_id,
                origin,
                ..
            } => {
                let found = config.connection_to(origin, connection_id.as_deref());
                let found = found.map(|conn| conn.id.clone());
                (connection_id, found)
            }
            Self::None => return,
        };
        if found.is_some() {
            *connection_id = found;
        }
    }
}

fn connection_to_dir(config: &PersistedConfig, normalized: &Path) -> Option<String> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut connections = config.connections.iter();
    let found = connections.find(|conn| {
        conn.instance_dir()
            .is_some_and(|dir| normalize_path(dir, &cwd) == normalized)
    });
    found.map(|conn| conn.id.clone())
}

/// Resolves the initial connection target on startup.
pub(super) fn resolve_initial_target(
    options: &LaunchOptions,
    config: &mut ConfigFile,
) -> ActiveTarget {
    if let Some(raw_origin) = &options.origin {
        let normalized = normalize_origin(raw_origin);
        let existing = config.values().connection_to(&normalized, None);
        let existing_id = existing.map(|conn| conn.id.clone());

        match options.resolve_remote_token() {
            Ok(Some(token)) => {
                return ActiveTarget::Remote {
                    connection_id: existing_id,
                    origin: normalized,
                    cli_token: Some(token),
                    cli_token_error: None,
                };
            }
            Err(err) => {
                return ActiveTarget::Remote {
                    connection_id: existing_id,
                    origin: normalized,
                    cli_token: None,
                    cli_token_error: Some(err.to_string()),
                };
            }
            Ok(None) => {
                if let Some(id) = existing_id {
                    return ActiveTarget::Remote {
                        connection_id: Some(id),
                        origin: normalized,
                        cli_token: None,
                        cli_token_error: None,
                    };
                }
                if let Ok(valid_origin) = validate_remote_base_url(&normalized) {
                    let origin = valid_origin.clone();
                    let new_id = new_connection_id();
                    let id = config.keep(move |saved| {
                        let prev_active = saved.active_connection_id.clone();
                        let id =
                            saved.upsert_remote_connection_as(new_id.clone(), origin.clone(), None);
                        // Preserve user's saved active connection when launching with CLI `--origin`.
                        if prev_active.is_some() {
                            saved.active_connection_id = prev_active;
                        }
                        id
                    });
                    return ActiveTarget::Remote {
                        connection_id: Some(id),
                        origin: valid_origin,
                        cli_token: None,
                        cli_token_error: None,
                    };
                }
                return ActiveTarget::Remote {
                    connection_id: None,
                    origin: normalized,
                    cli_token: None,
                    cli_token_error: None,
                };
            }
        }
    }

    if let Some(dir) = &options.instance_dir {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let normalized = normalize_path(dir, &cwd);
        let existing_id = connection_to_dir(config.values(), &normalized);
        return ActiveTarget::Local {
            connection_id: existing_id,
            instance_dir: normalized,
        };
    }

    config
        .values()
        .active_connection()
        .map_or(ActiveTarget::None, ActiveTarget::from_saved)
}

/// Identifies the current desktop device token from `GET /api/tokens`.
///
/// Matches the sole entry when only one token is returned, otherwise selects the most recently
/// used `"device"` token whose `name` matches `expected_name` (falling back to a sole `"device"`
/// token when unambiguous).
pub(super) fn match_current_device_token(
    tokens: &[InstanceTokenView],
    expected_name: Option<&str>,
) -> Option<InstanceTokenView> {
    if tokens.len() == 1 {
        return tokens.first().cloned();
    }
    if let Some(name) = expected_name.map(str::trim).filter(|n| !n.is_empty())
        && let Some(best) = tokens
            .iter()
            .filter(|tok| tok.kind == "device" && tok.name == name)
            .max_by_key(|tok| (tok.last_used_at.unwrap_or(i64::MIN), tok.created_at))
    {
        return Some(best.clone());
    }
    let mut device_tokens = tokens.iter().filter(|tok| tok.kind == "device");
    let first = device_tokens.next()?;
    if device_tokens.next().is_none() {
        Some(first.clone())
    } else {
        None
    }
}

/// The request header negotiated with one instance, including while it waits for sign-in.
pub(super) struct VerifiedVersion {
    origin: String,
    header: String,
    /// Fingerprint of the API of the instance.
    contract: Option<ApiContract>,
}

impl RuntimeActor {
    pub(super) fn remember_version(&mut self, origin: &str, versions: &ApiVersions) {
        let header = version_header(versions, &self.client_version, self.client_contract);
        self.verified_version = Some(VerifiedVersion {
            origin: normalize_origin(origin),
            header: header.to_owned(),
            contract: versions.contract.as_deref().and_then(ApiContract::parse),
        });
    }

    /// The instance that the app is connected to. One that didn't send its versions has no
    /// fingerprint.
    pub(super) fn connected_instance(&self) -> ConnectedInstance {
        let verified = self.verified_version.as_ref();
        ConnectedInstance {
            contract: verified.and_then(|verified| verified.contract.clone()),
        }
    }

    pub(super) fn verified_version_for(&self, origin: &str) -> Option<&str> {
        let verified = self.verified_version.as_ref()?;
        (verified.origin == normalize_origin(origin)).then_some(&verified.header)
    }

    pub(super) fn effective_client_version(&self, origin: &str) -> Option<String> {
        (!self.options.allow_version_mismatch).then(|| {
            self.verified_version_for(origin)
                .unwrap_or(&self.client_version)
                .to_owned()
        })
    }

    pub(super) fn build_public_client(&mut self, origin: &str) -> Result<UsineClient, ApiError> {
        Ok(self
            .remote_pool
            .public_client(origin)?
            .with_client_version(self.effective_client_version(origin)))
    }

    pub(super) fn build_local_client(
        &self,
        base_url: &str,
        admin_token: &str,
    ) -> Result<UsineClient, ApiError> {
        Ok(UsineClient::new(base_url, admin_token)?
            .with_client_version(self.effective_client_version(base_url)))
    }

    pub(super) fn emit_connections_updated(&self) {
        self.computers.mark_stale();
        self.sink.emit(BackendEvent::ConnectionsUpdated {
            connections: self.config.values().connections.clone(),
            active_connection_id: self.config.values().active_connection_id.clone(),
            running_connection_id: self.active_target.connection_id().map(ToOwned::to_owned),
            keychain_status: self.secret_store.status(),
        });
    }

    /// Follows the running connection to its entry in `config.json` after edits of the file, which
    /// `moved` its connections to other IDs, oldest edit first.
    pub(super) fn relink_active_target(&mut self, moved: &[Vec<MovedConnection>]) {
        let old = self.active_target.connection_id().map(ToOwned::to_owned);
        for moved in moved {
            self.active_target.follow(moved);
        }
        self.active_target.relink(self.config.values());
        let new = self.active_target.connection_id().map(ToOwned::to_owned);
        let Some(id) = new.filter(|id| old.as_ref() != Some(id)) else {
            return;
        };
        info!(connection_id = %id, old_id = ?old, "config.json has the running connection under another ID");
        self.sink
            .emit(BackendEvent::RunningConnectionRelinked { id });
    }

    pub(super) fn active_remote_device_token_name(&self) -> Option<String> {
        let id = self.active_target.connection_id()?;
        self.config
            .values()
            .connection_by_id(id)
            .and_then(SavedConnection::device_token_name)
            .map(ToOwned::to_owned)
    }

    pub(super) fn prepare_for_connection_switch(&mut self) {
        self.cancel_reconnect();
        self.cancel_pending_browser_auth_silent();
        self.cancel_pending_setup_manifest_silent();
        self.deferred_commands.clear();
        self.options.origin = None;
        self.options.token_file = None;
        self.verified_version = None;
        self.setup_needs_installation = false;
        self.last_setup_tag = None;
        self.provider_login_polling = false;
        self.bootstrap_member_absent = false;
        self.crash_window.reset();
        self.active_view = ActiveView::default();
        self.sink.emit(BackendEvent::CurrentDeviceTokenLoaded(None));
        self.sink.emit(BackendEvent::ErrorBanner(None));
        self.set_version_gate(VersionGateState::Checking);
    }

    pub(super) fn apply_add_local_connection(
        &mut self,
        instance_dir: PathBuf,
        name: Option<String>,
    ) -> bool {
        let saved = self.save_action("Add connection", |config| {
            config.upsert_local_connection(instance_dir.clone(), name.clone())
        });
        let Some(id) = saved else {
            return false;
        };
        self.prepare_for_connection_switch();
        if let Some(conn) = self.config.values().connection_by_id(&id).cloned() {
            if let Some(dir) = conn.instance_dir() {
                self.instance_dir = dir.to_path_buf();
            }
            self.active_target = ActiveTarget::from_saved(&conn);
        }
        self.emit_connections_updated();
        info!(connection_id = %id, "Added and selected local connection");
        true
    }

    pub(super) fn apply_add_remote_connection(
        &mut self,
        origin: String,
        name: Option<String>,
    ) -> bool {
        let normalized = match validate_remote_base_url(&origin) {
            Ok(valid) => valid,
            Err(err) => {
                warn!(origin = %origin, error = %err, "Rejected invalid remote connection origin");
                self.sink
                    .emit(BackendEvent::ErrorBanner(Some(err.to_string())));
                return false;
            }
        };
        let saved = self.save_action("Add connection", |config| {
            config.upsert_remote_connection(normalized.clone(), name.clone())
        });
        let Some(id) = saved else {
            return false;
        };
        self.prepare_for_connection_switch();
        if let Some(conn) = self.config.values().connection_by_id(&id).cloned() {
            self.active_target = ActiveTarget::from_saved(&conn);
        }
        self.emit_connections_updated();
        info!(connection_id = %id, "Added and selected remote connection");
        true
    }

    pub(super) fn apply_select_connection(&mut self, id: &str) -> bool {
        let selected = id.to_owned();
        if !self.keep_preference(move |config| config.set_active_connection(&selected)) {
            self.sink.emit(BackendEvent::ErrorBanner(Some(format!(
                "Connection `{id}` not found."
            ))));
            return false;
        }
        self.prepare_for_connection_switch();
        if let Some(conn) = self.config.values().connection_by_id(id).cloned() {
            if let Some(dir) = conn.instance_dir() {
                self.instance_dir = dir.to_path_buf();
            }
            self.active_target = ActiveTarget::from_saved(&conn);
        }
        self.emit_connections_updated();
        info!(connection_id = %id, "Selected saved connection");
        true
    }

    pub(super) fn apply_rename_connection(&mut self, id: &str, name: String) {
        let renamed = self.save_action("Rename connection", |config| {
            config.rename_connection(id, name.clone())
        });
        match renamed {
            Some(true) => self.emit_connections_updated(),
            Some(false) => self.sink.emit(BackendEvent::ErrorBanner(Some(
                "Connection name must be non-empty.".to_owned(),
            ))),
            None => {}
        }
    }

    pub(super) async fn apply_remove_connection(&mut self, id: &str) -> bool {
        let Some(existing) = self.config.values().connection_by_id(id).cloned() else {
            return false;
        };
        let was_active = self.active_target.connection_id() == Some(id)
            || self.config.values().active_connection_id.as_deref() == Some(id);

        let removed = self.file_action("Remove connection", |file| file.remove_connection(id));
        if removed.is_none() {
            return false;
        }

        if existing.is_remote() {
            self.settle_computer_id(id);
            self.forget_removed_token(id);
        }

        if !was_active {
            self.emit_connections_updated();
            return false;
        }

        self.prepare_for_connection_switch();
        if let Some(next) = self.config.values().active_connection().cloned() {
            if let Some(dir) = next.instance_dir() {
                self.instance_dir = dir.to_path_buf();
            }
            if next.id == id {
                // A copy with the same ID took its place. The window leaves the page of the
                // removed connection only when the running ID changes.
                self.sink.emit(BackendEvent::ConnectionsUpdated {
                    connections: self.config.values().connections.clone(),
                    active_connection_id: None,
                    running_connection_id: None,
                    keychain_status: self.secret_store.status(),
                });
            }
            self.active_target = ActiveTarget::from_saved(&next);
            self.emit_connections_updated();
            info!(
                removed_id = %id,
                next_id = %next.id,
                "Removed active connection and switching to next saved connection"
            );
            true
        } else {
            self.stop_active_server().await;
            self.active_target = ActiveTarget::None;
            self.set_version_gate(VersionGateState::Compatible);
            self.emit_connections_updated();
            self.snapshot = ServerSnapshot::idle(self.instance_dir.clone());
            self.emit_snapshot();
            info!(removed_id = %id, "Removed last saved connection; runtime is idle");
            false
        }
    }

    /// Processes a command that arrives during an in-flight boot step, returning `Some(outcome)`
    /// when boot must be interrupted.
    pub(super) async fn handle_boot_interrupt(
        &mut self,
        maybe_cmd: Option<crate::commands::AppCommand>,
    ) -> Option<BootOutcome> {
        use crate::commands::AppCommand;
        match maybe_cmd {
            None | Some(AppCommand::Shutdown) => Some(BootOutcome::Shutdown),
            Some(AppCommand::SwitchInstance(new_dir)) => Some(BootOutcome::SwitchInstance(new_dir)),
            Some(AppCommand::ReadAttachments { request, paths }) => {
                self.spawn_attachment_read(request, paths);
                None
            }
            Some(AppCommand::SetUrlSchemeRegistered(registered)) => {
                self.url_scheme_registered = registered;
                None
            }
            Some(AppCommand::AddLocalConnection { instance_dir, name }) => {
                if self.apply_add_local_connection(instance_dir, name) {
                    Some(BootOutcome::RebootActiveTarget)
                } else {
                    None
                }
            }
            Some(AppCommand::AddRemoteConnection { origin, name }) => {
                if self.apply_add_remote_connection(origin, name) {
                    Some(BootOutcome::RebootActiveTarget)
                } else {
                    None
                }
            }
            Some(AppCommand::SelectConnection { id }) => {
                if self.apply_select_connection(&id) {
                    Some(BootOutcome::RebootActiveTarget)
                } else {
                    None
                }
            }
            Some(AppCommand::RenameConnection { id, name }) => {
                self.apply_rename_connection(&id, name);
                None
            }
            Some(AppCommand::RemoveConnection { id }) => {
                if self.apply_remove_connection(&id).await {
                    Some(BootOutcome::RebootActiveTarget)
                } else if matches!(self.active_target, ActiveTarget::None) {
                    Some(BootOutcome::Failed)
                } else {
                    None
                }
            }
            Some(AppCommand::Computer(command)) => {
                self.handle_computer_command(command);
                None
            }
            Some(
                cmd @ (AppCommand::CheckForUpdates
                | AppCommand::DownloadUpdate
                | AppCommand::RestartToUpdate
                | AppCommand::RequestUpdateChannelSwitch(_)
                | AppCommand::CancelUpdateChannelSwitch
                | AppCommand::ConfirmUpdateChannelSwitch
                | AppCommand::ToggleUpdateChannel),
            ) => {
                self.handle_updater_command(cmd);
                None
            }
            Some(
                cmd @ (AppCommand::HandleIncomingUrl(_)
                | AppCommand::StartRemoteBrowserSignIn { .. }
                | AppCommand::StartSetupMemberSignIn
                | AppCommand::CancelBrowserSignIn
                | AppCommand::StartSetupManifest { .. }
                | AppCommand::CancelSetupManifest
                | AppCommand::SaveSetupIdentity { .. }
                | AppCommand::RestoreSetup { .. }
                | AppCommand::ReplaceSetupApp
                | AppCommand::ActivateSetup
                | AppCommand::SignOut { .. }),
            ) => {
                self.deferred_commands.push_back(cmd);
                None
            }
            Some(other) => {
                self.record_view_intent(&other);
                None
            }
        }
    }

    /// Handles HTTP `401 Unauthorized` from SSE or API calls on an active remote connection.
    pub(super) fn handle_remote_unauthorized(&mut self, message: String) {
        let is_remote =
            self.client.as_ref().is_some_and(|c| c.is_remote()) || self.active_target.is_remote();
        if !is_remote {
            debug!(message = %message, "Ignoring remote-unauthorized handler on non-remote session");
            return;
        }
        warn!(message = %message, "Remote session unauthorized (HTTP 401); clearing stored token");
        self.forget_active_token();
        self.bump_gen();
        self.stop_sse_nowait();
        self.client = None;
        self.snapshot.phase = ServerPhase::Idle;
        self.snapshot.member_login = None;
        self.snapshot.error = None;
        self.emit_snapshot();
        self.sink.emit(BackendEvent::SseConnectionChanged(false));
        self.sink.emit(BackendEvent::CurrentDeviceTokenLoaded(None));
        self.sink.emit(BackendEvent::SignedOut {
            error: Some("Session expired. Sign in again.".to_owned()),
            disconnected: true,
        });
        self.sink.emit(BackendEvent::BrowserAuthStateChanged(
            BrowserAuthState::Idle,
        ));
        self.emit_connections_updated();
    }

    /// Handles HTTP `426 api.version_mismatch` from SSE, API calls, or a sign-in. `signed_in` is the
    /// client of the running connection when its instance sent the 426, and `None` when another one
    /// can have sent it.
    pub(super) fn handle_version_mismatch(
        &mut self,
        server: String,
        client: String,
        signed_in: Option<&UsineClient>,
    ) {
        warn!(
            server = %server,
            client = %client,
            "API version mismatch; stopping SSE and clearing client"
        );
        self.bump_gen();
        self.stop_sse_nowait();
        self.client = None;
        self.cancel_pending_browser_auth_silent();
        self.snapshot.phase = ServerPhase::Idle;
        self.snapshot.error = None;
        self.emit_snapshot();
        self.sink.emit(BackendEvent::SseConnectionChanged(false));
        self.set_version_gate_for(VersionGateState::Mismatched { server, client }, signed_in);
    }

    /// Fetches `GET /api/tokens` for an active remote session and emits
    /// [`BackendEvent::CurrentDeviceTokenLoaded`].
    pub(super) fn spawn_current_device_token_fetch(&self) {
        let Some(ctx) = self.fetch_ctx() else {
            return;
        };
        if !ctx.client.is_remote() {
            return;
        }
        let expected_name = self.active_remote_device_token_name();
        tokio::spawn(async move {
            match ctx.client.tokens().await {
                Ok(tokens) => {
                    let matched = match_current_device_token(&tokens, expected_name.as_deref());
                    ctx.emit(BackendEvent::CurrentDeviceTokenLoaded(matched));
                }
                Err(err) => {
                    ctx.observe_api_error(&err);
                    debug!(
                        error = %err,
                        "Could not read /api/tokens for current remote device token metadata"
                    );
                    ctx.emit(BackendEvent::CurrentDeviceTokenLoaded(None));
                }
            }
        });
    }
}
