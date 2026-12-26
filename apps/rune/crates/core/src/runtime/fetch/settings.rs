use super::*;

/// Changes listed beside an open entity.
const RECENT_REVISIONS: u32 = 3;

impl FetchCtx {
    pub async fn fetch_setup(&self) -> bool {
        self.emit(BackendEvent::SetupReading);
        match self.client.setup_state().await {
            Ok(setup) => {
                let tag = setup.tag().to_owned();
                let (providers, runtime) =
                    tokio::join!(self.client.providers(), self.client.setup_runtime_ready());
                let runtime_running = match runtime {
                    Ok(running) => Some(running),
                    Err(err) => {
                        self.observe_api_error(&err);
                        warn!(error = %err, "Failed to fetch /api/setup/runtime");
                        None
                    }
                };
                let providers = match providers {
                    Ok(p) => {
                        self.send_internal(InternalEvent::ProviderLoginsActive {
                            generation: self.my_gen,
                            active: p.has_in_progress_login(),
                        });
                        Some(p)
                    }
                    Err(err) => {
                        self.observe_api_error(&err);
                        debug!(error = %err, "Provider status unavailable during setup read");
                        self.send_internal(InternalEvent::ProviderLoginsActive {
                            generation: self.my_gen,
                            active: false,
                        });
                        None
                    }
                };
                self.send_internal(InternalEvent::SetupStateObserved {
                    generation: self.my_gen,
                    tag,
                    can_activate: setup.can_activate(),
                    runtime_running,
                });
                let complete = providers.is_some() && runtime_running.is_some();
                self.emit(BackendEvent::SetupLoaded {
                    setup,
                    providers,
                    runtime_running,
                });
                complete
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/setup");
                self.emit(BackendEvent::SetupLoadFailed(err.to_string()));
                false
            }
        }
    }

    pub async fn fetch_providers(&self) {
        let result = match self.client.providers().await {
            Ok(providers) => {
                self.send_internal(InternalEvent::ProviderLoginsActive {
                    generation: self.my_gen,
                    active: providers.has_in_progress_login(),
                });
                Ok(providers)
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/providers");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::ProvidersLoaded(result));
    }

    pub async fn fetch_session(&self) {
        match self.client.session().await {
            Ok(session) => self.emit(BackendEvent::SessionLoaded(session)),
            Err(err) => {
                self.observe_api_error(&err);
                debug!(error = %err, "Failed to fetch /api/auth/session");
            }
        }
    }

    pub async fn fetch_statistics(&self, window: StatisticsWindow) -> bool {
        let result = match self
            .reads
            .statistics
            .get(window)
            .await
            .refresh(async |tag| self.client.statistics_conditional(window, tag).await)
            .await
        {
            Ok(None) => {
                info!(slot = "Statistics", ?window, status = 304, "Read unchanged");
                return true;
            }
            Ok(Some(stats)) => Ok(stats),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(window = window.as_query_str(), error = %err, "Failed to fetch /api/statistics");
                Err(err.to_string())
            }
        };
        let success = result.is_ok();
        self.emit(BackendEvent::StatisticsLoaded { window, result });
        success
    }

    pub async fn fetch_run_statistics(&self, window: StatisticsWindow) -> bool {
        let result = match self
            .reads
            .run_statistics
            .get(window)
            .await
            .refresh(async |tag| self.client.run_statistics_conditional(window, tag).await)
            .await
        {
            Ok(None) => {
                info!(
                    slot = "RunStatistics",
                    ?window,
                    status = 304,
                    "Read unchanged"
                );
                return true;
            }
            Ok(Some(stats)) => Ok(stats),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(window = window.as_query_str(), error = %err, "Failed to fetch /api/statistics/runs");
                Err(err.to_string())
            }
        };
        let success = result.is_ok();
        self.emit(BackendEvent::RunStatisticsLoaded { window, result });
        success
    }

    pub async fn fetch_configuration_entity(&self, kind: String, identifier: String) {
        let result = match self.client.configuration_entity(&kind, &identifier).await {
            Ok(entity) => Ok(entity),
            Err(err) => {
                warn!(kind = %kind, identifier = %identifier, error = %err, "Failed to fetch configuration entity");
                Err(err.to_string())
            }
        };
        let loaded = result
            .as_ref()
            .ok()
            .map(|entity| (entity.key.clone(), entity.number));
        self.emit(BackendEvent::ConfigurationEntityLoaded {
            kind,
            identifier,
            result,
        });

        let Some((key, head)) = loaded else { return };
        match self
            .client
            .configuration_revisions(
                None,
                Some(&key.kind),
                Some(&key.identifier),
                None,
                Some(RECENT_REVISIONS),
            )
            .await
        {
            Ok(page) => {
                self.emit(BackendEvent::EntityRevisionsLoaded(
                    crate::commands::EntityRevisions {
                        key,
                        head,
                        revisions: page.revisions,
                    },
                ));
            }
            Err(err) => {
                warn!(entity = %key.as_key_string(), error = %err, "Failed to fetch recent configuration revisions")
            }
        }
    }

    pub async fn probe_configuration_entity(&self, kind: String, identifier: String) {
        let result = match self.client.configuration_entity(&kind, &identifier).await {
            Ok(entity) => Ok(ConfigurationEntityProbe::Exists(Box::new(entity))),
            Err(ApiError::Http { status: 404, .. }) => match self.client.configuration_head().await
            {
                Ok(head) => self
                    .client
                    .configuration_template(&kind, &identifier)
                    .await
                    .map(|template| ConfigurationEntityProbe::Available {
                        head: head.number,
                        template: Box::new(template),
                    })
                    .map_err(|err| err.to_string()),
                Err(err) => Err(err.to_string()),
            },
            Err(err) => Err(err.to_string()),
        };
        self.emit(BackendEvent::ConfigurationEntityProbed {
            kind,
            identifier,
            result,
        });
    }

    pub async fn poll_configuration_writes(&self) {
        match self.client.configuration_writes().await {
            Ok(writes) => self.emit(BackendEvent::ConfigurationWritesLoaded(writes)),
            Err(err) => debug!(error = %err, "Failed to poll /api/configuration/writes"),
        }
    }

    pub async fn fetch_configuration_revisions(
        &self,
        project: Option<String>,
        kind: Option<String>,
        identifier: Option<String>,
        before: Option<u64>,
    ) {
        let result = match self
            .client
            .configuration_revisions(
                project.as_deref(),
                kind.as_deref(),
                identifier.as_deref(),
                before,
                Some(50),
            )
            .await
        {
            Ok(page) => Ok(page),
            Err(err) => {
                warn!(error = %err, "Failed to fetch /api/configuration/revisions");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::ConfigurationRevisionsLoaded {
            project,
            kind,
            identifier,
            before,
            result,
        });
    }

    pub async fn fetch_configuration_revision(&self, number: u64, project: Option<&str>) {
        let result = match self.client.configuration_revision(number, project).await {
            Ok(rev) => Ok(rev),
            Err(err) => {
                warn!(revision = number, error = %err, "Failed to fetch configuration revision");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::ConfigurationRevisionLoaded { number, result });
    }

    pub async fn fetch_configuration_repositories(&self) {
        let result = match self.client.configuration_repositories().await {
            Ok(repos) => Ok(repos),
            Err(err) => {
                warn!(error = %err, "Failed to fetch /api/configuration/repositories");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::ConfigurationRepositoriesLoaded(result));
    }

    pub async fn fetch_repository_labels(&self, repository: String) {
        let result = match self.client.configuration_labels(&repository).await {
            Ok(labels) => Ok(labels),
            Err(err) => {
                warn!(repository = %repository, error = %err, "Failed to fetch repository labels");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::RepositoryLabelsLoaded { repository, result });
    }

    pub async fn fetch_workers(&self) {
        let result = match self.client.workers().await {
            Ok(workers) => Ok(workers),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/workers");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::WorkersLoaded(result));
    }

    pub async fn fetch_computers(&self) -> bool {
        let result = self.client.computers().await;
        if let Err(err) = &result {
            self.observe_api_error(err);
            debug!(error = %err, "Failed to fetch /api/computers");
        }
        let loaded = result.is_ok();
        self.emit(BackendEvent::ComputersLoaded(result.map_err(|err| {
            // An instance from before computers has no such operation.
            ReadError::from_status(&err, 404)
        })));
        loaded
    }

    pub async fn fetch_members(&self) {
        let _ = self.ensure_member_session().await;
        let result = match self.client.members().await {
            Ok(members) => Ok(members),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/members");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::MembersLoaded(result));
    }

    pub async fn fetch_github_identity(&self) {
        let result = match self.client.github_identity().await {
            Ok(identity) => Ok(identity),
            Err(err) => {
                self.observe_api_error(&err);
                debug!(error = %err, "Failed to fetch /api/github");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::GitHubIdentityLoaded(result));
    }

    pub async fn fetch_upgrade(&self) {
        let result = match self.client.upgrade().await {
            Ok(upgrade) => Ok(upgrade),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/upgrade");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::UpgradeLoaded(result));
    }

    pub async fn fetch_supervisor_grants(&self) {
        let _ = self.ensure_member_session().await;
        let result = match self.client.supervisor_grants().await {
            Ok(grants) => Ok(grants),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/supervisor/grants");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::SupervisorGrantsLoaded(result));
    }

    pub async fn fetch_supervisor_actions(&self) {
        let _ = self.ensure_member_session().await;
        let result = match self.client.supervisor_actions().await {
            Ok(actions) => Ok(actions),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/supervisor/actions");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::SupervisorActionsLoaded(result));
    }

    pub async fn fetch_tokens(&self) {
        let _ = self.ensure_member_session().await;
        let result = match self.client.tokens().await {
            Ok(tokens) => Ok(tokens),
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/tokens");
                Err(err.to_string())
            }
        };
        self.emit(BackendEvent::TokensLoaded(result));
    }
}
