use super::*;
use crate::runtime::mutations::read_uploads;

impl RuntimeActor {
    pub(in crate::runtime) fn spawn_attachment_read(&self, request: u64, paths: Vec<PathBuf>) {
        let sink = Arc::clone(&self.sink);
        tokio::spawn(async move {
            let result = tokio::task::spawn_blocking(move || read_uploads(paths))
                .await
                .map_err(|e| e.to_string())
                .and_then(|r| r);
            sink.emit(BackendEvent::AttachmentsRead { request, result });
        });
    }

    pub(super) async fn handle_command(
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
                self.navigate_slot(RefreshSlot::Desk, SlotOptions::default());
                self.navigate_slot(RefreshSlot::Attention, SlotOptions::default());
                if !self.overview_loaded {
                    self.navigate_slot(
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
                self.refresh_all_active();
            }
            AppCommand::SelectProject(project) => {
                self.active_view.enter_project(project.clone(), false);
                let unfolded = self.active_view.unfolded_lanes_for(&project);
                self.navigate_slot(
                    RefreshSlot::Project(project.clone()),
                    SlotOptions::default(),
                );
                self.navigate_slot(RefreshSlot::Desk, SlotOptions::default());
                for lane in unfolded {
                    self.navigate_slot(
                        RefreshSlot::UnfoldedLane(project.clone(), lane),
                        SlotOptions::default(),
                    );
                }
            }
            AppCommand::SelectProjectFull(project) => {
                self.active_view.enter_project(project.clone(), true);
                self.navigate_slot(
                    RefreshSlot::Project(project),
                    SlotOptions {
                        project_full: true,
                        ..SlotOptions::default()
                    },
                );
                self.navigate_slot(RefreshSlot::Desk, SlotOptions::default());
            }
            AppCommand::LoadProject { project } => {
                self.navigate_slot(
                    RefreshSlot::Project(project),
                    SlotOptions {
                        project_full: true,
                        ..SlotOptions::default()
                    },
                );
            }
            AppCommand::LoadConfiguration => {
                self.navigate_slot(RefreshSlot::Configuration, SlotOptions::default());
            }
            AppCommand::ReadAttachments { request, paths } => {
                self.spawn_attachment_read(request, paths);
            }
            AppCommand::RefreshConversations => {
                self.dispatch_refresh_slot(RefreshSlot::ConversationStatus, SlotOptions::default());
                self.refresh_conversations();
                self.report_conversations_offline();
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
                        offset,
                        error: "Local server is not running".to_owned(),
                    });
                }
            }
            cmd @ AppCommand::SaveReaderMemory(_) => self.record_view_intent(&cmd),
            AppCommand::SetLaneFolded {
                project,
                lane_id,
                folded,
            } => {
                self.persist_lane_folded(&project, &lane_id, folded);
            }
            AppCommand::SetSidebarFolded { key, folded } => {
                self.persist_sidebar_folded(key, folded);
            }
            AppCommand::SetPresence(presence) => self.persist_presence(presence),
            AppCommand::ReloadConfig => self.reload_config(),
            cmd @ (AppCommand::LoadDesktopPlugins { .. }
            | AppCommand::SetPluginEnabled { .. }
            | AppCommand::PreparePluginPath(_)) => self.handle_plugin_command(&cmd),
            AppCommand::WindowVisible(visible) => {
                self.refreshes.hidden = !visible;
                if !visible && let Some((slot, _)) = self.refreshes.hover.take() {
                    info!(?slot, "Cancelled prefetch because window became hidden");
                }
            }
            AppCommand::ForgetDetail(key) => self.refreshes.freshness.forget(&key.into()),
            AppCommand::HoverDetail { key, hovered } => self.hover_detail(key, hovered),
            AppCommand::OpenTask {
                repository,
                number,
                validator,
            } => {
                self.open_task(TaskKey { repository, number }, validator);
            }
            AppCommand::CheckMerge {
                repository,
                pull_number,
                head,
            } => self.check_merge(repository, pull_number, head),
            cmd @ (AppCommand::CloseTask
            | AppCommand::CloseTaskReview
            | AppCommand::SetTaskReviewConversation(_)) => self.record_view_intent(&cmd),
            AppCommand::LoadMoreTaskRuns {
                repository,
                number,
                offset,
            } => {
                self.load_task_runs(repository, number, offset);
            }
            AppCommand::LoadTaskReview {
                request,
                project,
                anchor,
                conversation_id,
            } => self.load_task_review(request, project, anchor, conversation_id),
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
            AppCommand::OpenRun { run_id, after } => {
                self.active_view.run_id = Some(run_id.clone());
                self.active_view.run_last_seq = after;
                self.read_detail(RefreshSlot::Run(run_id.clone()));
                self.dispatch_refresh_slot(
                    RefreshSlot::RunGitHubChanges(run_id),
                    SlotOptions::default(),
                );
            }
            AppCommand::CloseRun => {
                self.active_view.run_id = None;
                self.active_view.run_last_seq = None;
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
                } else {
                    self.earlier_transcript_unavailable(run_id, attempt_id, before);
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
                self.navigate_slot(RefreshSlot::Configuration, SlotOptions::default());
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
                self.navigate_slot(RefreshSlot::ConversationStatus, SlotOptions::default());
                self.navigate_slot(RefreshSlot::Conversations, SlotOptions::default());
                self.navigate_slot(RefreshSlot::UnreadConversations, SlotOptions::default());
                self.report_conversations_offline();
            }
            AppCommand::SelectConversation(id) => self.select_conversation(id),
            AppCommand::LoadOwnerAvatar { owner } => {
                self.spawn_owner_avatar_fetch(owner);
            }
            AppCommand::OpenSetup => {
                self.active_view.enter_setup();
                self.navigate_slot(RefreshSlot::Setup, SlotOptions::default());
            }
            AppCommand::CheckSetup => {
                if self.client.is_some() {
                    info!("Requested a manual GitHub access check");
                    self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
                } else {
                    info!("Skipped manual GitHub access check while disconnected");
                    self.sink.emit(BackendEvent::SetupLoadFailed(
                        "The desktop app is disconnected.".into(),
                    ));
                }
            }
            AppCommand::LoadSession => {
                self.dispatch_refresh_slot(RefreshSlot::Session, SlotOptions::default());
            }
            AppCommand::LoadStatistics { window } => {
                self.active_view.statistics_window = window;
                self.active_view.statistics_active = true;
                if self.client.is_some() {
                    self.navigate_slot(RefreshSlot::Statistics, SlotOptions::default());
                } else {
                    self.sink.emit(BackendEvent::StatisticsLoaded {
                        window,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
            }
            AppCommand::CloseRunStatistics => self.active_view.run_statistics_active = false,
            AppCommand::LoadRunStatistics { window } => {
                self.active_view.run_statistics_window = window;
                self.active_view.run_statistics_active = true;
                if self.client.is_some() {
                    self.navigate_slot(RefreshSlot::RunStatistics, SlotOptions::default());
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
                        self.navigate_slot(RefreshSlot::Configuration, SlotOptions::default());
                    }
                    ConfigSection::Workers => {
                        self.dispatch_refresh_slot(RefreshSlot::Workers, SlotOptions::default());
                        self.navigate_slot(RefreshSlot::Configuration, SlotOptions::default());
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
            AppCommand::CheckConfigurationDraft {
                request,
                kind,
                identifier,
                draft,
            } => {
                if let Some(ctx) = self.fetch_ctx() {
                    tokio::spawn(async move {
                        let result = ctx
                            .client
                            .configuration_draft(&kind, &identifier, &draft)
                            .await
                            .map_err(|err| err.to_string());
                        ctx.emit(BackendEvent::ConfigurationDraftChecked { request, result });
                    });
                } else {
                    self.sink.emit(BackendEvent::ConfigurationDraftChecked {
                        request,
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
                    self.sink
                        .emit(BackendEvent::ConfigurationRepositoriesLoaded(Err(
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
                    self.forget_active_token();
                    self.snapshot.member_login = None;
                    self.emit_snapshot();
                    self.sink.emit(BackendEvent::CurrentDeviceTokenLoaded(None));
                    self.sink.emit(BackendEvent::SignedOut {
                        error: None,
                        disconnected: true,
                    });
                }
            }
            mutation => self.dispatch_mutation(mutation),
        }
        true
    }
}
