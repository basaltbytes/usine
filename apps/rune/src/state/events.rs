//! Top-level asynchronous `BackendEvent` reducer dispatching domain events onto `AppState`.

use rune::Tx;
use tokio::sync::mpsc::UnboundedSender;
use usine_rune_core::api::types::{FactoryOverview, ProjectView, SetupIdentityOutcome};
use usine_rune_core::commands::{
    AppCommand, BackendEvent, BrowserAuthState, ServerPhase, ServerSnapshot, SetupManifestState,
};
use usine_rune_core::config::SavedConnection;

use crate::ui::live_clock::arm_wake_if_needed;

use super::{AppState, BoardMovePhase, OwnerAvatarEntry, Route};

const MAX_LOG_LINES: usize = 400;
const MAX_PENDING_INCOMING_URLS: usize = 16;

impl AppState {
    /// Applies an asynchronous `BackendEvent` emitted by the Tokio actor.
    pub fn apply_backend_event(&mut self, event: BackendEvent, tx: &mut Tx) {
        self.last_clock = tx.clock();
        match event {
            BackendEvent::ServerStatusChanged(snapshot) => {
                if server_target_changed(&self.server, &snapshot) {
                    self.reset_instance_state();
                }
                let became_ready = self.server.phase != ServerPhase::Ready
                    && snapshot.phase == ServerPhase::Ready;
                if snapshot.phase == ServerPhase::Ready {
                    self.signed_out = false;
                }
                self.server = snapshot;
                if became_ready {
                    tx.instant();
                }
            }
            BackendEvent::ServerLogLine(line) => {
                self.logs.push(line);
                if self.logs.len() > MAX_LOG_LINES {
                    let drop_count = self.logs.len() - MAX_LOG_LINES;
                    self.logs.drain(..drop_count);
                    self.log_base_seq = self.log_base_seq.saturating_add(drop_count as u64);
                }
            }
            BackendEvent::OverviewLoaded(overview) => {
                let was_empty = self.overview.is_none();
                let was_needs_setup = self
                    .overview
                    .as_ref()
                    .is_some_and(FactoryOverview::is_needs_setup);
                let needs_setup = overview.is_needs_setup();
                let avatar_projects: Vec<ProjectView> = overview.projects().to_vec();
                for project in overview.projects() {
                    self.projects
                        .entry(project.project_id().into_owned())
                        .or_insert_with(|| project.clone());
                }
                self.overview = Some(overview);
                if was_empty {
                    tx.instant();
                }
                self.process_attention_notifications();
                for project in &avatar_projects {
                    self.request_project_avatars(project);
                }
                self.sync_route_after_overview(was_needs_setup, needs_setup);
            }
            BackendEvent::OverviewShellLoaded(shell) => {
                let was_empty = self.overview.is_none();
                let was_needs_setup = self
                    .overview
                    .as_ref()
                    .is_some_and(FactoryOverview::is_needs_setup);
                let needs_setup = shell.is_needs_setup();
                let avatar_projects: Vec<ProjectView> = shell.projects().to_vec();
                for project in shell.projects() {
                    let pid = project.project_id().into_owned();
                    self.projects
                        .entry(pid)
                        .and_modify(|existing| existing.merge_shell(project))
                        .or_insert_with(|| project.clone());
                }
                self.overview = Some(FactoryOverview::merge_shell(self.overview.take(), shell));
                if was_empty {
                    tx.instant();
                }
                for project in &avatar_projects {
                    self.request_project_avatars(project);
                }
                self.sync_route_after_overview(was_needs_setup, needs_setup);
            }
            BackendEvent::AttentionLoaded {
                needs_you,
                dismissed_needs,
            } => {
                if let Some(overview) = self.overview.as_mut() {
                    overview.set_attention(needs_you, dismissed_needs);
                    self.process_attention_notifications();
                }
            }
            BackendEvent::DeskLoaded(desk) => {
                let initial_desk = !self.desk_loaded || self.overview.is_none();
                self.desk = desk;
                self.desk_loaded = true;
                if initial_desk {
                    tx.instant();
                }
            }
            BackendEvent::ProjectLoaded(project) => {
                let initial_project = self.projects.is_empty() || self.overview.is_none();
                self.request_project_avatars(&project);
                self.board_ui.reconcile_moves(&project, &self.folded_lanes);
                self.projects
                    .insert(project.project_id().into_owned(), project);
                if initial_project {
                    tx.instant();
                }
            }
            BackendEvent::ProjectFullLoaded(project) => {
                self.request_project_avatars(&project);
                let id = project.project_id().into_owned();
                self.projects_full.insert(id.clone(), project.clone());
                // Only seed `projects` if no board projection is cached yet, so `Board`'s
                // paginated `total_items: Some(_)` lane metadata is never overwritten.
                self.projects.entry(id).or_insert(project);
            }
            BackendEvent::FoldedLaneLoaded {
                project,
                lane,
                offset,
                items,
                next_offset,
            } => {
                let entry = self
                    .folded_lanes
                    .entry((project.clone(), lane))
                    .or_default();
                entry.loading = false;
                entry.error = None;
                if offset == 0 {
                    entry.items = items;
                } else {
                    for item in items {
                        if let Some(slot) = entry
                            .items
                            .iter_mut()
                            .find(|e| e.item_key == item.item_key)
                        {
                            *slot = item;
                        } else {
                            entry.items.push(item);
                        }
                    }
                }
                entry.next_offset = next_offset;
                if let Some(proj) = self.projects.get(&project).cloned() {
                    self.board_ui.reconcile_moves(&proj, &self.folded_lanes);
                }
            }
            BackendEvent::FoldedLaneLoadFailed {
                project,
                lane,
                error,
            } => {
                let entry = self.folded_lanes.entry((project, lane)).or_default();
                entry.loading = false;
                entry.error = Some(error.clone());
                self.push_toast(format!("Load lane items: {error}"), true);
            }
            BackendEvent::IssueCreated { project, result } => {
                self.on_issue_created(project, result)
            }
            BackendEvent::BoardMoveFinished {
                project,
                item_key,
                error,
            } => {
                if let Some(msg) = error {
                    if let Some(list) = self.board_ui.moves.get_mut(&project) {
                        list.retain(|m| m.item_key != item_key);
                        if list.is_empty() {
                            self.board_ui.moves.remove(&project);
                        }
                    }
                    self.board_ui
                        .move_errors
                        .insert(project.clone(), msg.clone());
                    self.push_toast(format!("Move item: {msg}"), true);
                    self.send(AppCommand::SelectProject(project));
                } else {
                    self.board_ui.move_errors.remove(&project);
                    if let Some(list) = self.board_ui.moves.get_mut(&project)
                        && let Some(mv) = list.iter_mut().find(|m| m.item_key == item_key)
                    {
                        mv.phase = BoardMovePhase::Syncing;
                    }
                    if let Some(proj) = self.projects.get(&project).cloned() {
                        self.board_ui.reconcile_moves(&proj, &self.folded_lanes);
                    }
                }
            }
            BackendEvent::TaskLoaded {
                key,
                task,
                item,
                merge,
            } => self.on_task_loaded(key, task, item, merge),
            BackendEvent::TaskItemLoaded { key, item } => self.on_task_item_loaded(key, item),
            BackendEvent::TaskLoadFailed { key, error } => self.on_task_load_failed(key, error),
            BackendEvent::TaskPrItemLoaded {
                key,
                pull_number: _,
                item,
            } => self.on_task_pr_item_loaded(key, item),
            BackendEvent::TaskRunsPageLoaded {
                key,
                offset: _,
                result,
            } => self.on_task_runs_page_loaded(key, result),
            BackendEvent::PullRequestFilesLoaded {
                repository,
                pull_number,
                scope,
                base,
                head,
                result,
                stale_head,
            } => self.on_pull_request_files_loaded(
                repository,
                pull_number,
                (scope, base, head),
                result,
                stale_head,
            ),
            BackendEvent::RunGitHubChangesLoaded { run_id, result } => {
                self.on_run_github_changes_loaded(run_id, result);
            }
            BackendEvent::RunTextLoaded {
                run_id,
                part,
                result,
            } => self.on_run_text_loaded(run_id, part, result),
            BackendEvent::StepOutputLoaded {
                run_id,
                name,
                result,
                pruned,
            } => self.on_step_output_loaded(run_id, name, result, pruned),
            BackendEvent::ProjectBlobLoaded { sha, result } => {
                self.on_project_blob_loaded(sha, result);
            }
            BackendEvent::WalkthroughReviewLoaded {
                run_id,
                name,
                result,
            } => self.on_walkthrough_review_loaded(run_id, name, result),
            BackendEvent::WalkthroughReviewSaved {
                run_id,
                name,
                seq,
                error,
            } => self.on_walkthrough_review_saved(run_id, name, seq, error),
            BackendEvent::InterveneFinished {
                run_id,
                attempt_id: _,
                clear_draft,
                error,
            } => self.on_intervene_finished(run_id, clear_draft, error),
            BackendEvent::TaskRunHistoryLoaded {
                repository,
                number,
                result,
            } => self.on_task_run_history_loaded(repository, number, result),
            BackendEvent::MergeCheckLoaded {
                repository,
                pull_number,
                merge,
            } => self.on_merge_check_loaded(repository, pull_number, merge),
            BackendEvent::MergePullFinished {
                repository,
                pull_number,
                error,
            } => self.on_merge_pull_finished(repository, pull_number, error),
            BackendEvent::RunLoaded {
                detail,
                append_tail,
                prepend_earlier,
                earlier_attempt_id,
            } => self.on_run_loaded(detail, append_tail, prepend_earlier, earlier_attempt_id),
            BackendEvent::RunActionFinished {
                run_id,
                label,
                error,
            } => self.on_run_action_finished(run_id, label, error),
            BackendEvent::RunAgainFinished {
                item_key,
                run_id,
                result,
                open_on_claim,
            } => self.on_run_again_finished(item_key, run_id, result, open_on_claim),
            BackendEvent::ConfigurationLoaded(config) => {
                self.configuration = Some(config);
                self.last_updated = Some(chrono::Local::now().format("%H:%M:%S").to_string());
                self.loops_ui
                    .sync_from_configuration(self.configuration.as_ref());
            }
            BackendEvent::CapabilitiesLoaded(caps) => {
                self.capabilities = caps;
                self.capabilities_revision = self.capabilities_revision.wrapping_add(1);
            }
            BackendEvent::AgentsLoaded(agents) => {
                self.agents = agents;
            }
            BackendEvent::FlowProjectLoaded {
                project,
                head_number,
                project_entity,
                loop_entities,
            } => {
                let matches_route = matches!(
                    &self.route,
                    Route::Loops { project: active } if active == &project
                );
                if matches_route {
                    self.loops_ui.hydrate_from_entities(
                        &project,
                        head_number,
                        project_entity,
                        loop_entities,
                        self.configuration.as_ref(),
                    );
                }
            }
            BackendEvent::FlowEntityReloaded { project, entity } => {
                self.loops_ui.handle_entity_reloaded(
                    &project,
                    entity,
                    self.configuration.as_ref(),
                );
            }
            BackendEvent::LoopCheckLoaded {
                request_id,
                name,
                problems,
                error,
            } => {
                self.loops_ui
                    .handle_check_loaded(request_id, name, problems, error);
            }
            BackendEvent::LoopPreviewLoaded { name, preview } => {
                self.loops_ui.handle_preview_loaded(name, preview);
            }
            BackendEvent::FlowSaveFinished {
                project,
                results,
                summary,
            } => {
                let had_error = self
                    .loops_ui
                    .handle_save_finished(&project, &results, &summary);
                self.push_toast(summary, had_error);
            }
            BackendEvent::LoopCreated {
                project,
                name,
                entity,
            } => {
                let short = usine_rune_core::flow::short_name(&name).to_owned();
                self.loops_ui.handle_loop_created(
                    &project,
                    &name,
                    entity,
                    self.configuration.as_ref(),
                );
                self.push_toast(format!("Created loop {short}"), false);
            }
            BackendEvent::LoopCreateFailed { project, message } => {
                self.loops_ui.handle_loop_create_failed(&project, &message);
                self.push_toast(format!("Create loop: {message}"), true);
            }
            BackendEvent::LoopTextSaved { project, entity } => {
                self.loops_ui.handle_entity_reloaded(
                    &project,
                    entity,
                    self.configuration.as_ref(),
                );
            }
            BackendEvent::LoopDeleted { project, name } => {
                let short = usine_rune_core::flow::short_name(&name).to_owned();
                self.loops_ui.handle_loop_deleted(&project, &name);
                self.push_toast(format!("Deleted loop {short}"), false);
            }
            BackendEvent::ConversationStatusLoaded(status) => {
                self.on_conversation_status_loaded(status);
            }
            BackendEvent::AttachmentsRead { request, result } => self.attachments_read(request, result),
            BackendEvent::AttachmentPreview { conversation_id, id, result } => {
                self.attachment_preview(conversation_id, id, result);
            }
            BackendEvent::UnreadConversationsLoaded(count) => self.conversation_ui.unread = Some(count),
            BackendEvent::ConversationsLoaded(list) => self.on_conversations_loaded(list),
            BackendEvent::ConversationLoaded(conv) => self.on_conversation_loaded(conv),
            BackendEvent::ConversationCreated {
                conversation,
                origin,
            } => self.on_conversation_created(conversation, origin),
            BackendEvent::ConversationCreateFailed { error } => {
                self.on_conversation_create_failed(error);
            }
            BackendEvent::ConversationStartFailed { message, not_ready } => {
                self.on_conversation_start_failed(message, not_ready);
            }
            BackendEvent::ConversationMessagePosted { conversation_id } => {
                self.on_conversation_message_posted(conversation_id);
            }
            BackendEvent::ConversationPostFailed {
                conversation_id,
                message,
            } => self.on_conversation_post_failed(conversation_id, message),
            BackendEvent::PermissionAnswerFailed {
                conversation_id: _,
                request_id,
                message,
            } => self.on_permission_answer_failed(request_id, message),
            BackendEvent::ConversationTurnCancelFailed {
                conversation_id: _,
                turn_id,
                message,
            } => self.on_conversation_turn_cancel_failed(turn_id, message),
            BackendEvent::OwnerAvatarLoaded { owner, bytes } => {
                let key = owner.to_ascii_lowercase();
                if bytes.is_empty() {
                    self.owner_avatars.remove(&key);
                } else if let Some(cache) = self.avatar_cache.as_ref() {
                    let img = cache.load_scaled(bytes, 24.0, 2.0);
                    self.owner_avatars.insert(key, OwnerAvatarEntry::Ready(img));
                } else {
                    // Buffer raw bytes until `init_avatar_cache` initializes `ImageCache` so the
                    // entry never stays permanently stuck in `OwnerAvatarEntry::Pending`.
                    self.owner_avatars
                        .insert(key, OwnerAvatarEntry::Buffered(bytes));
                }
            }
            BackendEvent::PreferencesLoaded { folded_lanes } => {
                for (key, folded) in folded_lanes {
                    self.board_ui.fold_overrides.entry(key).or_insert(folded);
                }
            }
            BackendEvent::ConversationEventsLoaded {
                conversation_id,
                events,
                ..
            } => self.on_conversation_events_loaded(conversation_id, events),
            BackendEvent::SetupLoaded { setup, providers } => {
                if self.route == Route::Setup && setup.can_activate()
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
                self.confirm_replace_app = false;
                self.setup = Some(setup);
                if providers.is_some() {
                    self.providers = providers;
                    self.providers_error = None;
                }
            }
            BackendEvent::ProvidersLoaded(result) => match result {
                Ok(providers) => {
                    self.providers = Some(providers);
                    self.providers_error = None;
                }
                Err(err) => {
                    self.providers_error = Some(err);
                }
            },
            BackendEvent::SseConnectionChanged(live) => self.sse_live = live,
            BackendEvent::SessionLoaded(session) => {
                self.upgrade_ui.can_check =
                    session.can.as_ref().is_some_and(|can| can.check_upgrade.allowed);
                self.session_can = session.can;
                self.session_permissions = session.permissions;
                self.session_operations = session.operations;
                self.session_loaded = true;
                self.signed_out = false;
                if let Some(member) = session.member {
                    self.server.member_login = Some(member.login);
                }
            }
            BackendEvent::StatisticsLoaded { window, result } => {
                let matches_overview = window == self.statistics.window;
                let matches_agent = window == self.statistics.agent_window;
                match result {
                    Ok(view) => {
                        self.statistics.set_data(window, view);
                        if matches_overview {
                            self.statistics.loading = false;
                            self.statistics.error = None;
                        }
                        if matches_agent {
                            self.statistics.agent_loading = false;
                            self.statistics.agent_error = None;
                        }
                    }
                    Err(err) => {
                        if matches_overview {
                            self.statistics.loading = false;
                            self.statistics.error = Some(err.clone());
                        }
                        if matches_agent {
                            self.statistics.agent_loading = false;
                            self.statistics.agent_error = Some(err);
                        }
                    }
                }
            }
            BackendEvent::RunStatisticsLoaded { window, result } => {
                let matches_overview = window == self.statistics.window;
                match result {
                    Ok(view) => {
                        self.statistics.set_runs_data(window, view);
                        if matches_overview {
                            self.statistics.runs_loading = false;
                            self.statistics.runs_error = None;
                        }
                    }
                    Err(err) => {
                        if matches_overview {
                            self.statistics.runs_loading = false;
                            self.statistics.runs_error = Some(err);
                        }
                    }
                }
            }
            BackendEvent::ConfigurationEntityLoaded {
                kind,
                identifier,
                result,
            } => self.on_configuration_entity_loaded(kind, identifier, result),
            BackendEvent::ConfigurationDraftChecked { request, result } => {
                crate::ui::settings::editor::apply_draft(self, request, result);
            }
            BackendEvent::ConfigurationEntityProbed {
                kind,
                identifier,
                result,
            } => self.on_configuration_entity_probed(kind, identifier, result),
            BackendEvent::ConfigurationEntitySaved {
                kind,
                identifier,
                result,
            } => self.on_configuration_entity_saved(kind, identifier, result),
            BackendEvent::ConfigurationEntityDeleted {
                kind,
                identifier,
                result,
            } => self.on_configuration_entity_deleted(kind, identifier, result),
            BackendEvent::ConfigurationWritesLoaded(writes) => {
                self.on_configuration_writes_loaded(writes);
            }
            BackendEvent::ConfigurationRevisionsLoaded {
                project,
                kind,
                identifier,
                before,
                result,
            } => self.on_configuration_revisions_loaded(project, kind, identifier, before, result),
            BackendEvent::ConfigurationRevisionLoaded { number, result } => {
                self.on_configuration_revision_loaded(number, result);
            }
            BackendEvent::ConfigurationRevisionReverted { number, result } => {
                self.on_configuration_revision_reverted(number, result);
            }
            BackendEvent::ConfigurationRepositoriesLoaded(result) => {
                self.on_configuration_repositories_loaded(result);
            }
            BackendEvent::RepositoryLabelsLoaded { repository, result } => {
                self.on_repository_labels_loaded(repository, result);
            }
            BackendEvent::WorkersLoaded(result) => self.on_workers_loaded(result),
            BackendEvent::WorkerPreflightFinished { worker, result } => {
                self.on_worker_preflight_finished(worker, result);
            }
            BackendEvent::WorkerLeftoversDiscarded { worker, error } => {
                self.on_worker_leftovers_discarded(worker, error);
            }
            BackendEvent::MembersLoaded(result) => self.on_members_loaded(result),
            BackendEvent::MemberAdded { login, error } => self.on_member_added(login, error),
            BackendEvent::MemberRemoved { id, error } => self.on_member_removed(id, error),
            BackendEvent::GitHubIdentityLoaded(result) => self.on_github_identity_loaded(result),
            BackendEvent::UpgradeLoaded(result) => self.on_upgrade_loaded(result),
            BackendEvent::UpgradeStarted { error } => self.on_upgrade_started(error),
            BackendEvent::UpgradeCancelled { error } => self.on_upgrade_cancelled(error),
            BackendEvent::SupervisorGrantsLoaded(result) => {
                self.on_supervisor_grants_loaded(result);
            }
            BackendEvent::StandingGrantRevoked { grant_id, result } => {
                self.on_standing_grant_revoked(grant_id, result);
            }
            BackendEvent::SupervisorActionsLoaded(result) => {
                self.on_supervisor_actions_loaded(result);
            }
            BackendEvent::TokensLoaded(result) => self.on_tokens_loaded(result),
            BackendEvent::TokenCreated { name, result } => self.on_token_created(name, result),
            BackendEvent::TokenScopesUpdated { id, error } => {
                self.on_token_scopes_updated(id, error);
            }
            BackendEvent::TokenRevoked { id, error } => self.on_token_revoked(id, error),
            BackendEvent::SignedOut {
                error,
                disconnected,
            } => {
                self.signing_out = false;
                self.sign_out_confirm_open = false;
                if disconnected {
                    self.reset_instance_state();
                    self.signed_out = true;
                    self.session_loaded = true;
                    self.session_can = None;
                    self.session_permissions.clear();
                    self.session_operations = None;
                    self.server.member_login = None;
                    self.push_toast("Signed out".to_owned(), false);
                }
                if let Some(err) = error {
                    self.push_toast(format!("Sign out: {err}"), true);
                }
            }
            BackendEvent::ConnectionsUpdated {
                connections,
                active_connection_id,
                running_connection_id,
                keychain_status,
            } => {
                let was_loaded = self.connections_loaded;
                let prev_effective_id = self.effective_connection_id().map(ToOwned::to_owned);
                let grew = connections.len() > self.connections.len();
                self.connections_loaded = true;
                self.connections = connections;
                self.active_connection_id = active_connection_id;
                self.running_connection_id = running_connection_id;
                self.keychain_status = keychain_status;
                let next_effective_id = self.effective_connection_id();
                let next_is_none = next_effective_id.is_none();
                let target_changed = next_effective_id != prev_effective_id.as_deref();
                if (was_loaded || prev_effective_id.is_some()) && target_changed {
                    self.reset_instance_state();
                    if self.connections.is_empty() && next_is_none {
                        self.connections_modal_open = false;
                    }
                }
                if grew && self.add_remote_error.is_some() {
                    self.add_remote_error = None;
                }
            }
            BackendEvent::AuthInfoLoaded(info) => {
                self.auth_info = Some(info);
            }
            BackendEvent::VersionGateChanged(gate) => {
                let blocks = gate.blocks_connection();
                self.version_gate = gate;
                if blocks {
                    tx.instant();
                }
            }
            BackendEvent::BrowserAuthStateChanged(state) => {
                match &state {
                    BrowserAuthState::Waiting { authorize_url, .. }
                        if self.last_opened_auth_url.as_deref()
                            != Some(authorize_url.as_str()) =>
                    {
                        let url = authorize_url.clone();
                        self.last_opened_auth_url = Some(url.clone());
                        self.open_browser_flow_url(&url, "sign-in page", tx);
                    }
                    BrowserAuthState::Idle | BrowserAuthState::Failed { .. } => {
                        self.last_opened_auth_url = None;
                    }
                    BrowserAuthState::Starting { .. }
                    | BrowserAuthState::Waiting { .. }
                    | BrowserAuthState::Exchanging { .. } => {}
                }
                self.browser_auth = state;
            }
            BackendEvent::CurrentDeviceTokenLoaded(token) => {
                self.current_device_token = token;
            }
            BackendEvent::SetupManifestStateChanged(state) => {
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
            BackendEvent::SetupIdentityOutcomeLoaded(outcome) => match outcome {
                SetupIdentityOutcome::Saved => {
                    self.setup_identity_refusal = None;
                }
                SetupIdentityOutcome::AccessRefused { repositories } => {
                    self.setup_identity_refusal = Some(repositories);
                }
            },
            BackendEvent::VersionsLoaded(versions) => {
                self.server_versions = Some(versions);
            }
            BackendEvent::OperationResult {
                operation: _,
                label,
                result,
            } => self.on_operation_result(label, result),
            BackendEvent::PluginsLoaded(result) => self.on_plugins_loaded(result),
            BackendEvent::PluginPreflightLoaded { name, result } => {
                self.on_plugin_preflight_loaded(name, result);
            }
            BackendEvent::PluginOperationsLoaded(ops) => {
                self.plugin_operations = ops;
            }
            BackendEvent::ActionFinished { label, error } => match error {
                Some(msg) => self.push_toast(format!("{label}: {msg}"), true),
                None => self.push_toast(label, false),
            },
            BackendEvent::UpdaterChanged(snapshot) => self.updater = snapshot,
            BackendEvent::UpdaterRestartRequested => tx.quit(),
            BackendEvent::ErrorBanner(banner) => self.error_banner = banner,
        }
        if self.toast_wake_dirty {
            self.anchor_unclocked_toasts(tx.clock());
            crate::ui::live_clock::sync_toast_wake(self, tx);
        }
        arm_wake_if_needed(self, tx);
    }

    /// Attaches the background command channel and flushes any launch-time incoming URLs.
    pub fn set_cmd_tx(&mut self, cmd_tx: UnboundedSender<AppCommand>) {
        self.cmd_tx = Some(cmd_tx);
        for url in std::mem::take(&mut self.pending_incoming_urls) {
            self.send(AppCommand::HandleIncomingUrl(url));
        }
    }

    /// Forwards an incoming `usine-desktop://` callback URL to the background runtime actor,
    /// buffering it if the actor channel has not attached yet.
    pub fn handle_incoming_url(&mut self, url: &str, _tx: &mut Tx) {
        if url.trim().is_empty() {
            return;
        }
        if self.cmd_tx.is_some() {
            self.send(AppCommand::HandleIncomingUrl(url.to_owned()));
        } else if self.pending_incoming_urls.len() < MAX_PENDING_INCOMING_URLS {
            self.pending_incoming_urls.push(url.to_owned());
        }
    }

    /// Returns the currently active saved connection entry, if any.
    pub fn active_connection(&self) -> Option<&SavedConnection> {
        let id = self.effective_connection_id()?;
        self.connections.iter().find(|conn| conn.id == id)
    }

    /// Returns the connected instance's public web UI origin from `GET /api/auth/info`, if any.
    pub fn ui_url(&self) -> Option<&str> {
        self.auth_info.as_ref().and_then(|i| i.ui_url.as_deref())
    }

    fn open_browser_flow_url(&mut self, url: &str, label: &str, tx: &mut Tx) {
        if !crate::ui::components::is_http_or_https_url(url) {
            tracing::warn!(label, "Refused to open non-HTTP(S) browser flow URL");
            self.push_toast_tx(format!("Refused to open invalid {label} link"), true, tx);
            return;
        }
        if let Err(err) = tx.open_url(url) {
            tracing::warn!(error = %err, label, "Could not open browser flow URL");
            self.push_toast_tx(format!("Could not open {label}: {err}"), true, tx);
        }
    }
}

/// Returns `true` when `next` targets a different local instance folder or remote origin than `prev`.
fn server_target_changed(prev: &ServerSnapshot, next: &ServerSnapshot) -> bool {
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
