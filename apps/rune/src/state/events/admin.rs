//! Backend event reducers for workers, members, server upgrades, supervisor access, and tokens.

use rune::TextEdit;
use usine_rune_core::api::types::{
    CreatedTokenResponse, GitHubIdentityView, InstanceTokenView, MemberView, Message,
    PluginPreflightView, PluginsView, StandingGrantView, StandingGrantsView, SupervisorActionsView,
    UpgradeView, WorkerPreflightView, WorkersResponse,
};

use crate::state::{AppState, Route, SetupRead};
use usine_rune_core::api::types::{ProviderStatusView, SetupStateView};
use usine_rune_core::commands::{AppCommand, ServerSnapshot, SetupManifestState};

impl AppState {
    pub(super) fn on_setup_manifest_changed(
        &mut self,
        state: SetupManifestState,
        tx: &mut rune::Tx,
    ) {
        match &state {
            SetupManifestState::Waiting { start_url, .. }
                if self.last_opened_setup_url.as_deref() != Some(start_url.as_str()) =>
            {
                let url = start_url.clone();
                self.last_opened_setup_url = Some(url.clone());
                self.open_browser_flow_url(&url, "GitHub App setup page", tx);
            }
            SetupManifestState::Waiting { .. } => {}
            SetupManifestState::Idle
            | SetupManifestState::Submitting
            | SetupManifestState::Expired { .. }
            | SetupManifestState::Failed { .. } => {
                self.last_opened_setup_url = None;
            }
        }
        self.setup_manifest = state;
    }

    pub(crate) fn check_setup(&mut self) {
        if matches!(self.setup_read, SetupRead::Checking) {
            return;
        }
        self.setup_read = if self
            .cmd_tx
            .as_ref()
            .is_some_and(|tx| tx.send(AppCommand::CheckSetup).is_ok())
        {
            SetupRead::Checking
        } else {
            tracing::info!("Cannot send manual GitHub access check while disconnected");
            SetupRead::Failed("The desktop app is disconnected.".into())
        };
    }

    pub(crate) fn on_setup_loaded(
        &mut self,
        setup: SetupStateView,
        providers: Option<ProviderStatusView>,
        runtime_running: Option<bool>,
    ) {
        if self.route == Route::Setup
            && setup.can_activate()
            && self.entity_editor.kind != "settings"
        {
            self.entity_editor.open_for("settings", "instance", true);
            self.send(AppCommand::LoadConfiguration);
            self.send(AppCommand::LoadConfigurationEntity {
                kind: "settings".into(),
                identifier: "instance".into(),
            });
        }
        if !matches!(setup.tag(), "MissingKey" | "NoApp") {
            self.setup_credentials = Default::default();
        }
        let suggestion = setup.suggested_organization();
        if self
            .setup
            .as_ref()
            .and_then(SetupStateView::suggested_organization)
            != suggestion
        {
            self.setup_app_org = TextEdit::new(suggestion.unwrap_or_default());
        }
        self.setup_read = SetupRead::Idle;
        if runtime_running == Some(true)
            && setup
                .problems()
                .iter()
                .any(|entry| entry.allows_replacement())
        {
            tracing::info!("Withheld GitHub App replacement while the runtime is running");
        }
        if runtime_running != Some(false) || self.setup.as_ref() != Some(&setup) {
            self.confirming_replacement = None;
        }
        self.setup_runtime_running = runtime_running;
        self.setup = Some(setup);
        if providers.is_some() {
            self.providers = providers;
            self.providers_error = None;
        }
    }

    pub(super) fn on_workers_loaded(&mut self, result: Result<WorkersResponse, String>) {
        self.workers_ui.loading = false;
        match result {
            Ok(resp) => {
                self.workers_ui.data = Some(resp);
                self.workers_ui.error = None;
            }
            Err(err) => {
                self.workers_ui.error = Some(err);
            }
        }
    }

    pub(super) fn on_worker_preflight_finished(
        &mut self,
        worker: String,
        result: Result<WorkerPreflightView, String>,
    ) {
        self.workers_ui.preflighting.remove(&worker);
        match result {
            Ok(pf) => {
                self.workers_ui.preflight_errors.remove(&worker);
                if let Some(data) = self.workers_ui.data.as_mut()
                    && let Some(entry) = data.workers.iter_mut().find(|w| w.name == pf.worker)
                {
                    entry.prerequisites = pf.prerequisites;
                    entry.harnesses = pf.harnesses;
                    entry.container_limits = pf.container_limits;
                    entry.findings = pf.findings;
                    entry.preflight_running = false;
                }
                self.push_toast(format!("Preflight finished for {worker}"), false);
            }
            Err(err) => {
                self.workers_ui
                    .preflight_errors
                    .insert(worker.clone(), err.clone());
                self.push_toast(format!("Preflight {worker}: {err}"), true);
            }
        }
    }

    pub(super) fn on_worker_leftovers_discarded(&mut self, worker: String, error: Option<String>) {
        self.workers_ui.discarding.remove(&worker);
        match error {
            None => {
                self.workers_ui.discard_errors.remove(&worker);
                self.push_toast(format!("Discarded leftovers for {worker}"), false);
            }
            Some(err) => {
                self.workers_ui
                    .discard_errors
                    .insert(worker.clone(), err.clone());
                self.push_toast(format!("Discard leftovers for {worker}: {err}"), true);
            }
        }
    }

    pub(super) fn on_members_loaded(&mut self, result: Result<Vec<MemberView>, String>) {
        self.members_ui.loading = false;
        match result {
            Ok(members) => {
                self.members_ui.members = members;
                self.members_ui.error = None;
            }
            Err(err) => {
                self.members_ui.error = Some(err);
            }
        }
    }

    pub(super) fn on_member_added(&mut self, login: String, error: Option<String>) {
        self.members_ui.adding = false;
        match error {
            None => {
                self.members_ui.add_login = TextEdit::default();
                self.members_ui.add_error = None;
                self.push_toast(format!("Added member @{login}"), false);
            }
            Some(err) => {
                self.members_ui.add_error = Some(err.clone());
                self.push_toast(format!("Add member @{login}: {err}"), true);
            }
        }
    }

    pub(super) fn on_member_removed(&mut self, id: u64, error: Option<String>) {
        self.members_ui.removing.remove(&id);
        if self.members_ui.confirm_remove == Some(id) {
            self.members_ui.confirm_remove = None;
        }
        match error {
            None => {
                self.members_ui.remove_error = None;
                self.members_ui.members.retain(|m| m.id != id);
                self.push_toast("Removed member".to_owned(), false);
            }
            Some(err) => {
                self.members_ui.remove_error = Some(err.clone());
                self.push_toast(format!("Remove member: {err}"), true);
            }
        }
    }

    pub(super) fn on_github_identity_loaded(&mut self, result: Result<GitHubIdentityView, String>) {
        if let Ok(identity) = result {
            self.members_ui.github_identity = Some(identity);
        }
    }

    pub(super) fn on_upgrade_loaded(&mut self, result: Result<UpgradeView, String>) {
        self.upgrade_ui.loading = false;
        match result {
            Ok(view) => {
                self.upgrade_ui.data = Some(view);
                self.upgrade_ui.error = None;
            }
            Err(err) => {
                self.upgrade_ui.error = Some(err);
            }
        }
    }

    pub(super) fn on_upgrade_started(&mut self, error: Option<String>) {
        self.upgrade_ui.busy = false;
        match error {
            None => {
                self.upgrade_ui.action_error = None;
                self.push_toast("Upgrade started".to_owned(), false);
            }
            Some(err) => {
                self.upgrade_ui.action_error = Some(err.clone());
                self.push_toast(format!("Start upgrade: {err}"), true);
            }
        }
    }

    pub(super) fn on_upgrade_cancelled(&mut self, error: Option<String>) {
        self.upgrade_ui.busy = false;
        match error {
            None => {
                self.upgrade_ui.action_error = None;
                self.push_toast("Upgrade canceled".to_owned(), false);
            }
            Some(err) => {
                self.upgrade_ui.action_error = Some(err.clone());
                self.push_toast(format!("Cancel upgrade: {err}"), true);
            }
        }
    }

    pub(super) fn on_supervisor_grants_loaded(
        &mut self,
        result: Result<StandingGrantsView, String>,
    ) {
        self.access_ui.grants_loading = false;
        match result {
            Ok(view) => {
                self.access_ui.grants = view.grants;
                self.access_ui.grants_error = None;
            }
            Err(err) => {
                self.access_ui.grants_error = Some(err);
            }
        }
    }

    pub(super) fn on_standing_grant_revoked(
        &mut self,
        grant_id: String,
        result: Result<StandingGrantView, String>,
    ) {
        self.access_ui.revoking_grants.remove(&grant_id);
        if self.access_ui.confirm_revoke_grant.as_deref() == Some(grant_id.as_str()) {
            self.access_ui.confirm_revoke_grant = None;
        }
        match result {
            Ok(updated) => {
                if let Some(slot) = self
                    .access_ui
                    .grants
                    .iter_mut()
                    .find(|g| g.id == updated.id)
                {
                    *slot = updated;
                }
                self.push_toast("Revoked standing grant".to_owned(), false);
            }
            Err(err) => {
                self.push_toast(format!("Revoke standing grant: {err}"), true);
            }
        }
    }

    pub(super) fn on_supervisor_actions_loaded(
        &mut self,
        result: Result<SupervisorActionsView, String>,
    ) {
        self.access_ui.actions_loading = false;
        match result {
            Ok(view) => {
                self.access_ui.actions = view.actions;
                self.access_ui.actions_error = None;
            }
            Err(err) => {
                self.access_ui.actions_error = Some(err);
            }
        }
    }

    pub(super) fn on_tokens_loaded(&mut self, result: Result<Vec<InstanceTokenView>, String>) {
        self.tokens_ui.loading = false;
        match result {
            Ok(tokens) => {
                self.tokens_ui.tokens = tokens;
                self.tokens_ui.error = None;
            }
            Err(err) => {
                self.tokens_ui.error = Some(err);
            }
        }
    }

    pub(super) fn on_token_created(
        &mut self,
        name: String,
        result: Result<CreatedTokenResponse, String>,
    ) {
        self.tokens_ui.creating = false;
        match result {
            Ok(created) => {
                self.tokens_ui.created_secret = Some(created.token);
                self.tokens_ui.create_name = TextEdit::default();
                self.tokens_ui.create_scopes.clear();
                self.tokens_ui.create_operations = TextEdit::default();
                self.tokens_ui.create_plugin_operations.clear();
                self.tokens_ui.create_expires = TextEdit::default();
                self.tokens_ui.create_error = None;
                self.push_toast(format!("Created token {name}"), false);
            }
            Err(err) => {
                self.tokens_ui.create_error = Some(err.clone());
                self.push_toast(format!("Create token: {err}"), true);
            }
        }
    }

    pub(super) fn on_token_scopes_updated(&mut self, id: String, error: Option<String>) {
        self.tokens_ui.updating = false;
        match error {
            None => {
                if self.tokens_ui.editing_id.as_deref() == Some(id.as_str()) {
                    self.tokens_ui.editing_id = None;
                }
                self.tokens_ui.update_error = None;
                self.push_toast("Updated token scopes".to_owned(), false);
            }
            Some(err) => {
                self.tokens_ui.update_error = Some(err.clone());
                self.push_toast(format!("Update token scopes: {err}"), true);
            }
        }
    }

    pub(super) fn on_token_revoked(&mut self, id: String, error: Option<String>) {
        self.tokens_ui.revoking.remove(&id);
        if self.tokens_ui.confirm_revoke.as_deref() == Some(id.as_str()) {
            self.tokens_ui.confirm_revoke = None;
        }
        match error {
            None => {
                self.tokens_ui.tokens.retain(|t| t.id != id);
                self.push_toast("Revoked token".to_owned(), false);
            }
            Some(err) => {
                self.push_toast(format!("Revoke token: {err}"), true);
            }
        }
    }

    pub(super) fn on_operation_result(
        &mut self,
        request_id: u64,
        label: String,
        result: Result<Message, String>,
    ) {
        self.operations
            .finish(request_id, result.as_ref().err().map(String::as_str));
        match result {
            Ok(msg) => {
                let plain = msg.plain();
                let toast = if !plain.trim().is_empty() {
                    plain
                } else {
                    format!("{label} completed")
                };
                self.push_toast(toast, false);
            }
            Err(err) => {
                self.push_toast(format!("{label} failed: {err}"), true);
            }
        }
    }

    pub(super) fn on_plugins_loaded(&mut self, result: Result<PluginsView, String>) {
        self.plugins_loading = false;
        match result {
            Ok(view) => {
                self.plugins = Some(view);
                self.plugins_error = None;
            }
            Err(err) => {
                self.plugins_error = Some(err);
            }
        }
    }

    pub(super) fn on_plugin_preflight_loaded(
        &mut self,
        name: String,
        result: Result<Option<PluginPreflightView>, String>,
    ) {
        self.plugin_preflight_busy.remove(&name);
        match result {
            Ok(preflight) => {
                if let Some(view) = self.plugins.as_mut()
                    && let Some(plugin) = view.plugins.iter_mut().find(|p| p.name == name)
                {
                    plugin.preflight = preflight;
                }
                self.push_toast(format!("Preflight finished for {name}"), false);
            }
            Err(err) => {
                self.push_toast(format!("Preflight {name}: {err}"), true);
            }
        }
    }
}

/// Returns `true` when `next` targets a different local instance folder or remote origin than `prev`.
pub(super) fn server_target_changed(prev: &ServerSnapshot, next: &ServerSnapshot) -> bool {
    match (&prev.remote_origin, &next.remote_origin) {
        (None, None) => prev.instance_dir != next.instance_dir,
        (Some(prev_host), Some(next_host)) => {
            if !prev_host.eq_ignore_ascii_case(next_host) {
                return true;
            }
            match (prev.url.as_deref(), next.url.as_deref()) {
                (Some(a), Some(b)) => !a
                    .trim()
                    .trim_end_matches('/')
                    .eq_ignore_ascii_case(b.trim().trim_end_matches('/')),
                _ => false,
            }
        }
        (None, Some(_)) | (Some(_), None) => true,
    }
}
