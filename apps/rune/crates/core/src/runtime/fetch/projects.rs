use super::*;
use crate::api::types::ConfigurationEntityKey;

impl FetchCtx {
    pub async fn fetch_desk(&self) -> bool {
        let start = self.read_start();
        match self
            .reads
            .desk
            .refresh(async |tag| self.client.desk_conditional(tag).await)
            .await
        {
            Ok(None) => info!(slot = "Desk", status = 304, "Read unchanged"),
            Ok(Some(desk)) => {
                if !self.emit_read(start, "Desk", BackendEvent::DeskLoaded(desk)) {
                    self.reads.desk.clear().await;
                }
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/desk");
                self.emit(BackendEvent::DeskLoadFailed(err.to_string()));
                return false;
            }
        }
        true
    }

    pub async fn fetch_project_for_view(&self, project: &str, full: bool) -> bool {
        let result = self
            .reads
            .projects
            .get((project.to_owned(), full))
            .await
            .refresh(async |tag| {
                if full {
                    self.client.project_full_conditional(project, tag).await
                } else {
                    self.client.project_conditional(project, tag).await
                }
            })
            .await;
        match result {
            Ok(None) => info!(
                slot = "Project",
                project,
                full,
                status = 304,
                "Read unchanged"
            ),
            Ok(Some(view)) if full => self.emit(BackendEvent::ProjectFullLoaded(view)),
            Ok(Some(view)) => self.emit(BackendEvent::ProjectLoaded(view)),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(project, full, error = %err, "Failed to fetch project");
                self.emit(BackendEvent::ProjectLoadFailed {
                    project: project.to_owned(),
                    full,
                    error: ReadError::from_api(&err, "usine.project_not_found"),
                });
                return false;
            }
        }
        true
    }

    pub async fn fetch_folded_lane(&self, project: &str, lane: &str, offset: u64) -> bool {
        match self.client.lane_items(project, lane, offset).await {
            Ok(page) => self.emit(BackendEvent::FoldedLaneLoaded {
                project: project.to_owned(),
                lane: lane.to_owned(),
                offset,
                items: page.items,
                next_offset: page.next_offset,
            }),
            Err(err) => {
                warn!(
                    project = %project,
                    lane = %lane,
                    offset,
                    error = %err,
                    "Failed to fetch folded lane items"
                );
                self.emit(BackendEvent::FoldedLaneLoadFailed {
                    project: project.to_owned(),
                    lane: lane.to_owned(),
                    offset,
                    error: err.to_string(),
                });
                return false;
            }
        }
        true
    }

    pub async fn fetch_task_run_history(&self, repository: String, number: u64) {
        let result = match self.client.task_full(&repository, number).await {
            Ok(task) => Ok(task.runs),
            Err(err) => {
                warn!(
                    repository = %repository,
                    number,
                    error = %err,
                    "Failed to fetch full task run history"
                );
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::TaskRunHistoryLoaded {
            repository,
            number,
            result,
        });
    }

    /// Reads the models and options to suggest. Without them, a form still accepts any text, so an
    /// instance that doesn't have them is no failure of the page.
    async fn fetch_models(&self) {
        let read = self
            .reads
            .models
            .refresh(async |tag| self.client.configuration_models_conditional(tag).await);
        match read.await {
            Ok(None) => info!(slot = "Models", status = 304, "Read unchanged"),
            Ok(Some(catalog)) => self.emit(BackendEvent::ModelCatalogLoaded(catalog)),
            Err(error) => {
                warn!(%error, "Failed to read the models to suggest");
                self.emit(BackendEvent::ModelCatalogLoadFailed);
            }
        }
    }

    pub async fn fetch_capabilities(&self) -> bool {
        let capabilities = self.reads.capabilities.refresh(async |tag| {
            self.client
                .configuration_capabilities_conditional(tag)
                .await
        });
        match tokio::join!(capabilities, self.fetch_models()).0 {
            Ok(None) => info!(slot = "Capabilities", status = 304, "Read unchanged"),
            Ok(Some(caps)) => self.emit(BackendEvent::CapabilitiesLoaded(caps)),
            Err(err) => {
                debug!(error = %err, "Failed to fetch /api/configuration/capabilities");
                self.emit(BackendEvent::CapabilitiesLoadFailed(err.to_string()));
                return false;
            }
        }
        true
    }

    pub async fn fetch_agents(&self) {
        match self.client.agents().await {
            Ok(agents) => self.emit(BackendEvent::AgentsLoaded(agents)),
            Err(err) => {
                debug!(error = %err, "Failed to fetch /api/agents");
                self.emit(BackendEvent::AgentsLoadFailed(err.to_string()));
            }
        }
    }

    pub async fn fetch_task_runs_page(&self, key: TaskKey, offset: u64) {
        let result = match self
            .client
            .task_runs_page(&key.repository, key.number, offset)
            .await
        {
            Ok(page) => Ok(page),
            Err(err) => {
                warn!(
                    repository = %key.repository,
                    number = key.number,
                    offset,
                    error = %err,
                    "Failed to fetch task runs page"
                );
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::TaskRunsPageLoaded {
            key,
            offset,
            result,
        });
    }

    pub async fn fetch_pull_request_files(&self, project: String, comparison: FileComparison) {
        let FileComparison {
            repository,
            pull_number,
            scope,
            base,
            head,
            ..
        } = &comparison;
        let (result, stale_head) = match self
            .client
            .pull_request_files(&project, repository, *pull_number, *scope, base, head)
            .await
        {
            Ok(files) => (Ok(files), false),
            Err(err) => {
                let stale = matches!(
                    &err,
                    ApiError::Http { status: 409, code, .. }
                        if code.as_deref().is_none_or(|c| {
                            c == "code_host.pull_request_files_changed"
                                || c == "PullRequestFilesChangedError"
                        })
                );
                warn!(
                    project = %project,
                    repository = %repository,
                    pull_number,
                    stale_head = stale,
                    error = %err,
                    "Failed to fetch pull request files"
                );
                (Err(err.to_string()), stale)
            }
        };
        self.emit(BackendEvent::PullRequestFilesLoaded {
            comparison,
            result,
            stale_head,
        });
    }

    pub async fn fetch_run(&self, run_id: &str, tail_after: Option<u64>) -> bool {
        fetch_run_with(
            Arc::clone(&self.client),
            Arc::clone(&self.sink),
            Arc::clone(&self.generation),
            self.my_gen,
            self.internal_tx.clone(),
            run_id,
            tail_after,
        )
        .await
    }

    pub async fn fetch_run_github_changes(&self, run_id: &str) {
        let result = match self.client.run_github_changes(run_id).await {
            Ok(changes) => Ok(changes),
            Err(err) => {
                debug!(run_id = %run_id, error = %err, "Failed to fetch run GitHub changes");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::RunGitHubChangesLoaded {
            run_id: run_id.to_owned(),
            result,
        });
    }

    pub async fn fetch_run_text(&self, task: TaskKey, run_id: String, part: String) {
        let result = match self.client.run_text_all(&run_id, &part, None).await {
            Ok(text) => Ok(text),
            Err(err) => {
                warn!(run_id = %run_id, part = %part, error = %err, "Failed to fetch run text");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::RunTextLoaded {
            task,
            run_id,
            part,
            result,
        });
    }

    pub async fn fetch_step_output(&self, task: TaskKey, run_id: String, name: String) {
        let (result, pruned) = match self.client.step_output(&run_id, &name).await {
            Ok(value) => (Ok(value), false),
            Err(err) => {
                let is_pruned = matches!(&err, ApiError::Http { status: 410, .. });
                warn!(
                    run_id = %run_id,
                    output = %name,
                    pruned = is_pruned,
                    error = %err,
                    "Failed to fetch step output"
                );
                (Err(err.to_string()), is_pruned)
            }
        };
        self.emit(BackendEvent::StepOutputLoaded {
            task,
            run_id,
            name,
            result,
            pruned,
        });
    }

    pub async fn fetch_project_blob(
        &self,
        task: TaskKey,
        project: String,
        repository: String,
        sha: String,
    ) {
        let result = match self.client.project_blob(&project, &repository, &sha).await {
            Ok(text) => Ok(text),
            Err(err) => {
                warn!(
                    project = %project,
                    repository = %repository,
                    sha = %sha,
                    error = %err,
                    "Failed to fetch project blob"
                );
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::ProjectBlobLoaded { task, sha, result });
    }

    pub async fn fetch_walkthrough_review(&self, run_id: String, name: String, read: u64) {
        let _ = self.ensure_member_session().await;
        let result = match self.client.walkthrough_review(&run_id, &name).await {
            Ok(review) => Ok(review),
            Err(err) => {
                warn!(
                    run_id = %run_id,
                    output = %name,
                    error = %err,
                    "Failed to fetch walkthrough review marks"
                );
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::WalkthroughReviewLoaded {
            run_id,
            name,
            read,
            result,
        });
    }

    pub async fn fetch_run_earlier(&self, run_id: &str, attempt_id: &str, before: u64) {
        match self.client.run_earlier(run_id, attempt_id, before).await {
            Ok(detail) => self.emit(BackendEvent::RunLoaded {
                detail,
                append_tail: false,
                prepend_earlier: true,
                earlier_attempt_id: Some(attempt_id.to_owned()),
            }),
            Err(err) => {
                warn!(
                    run_id = %run_id,
                    attempt_id = %attempt_id,
                    before,
                    error = %err,
                    "Failed to load earlier transcript page"
                );
                self.emit(BackendEvent::EarlierTranscriptFailed {
                    run_id: run_id.to_owned(),
                    attempt_id: attempt_id.to_owned(),
                    before,
                    error: err.to_string(),
                });
            }
        }
    }

    pub async fn fetch_configuration(&self) -> bool {
        match self
            .reads
            .configuration
            .refresh(async |tag| self.client.configuration_conditional(tag).await)
            .await
        {
            Ok(None) => info!(slot = "Configuration", status = 304, "Read unchanged"),
            Ok(Some(config)) => self.emit(BackendEvent::ConfigurationLoaded(config)),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/configuration");
                self.emit(BackendEvent::ConfigurationLoadFailed(err.to_string()));
                return false;
            }
        }
        true
    }

    /// Loads configuration, head revision, project entity, and every non-schedule loop entity
    /// belonging to `project`.
    pub async fn fetch_flow_project(&self, project: &str) {
        let config = match self
            .reads
            .configuration
            .refresh(async |tag| self.client.configuration_conditional(tag).await)
            .await
        {
            Ok(None) => {
                info!(
                    slot = "FlowProject",
                    project,
                    status = 304,
                    "Configuration unchanged"
                );
                let Some(config) = self.reads.configuration.value().await else {
                    return;
                };
                config
            }
            Ok(Some(config)) => {
                self.emit(BackendEvent::ConfigurationLoaded(config.clone()));
                config
            }
            Err(err) => {
                warn!(project = %project, error = %err, "Failed to fetch /api/configuration for flow view");
                self.emit(BackendEvent::ConfigurationLoadFailed(err.to_string()));
                return;
            }
        };

        let mut error = None;
        let mut head_number = match self.client.configuration_head().await {
            Ok(head) => head.number,
            Err(err) => {
                warn!(project = %project, error = %err, "Failed to fetch /api/configuration/head");
                error = Some(err.to_string());
                0
            }
        };

        let project_entity = match self.client.configuration_entity("project", project).await {
            Ok(entity) => {
                head_number = head_number.max(entity.number);
                Some(entity)
            }
            Err(err) => {
                debug!(project = %project, error = %err, "Project configuration entity unavailable");
                error = Some(err.to_string());
                None
            }
        };

        let prefix = format!("{project}/");
        let loop_names: Vec<String> = config
            .loops
            .iter()
            .filter(|lp| lp.name.starts_with(&prefix))
            .map(|lp| lp.name.clone())
            .collect();

        let fetched = join_all(loop_names.iter().map(|name| async {
            (
                name.as_str(),
                self.client.configuration_entity("loop", name).await,
            )
        }))
        .await;

        let mut loop_entities = Vec::with_capacity(fetched.len());
        for (name, res) in fetched {
            match res {
                Ok(entity) => {
                    head_number = head_number.max(entity.number);
                    loop_entities.push(entity);
                }
                Err(err) => {
                    warn!(project = %project, loop_name = %name, error = %err, "Failed to fetch loop entity for flow view");
                    error = Some(err.to_string());
                }
            }
        }

        self.emit(BackendEvent::FlowProjectLoaded {
            error,
            project: project.to_owned(),
            head_number,
            project_entity,
            loop_entities,
        });
    }

    /// Reloads a single configuration entity for the Flow view.
    pub async fn fetch_flow_entity(&self, project: &str, kind: &str, identifier: &str) {
        match self.client.configuration_entity(kind, identifier).await {
            Ok(entity) => self.emit(BackendEvent::FlowEntityReloaded {
                project: project.to_owned(),
                entity,
            }),
            Err(err) => {
                warn!(
                    project = %project,
                    kind = %kind,
                    identifier = %identifier,
                    error = %err,
                    "Failed to reload configuration entity"
                );
                self.emit(BackendEvent::FlowEntityReloadFailed {
                    project: project.to_owned(),
                    key: ConfigurationEntityKey::new(kind, identifier),
                    error: err.to_string(),
                });
            }
        }
    }

    /// Checks a loop draft without writing a revision.
    pub async fn check_loop_draft(
        &self,
        request_id: u64,
        name: String,
        value: Option<Value>,
        text: Option<String>,
    ) {
        let req = LoopDraftRequest {
            name: name.clone(),
            value,
            text,
        };
        match self.client.check_loop(&req).await {
            Ok(resp) => self.emit(BackendEvent::LoopCheckLoaded {
                request_id,
                name,
                problems: resp.problems,
                error: None,
            }),
            Err(ApiError::ConfigurationInvalid { message, problems }) => {
                let converted: Vec<ConfigProblem> =
                    problems.iter().map(|p| p.to_config_problem()).collect();
                self.emit(BackendEvent::LoopCheckLoaded {
                    request_id,
                    name,
                    problems: converted,
                    error: Some(message),
                });
            }
            Err(err) => {
                debug!(request_id, loop_name = %name, error = %err, "Loop check request failed");
                self.emit(BackendEvent::LoopCheckLoaded {
                    request_id,
                    name,
                    problems: Vec::new(),
                    error: Some(err.to_string()),
                });
            }
        }
    }

    /// Previews matching stored items and prompt rendering for a loop draft.
    ///
    /// When `value` is `None`, fetches the current stored loop entity first so schedule loops or
    /// not-yet-hydrated loops preview against their real configuration.
    pub async fn preview_loop(&self, name: String, value: Option<Value>, item_key: Option<String>) {
        let resolved_value = match value {
            Some(v) => v,
            None => match self.client.configuration_entity("loop", &name).await {
                Ok(entity) => entity.value,
                Err(err) => {
                    self.emit(BackendEvent::LoopPreviewLoaded {
                        name,
                        preview: Err(err.to_string()),
                    });
                    return;
                }
            },
        };
        let req = LoopPreviewRequest {
            name: name.clone(),
            value: resolved_value,
            item_key,
        };
        let preview = self
            .client
            .preview_loop(&req)
            .await
            .map_err(|err| err.to_string());
        self.emit(BackendEvent::LoopPreviewLoaded { name, preview });
    }
}
