use std::time::Duration;

use super::*;
use crate::api::types::SetupIdentityOutcome;

impl FetchCtx {
    pub(super) async fn execute_save_setup_identity(&self, identity: &str) -> RefreshPlan {
        match self.client.save_setup_identity_outcome(identity).await {
            Ok(outcome) => {
                self.emit(BackendEvent::SetupIdentityOutcomeLoaded(outcome.clone()));
                match outcome {
                    SetupIdentityOutcome::Saved => {
                        self.finish_action("Save GitHub identity", Ok(()));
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
        RefreshPlan {
            session: true,
            setup: true,
            ..RefreshPlan::navigation()
        }
    }

    pub(super) async fn execute_activate_setup(&self) {
        if let Err(err) = self.client.activate_setup().await {
            self.finish_action("Activate setup", Err(err));
            return;
        }
        self.finish_action("Activate setup", Ok(()));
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
            self.send_internal(InternalEvent::SetupActivated {
                generation: self.my_gen,
            });
        } else {
            warn!("Timed out waiting for runtime activation");
            self.emit(BackendEvent::ErrorBanner(Some(
                "Timed out waiting for runtime activation".to_owned(),
            )));
        }
    }
}
