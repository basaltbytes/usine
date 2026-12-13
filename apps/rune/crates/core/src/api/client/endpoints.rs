//! HTTP endpoint methods on [`UsineClient`].

use reqwest::Method;
use serde_json::{Map, Value};

use crate::api::client::{ApiError, UsineClient, split_repository};
use crate::api::types::{
    AddMemberRequest, AnswerPermissionRequest, ApiVersions, AppAuthRequestPayload,
    AppAuthRequestResponse, AppAuthTokenPayload, AppAuthTokenResponse, AttemptPayloadRequest,
    AttentionKeyRequest, AttentionView, AuthInfoView, AuthSessionResponse,
    ConfigurationCapabilitiesView, ConfigurationEntityView, ConfigurationHeadResponse,
    ConfigurationReplacement, ConfigurationRevisionDetailView, ConfigurationRevisionPage,
    ConfigurationRevisionView, ConfigurationView, ConfigurationWrite, ConfigurationWriteProgress,
    ConversationAnchorPayload, ConversationEventsResponse, ConversationListEntry,
    ConversationListResponse, ConversationScopePayload, ConversationStatusView, ConversationView,
    CreateConversationRequest, CreateTokenRequest, CreatedTokenResponse, CycleBudgetResetRequest,
    CycleBudgetResetView, DeskView, DisconnectProviderRequest, EditAndRetryRequest,
    FactoryOverview, FileChangesScope, FileChangesView, GitHubIdentityView, InstanceTokenView,
    InterveneRequest, InterventionTarget, ItemView, LaneItemsPage, LaneMoveRequest,
    LoopCheckResponse, LoopDraftRequest, LoopPreviewRequest, LoopPreviewResponse, MarkReadRequest,
    MemberView, MergePullRequest, Message, OkResponse, OperationCallRequest,
    OperatorActionPayload, PermissionRequestView, PickOutcomeRequest, PluginOperationView,
    PluginPreflightView, PluginsView, ProjectView, ProviderLoginView, ProviderStatusView,
    PullRequestMergeCheckView, PullRequestMergedView, RepositoryLabelView, RunAgainResult,
    RunDetailView, RunGitHubChangesView, RunStatisticsView, RunTextPageView,
    SaveProviderKeyRequest, SaveSetupIdentityRequest, SendMessageRequest, SetTokenScopesRequest,
    SetupIdentityOutcome, SetupManifestRequest, SetupManifestResponse, SetupRuntimeResponse,
    SetupStateView, StandingGrantView, StandingGrantsView, StartProviderLoginRequest,
    StatisticsView, StatisticsWindow, SubmitProviderCodeRequest, SupervisorActionsView,
    TaskDetailView, TaskRunsPageView, TaskView, TurnView, UpgradeRequest, UpgradeView,
    WorkerPreflightView, WorkersResponse,
};
use crate::commands::{InterveneKind, PermissionAnswer, RunActionKind};
use crate::walkthrough::WalkthroughReviewState;

impl UsineClient {
    // -----------------------------------------------------------------------
    // Health & version
    // -----------------------------------------------------------------------

    pub async fn ready(&self) -> Result<OkResponse, ApiError> {
        self.get_public(&["api", "ready"]).await
    }

    pub async fn version(&self) -> Result<String, ApiError> {
        self.get_public(&["api", "version"]).await
    }

    /// Reads the server's release and `@usine/api` contract version from `GET /api/versions`.
    pub async fn versions(&self) -> Result<ApiVersions, ApiError> {
        self.get_public(&["api", "versions"]).await
    }

    // -----------------------------------------------------------------------
    // Overview, Desk & Attention
    // -----------------------------------------------------------------------

    pub async fn overview(&self) -> Result<FactoryOverview, ApiError> {
        self.get_json(&["api", "views", "overview"], &[]).await
    }

    /// Reads navigation metadata, project runs, loops, and task identities from
    /// `GET /api/views/navigation`, omitting board cards and attention lists.
    pub async fn overview_shell(&self) -> Result<FactoryOverview, ApiError> {
        self.get_json(&["api", "views", "navigation"], &[]).await
    }

    /// Reads unacknowledged and dismissed operator attention entries from `GET /api/views/attention`.
    pub async fn overview_attention(&self) -> Result<AttentionView, ApiError> {
        self.get_json(&["api", "views", "attention"], &[]).await
    }

    pub async fn desk(&self) -> Result<DeskView, ApiError> {
        self.get_json(&["api", "views", "desk"], &[]).await
    }

    pub async fn dismiss_need(&self, id: &str, revision: &str) -> Result<OkResponse, ApiError> {
        self.send_json(
            Method::POST,
            &["api", "attention", "dismiss"],
            &AttentionKeyRequest {
                id: id.to_owned(),
                revision: revision.to_owned(),
            },
        )
        .await
    }

    pub async fn undo_dismiss_need(
        &self,
        id: &str,
        revision: &str,
    ) -> Result<OkResponse, ApiError> {
        self.send_json(
            Method::POST,
            &["api", "attention", "undo"],
            &AttentionKeyRequest {
                id: id.to_owned(),
                revision: revision.to_owned(),
            },
        )
        .await
    }

    pub async fn reset_cycle_budget(
        &self,
        ask_id: &str,
    ) -> Result<CycleBudgetResetView, ApiError> {
        self.send_json(
            Method::POST,
            &["api", "cycle-budgets", "reset"],
            &CycleBudgetResetRequest {
                ask_id: ask_id.to_owned(),
            },
        )
        .await
    }

    pub async fn agents(&self) -> Result<Vec<String>, ApiError> {
        self.get_json(&["api", "agents"], &[]).await
    }

    // -----------------------------------------------------------------------
    // Declared Operations & Plugins
    // -----------------------------------------------------------------------

    /// Lists all operations declared by loaded plugins from `GET /api/operations`.
    pub async fn plugin_operations(&self) -> Result<Vec<PluginOperationView>, ApiError> {
        self.get_json(&["api", "operations"], &[]).await
    }

    /// Invokes a declared core or plugin operation via `POST /api/operations/:operation`.
    pub async fn call_operation(
        &self,
        operation: &str,
        parameters: Map<String, Value>,
        repository: Option<&str>,
    ) -> Result<Message, ApiError> {
        validate_non_empty("operation name", operation)?;
        if let Some(repo) = repository {
            let _ = split_repository(repo)?;
        }
        self.send_json(
            Method::POST,
            &["api", "operations", operation],
            &OperationCallRequest {
                parameters,
                repository: repository.map(ToOwned::to_owned),
            },
        )
        .await
    }

    /// Lists bundled and configured plugins with manifests and preflights from
    /// `GET /api/configuration/plugins`.
    pub async fn configuration_plugins(&self) -> Result<PluginsView, ApiError> {
        self.get_json(&["api", "configuration", "plugins"], &[])
            .await
    }

    /// Runs a plugin's preflight check via `POST /api/plugins/:name/preflight`.
    pub async fn run_plugin_preflight(
        &self,
        name: &str,
    ) -> Result<Option<PluginPreflightView>, ApiError> {
        validate_non_empty("plugin name", name)?;
        self.send_empty(Method::POST, &["api", "plugins", name, "preflight"])
            .await
    }

    // -----------------------------------------------------------------------
    // Projects, Board, Tasks & Merges
    // -----------------------------------------------------------------------

    pub async fn project(&self, project: &str) -> Result<ProjectView, ApiError> {
        self.get_json(&["api", "views", "projects", project, "board"], &[])
            .await
    }

    /// Reads a whole project from `GET /api/views/projects/:project`, returning every lane's cards,
    /// runs, and labels.
    pub async fn project_full(&self, project: &str) -> Result<ProjectView, ApiError> {
        self.get_json(&["api", "views", "projects", project], &[])
            .await
    }

    pub async fn lane_items(
        &self,
        project: &str,
        lane: &str,
        offset: u64,
    ) -> Result<LaneItemsPage, ApiError> {
        let offset_str = offset.to_string();
        self.get_json(
            &["api", "projects", project, "lanes", lane, "items"],
            &[("offset", &offset_str)],
        )
        .await
    }

    pub async fn task(&self, repository: &str, number: u64) -> Result<TaskView, ApiError> {
        let (owner, repo) = split_repository(repository)?;
        let num = number.to_string();
        self.get_json(&["api", "views", "tasks", owner, repo, &num], &[])
            .await
    }

    /// Reads a task with its complete run history from
    /// `GET /api/views/tasks/:owner/:repository/:item/history`.
    pub async fn task_full(
        &self,
        repository: &str,
        number: u64,
    ) -> Result<TaskDetailView, ApiError> {
        let (owner, repo) = split_repository(repository)?;
        let num = number.to_string();
        self.get_json(
            &["api", "views", "tasks", owner, repo, &num, "history"],
            &[],
        )
        .await
    }

    /// Reads a page of runs for a task, newest first.
    pub async fn task_runs_page(
        &self,
        repository: &str,
        number: u64,
        offset: u64,
    ) -> Result<TaskRunsPageView, ApiError> {
        let (owner, repo) = split_repository(repository)?;
        let num = number.to_string();
        let offset_s = offset.to_string();
        self.get_json(
            &["api", "projects", owner, repo, "tasks", &num, "runs"],
            &[("offset", &offset_s)],
        )
        .await
    }

    /// Reads all commit-pinned files for a pull request or an attempt commit range from
    /// `GET /api/views/projects/:project/pull-requests/:repository/:item/files`.
    ///
    /// `repository` is percent-encoded as a single URL path segment (`owner%2Frepo`).
    pub async fn pull_request_files(
        &self,
        project: &str,
        repository: &str,
        pull_number: u64,
        scope: FileChangesScope,
        base: &str,
        head: &str,
    ) -> Result<FileChangesView, ApiError> {
        if project.trim().is_empty() {
            return Err(ApiError::InvalidParameter(
                "project must be non-empty".to_owned(),
            ));
        }
        let _ = split_repository(repository)?;
        let num = pull_number.to_string();
        self.get_json(
            &[
                "api",
                "views",
                "projects",
                project,
                "pull-requests",
                repository,
                &num,
                "files",
            ],
            &[
                ("scope", scope.as_query_str()),
                ("base", base),
                ("head", head),
            ],
        )
        .await
    }

    /// Reads a git blob as plain UTF-8 text from a project repository.
    ///
    /// `repository` (`owner/repo`) is percent-encoded as a single URL path segment. `sha` must be
    /// 40 or 64 lowercase ASCII hexadecimal characters.
    pub async fn project_blob(
        &self,
        project: &str,
        repository: &str,
        sha: &str,
    ) -> Result<String, ApiError> {
        if project.trim().is_empty() {
            return Err(ApiError::InvalidParameter(
                "project must be non-empty".to_owned(),
            ));
        }
        let _ = split_repository(repository)?;
        if !is_valid_blob_sha(sha) {
            return Err(ApiError::InvalidParameter(format!(
                "invalid git blob SHA `{sha}`: expected 40 or 64 lowercase hex characters"
            )));
        }
        self.get_text(&["api", "projects", project, repository, "blobs", sha], &[])
            .await
    }

    pub async fn item(
        &self,
        repository: &str,
        number: u64,
        entry: Option<u64>,
        offset: Option<u64>,
    ) -> Result<ItemView, ApiError> {
        let (owner, repo) = split_repository(repository)?;
        let num = number.to_string();
        let entry_s = entry.map(|v| v.to_string());
        let offset_s = offset.map(|v| v.to_string());
        let mut query: Vec<(&str, &str)> = Vec::new();
        if let Some(ref e) = entry_s {
            query.push(("entry", e.as_str()));
        }
        if let Some(ref o) = offset_s {
            query.push(("offset", o.as_str()));
        }
        self.get_json(&["api", "projects", owner, repo, "items", &num], &query)
            .await
    }

    pub async fn check_merge(
        &self,
        repository: &str,
        pull_number: u64,
        head: Option<&str>,
    ) -> Result<PullRequestMergeCheckView, ApiError> {
        let (owner, repo) = split_repository(repository)?;
        let num = pull_number.to_string();
        let query: Vec<(&str, &str)> = head.into_iter().map(|h| ("head", h)).collect();
        self.get_json(
            &["api", "projects", owner, repo, "pulls", &num, "merge"],
            &query,
        )
        .await
    }

    pub async fn merge_pull(
        &self,
        repository: &str,
        pull_number: u64,
        head: &str,
    ) -> Result<PullRequestMergedView, ApiError> {
        let (owner, repo) = split_repository(repository)?;
        let num = pull_number.to_string();
        self.send_json(
            Method::POST,
            &["api", "projects", owner, repo, "pulls", &num, "merge"],
            &MergePullRequest {
                head: head.to_owned(),
            },
        )
        .await
    }

    pub async fn move_item_lane(
        &self,
        repository: &str,
        number: u64,
        to_lane: &str,
    ) -> Result<OkResponse, ApiError> {
        let (owner, repo) = split_repository(repository)?;
        let num = number.to_string();
        self.send_json(
            Method::POST,
            &["api", "projects", owner, repo, "items", &num, "lane"],
            &LaneMoveRequest {
                to_lane: to_lane.to_owned(),
            },
        )
        .await
    }

    // -----------------------------------------------------------------------
    // Runs & Transcript
    // -----------------------------------------------------------------------

    pub async fn run_detail(&self, run_id: &str) -> Result<RunDetailView, ApiError> {
        self.get_json(&["api", "views", "runs", run_id], &[]).await
    }

    pub async fn run_tail(&self, run_id: &str, after: u64) -> Result<RunDetailView, ApiError> {
        let after_s = after.to_string();
        self.get_json(
            &["api", "views", "runs", run_id],
            &[("after", &after_s)],
        )
        .await
    }

    pub async fn run_earlier(
        &self,
        run_id: &str,
        attempt_id: &str,
        before: u64,
    ) -> Result<RunDetailView, ApiError> {
        let before_s = before.to_string();
        self.get_json(
            &["api", "views", "runs", run_id],
            &[("before", &before_s), ("attempt", attempt_id)],
        )
        .await
    }

    /// Reads GitHub writes, board moves, and loop label changes grouped by attempt for `run_id`.
    pub async fn run_github_changes(&self, run_id: &str) -> Result<RunGitHubChangesView, ApiError> {
        self.get_json(&["api", "runs", run_id, "github-changes"], &[])
            .await
    }

    /// Reads one page of a run text part (`task`, `result`, `report`, or `event`).
    pub async fn run_text(
        &self,
        run_id: &str,
        part: &str,
        attempt_id: Option<&str>,
        offset: u64,
    ) -> Result<RunTextPageView, ApiError> {
        let offset_s = offset.to_string();
        let mut query = vec![("offset", offset_s.as_str())];
        if let Some(aid) = attempt_id {
            query.push(("attempt", aid));
        }
        self.get_json(&["api", "runs", run_id, "text", part], &query)
            .await
    }

    /// Reads and concatenates up to 8 pages of a run text part starting from offset 0.
    pub async fn run_text_all(
        &self,
        run_id: &str,
        part: &str,
        attempt_id: Option<&str>,
    ) -> Result<String, ApiError> {
        const MAX_PAGES: usize = 8;
        let mut combined = String::new();
        let mut offset = 0u64;
        for _ in 0..MAX_PAGES {
            let page = self.run_text(run_id, part, attempt_id, offset).await?;
            combined.push_str(&page.text);
            match page.next_offset {
                Some(next) if next > offset => offset = next,
                _ => break,
            }
        }
        Ok(combined)
    }

    /// Reads the stored JSON content of a step output produced by a succeeded attempt.
    pub async fn step_output(&self, run_id: &str, name: &str) -> Result<Value, ApiError> {
        self.get_json(&["api", "runs", run_id, "outputs", name], &[])
            .await
    }

    /// Reads the signed-in member's persisted review marks for a walkthrough step output.
    pub async fn walkthrough_review(
        &self,
        run_id: &str,
        name: &str,
    ) -> Result<Option<WalkthroughReviewState>, ApiError> {
        validate_run_output_params(run_id, name)?;
        self.get_json(&["api", "runs", run_id, "outputs", name, "review"], &[])
            .await
    }

    /// Saves the signed-in member's persisted review marks for a walkthrough step output.
    pub async fn save_walkthrough_review(
        &self,
        run_id: &str,
        name: &str,
        state: &WalkthroughReviewState,
    ) -> Result<(), ApiError> {
        validate_run_output_params(run_id, name)?;
        let _: OkResponse = self
            .send_json(
                Method::PUT,
                &["api", "runs", run_id, "outputs", name, "review"],
                state,
            )
            .await?;
        Ok(())
    }

    pub async fn run_action(&self, run_id: &str, action: &RunActionKind) -> Result<(), ApiError> {
        match action {
            RunActionKind::Approve => {
                let _: OkResponse = self
                    .send_empty(Method::POST, &["api", "runs", run_id, "approve"])
                    .await?;
            }
            RunActionKind::Cancel => {
                let _: OkResponse = self
                    .send_empty(Method::POST, &["api", "runs", run_id, "cancel"])
                    .await?;
            }
            RunActionKind::Retry => {
                let _: OkResponse = self
                    .send_empty(Method::POST, &["api", "runs", run_id, "retry"])
                    .await?;
            }
            RunActionKind::RetryWithCurrentAgent => {
                let _: OkResponse = self
                    .send_empty(
                        Method::POST,
                        &["api", "runs", run_id, "retry-with-current-agent"],
                    )
                    .await?;
            }
            RunActionKind::ResolveFailure { attempt_id } => {
                let _: OkResponse = self
                    .send_json(
                        Method::POST,
                        &["api", "runs", run_id, "resolve-failure"],
                        &AttemptPayloadRequest {
                            attempt_id: attempt_id.clone(),
                        },
                    )
                    .await?;
            }
            RunActionKind::ApplyCiLabels { attempt_id } => {
                let _: OkResponse = self
                    .send_json(
                        Method::POST,
                        &["api", "runs", run_id, "apply-ci-labels"],
                        &AttemptPayloadRequest {
                            attempt_id: attempt_id.clone(),
                        },
                    )
                    .await?;
            }
            RunActionKind::PickOutcome {
                attempt_id,
                outcome,
            } => {
                let _: OkResponse = self
                    .send_json(
                        Method::POST,
                        &["api", "runs", run_id, "pick-outcome"],
                        &PickOutcomeRequest {
                            attempt_id: attempt_id.clone(),
                            outcome: outcome.clone(),
                        },
                    )
                    .await?;
            }
            RunActionKind::EditAndRetry { task, agent } => {
                let _: OkResponse = self
                    .send_json(
                        Method::POST,
                        &["api", "runs", run_id, "edit-and-retry"],
                        &EditAndRetryRequest {
                            task: task.clone(),
                            agent: agent.clone(),
                        },
                    )
                    .await?;
            }
            RunActionKind::RunAgain { task, agent } => {
                let _ = self
                    .run_again(
                        run_id,
                        &EditAndRetryRequest {
                            task: task.clone(),
                            agent: agent.clone(),
                        },
                    )
                    .await?;
            }
        }
        Ok(())
    }

    pub async fn run_again(
        &self,
        run_id: &str,
        body: &EditAndRetryRequest,
    ) -> Result<RunAgainResult, ApiError> {
        self.send_json(Method::POST, &["api", "runs", run_id, "run-again"], body)
            .await
    }

    pub async fn intervene(
        &self,
        run_id: &str,
        attempt_id: &str,
        target: Option<InterventionTarget>,
        action: &InterveneKind,
    ) -> Result<OkResponse, ApiError> {
        let payload_action = match action {
            InterveneKind::Steer(message) => OperatorActionPayload::Steer {
                message: message.clone(),
                id: None,
            },
            InterveneKind::OperatorMessage(message) => OperatorActionPayload::OperatorMessage {
                message: message.clone(),
                id: None,
            },
            InterveneKind::Interrupt => OperatorActionPayload::Interrupt,
            InterveneKind::Release => OperatorActionPayload::Release,
        };
        self.send_json(
            Method::POST,
            &["api", "runs", run_id, "intervene"],
            &InterveneRequest {
                attempt_id: attempt_id.to_owned(),
                target,
                action: payload_action,
            },
        )
        .await
    }

    // -----------------------------------------------------------------------
    // Configuration & Loops
    // -----------------------------------------------------------------------

    pub async fn configuration(&self) -> Result<ConfigurationView, ApiError> {
        self.get_json(&["api", "views", "configuration"], &[]).await
    }

    /// Reads the current configuration store head revision number.
    pub async fn configuration_head(&self) -> Result<ConfigurationHeadResponse, ApiError> {
        self.get_json(&["api", "configuration", "head"], &[]).await
    }

    /// Reads harness labels, brand marks, and reasoning capabilities.
    pub async fn configuration_capabilities(
        &self,
    ) -> Result<ConfigurationCapabilitiesView, ApiError> {
        self.get_json(&["api", "configuration", "capabilities"], &[])
            .await
    }

    /// Reads a single configuration entity by `kind` and `identifier`.
    ///
    /// Identifiers containing `/` (such as `project/loop` or `project/label`) are percent-encoded
    /// as a single URL path segment.
    pub async fn configuration_entity(
        &self,
        kind: &str,
        identifier: &str,
    ) -> Result<ConfigurationEntityView, ApiError> {
        validate_entity_params(kind, identifier)?;
        self.get_json(
            &["api", "configuration", "entities", kind, identifier],
            &[],
        )
        .await
    }

    /// Creates or replaces a configuration entity with strict optimistic revision checking.
    pub async fn replace_configuration_entity(
        &self,
        kind: &str,
        identifier: &str,
        payload: &ConfigurationReplacement,
    ) -> Result<ConfigurationRevisionView, ApiError> {
        validate_entity_params(kind, identifier)?;
        self.send_json(
            Method::PUT,
            &["api", "configuration", "entities", kind, identifier],
            payload,
        )
        .await
    }

    /// Deletes a configuration entity with strict optimistic revision checking.
    pub async fn delete_configuration_entity(
        &self,
        kind: &str,
        identifier: &str,
        payload: &ConfigurationWrite,
    ) -> Result<ConfigurationRevisionView, ApiError> {
        validate_entity_params(kind, identifier)?;
        self.send_json(
            Method::DELETE,
            &["api", "configuration", "entities", kind, identifier],
            payload,
        )
        .await
    }

    /// Validates a loop draft (form JSON or Markdown text) without creating a revision.
    pub async fn check_loop(&self, req: &LoopDraftRequest) -> Result<LoopCheckResponse, ApiError> {
        self.send_json(Method::POST, &["api", "configuration", "loops", "check"], req)
            .await
    }

    /// Evaluates a loop draft against stored GitHub items and renders a preview prompt.
    pub async fn preview_loop(
        &self,
        req: &LoopPreviewRequest,
    ) -> Result<LoopPreviewResponse, ApiError> {
        self.send_json(
            Method::POST,
            &["api", "configuration", "loops", "preview"],
            req,
        )
        .await
    }

    pub async fn toggle_loop_pause(
        &self,
        loop_name: &str,
        pause: bool,
    ) -> Result<OkResponse, ApiError> {
        let verb = if pause { "pause" } else { "unpause" };
        if let Some((project, short_loop)) = loop_name.split_once('/') {
            if project.is_empty() || short_loop.is_empty() || short_loop.contains('/') {
                return Err(ApiError::InvalidParameter(format!(
                    "invalid qualified loop name `{loop_name}`"
                )));
            }
            self.send_empty(Method::POST, &["api", "loops", project, short_loop, verb])
                .await
        } else {
            self.send_empty(Method::POST, &["api", "loops", loop_name, verb])
                .await
        }
    }

    // -----------------------------------------------------------------------
    // Supervisor / Conversations
    // -----------------------------------------------------------------------

    pub async fn conversation_status(&self) -> Result<ConversationStatusView, ApiError> {
        self.get_json(&["api", "conversations", "status"], &[])
            .await
    }

    pub async fn conversations(&self) -> Result<Vec<ConversationListEntry>, ApiError> {
        let resp: ConversationListResponse = self.get_json(&["api", "conversations"], &[]).await?;
        Ok(resp.conversations)
    }

    pub async fn conversation(&self, id: &str) -> Result<ConversationView, ApiError> {
        self.get_json(&["api", "conversations", id], &[]).await
    }

    pub async fn conversation_events(
        &self,
        id: &str,
        after: u64,
    ) -> Result<ConversationEventsResponse, ApiError> {
        let after_s = after.to_string();
        self.get_json(
            &["api", "conversations", id, "events"],
            &[("after", &after_s)],
        )
        .await
    }

    pub async fn create_conversation(
        &self,
        project: Option<&str>,
        title: Option<&str>,
        anchor: Option<ConversationAnchorPayload>,
        body: &str,
    ) -> Result<ConversationView, ApiError> {
        let scope = match project {
            Some(p) => ConversationScopePayload::Project {
                project: p.to_owned(),
            },
            None => ConversationScopePayload::Instance,
        };
        self.send_json(
            Method::POST,
            &["api", "conversations"],
            &CreateConversationRequest {
                scope,
                anchor,
                title: title.map(ToOwned::to_owned),
                message: SendMessageRequest {
                    body: body.to_owned(),
                    format: Some("markdown".to_owned()),
                    reply: None,
                },
            },
        )
        .await
    }

    pub async fn send_conversation_message(
        &self,
        id: &str,
        body: &str,
    ) -> Result<Value, ApiError> {
        self.send_json(
            Method::POST,
            &["api", "conversations", id, "messages"],
            &SendMessageRequest {
                body: body.to_owned(),
                format: Some("markdown".to_owned()),
                reply: None,
            },
        )
        .await
    }

    pub async fn mark_conversation_read(
        &self,
        id: &str,
        through: u64,
    ) -> Result<Value, ApiError> {
        self.send_json(
            Method::POST,
            &["api", "conversations", id, "read"],
            &MarkReadRequest { through },
        )
        .await
    }

    pub async fn cancel_conversation_turn(
        &self,
        conversation_id: &str,
        turn_id: &str,
    ) -> Result<TurnView, ApiError> {
        self.send_empty(
            Method::POST,
            &["api", "conversations", conversation_id, "turns", turn_id, "cancel"],
        )
        .await
    }

    pub async fn answer_permission_request(
        &self,
        conversation_id: &str,
        request_id: &str,
        answer: PermissionAnswer,
    ) -> Result<PermissionRequestView, ApiError> {
        self.send_json(
            Method::POST,
            &[
                "api",
                "conversations",
                conversation_id,
                "requests",
                request_id,
                "answer",
            ],
            &AnswerPermissionRequest {
                answer: answer.as_wire_str().to_owned(),
            },
        )
        .await
    }

    /// Lists non-revoked standing grants visible to the caller, oldest first.
    pub async fn supervisor_grants(&self) -> Result<StandingGrantsView, ApiError> {
        self.get_json(&["api", "supervisor", "grants"], &[]).await
    }

    /// Revokes a standing grant so subsequent calls wait for member approval again.
    pub async fn revoke_standing_grant(&self, grant_id: &str) -> Result<StandingGrantView, ApiError> {
        validate_non_empty("standing grant ID", grant_id)?;
        self.send_empty(Method::DELETE, &["api", "supervisor", "grants", grant_id])
            .await
    }

    /// Lists up to 100 calls that members allowed or standing grants covered.
    pub async fn supervisor_actions(&self) -> Result<SupervisorActionsView, ApiError> {
        self.get_json(&["api", "supervisor", "actions"], &[]).await
    }

    // -----------------------------------------------------------------------
    // Statistics
    // -----------------------------------------------------------------------

    /// Reads task completion statistics for `window`.
    pub async fn statistics(&self, window: StatisticsWindow) -> Result<StatisticsView, ApiError> {
        self.get_json(
            &["api", "statistics"],
            &[("window", window.as_query_str())],
        )
        .await
    }

    /// Reads run, attempt, worker utilization, and needs-attention statistics for `window`.
    pub async fn run_statistics(
        &self,
        window: StatisticsWindow,
    ) -> Result<RunStatisticsView, ApiError> {
        self.get_json(
            &["api", "statistics", "runs"],
            &[("window", window.as_query_str())],
        )
        .await
    }

    // -----------------------------------------------------------------------
    // Configuration History, Writes & GitHub Discovery
    // -----------------------------------------------------------------------

    /// Lists repositories available to the instance's GitHub App installation.
    pub async fn configuration_repositories(&self) -> Result<Vec<String>, ApiError> {
        self.get_json(&["api", "configuration", "repositories"], &[])
            .await
    }

    /// Reads live GitHub labels for `repository` (`owner/repo`, percent-encoded in the path).
    pub async fn configuration_labels(
        &self,
        repository: &str,
    ) -> Result<Vec<RepositoryLabelView>, ApiError> {
        let _ = split_repository(repository)?;
        self.get_json(&["api", "configuration", "labels", repository], &[])
            .await
    }

    /// Reads a newest-first page of configuration revisions, optionally filtered by project,
    /// entity kind, entity identifier, exclusive `before` cursor, and `limit`.
    pub async fn configuration_revisions(
        &self,
        project: Option<&str>,
        kind: Option<&str>,
        identifier: Option<&str>,
        before: Option<u64>,
        limit: Option<u32>,
    ) -> Result<ConfigurationRevisionPage, ApiError> {
        let before_s = before.map(|n| n.to_string());
        let limit_s = limit.map(|n| n.to_string());
        let mut query: Vec<(&str, &str)> = Vec::new();
        if let Some(p) = project.filter(|v| !v.trim().is_empty()) {
            query.push(("project", p));
        }
        if let Some(k) = kind.filter(|v| !v.trim().is_empty()) {
            query.push(("kind", k));
        }
        if let Some(id) = identifier.filter(|v| !v.trim().is_empty()) {
            query.push(("identifier", id));
        }
        if let Some(ref b) = before_s {
            query.push(("before", b.as_str()));
        }
        if let Some(ref l) = limit_s {
            query.push(("limit", l.as_str()));
        }
        self.get_json(&["api", "configuration", "revisions"], &query)
            .await
    }

    /// Reads a single configuration revision with before/after entity values, rendered file texts,
    /// and revert capability, optionally scoped to `project`.
    pub async fn configuration_revision(
        &self,
        number: u64,
        project: Option<&str>,
    ) -> Result<ConfigurationRevisionDetailView, ApiError> {
        let num = number.to_string();
        let query: Vec<(&str, &str)> = project
            .filter(|p| !p.trim().is_empty())
            .map(|p| ("project", p))
            .into_iter()
            .collect();
        self.get_json(&["api", "configuration", "revisions", &num], &query)
            .await
    }

    /// Reverts a configuration revision using optimistic concurrency checking.
    pub async fn revert_configuration_revision(
        &self,
        number: u64,
        write: &ConfigurationWrite,
    ) -> Result<ConfigurationRevisionView, ApiError> {
        let num = number.to_string();
        self.send_json(
            Method::POST,
            &["api", "configuration", "revisions", &num, "revert"],
            write,
        )
        .await
    }

    /// Lists in-flight configuration saves and their current step.
    pub async fn configuration_writes(&self) -> Result<Vec<ConfigurationWriteProgress>, ApiError> {
        self.get_json(&["api", "configuration", "writes"], &[])
            .await
    }

    // -----------------------------------------------------------------------
    // Workers
    // -----------------------------------------------------------------------

    /// Reads configured and draining removed workers with current slot usage and preflights.
    pub async fn workers(&self) -> Result<WorkersResponse, ApiError> {
        self.get_json(&["api", "workers"], &[]).await
    }

    /// Runs an on-demand preflight check for one idle worker.
    pub async fn run_worker_preflight(&self, worker: &str) -> Result<WorkerPreflightView, ApiError> {
        validate_non_empty("worker name", worker)?;
        self.send_empty(Method::POST, &["api", "workers", worker, "preflight"])
            .await
    }

    /// Discards a removed worker after its running attempts have ended.
    pub async fn discard_worker_leftovers(&self, worker: &str) -> Result<OkResponse, ApiError> {
        validate_non_empty("worker name", worker)?;
        self.send_empty(
            Method::POST,
            &["api", "workers", worker, "discard-leftovers"],
        )
        .await
    }

    // -----------------------------------------------------------------------
    // Upgrades
    // -----------------------------------------------------------------------

    /// Reads the running release, available release, and upgrade progress.
    pub async fn upgrade(&self) -> Result<UpgradeView, ApiError> {
        self.get_json(&["api", "upgrade"], &[]).await
    }

    /// Requests a server upgrade (`timing: "idle" | "now"`, optional `version`).
    pub async fn start_upgrade(&self, req: &UpgradeRequest) -> Result<OkResponse, ApiError> {
        self.send_json(Method::POST, &["api", "upgrade"], req).await
    }

    /// Cancels a pending upgrade waiting for running attempts to drain.
    pub async fn cancel_upgrade(&self) -> Result<OkResponse, ApiError> {
        self.send_empty(Method::DELETE, &["api", "upgrade"]).await
    }

    // -----------------------------------------------------------------------
    // Session, Members, GitHub Identity & Tokens
    // -----------------------------------------------------------------------

    /// Reads sign-in availability and optional public UI origin from `GET /api/auth/info`.
    pub async fn auth_info(&self) -> Result<AuthInfoView, ApiError> {
        self.get_public(&["api", "auth", "info"]).await
    }

    /// Starts a browser PKCE app authorization request via `POST /api/auth/app/requests`.
    ///
    /// Attaches `Authorization: Bearer` only when the client holds a token (for example, the local
    /// admin token during first-member GitHub App enrollment); omits `Authorization` in
    /// [`AuthMode::Public`](crate::api::client::AuthMode::Public).
    pub async fn create_app_auth_request(
        &self,
        payload: &AppAuthRequestPayload,
    ) -> Result<AppAuthRequestResponse, ApiError> {
        self.send_json_optional_auth(Method::POST, &["api", "auth", "app", "requests"], payload)
            .await
    }

    /// Exchanges a one-time PKCE authorization code and verifier for a member device token via
    /// `POST /api/auth/app/token`.
    pub async fn exchange_app_auth_token(
        &self,
        payload: &AppAuthTokenPayload,
    ) -> Result<AppAuthTokenResponse, ApiError> {
        self.post_public(&["api", "auth", "app", "token"], payload)
            .await
    }

    /// Reads the current authenticated session, effective permissions, and operation ceiling.
    pub async fn session(&self) -> Result<AuthSessionResponse, ApiError> {
        self.get_json(&["api", "auth", "session"], &[]).await
    }

    /// Revokes the active credential on the server and clears local cached member session state
    /// when the sign-out request succeeds.
    pub async fn sign_out(&self) -> Result<OkResponse, ApiError> {
        let res: Result<OkResponse, ApiError> = self
            .send_empty_no_retry(Method::POST, &["api", "auth", "sign-out"])
            .await;
        if res.is_ok() {
            self.clear_member_session();
        }
        res
    }

    /// Lists enrolled instance members.
    pub async fn members(&self) -> Result<Vec<MemberView>, ApiError> {
        self.get_json(&["api", "members"], &[]).await
    }

    /// Enrolls a GitHub user as an instance member.
    pub async fn add_member(&self, req: &AddMemberRequest) -> Result<OkResponse, ApiError> {
        self.send_json(Method::POST, &["api", "members"], req).await
    }

    /// Removes an enrolled member by numeric GitHub user ID.
    pub async fn remove_member(&self, id: u64) -> Result<OkResponse, ApiError> {
        let id_s = id.to_string();
        self.send_empty(Method::DELETE, &["api", "members", &id_s])
            .await
    }

    /// Reads how the instance acts on GitHub (GitHub App or personal identity).
    pub async fn github_identity(&self) -> Result<GitHubIdentityView, ApiError> {
        self.get_json(&["api", "github"], &[]).await
    }

    /// Lists the current member's active device tokens and browser sessions.
    pub async fn tokens(&self) -> Result<Vec<InstanceTokenView>, ApiError> {
        self.get_json(&["api", "tokens"], &[]).await
    }

    /// Creates a scoped device token and returns its secret once.
    pub async fn create_token(
        &self,
        req: &CreateTokenRequest,
    ) -> Result<CreatedTokenResponse, ApiError> {
        self.send_json(Method::POST, &["api", "tokens"], req).await
    }

    /// Updates a device token's scope ceiling and optional operation ceiling.
    pub async fn set_token_scopes(
        &self,
        id: &str,
        req: &SetTokenScopesRequest,
    ) -> Result<OkResponse, ApiError> {
        validate_non_empty("token ID", id)?;
        self.send_json(Method::PUT, &["api", "tokens", id, "scopes"], req)
            .await
    }

    /// Revokes one of the current member's device tokens or browser sessions.
    pub async fn revoke_token(&self, id: &str) -> Result<OkResponse, ApiError> {
        validate_non_empty("token ID", id)?;
        self.send_empty(Method::DELETE, &["api", "tokens", id])
            .await
    }

    // -----------------------------------------------------------------------
    // Setup & Providers
    // -----------------------------------------------------------------------

    pub async fn setup_state(&self) -> Result<SetupStateView, ApiError> {
        self.get_json(&["api", "setup"], &[]).await
    }

    pub async fn save_setup_identity(
        &self,
        identity: &str,
    ) -> Result<SetupIdentityOutcome, ApiError> {
        self.send_json(
            Method::POST,
            &["api", "setup", "identity"],
            &SaveSetupIdentityRequest {
                identity: identity.to_owned(),
            },
        )
        .await
    }

    /// Alias for [`Self::save_setup_identity`] returning the structured [`SetupIdentityOutcome`].
    pub async fn save_setup_identity_outcome(
        &self,
        identity: &str,
    ) -> Result<SetupIdentityOutcome, ApiError> {
        self.save_setup_identity(identity).await
    }

    /// Prepares a GitHub App manifest form and optional cookie-free browser start URL via
    /// `POST /api/setup/manifest`.
    pub async fn create_setup_manifest(
        &self,
        payload: &SetupManifestRequest,
    ) -> Result<SetupManifestResponse, ApiError> {
        self.send_json(Method::POST, &["api", "setup", "manifest"], payload)
            .await
    }

    pub async fn activate_setup(&self) -> Result<OkResponse, ApiError> {
        self.send_empty(Method::POST, &["api", "setup", "activate"])
            .await
    }

    pub async fn setup_runtime_ready(&self) -> Result<bool, ApiError> {
        let resp: SetupRuntimeResponse = self
            .get_json(&["api", "setup", "runtime"], &[])
            .await?;
        Ok(resp.ready)
    }

    pub async fn providers(&self) -> Result<ProviderStatusView, ApiError> {
        self.get_json(&["api", "providers"], &[]).await
    }

    pub async fn save_provider_key(
        &self,
        target: &str,
        provider: &str,
        key: &str,
    ) -> Result<OkResponse, ApiError> {
        self.send_json(
            Method::PUT,
            &["api", "providers", "key"],
            &SaveProviderKeyRequest {
                target: target.to_owned(),
                provider: provider.to_owned(),
                key: key.to_owned(),
            },
        )
        .await
    }

    pub async fn start_provider_login(
        &self,
        target: &str,
        provider: &str,
    ) -> Result<ProviderLoginView, ApiError> {
        self.send_json(
            Method::POST,
            &["api", "providers", "login"],
            &StartProviderLoginRequest {
                target: target.to_owned(),
                provider: provider.to_owned(),
            },
        )
        .await
    }

    pub async fn submit_provider_code(&self, id: &str, code: &str) -> Result<OkResponse, ApiError> {
        self.send_json(
            Method::POST,
            &["api", "providers", "code"],
            &SubmitProviderCodeRequest {
                id: id.to_owned(),
                code: code.to_owned(),
            },
        )
        .await
    }

    pub async fn cancel_provider_login(&self, id: &str) -> Result<OkResponse, ApiError> {
        self.send_empty(Method::DELETE, &["api", "providers", "login", id])
            .await
    }

    pub async fn disconnect_provider(
        &self,
        target: &str,
        provider: &str,
    ) -> Result<OkResponse, ApiError> {
        self.send_json(
            Method::POST,
            &["api", "providers", "disconnect"],
            &DisconnectProviderRequest {
                target: target.to_owned(),
                provider: provider.to_owned(),
            },
        )
        .await
    }
}

fn validate_non_empty(label: &str, value: &str) -> Result<(), ApiError> {
    if value.trim().is_empty() {
        return Err(ApiError::InvalidParameter(format!(
            "{label} must be non-empty"
        )));
    }
    Ok(())
}

fn validate_entity_params(kind: &str, identifier: &str) -> Result<(), ApiError> {
    if kind.trim().is_empty() {
        return Err(ApiError::InvalidParameter(
            "configuration entity kind must be non-empty".to_owned(),
        ));
    }
    if identifier.trim().is_empty() {
        return Err(ApiError::InvalidParameter(
            "configuration entity identifier must be non-empty".to_owned(),
        ));
    }
    Ok(())
}

fn is_valid_blob_sha(sha: &str) -> bool {
    (sha.len() == 40 || sha.len() == 64)
        && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_run_output_params(run_id: &str, name: &str) -> Result<(), ApiError> {
    if run_id.trim().is_empty() {
        return Err(ApiError::InvalidParameter(
            "run ID must be non-empty".to_owned(),
        ));
    }
    if name.trim().is_empty() {
        return Err(ApiError::InvalidParameter(
            "output name must be non-empty".to_owned(),
        ));
    }
    Ok(())
}
