use super::*;
use tokio::time::Instant;

impl RuntimeActor {
    pub(super) fn handle_change_notice(&mut self, notice: ChangeNotice) {
        if notice.reset && !self.seen_initial_sse_reset {
            self.seen_initial_sse_reset = true;
            debug!(
                revision = notice.revision,
                "Consumed initial SSE reset frame"
            );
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
        }
        self.pending_sse_plan.get_or_insert_default().merge(plan);
        if notice.reset
            || self
                .sse_flush_deadline
                .is_none_or(|deadline| deadline <= Instant::now())
        {
            self.flush_pending_sse_plan();
        }
    }

    fn flush_pending_sse_plan(&mut self) {
        let Some(mut plan) = self.pending_sse_plan.take() else {
            return;
        };
        if !self.sink.is_visible() {
            let badges = plan.take_badges();
            self.pending_sse_plan = (!plan.is_empty()).then_some(plan);
            if badges.is_empty() {
                return;
            }
            plan = badges;
        }
        self.sse_flush_deadline = Some(Instant::now() + SSE_COALESCE_WINDOW);
        self.dispatch_refresh_plan(plan, RefreshSource::Live);
    }

    pub(super) fn next_refresh_deadline(&self) -> Option<Instant> {
        let visible = self.sink.is_visible();
        let batch = self.pending_sse_plan.as_ref().map(|plan| {
            if !visible && !plan.attention && !plan.unread {
                Instant::now() + SSE_COALESCE_WINDOW
            } else {
                self.sse_flush_deadline.unwrap_or_else(Instant::now)
            }
        });
        batch
            .into_iter()
            .chain(self.refreshes.next_deadline(visible))
            .min()
    }

    pub(super) fn flush_due_refreshes(&mut self) {
        if self
            .sse_flush_deadline
            .is_none_or(|deadline| deadline <= Instant::now())
        {
            self.flush_pending_sse_plan();
        }
        self.start_ready_slots();
    }

    pub(in crate::runtime) fn load_instance_details(&mut self) {
        self.dispatch_refresh_slot(RefreshSlot::Capabilities, SlotOptions::default());
        self.dispatch_refresh_slot(RefreshSlot::PluginOperations, SlotOptions::default());
        self.dispatch_refresh_slot(RefreshSlot::Agents, SlotOptions::default());
        self.dispatch_refresh_slot(RefreshSlot::ConversationStatus, SlotOptions::default());
        self.refresh_conversations();
    }

    pub(super) fn refresh_conversations(&mut self) {
        // Regaining focus can request the list before the visibility timer fires.
        if let Some(plan) = &mut self.pending_sse_plan {
            plan.conversations = false;
            plan.unread = false;
            if plan.is_empty() {
                self.pending_sse_plan = None;
            }
        }
        self.dispatch_refresh_slot(RefreshSlot::Conversations, SlotOptions::default());
        self.dispatch_refresh_slot(RefreshSlot::UnreadConversations, SlotOptions::default());
    }

    pub(in crate::runtime) fn dispatch_refresh_slot(
        &mut self,
        slot: RefreshSlot,
        options: SlotOptions,
    ) {
        if self.client.is_some()
            && let Some(options) = self
                .refreshes
                .request(&slot, options, self.sink.is_visible())
            && let Some(ctx) = self.fetch_ctx()
        {
            self.spawn_refresh_slot(ctx, slot, options);
        }
    }

    pub(super) fn on_refresh_slot_done(&mut self, slot: RefreshSlot) {
        self.refreshes.complete(&slot);
        self.start_ready_slots();
    }

    fn start_ready_slots(&mut self) {
        for (slot, options) in self.refreshes.take_ready(self.sink.is_visible()) {
            let relevant = self.active_view.is_slot_relevant(&slot)
                || (matches!(slot, RefreshSlot::Setup)
                    && (self.pending_setup_manifest.is_some() || self.setup_needs_installation));
            if relevant && let Some(ctx) = self.fetch_ctx() {
                self.spawn_refresh_slot(ctx, slot, options);
            } else {
                self.refreshes.complete(&slot);
            }
        }
    }

    pub(super) fn spawn_refresh_slot(
        &self,
        ctx: FetchCtx,
        slot: RefreshSlot,
        options: SlotOptions,
    ) {
        let task = match &slot {
            RefreshSlot::TaskPrItem(_) => self.active_view.task.clone(),
            _ => None,
        };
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
                    ctx.fetch_task(key.clone(), options.source).await;
                }
                RefreshSlot::TaskItem(key) => {
                    ctx.fetch_task_item(key.clone(), None).await;
                }
                RefreshSlot::TaskPrItem(pull) => {
                    if let Some(task) = task {
                        ctx.fetch_task_item(task, Some(pull.number)).await;
                    }
                }
                RefreshSlot::MergeCheck(pull) => {
                    ctx.fetch_merge_check(
                        pull,
                        options.merge_head.as_deref(),
                        options.report_merge,
                    )
                    .await;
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
                RefreshSlot::UnreadConversations => ctx.fetch_unread().await,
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

    pub(super) fn dispatch_refresh_plan(&mut self, plan: RefreshPlan, source: RefreshSource) {
        if self.client.is_none() {
            return;
        }
        let live = source == RefreshSource::Live;
        let options = || SlotOptions {
            source,
            ..SlotOptions::default()
        };
        let project_name = self.active_view.project.clone();
        let project_full = self.active_view.project_full;

        if plan.session {
            self.dispatch_refresh_slot(RefreshSlot::Session, options());
        }
        if plan.overview || plan.overview_shell {
            self.dispatch_refresh_slot(
                RefreshSlot::Overview,
                SlotOptions {
                    overview_full: plan.overview,
                    upgrade_member_if_ready: true,
                    ..options()
                },
            );
        }
        if plan.attention && !plan.overview {
            self.dispatch_refresh_slot(RefreshSlot::Attention, options());
        }
        if plan.desk {
            self.dispatch_refresh_slot(RefreshSlot::Desk, options());
        }
        if plan.statistics
            && (!live
                || ((self.active_view.overview_open || self.active_view.is_configuration_active())
                    && self.active_view.statistics_active))
        {
            self.dispatch_refresh_slot(RefreshSlot::Statistics, options());
        }
        if plan.run_statistics
            && (!live || (self.active_view.overview_open && self.active_view.run_statistics_active))
        {
            self.dispatch_refresh_slot(RefreshSlot::RunStatistics, options());
        }
        if plan.project
            && (!live || self.active_view.board_or_tasks_open || self.active_view.task.is_some())
            && let Some(project) = project_name.clone()
        {
            self.dispatch_refresh_slot(
                RefreshSlot::Project(project),
                SlotOptions {
                    project_full: project_full && self.active_view.board_or_tasks_open,
                    ..options()
                },
            );
        }
        if plan.unfolded_lanes
            && (!live || self.active_view.board_or_tasks_open)
            && !project_full
            && let Some(project) = project_name.as_deref()
        {
            for lane in self.active_view.unfolded_lanes_for(project) {
                self.dispatch_refresh_slot(
                    RefreshSlot::UnfoldedLane(project.to_owned(), lane),
                    options(),
                );
            }
        }
        if plan.task
            && let Some(task_key) = self.active_view.task.clone()
        {
            self.dispatch_refresh_slot(RefreshSlot::Task(task_key), options());
        }
        if plan.run_tail
            && let Some(run_id) = self.active_view.run_id.clone()
        {
            self.dispatch_refresh_slot(
                RefreshSlot::Run(run_id),
                SlotOptions {
                    full_reload: !live,
                    ..options()
                },
            );
        }
        if plan.run_github_changes
            && let Some(run_id) = self.active_view.run_id.clone()
        {
            self.dispatch_refresh_slot(RefreshSlot::RunGitHubChanges(run_id), options());
        }
        let mut fetched_capabilities = false;
        if plan.flow_project
            && (!live || self.active_view.loops_open)
            && let Some(project) = project_name
        {
            self.dispatch_refresh_slot(RefreshSlot::FlowProject(project), options());
            fetched_capabilities = true;
        } else if plan.configuration
            && (!live || self.active_view.loops_open || self.active_view.is_configuration_active())
        {
            self.dispatch_refresh_slot(RefreshSlot::Configuration, options());
            fetched_capabilities = true;
        }
        if plan.capabilities && !fetched_capabilities {
            self.dispatch_refresh_slot(RefreshSlot::Capabilities, options());
        }
        if plan.plugins && (!live || self.active_view.is_configuration_active()) {
            self.dispatch_refresh_slot(RefreshSlot::Plugins, options());
        }
        if plan.agents {
            self.dispatch_refresh_slot(RefreshSlot::Agents, options());
        }
        if plan.workers && (!live || self.active_view.is_workers_active()) {
            self.dispatch_refresh_slot(RefreshSlot::Workers, options());
        }
        if plan.upgrade && (!live || self.active_view.is_upgrades_active()) {
            self.dispatch_refresh_slot(RefreshSlot::Upgrade, options());
        }
        if plan.config_revisions && (!live || self.active_view.is_history_active()) {
            self.dispatch_refresh_slot(RefreshSlot::ConfigRevisions, options());
        }
        if plan.conversation_status {
            self.dispatch_refresh_slot(RefreshSlot::ConversationStatus, options());
        }
        if plan.conversations {
            self.dispatch_refresh_slot(RefreshSlot::Conversations, options());
        }
        if plan.unread {
            self.dispatch_refresh_slot(RefreshSlot::UnreadConversations, options());
        }
        if plan.active_conversation && self.active_view.conversation_id.is_some() {
            self.dispatch_refresh_slot(RefreshSlot::ActiveConversation, options());
        }
        if plan.supervisor_grants && (!live || self.active_view.is_supervisor_permissions_active())
        {
            self.dispatch_refresh_slot(RefreshSlot::SupervisorGrants, options());
        }
        if plan.supervisor_actions && (!live || self.active_view.is_supervisor_permissions_active())
        {
            self.dispatch_refresh_slot(RefreshSlot::SupervisorActions, options());
        }
        if plan.setup && (!live || self.active_view.setup_open) {
            self.dispatch_refresh_slot(RefreshSlot::Setup, options());
        }
        if plan.providers && (!live || self.active_view.is_providers_active()) {
            self.dispatch_refresh_slot(RefreshSlot::Providers, options());
        }
    }

    pub(super) fn refresh_all_active(&mut self) {
        self.pending_sse_plan = None;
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
            run_statistics: self.active_view.overview_open
                && self.active_view.run_statistics_active,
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
            unread: true,
            active_conversation: self.active_view.conversation_id.is_some(),
            supervisor_grants: self.active_view.is_supervisor_permissions_active(),
            supervisor_actions: self.active_view.is_supervisor_permissions_active(),
            setup: self.active_view.setup_open,
            providers: self.active_view.is_providers_active(),
        };
        self.dispatch_refresh_plan(plan, RefreshSource::Direct);
        if self.active_view.is_members_active() {
            self.dispatch_refresh_slot(RefreshSlot::Members, SlotOptions::default());
            self.dispatch_refresh_slot(RefreshSlot::GitHubIdentity, SlotOptions::default());
        }
        if self.active_view.is_tokens_active() {
            self.dispatch_refresh_slot(RefreshSlot::Tokens, SlotOptions::default());
            self.dispatch_refresh_slot(RefreshSlot::PluginOperations, SlotOptions::default());
        }
    }

    pub(super) fn spawn_owner_avatar_fetch(&mut self, owner: String) {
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
