use super::*;
use tokio::time::Instant;

#[derive(Default)]
pub(super) struct PendingNotices {
    slots: HashMap<RefreshSlot, SlotOptions>,
    held: bool,
}

impl PendingNotices {
    fn insert(&mut self, slot: RefreshSlot, options: SlotOptions) {
        match self.slots.entry(slot) {
            std::collections::hash_map::Entry::Occupied(mut entry) => {
                entry.get_mut().merge(options)
            }
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(options);
            }
        }
    }

    fn supersede(&mut self, slot: &RefreshSlot) {
        self.slots.remove(slot);
        if self.slots.is_empty() {
            self.held = false;
        }
    }

    fn take_ready(&mut self, visible: bool) -> Vec<(RefreshSlot, SlotOptions)> {
        if visible
            && self
                .slots
                .get(&RefreshSlot::Overview)
                .is_some_and(|options| options.overview_full)
        {
            self.slots.remove(&RefreshSlot::Attention);
        }
        let ready: Vec<_> = self
            .slots
            .extract_if(|slot, _| slot.can_run_live(visible))
            .collect();
        if self.held && visible {
            info!(
                slots = ready.len(),
                "Replaying live refreshes after the window was shown"
            );
        } else if !self.held && !self.slots.is_empty() {
            info!(
                slots = self.slots.len(),
                "Deferring live refreshes while the window is hidden"
            );
        }
        self.held = !self.slots.is_empty();
        ready
    }

    fn deadline(&self, visible: bool, flush: Option<Instant>) -> Option<Instant> {
        if self.slots.is_empty() {
            None
        } else if self.slots.keys().any(|slot| slot.can_run_live(visible)) {
            Some(flush.unwrap_or_else(Instant::now))
        } else {
            Some(Instant::now() + SSE_COALESCE_WINDOW)
        }
    }
}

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
        for (slot, options) in self.planned_slots(plan, RefreshSource::Live) {
            self.pending_sse_plan.insert(slot, options);
        }
        if notice.reset
            || self
                .sse_flush_deadline
                .is_none_or(|deadline| deadline <= Instant::now())
        {
            self.flush_pending_sse_plan();
        }
    }

    fn flush_pending_sse_plan(&mut self) {
        let ready = self.pending_sse_plan.take_ready(self.sink.is_visible());
        if ready.is_empty() {
            return;
        }
        self.sse_flush_deadline = Some(Instant::now() + SSE_COALESCE_WINDOW);
        for (slot, options) in ready {
            if self.active_view.is_slot_relevant(&slot) {
                self.dispatch_refresh_slot(slot, options);
            } else {
                debug!(?slot, "Dropped live refresh after navigation");
            }
        }
    }

    pub(super) fn next_refresh_deadline(&self) -> Option<Instant> {
        let visible = self.sink.is_visible();
        self.pending_sse_plan
            .deadline(visible, self.sse_flush_deadline)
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
        self.dispatch_refresh_slot(RefreshSlot::Conversations, SlotOptions::default());
        self.dispatch_refresh_slot(RefreshSlot::UnreadConversations, SlotOptions::default());
    }

    pub(in crate::runtime) fn dispatch_refresh_slot(
        &mut self,
        slot: RefreshSlot,
        options: SlotOptions,
    ) {
        let Some(ctx) = self.fetch_ctx() else {
            return;
        };
        if options.source != RefreshSource::Live {
            self.pending_sse_plan.supersede(&slot);
        }
        if matches!(
            slot,
            RefreshSlot::Configuration | RefreshSlot::FlowProject(_)
        ) {
            self.dispatch_refresh_slot(
                RefreshSlot::Capabilities,
                SlotOptions {
                    source: options.source,
                    ..SlotOptions::default()
                },
            );
        }
        let start = self
            .refreshes
            .request(&slot, options, self.sink.is_visible());
        debug!(?slot, start = start.is_some(), "Requested refresh slot");
        if let Some(options) = start {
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

        let overview_full = options.overview_full;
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
                    ctx.fetch_task_item(key.clone()).await;
                }
                RefreshSlot::TaskPrItem { task, pull } => {
                    ctx.fetch_task_pr_item(task.clone(), *pull).await;
                }
                RefreshSlot::MergeCheck(pull) => {
                    ctx.fetch_merge_check(
                        pull,
                        options.merge_head.as_deref(),
                        options.merge_origin,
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
        for (slot, options) in self.planned_slots(plan, source) {
            self.dispatch_refresh_slot(slot, options);
        }
    }

    fn planned_slots(
        &self,
        plan: RefreshPlan,
        source: RefreshSource,
    ) -> Vec<(RefreshSlot, SlotOptions)> {
        let mut slots = Vec::new();
        let mut add = |slot, options| slots.push((slot, options));
        let reload = source == RefreshSource::Direct;
        let options = || SlotOptions {
            source,
            ..SlotOptions::default()
        };
        let project_name = self.active_view.project.clone();
        let project_full = self.active_view.project_full;

        if plan.session {
            add(RefreshSlot::Session, options());
        }
        if plan.overview || plan.overview_shell {
            add(
                RefreshSlot::Overview,
                SlotOptions {
                    overview_full: plan.overview,
                    upgrade_member_if_ready: true,
                    ..options()
                },
            );
        }
        if plan.attention && (!plan.overview || source == RefreshSource::Live) {
            add(RefreshSlot::Attention, options());
        }
        if plan.desk {
            add(RefreshSlot::Desk, options());
        }
        if plan.statistics
            && (reload
                || ((self.active_view.overview_open || self.active_view.is_configuration_active())
                    && self.active_view.statistics_active))
        {
            add(RefreshSlot::Statistics, options());
        }
        if plan.run_statistics
            && (reload
                || (self.active_view.overview_open && self.active_view.run_statistics_active))
        {
            add(RefreshSlot::RunStatistics, options());
        }
        if plan.project
            && (reload || self.active_view.board_or_tasks_open || self.active_view.task.is_some())
            && let Some(project) = project_name.clone()
        {
            add(
                RefreshSlot::Project(project),
                SlotOptions {
                    project_full: project_full && self.active_view.board_or_tasks_open,
                    ..options()
                },
            );
        }
        if plan.unfolded_lanes
            && (reload || self.active_view.board_or_tasks_open)
            && !project_full
            && let Some(project) = project_name.as_deref()
        {
            for lane in self.active_view.unfolded_lanes_for(project) {
                add(
                    RefreshSlot::UnfoldedLane(project.to_owned(), lane),
                    options(),
                );
            }
        }
        if plan.task
            && let Some(task_key) = self.active_view.task.clone()
        {
            add(RefreshSlot::Task(task_key), options());
        }
        if plan.run_tail
            && let Some(run_id) = self.active_view.run_id.clone()
        {
            add(
                RefreshSlot::Run(run_id),
                SlotOptions {
                    full_reload: reload,
                    ..options()
                },
            );
        }
        if plan.run_github_changes
            && let Some(run_id) = self.active_view.run_id.clone()
        {
            add(RefreshSlot::RunGitHubChanges(run_id), options());
        }
        let mut fetched_capabilities = false;
        if plan.flow_project
            && (reload || self.active_view.loops_open)
            && let Some(project) = project_name
        {
            add(RefreshSlot::FlowProject(project), options());
            fetched_capabilities = true;
        } else if plan.configuration
            && (reload || self.active_view.loops_open || self.active_view.is_configuration_active())
        {
            add(RefreshSlot::Configuration, options());
            fetched_capabilities = true;
        }
        if plan.capabilities && !fetched_capabilities {
            add(RefreshSlot::Capabilities, options());
        }
        if plan.plugins && (reload || self.active_view.is_configuration_active()) {
            add(RefreshSlot::Plugins, options());
        }
        if plan.plugin_operations {
            add(RefreshSlot::PluginOperations, options());
        }
        if plan.agents {
            add(RefreshSlot::Agents, options());
        }
        if plan.workers && (reload || self.active_view.is_workers_active()) {
            add(RefreshSlot::Workers, options());
        }
        if plan.upgrade && (reload || self.active_view.is_upgrades_active()) {
            add(RefreshSlot::Upgrade, options());
        }
        if plan.config_revisions && (reload || self.active_view.is_history_active()) {
            add(RefreshSlot::ConfigRevisions, options());
        }
        if plan.conversation_status {
            add(RefreshSlot::ConversationStatus, options());
        }
        if plan.conversations {
            add(RefreshSlot::Conversations, options());
        }
        if plan.unread {
            add(RefreshSlot::UnreadConversations, options());
        }
        if plan.active_conversation && self.active_view.conversation_id.is_some() {
            add(RefreshSlot::ActiveConversation, options());
        }
        if plan.supervisor_grants && (reload || self.active_view.is_supervisor_permissions_active())
        {
            add(RefreshSlot::SupervisorGrants, options());
        }
        if plan.supervisor_actions
            && (reload || self.active_view.is_supervisor_permissions_active())
        {
            add(RefreshSlot::SupervisorActions, options());
        }
        if plan.setup && (reload || self.active_view.setup_open) {
            add(RefreshSlot::Setup, options());
        }
        if plan.providers && (reload || self.active_view.is_providers_active()) {
            add(RefreshSlot::Providers, options());
        }
        if plan.members && self.active_view.is_slot_relevant(&RefreshSlot::Members) {
            add(RefreshSlot::Members, options());
        }
        if plan.github_identity && self.active_view.is_members_active() {
            add(RefreshSlot::GitHubIdentity, options());
        }
        if plan.tokens && self.active_view.is_tokens_active() {
            add(RefreshSlot::Tokens, options());
        }
        slots
    }

    pub(super) fn refresh_all_active(&mut self) {
        self.pending_sse_plan = Default::default();
        self.dispatch_refresh_plan(
            RefreshPlan::all_active(&self.active_view),
            RefreshSource::Direct,
        );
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
