use super::*;
use crate::commands::MergeOrigin;
use crate::runtime::refresh::Audience;
use tokio::time::Instant;

#[derive(Default)]
pub(super) struct RefreshBatch {
    slots: HashMap<RefreshSlot, SlotOptions>,
    held: bool,
}

impl RefreshBatch {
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

    fn take_all(&mut self) -> Vec<(RefreshSlot, SlotOptions)> {
        if self
            .slots
            .get(&RefreshSlot::Overview)
            .is_some_and(|options| options.overview_full)
        {
            self.slots.remove(&RefreshSlot::Attention);
        }
        self.slots.drain().collect()
    }

    fn take_ready(&mut self, audience: Audience) -> Vec<(RefreshSlot, SlotOptions)> {
        let visible = audience == Audience::Window;
        let ready = if visible {
            self.take_all()
        } else {
            self.slots
                .extract_if(|slot, _| slot.can_run_live(audience))
                .collect()
        };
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

    fn deadline(&self, audience: Audience, flush: Option<Instant>) -> Option<Instant> {
        if self.slots.is_empty() {
            None
        } else if self.slots.keys().any(|slot| slot.can_run_live(audience)) {
            Some(flush.unwrap_or_else(Instant::now))
        } else {
            Some(Instant::now() + SSE_COALESCE_WINDOW)
        }
    }
}

impl RuntimeActor {
    fn audience(&self) -> Audience {
        if self.sink.is_visible() {
            Audience::Window
        } else if self.config.values().presence().menu_bar {
            Audience::MenuBar
        } else {
            Audience::Nobody
        }
    }

    pub(super) fn open_task(&mut self, key: TaskKey, validator: Option<TaskValidator>) {
        self.active_view.enter_task(key.clone());
        self.active_view.task_validator = validator;
        if self.client.is_some() {
            self.read_detail(RefreshSlot::Task(key));
        } else {
            self.sink.emit(BackendEvent::TaskLoadFailed {
                key,
                error: crate::commands::ReadError::Failed("Local server is not running".to_owned()),
            });
        }
    }

    pub(super) fn hover_detail(&mut self, key: crate::commands::DetailKey, hovered: bool) {
        let slot = RefreshSlot::from(key);
        if hovered && self.refreshes.hidden {
            info!(?slot, "Skipped prefetch in hidden window");
        } else if hovered {
            self.refreshes.hover = Some((
                slot,
                tokio::time::Instant::now() + std::time::Duration::from_millis(150),
            ));
        } else if self
            .refreshes
            .hover
            .as_ref()
            .is_some_and(|(current, _)| current == &slot)
        {
            self.refreshes.hover = None;
        }
    }

    pub(super) fn prefetch_hovered(&mut self) {
        if self
            .refreshes
            .hover
            .as_ref()
            .is_some_and(|(_, deadline)| *deadline > tokio::time::Instant::now())
        {
            return;
        }
        let Some((slot, _)) = self.refreshes.hover.take() else {
            return;
        };
        if !self.sink.is_visible() {
            info!(?slot, "Skipped prefetch after window was hidden");
        } else if self.active_view.is_slot_relevant(&slot) {
            info!(?slot, "Skipped prefetch of open detail");
        } else {
            self.read_detail(slot);
        }
    }

    pub(super) fn read_detail(&mut self, slot: RefreshSlot) {
        self.refreshes.hover = None;
        if !self.refreshes.running(&slot)
            || self.refreshes.freshness.stale(&slot, &self.active_view)
        {
            let source = if self.active_view.is_slot_relevant(&slot) {
                RefreshSource::Direct
            } else {
                RefreshSource::Prefetch
            };
            self.dispatch_refresh_slot(
                slot,
                SlotOptions {
                    source,
                    ..Default::default()
                },
            );
        } else {
            info!(?slot, "Joined in-flight detail read");
        }
    }

    pub(super) fn handle_change_notice(&mut self, notice: ChangeNotice) {
        self.refreshes.freshness.notice(&notice);
        if notice.reset
            && !self.seen_initial_sse_reset
            && self.refreshes.detail_generation.is_none()
        {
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
            self.seen_initial_sse_reset = true;
            self.refreshes.reset_details();
            self.active_view.run_last_seq = None;
            self.active_view.task_validator = None;
            self.active_view.clear_task_pulls();
            self.sink.emit(BackendEvent::DetailsReset);
            info!(
                revision = notice.revision,
                "SSE replay gap reset received; refreshing active views"
            );
        }
        self.pending_sse_plan
            .add_plan(&self.active_view, plan, RefreshSource::Live);
        if notice.reset
            || self
                .sse_flush_deadline
                .is_none_or(|deadline| deadline <= Instant::now())
        {
            self.flush_pending_sse_plan();
        }
    }

    fn flush_pending_sse_plan(&mut self) {
        let ready = self.pending_sse_plan.take_ready(self.audience());
        if ready.is_empty() {
            return;
        }
        self.sse_flush_deadline = Some(Instant::now() + SSE_COALESCE_WINDOW);
        for (slot, options) in ready {
            if self.active_view.is_slot_relevant(&slot) {
                self.dispatch_refresh_slot(slot, options);
            } else {
                info!(?slot, "Dropped live refresh after navigation");
            }
        }
    }

    pub(super) fn next_refresh_deadline(&self) -> Option<Instant> {
        let audience = self.audience();
        self.pending_sse_plan
            .deadline(audience, self.sse_flush_deadline)
            .into_iter()
            .chain(self.refreshes.next_deadline(audience))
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
        self.dispatch_refresh_slot(RefreshSlot::Computers, SlotOptions::default());
        self.refresh_conversations();
    }

    pub(super) fn report_conversations_offline(&self) {
        if self.client.is_none() {
            self.sink.emit(BackendEvent::ConversationsLoadFailed(
                "Local server is not running".to_owned(),
            ));
        }
    }

    pub(super) fn select_conversation(&mut self, id: String) {
        if self.client.is_none() {
            self.sink.emit(BackendEvent::ConversationLoadFailed {
                conversation_id: id.clone(),
                error: crate::commands::ReadError::Failed("Local server is not running".to_owned()),
            });
        }
        self.active_view.conversation_id = Some(id);
        self.active_view.conversation_next_event = 0;
        self.dispatch_refresh_slot(RefreshSlot::ActiveConversation, SlotOptions::default());
    }

    pub(super) fn refresh_conversations(&mut self) {
        self.dispatch_refresh_slot(RefreshSlot::Conversations, SlotOptions::default());
        self.dispatch_refresh_slot(RefreshSlot::UnreadConversations, SlotOptions::default());
    }

    pub(super) fn navigate_slot(&mut self, slot: RefreshSlot, options: SlotOptions) {
        if matches!(slot, RefreshSlot::Configuration) {
            self.navigate_slot(RefreshSlot::Capabilities, SlotOptions::default());
        }
        if self
            .refreshes
            .freshness
            .fresh(&slot, &options, &self.active_view)
        {
            info!(?slot, ?options, "Reused fresh read on navigation");
        } else {
            self.request_slot(slot, options);
        }
    }

    pub(in crate::runtime) fn dispatch_refresh_slot(
        &mut self,
        slot: RefreshSlot,
        options: SlotOptions,
    ) {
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
        self.request_slot(slot, options);
    }

    fn request_slot(&mut self, slot: RefreshSlot, options: SlotOptions) {
        let Some(ctx) = self.fetch_ctx() else {
            return;
        };
        if options.source != RefreshSource::Live {
            self.pending_sse_plan.supersede(&slot);
        }
        let audience = self.audience();
        let start = self.refreshes.request(&slot, options, audience);
        debug!(?slot, start = start.is_some(), "Requested refresh slot");
        if let Some(options) = start {
            self.spawn_refresh_slot(ctx, slot, options);
        }
    }

    pub(super) fn on_refresh_slot_done(&mut self, slot: RefreshSlot) {
        self.refreshes.complete(&slot);
        self.start_ready_slots();
        if slot == RefreshSlot::Computers {
            self.on_computers_read();
        }
    }

    fn start_ready_slots(&mut self) {
        for (slot, options) in self.refreshes.take_ready(self.audience()) {
            let relevant = self.active_view.is_slot_relevant(&slot)
                || (matches!(slot, RefreshSlot::Setup)
                    && (self.pending_setup_manifest.is_some() || self.setup_needs_installation));
            if relevant && let Some(ctx) = self.fetch_ctx() {
                self.spawn_refresh_slot(ctx, slot, options);
            } else {
                self.refreshes.complete(&slot);
                self.report_dropped_merge_check(slot, options.merge_origin);
            }
        }
    }

    /// Tells the page that the operator's merge check in `slot` won't have an answer.
    fn report_dropped_merge_check(&self, slot: RefreshSlot, origin: MergeOrigin) {
        let (RefreshSlot::MergeCheck { task, pull }, MergeOrigin::Operator(request)) =
            (slot, origin)
        else {
            return;
        };
        info!(
            ?task,
            pull_request = pull,
            request,
            reason = "The page or its pull request closed while the check waited",
            "Dropped the operator's merge check"
        );
        self.sink.emit(BackendEvent::MergeCheckDropped {
            task,
            pull_number: pull,
            request,
        });
    }

    pub(super) fn spawn_refresh_slot(
        &mut self,
        mut ctx: FetchCtx,
        slot: RefreshSlot,
        mut options: SlotOptions,
    ) {
        if slot.is_detail() {
            ctx.generation = self
                .refreshes
                .detail_generation
                .get_or_insert_with(|| Arc::new(AtomicU64::new(ctx.my_gen)))
                .clone();
        }
        let task_validator = match &slot {
            RefreshSlot::Task(key) if self.active_view.task.as_ref() == Some(key) => {
                self.active_view.task_validator.clone()
            }
            _ => None,
        };
        let task_read = self.refreshes.task_order.start();
        let run_tail_after = match &slot {
            RefreshSlot::Run(run_id)
                if !options.full_reload && self.active_view.run_id.as_ref() == Some(run_id) =>
            {
                self.active_view.run_last_seq
            }
            _ => None,
        };
        let task_review = match &slot {
            RefreshSlot::TaskReview(_) => self.active_view.task_review.clone(),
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

        options.project_full = project_full;
        self.refreshes
            .freshness
            .start(&slot, &options, &self.active_view);
        let overview_full = options.overview_full;
        let statistics_window = self.active_view.statistics_window;
        let run_statistics_window = self.active_view.run_statistics_window;
        let revisions_filter = self.active_view.revisions_filter.clone();

        tokio::spawn(async move {
            let mut success = true;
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
                    success = !overview_full || fetched.is_some();
                    if let Some(overview) = fetched {
                        ctx.send_internal(InternalEvent::OverviewFetched {
                            generation: ctx.my_gen,
                            needs_setup: overview.is_needs_setup(),
                            full: overview_full,
                        });
                    }
                }
                RefreshSlot::Attention => {
                    success = ctx.fetch_attention().await;
                }
                RefreshSlot::Desk => {
                    success = ctx.fetch_desk().await;
                }
                RefreshSlot::Project(project) => {
                    success = ctx.fetch_project_for_view(project, project_full).await;
                }
                RefreshSlot::UnfoldedLane(project, lane) => {
                    success = ctx.fetch_folded_lane(project, lane, 0).await;
                }
                RefreshSlot::Task(key) => {
                    success = ctx
                        .fetch_task(key.clone(), task_read, task_validator, options.source)
                        .await;
                }
                RefreshSlot::TaskItem { task, number } => {
                    ctx.fetch_task_item(task.clone(), *number).await;
                }
                RefreshSlot::TaskPrItem { task, pull } => {
                    ctx.fetch_task_pr_item(task.clone(), *pull).await;
                }
                RefreshSlot::MergeCheck { task, pull } => {
                    ctx.fetch_merge_check(
                        task,
                        *pull,
                        options.merge_head.as_deref(),
                        options.merge_origin,
                    )
                    .await;
                }
                RefreshSlot::Run(run_id) => {
                    success = ctx.fetch_run(run_id, run_tail_after).await;
                }
                RefreshSlot::RunGitHubChanges(run_id) => {
                    ctx.fetch_run_github_changes(run_id).await;
                }
                RefreshSlot::Capabilities => {
                    success = ctx.fetch_capabilities().await;
                }
                RefreshSlot::Agents => {
                    ctx.fetch_agents().await;
                }
                RefreshSlot::Configuration => {
                    success = ctx.fetch_configuration().await;
                }
                RefreshSlot::FlowProject(project) => {
                    ctx.fetch_flow_project(project).await;
                }
                RefreshSlot::Computers => success = ctx.fetch_computers().await,
                RefreshSlot::ConversationStatus => {
                    success = ctx.fetch_conversation_status().await;
                }
                RefreshSlot::UnreadConversations => success = ctx.fetch_unread().await,
                RefreshSlot::Conversations => {
                    success = ctx.fetch_conversations().await;
                }
                RefreshSlot::TaskReview(_) => {
                    if let Some(read) = task_review {
                        success = ctx.fetch_task_review(read).await;
                    }
                }
                RefreshSlot::ActiveConversation => {
                    if let Some((cid, conv_after)) = active_conv {
                        success = ctx.fetch_conversation(&cid, conv_after).await;
                    }
                }
                RefreshSlot::Setup => {
                    success = ctx.fetch_setup().await;
                }
                RefreshSlot::Providers => {
                    ctx.fetch_providers().await;
                }
                RefreshSlot::Statistics => {
                    success = ctx.fetch_statistics(statistics_window).await;
                }
                RefreshSlot::RunStatistics => {
                    success = ctx.fetch_run_statistics(run_statistics_window).await;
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
                success,
                generation: crate::runtime::fetch::ReadGeneration {
                    started: ctx.my_gen,
                    current: ctx.generation.clone(),
                },
                slot,
            });
        });
    }

    pub(super) fn dispatch_refresh_plan(&mut self, plan: RefreshPlan, source: RefreshSource) {
        if self.client.is_none() {
            return;
        }
        let mut batch = RefreshBatch::default();
        batch.add_plan(&self.active_view, plan, source);
        for (slot, options) in batch.take_all() {
            self.dispatch_refresh_slot(slot, options);
        }
    }
}

impl RefreshBatch {
    fn add_plan(&mut self, view: &ActiveView, plan: RefreshPlan, source: RefreshSource) {
        let reload = source == RefreshSource::Direct;
        let mut include = |slot: RefreshSlot| {
            if plan.covers(&slot) {
                let options = SlotOptions {
                    source,
                    overview_full: slot == RefreshSlot::Overview && plan.overview,
                    upgrade_member_if_ready: slot == RefreshSlot::Overview,
                    project_full: matches!(slot, RefreshSlot::Project(_))
                        && view.project_full
                        && view.board_or_tasks_open,
                    ..SlotOptions::default()
                };
                self.insert(slot, options);
            }
        };
        use RefreshSlot::*;
        for slot in [
            Session,
            Overview,
            Desk,
            Attention,
            PluginOperations,
            Agents,
            Computers,
            ConversationStatus,
            Conversations,
            UnreadConversations,
        ] {
            include(slot);
        }
        for slot in [
            Statistics,
            RunStatistics,
            Workers,
            Upgrade,
            ConfigRevisions,
            SupervisorGrants,
            SupervisorActions,
            Setup,
        ] {
            if reload || view.is_slot_relevant(&slot) {
                include(slot);
            }
        }
        if let Some(project) = &view.project {
            if reload || view.board_or_tasks_open || view.task.is_some() {
                include(Project(project.clone()));
            }
            if (reload || view.board_or_tasks_open) && !view.project_full {
                for lane in view.unfolded_lanes_for(project) {
                    include(UnfoldedLane(project.clone(), lane));
                }
            }
        }
        if let Some(task) = &view.task {
            include(Task(task.clone()));
        }
        if let Some(read) = &view.task_review {
            include(TaskReview(read.request));
        }
        if let Some(run) = &view.run_id {
            include(Run(run.clone()));
            include(RunGitHubChanges(run.clone()));
        }
        // Flow and configuration dispatch their own capabilities read.
        if plan.flow_project
            && (reload || view.loops_open)
            && let Some(project) = &view.project
        {
            include(FlowProject(project.clone()));
        } else if plan.configuration
            && (reload || view.loops_open || view.is_configuration_active())
        {
            include(Configuration);
        } else {
            include(Capabilities);
        }
        if reload || view.is_configuration_active() {
            include(Plugins);
        }
        if reload || view.is_providers_active() {
            include(Providers);
        }
        if view.conversation_id.is_some() {
            include(ActiveConversation);
        }
        if view.is_slot_relevant(&Members) {
            include(Members);
        }
        if view.is_members_active() {
            include(GitHubIdentity);
        }
        if view.is_tokens_active() {
            include(Tokens);
        }
    }
}

impl RuntimeActor {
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
