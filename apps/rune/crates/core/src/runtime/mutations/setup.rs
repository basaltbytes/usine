use super::*;

impl FetchCtx {
    pub(super) async fn execute_save_setup_identity(&self, identity: &str) {
        match self.client.save_setup_identity_outcome(identity).await {
            Ok(outcome) => {
                self.emit(BackendEvent::SetupIdentityOutcomeLoaded(outcome.clone()));
                match outcome {
                    SetupIdentityOutcome::Saved => {
                        if identity == "personal" && self.client.is_local_admin_mode() {
                            match self.client.upgrade_to_member_session().await {
                                Ok(Some(login)) => {
                                    self.send_internal(InternalEvent::MemberUpgraded {
                                        generation: self.my_gen,
                                        login,
                                    });
                                }
                                Ok(None) => {
                                    debug!(
                                        "Personal identity saved without immediate member upgrade"
                                    );
                                }
                                Err(err) => {
                                    self.observe_api_error(&err);
                                    warn!(
                                        error = %err,
                                        "Failed to upgrade local admin token after personal identity save"
                                    );
                                }
                            }
                        }
                        self.finish_action("Save GitHub identity", Ok(()));
                    }
                    SetupIdentityOutcome::AccessRefused { repositories } => {
                        let details = repositories
                            .iter()
                            .map(|r| format!("{}: {}", r.repository, r.message))
                            .collect::<Vec<_>>()
                            .join("; ");
                        self.emit(BackendEvent::ActionFinished {
                            label: "Save GitHub identity".to_owned(),
                            error: Some(if details.is_empty() {
                                "Repository access refused".to_owned()
                            } else {
                                details
                            }),
                        });
                    }
                }
            }
            Err(err) => self.finish_action("Save GitHub identity", Err(err)),
        }
        self.fetch_session().await;
        self.fetch_setup().await;
        self.fetch_overview(false).await;
    }

    pub(super) async fn execute_activate_setup(&self) {
        if let Err(err) = self.client.activate_setup().await {
            self.finish_action("Activate setup", Err(err));
            return;
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        let mut ready = false;
        while tokio::time::Instant::now() < deadline && self.is_current() {
            match self.client.setup_runtime_ready().await {
                Ok(true) => {
                    ready = true;
                    break;
                }
                Ok(false) | Err(_) => {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                }
            }
        }
        if ready {
            info!("Setup activation completed and runtime reported ready");
            self.finish_action("Activate setup", Ok(()));
            self.send_internal(InternalEvent::SetupActivated {
                generation: self.my_gen,
            });
        } else {
            self.emit(BackendEvent::ActionFinished {
                label: "Activate setup".to_owned(),
                error: Some("Timed out waiting for runtime activation".to_owned()),
            });
        }
    }

    pub(super) async fn refresh_providers_for_view(&self, view: &ActiveView) {
        if view.setup_open {
            self.fetch_setup().await;
        } else {
            self.fetch_providers().await;
        }
    }

    pub(super) async fn refresh_after_configuration_write(&self, kind: &str, view: &ActiveView) {
        self.fetch_configuration().await;
        self.fetch_overview(false).await;
        self.fetch_agents().await;
        self.fetch_session().await;
        if kind == "worker" || kind == "revision" || view.is_workers_active() {
            self.fetch_workers().await;
            self.fetch_desk().await;
        }
        if kind == "plugin" || kind == "revision" || view.is_configuration_active() {
            self.fetch_plugins().await;
        }
        if kind == "plugin" || kind == "revision" {
            self.fetch_plugin_operations().await;
        }
        if view.is_history_active() || kind == "revision" {
            self.fetch_configuration_revisions(
                view.revisions_filter.project.clone(),
                view.revisions_filter.kind.clone(),
                view.revisions_filter.identifier.clone(),
                None,
            )
            .await;
        }
    }
}
