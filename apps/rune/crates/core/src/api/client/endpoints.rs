//! HTTP endpoint methods on [`UsineClient`].

use reqwest::Method;
use serde_json::{Map, Value};

use crate::api::client::{ApiError, UsineClient, split_repository};
use crate::api::types::{
    AddMemberRequest, AnswerPermissionRequest, ApiVersions, AppAuthRequestPayload,
    AppAuthRequestResponse, AppAuthTokenPayload, AppAuthTokenResponse, AttemptPayloadRequest,
    AttentionKeyRequest, AttentionView, AuthInfoView, AuthSessionResponse,
    ConfigurationCapabilitiesView, ConfigurationDraft, ConfigurationDraftView, ConfigurationEntityView, ConfigurationHeadResponse,
    ConfigurationReplacement, ConfigurationRevisionDetailView, ConfigurationRevisionPage,
    ConfigurationRevisionView, ConfigurationView, ConfigurationWrite, ConfigurationWriteProgress,
    ConversationAnchorPayload, ConversationEventsResponse, ConversationListEntry,
    ConversationListResponse, ConversationScopePayload, ConversationStatusView, ConversationView,
    CreateConversationRequest, CreateIssuePayload, CreateTokenRequest, CreatedIssue,
    CreatedTokenResponse, CycleBudgetResetRequest, CycleBudgetResetView, DeskView,
    DisconnectProviderRequest, EditAndRetryRequest, FactoryOverview, FileChangesScope,
    FileChangesView, GitHubIdentityView, InstanceTokenView, InterveneRequest, InterventionTarget,
    ItemView, LaneItemsPage, LaneMoveRequest, LoopCheckResponse, LoopDraftRequest,
    LoopPreviewRequest, LoopPreviewResponse, MarkReadRequest, MemberView, MergePullRequest,
    Message, OkResponse, OperationCallRequest, OperatorActionPayload, PermissionRequestView,
    PickOutcomeRequest, PluginOperationView, PluginPreflightView, PluginsView, ProjectView,
    ProviderLoginView, ProviderStatusView, PullRequestMergeCheckView, PullRequestMergedView,
    RepositoryLabelView, RunAgainResult, RunDetailView, RunGitHubChangesView, RunStatisticsView,
    RunTextPageView, SaveProviderKeyRequest, SaveSetupIdentityRequest, SendMessageRequest,
    SetTokenScopesRequest, SetupIdentityOutcome, SetupManifestRequest, SetupManifestResponse,
    SetupRuntimeResponse, SetupStateView, StandingGrantView, StandingGrantsView,
    StartProviderLoginRequest, StatisticsView, StatisticsWindow, SubmitProviderCodeRequest,
    SupervisorActionsView, TaskDetailView, TaskRunsPageView, TaskView, TurnView, UpgradeRequest,
    UpgradeView, WorkerPreflightView, WorkersResponse,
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

    pub async fn create_issue(
        &self,
        project: &str,
        draft: &CreateIssuePayload,
    ) -> Result<CreatedIssue, ApiError> {
        self.send_json(Method::POST, &["api", "projects", project, "issues"], draft)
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
            InterveneKind::ReturnAnswer => OperatorActionPayload::ReturnAnswer,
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

    pub async fn configuration_template(
        &self,
        kind: &str,
        identifier: &str,
    ) -> Result<ConfigurationDraftView, ApiError> {
        validate_entity_params(kind, identifier)?;
        self.get_json(&["api", "configuration", "templates", kind, identifier], &[]).await
    }

    pub async fn configuration_draft(
        &self,
        kind: &str,
        identifier: &str,
        draft: &ConfigurationDraft,
    ) -> Result<ConfigurationDraftView, ApiError> {
        validate_entity_params(kind, identifier)?;
        self.send_json(
            Method::POST,
            &["api", "configuration", "entities", kind, identifier, "draft"],
            draft,
        ).await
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

}

mod operator;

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
