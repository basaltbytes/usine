use super::*;

impl UsineClient {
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

    /// Checks the configured registry channel without scheduling an installation.
    pub async fn check_upgrade(&self) -> Result<UpgradeView, ApiError> {
        self.send_empty(Method::POST, &["api", "upgrade", "check"]).await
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
