//! Operator mutation execution and targeted post-mutation refresh helpers.

use std::time::Duration;

use tracing::{debug, info, warn};

use crate::api::client::ApiError;
use crate::api::types::{
    AddMemberRequest, AttentionRef, ConfigurationReplacement, ConfigurationWrite,
    EditAndRetryRequest, RunAgainResult, SetupIdentityOutcome, UpgradeRequest,
};
use crate::commands::{
    AppCommand, AttentionTarget, BackendEvent, ConfigurationWriteError, ReviewOutcome,
    RunActionKind,
};
use crate::flow::{execute_flow_saves, new_save_id, summarize_save_results};
use crate::runtime::fetch::{ActiveView, FetchCtx, InternalEvent};
use crate::runtime::invalidation::RefreshPlan;
use crate::walkthrough::WalkthroughReviewState;

mod admin;
mod attachments;
mod board;
pub(super) use attachments::read_uploads;

impl RefreshPlan {
    fn navigation() -> Self {
        Self {
            overview_shell: true,
            attention: true,
            ..Self::default()
        }
    }

    fn board() -> Self {
        Self {
            project: true,
            unfolded_lanes: true,
            ..Self::navigation()
        }
    }

    fn work() -> Self {
        Self {
            desk: true,
            task: true,
            ..Self::board()
        }
    }

    fn flow() -> Self {
        Self {
            flow_project: true,
            ..Self::navigation()
        }
    }

    fn configuration_write(kind: &str, view: &ActiveView) -> Self {
        Self {
            session: true,
            configuration: true,
            agents: true,
            workers: true,
            desk: matches!(kind, "worker" | "revision") || view.is_workers_active(),
            plugins: true,
            plugin_operations: matches!(kind, "plugin" | "revision"),
            config_revisions: true,
            ..Self::navigation()
        }
    }
}

impl FetchCtx {
    pub(crate) async fn execute_mutation(&self, cmd: AppCommand, view: ActiveView) -> RefreshPlan {
        let mut plan = RefreshPlan::default();
        match cmd {
            AppCommand::DismissNeed { id, revision } => {
                let res = self.client.dismiss_need(&id, &revision).await;
                plan = self.finish_attention(
                    AttentionTarget::Entry(AttentionRef { id, revision }),
                    "Dismiss attention item",
                    res.map(|_| ()),
                );
            }
            AppCommand::UndoDismissNeed { id, revision } => {
                let res = self.client.undo_dismiss_need(&id, &revision).await;
                plan = self.finish_attention(
                    AttentionTarget::Entry(AttentionRef { id, revision }),
                    "Restore attention item",
                    res.map(|_| ()),
                );
            }
            AppCommand::ResetCycleBudget { ask_id } => {
                let res = self.client.reset_cycle_budget(&ask_id).await;
                let count = res
                    .as_ref()
                    .map_or(0, |reset| reset.replayed_ci_fix_event_ids.len());
                let label = if count == 0 {
                    "Reset cycle budget".to_owned()
                } else {
                    let noun = if count == 1 { "fix" } else { "fixes" };
                    format!("Reset cycle budget · Replayed {count} CI {noun}")
                };
                plan = self.finish_attention(
                    AttentionTarget::CycleBudget(ask_id),
                    &label,
                    res.map(|_| ()),
                );
            }
            AppCommand::CreateIssue { project, draft } => {
                if self.create_issue(project, draft).await {
                    plan = RefreshPlan::board();
                }
            }
            AppCommand::MoveItemLane {
                project,
                repository,
                number,
                item_key,
                to_lane,
            } => match self
                .client
                .move_item_lane(&repository, number, &to_lane)
                .await
            {
                Ok(_) => {
                    info!(
                        project = %project,
                        repository = %repository,
                        number,
                        to_lane = %to_lane,
                        "Moved item to lane"
                    );
                    plan = RefreshPlan::board();
                    plan.task = view
                        .task
                        .as_ref()
                        .is_some_and(|key| key.repository == repository);
                    self.emit(BackendEvent::BoardMoveFinished {
                        project,
                        item_key,
                        error: None,
                    });
                }
                Err(err) => {
                    self.observe_api_error(&err);
                    warn!(
                        project = %project,
                        repository = %repository,
                        number,
                        to_lane = %to_lane,
                        error = %err,
                        "Failed to move item to lane"
                    );
                    self.emit(BackendEvent::BoardMoveFinished {
                        project,
                        item_key,
                        error: Some(err.to_string()),
                    });
                }
            },
            AppCommand::MergePull {
                task,
                repository,
                pull_number,
                head,
                method,
            } => {
                let res = self
                    .client
                    .merge_pull(&repository, pull_number, &head, &method)
                    .await;
                if let Err(ref err) = res {
                    self.observe_api_error(err);
                }
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::MergePullFinished {
                    task,
                    pull_number,
                    error,
                });
                if res.is_ok() {
                    plan = RefreshPlan::work();
                }
            }
            AppCommand::RunAction {
                run_id,
                action:
                    RunActionKind::RunAgain {
                        task,
                        agent,
                        project,
                    },
            } => {
                plan = self
                    .run_again(
                        run_id,
                        Some(EditAndRetryRequest { task, agent }),
                        None,
                        project,
                        true,
                    )
                    .await;
            }
            AppCommand::RunAction { run_id, action } => {
                let mut label = run_action_label(&action);
                let mut result = self.client.run_action(&run_id, &action).await;
                if matches!(action, RunActionKind::Approve)
                    && result.as_ref().is_err_and(is_operation_rejected)
                {
                    info!(run_id = %run_id, "Someone else approved or ended the run");
                    label = "The run no longer waits for approval";
                    result = Ok(());
                }
                let error = match result {
                    Ok(()) => {
                        info!(action = label, run_id = %run_id, "Run action completed");
                        plan = RefreshPlan::work();
                        plan.run_tail = view.run_id.as_deref() == Some(&run_id);
                        plan.run_github_changes = plan.run_tail;
                        None
                    }
                    Err(err) => {
                        self.observe_api_error(&err);
                        warn!(action = label, run_id = %run_id, error = %err, "Run action failed");
                        Some(err.to_string())
                    }
                };
                self.finish_write(error, |error| BackendEvent::RunActionFinished {
                    run_id,
                    label: label.to_owned(),
                    error,
                });
            }
            AppCommand::RunAgainUnchanged {
                item_key,
                run_id,
                project,
                open_on_claim,
                loaded,
            } => {
                plan = self
                    .run_again(run_id, loaded, item_key, project, open_on_claim)
                    .await;
            }
            AppCommand::Intervene {
                run_id,
                attempt_id,
                target,
                action,
                review_request,
            } => {
                let clear_draft =
                    matches!(action, crate::commands::InterveneKind::OperatorMessage(_));
                let res = self
                    .client
                    .intervene(&run_id, &attempt_id, target, &action)
                    .await;
                if review_request.is_none() {
                    let error = res.as_ref().err().map(ToString::to_string);
                    self.emit(BackendEvent::InterveneFinished {
                        run_id: run_id.clone(),
                        attempt_id,
                        clear_draft,
                        error,
                    });
                }
                if res.is_ok() {
                    plan.attention = matches!(action, crate::commands::InterveneKind::ReturnAnswer);
                    plan.run_tail = view.run_id.as_deref() == Some(&run_id);
                }
                let res = res.map(|_| ());
                match review_request {
                    Some(request) => self.finish_review(request, res),
                    None => self.finish_action("Send intervention", res),
                }
            }
            AppCommand::ToggleLoopPause { loop_name, pause } => {
                let label = if pause { "Pause loop" } else { "Resume loop" };
                let res = self.client.toggle_loop_pause(&loop_name, pause).await;
                if res.is_ok() {
                    plan = RefreshPlan::work();
                    plan.configuration = true;
                }
                self.finish_action(label, res.map(|_| ()));
            }
            AppCommand::SaveFlowBatch { project, saves } => {
                let _ = self.ensure_member_session().await;
                let results = execute_flow_saves(&self.client, saves).await;
                let summary = summarize_save_results(&results);
                info!(project = %project, summary = %summary, count = results.len(), "Flow save batch finished");
                if results
                    .iter()
                    .any(|r| matches!(r.status, crate::flow::EntitySaveStatus::Saved { .. }))
                {
                    plan = RefreshPlan::flow();
                    plan.project = true;
                } else {
                    info!(%project, "Skipped flow refresh because no entity was saved");
                }
                self.emit(BackendEvent::FlowSaveFinished {
                    project: project.clone(),
                    results,
                    summary,
                });
            }
            AppCommand::CreateLoop {
                project,
                short_name,
                agent,
                item,
                message,
            } => {
                let _ = self.ensure_member_session().await;
                let full_name = if short_name.contains('/') {
                    short_name
                } else {
                    format!("{project}/{short_name}")
                };
                match self.client.configuration_head().await {
                    Ok(head) => {
                        let mut value =
                            match self.client.configuration_template("loop", &full_name).await {
                                Ok(draft) if draft.value.is_object() => draft.value,
                                result => {
                                    let message = result.err().map_or_else(
                                        || "Server returned an invalid loop template".to_owned(),
                                        |err| err.to_string(),
                                    );
                                    warn!(
                                        project = %project,
                                        loop_name = %full_name,
                                        error = %message,
                                        "Failed to load loop template"
                                    );
                                    self.emit(BackendEvent::LoopCreateFailed { project, message });
                                    return plan;
                                }
                            };
                        value["agent"] = agent.into();
                        value["item"] = item.into();
                        let replacement = ConfigurationReplacement {
                            expected: head.number,
                            value: Some(value.clone()),
                            text: None,
                            message,
                            save: Some(new_save_id()),
                            position: None,
                        };
                        match self
                            .client
                            .replace_configuration_entity("loop", &full_name, &replacement)
                            .await
                        {
                            Ok(rev) => {
                                let entity = crate::api::types::ConfigurationEntityView {
                                    key: crate::api::types::ConfigurationEntityKey::new(
                                        "loop", &full_name,
                                    ),
                                    value,
                                    text: String::new(),
                                    number: rev.number,
                                    quarantine: None,
                                    can: None,
                                };
                                self.emit(BackendEvent::LoopCreated {
                                    project: project.clone(),
                                    name: full_name,
                                    entity,
                                });
                                plan = RefreshPlan::flow();
                            }
                            Err(err) => {
                                warn!(project = %project, error = %err, "Failed to create loop");
                                self.emit(BackendEvent::LoopCreateFailed {
                                    project,
                                    message: err.to_string(),
                                });
                            }
                        }
                    }
                    Err(err) => {
                        warn!(project = %project, error = %err, "Failed to read config head before creating loop");
                        self.emit(BackendEvent::LoopCreateFailed {
                            project,
                            message: err.to_string(),
                        });
                    }
                }
            }
            AppCommand::SaveLoopText {
                project,
                name,
                expected,
                original_text,
                text,
                message,
            } => {
                let _ = self.ensure_member_session().await;
                let save_id = new_save_id();
                let mut res = self
                    .client
                    .replace_configuration_entity(
                        "loop",
                        &name,
                        &ConfigurationReplacement {
                            expected,
                            value: None,
                            text: Some(text.clone()),
                            message: message.clone(),
                            save: Some(save_id.clone()),
                            position: None,
                        },
                    )
                    .await;
                if matches!(res, Err(ApiError::StaleRevision { .. }))
                    && let Ok(current) = self.client.configuration_entity("loop", &name).await
                    && current.text == original_text
                {
                    res = self
                        .client
                        .replace_configuration_entity(
                            "loop",
                            &name,
                            &ConfigurationReplacement {
                                expected: current.number,
                                value: None,
                                text: Some(text.clone()),
                                message,
                                save: Some(save_id),
                                position: None,
                            },
                        )
                        .await;
                }
                if let Ok(revision) = &res {
                    self.emit(BackendEvent::LoopTextSaved {
                        project,
                        name,
                        revision: revision.number,
                        text,
                    });
                    plan = RefreshPlan::flow();
                }
                self.finish_action("Save loop", res.map(|_| ()));
            }
            AppCommand::DeleteLoop {
                project,
                name,
                expected,
                original_value,
                message,
            } => {
                let _ = self.ensure_member_session().await;
                let save_id = new_save_id();
                let mut res = self
                    .client
                    .delete_configuration_entity(
                        "loop",
                        &name,
                        &ConfigurationWrite {
                            expected,
                            message: message.clone(),
                            save: Some(save_id.clone()),
                        },
                    )
                    .await;
                if matches!(res, Err(ApiError::StaleRevision { .. })) {
                    match self.client.configuration_entity("loop", &name).await {
                        Ok(current)
                            if original_value.as_ref().is_none_or(|orig| {
                                crate::flow::same_json(orig, &current.value)
                            }) =>
                        {
                            res = self
                                .client
                                .delete_configuration_entity(
                                    "loop",
                                    &name,
                                    &ConfigurationWrite {
                                        expected: current.number,
                                        message,
                                        save: Some(save_id),
                                    },
                                )
                                .await;
                        }
                        Err(ApiError::Http { status: 404, .. }) => {
                            self.emit(BackendEvent::LoopDeleted {
                                project: project.clone(),
                                name,
                            });
                            self.finish_action("Delete loop", Ok(()));
                            plan = RefreshPlan::flow();
                            return plan;
                        }
                        _ => {}
                    }
                }
                match res {
                    Ok(_) => {
                        self.emit(BackendEvent::LoopDeleted {
                            project: project.clone(),
                            name,
                        });
                        self.finish_action("Delete loop", Ok(()));
                        plan = RefreshPlan::flow();
                    }
                    Err(err) => self.finish_action("Delete loop", Err(err)),
                }
            }
            other => return self.execute_admin_mutation(other, view).await,
        }
        plan
    }

    fn finish_attention(
        &self,
        target: AttentionTarget,
        label: &str,
        result: Result<(), ApiError>,
    ) -> RefreshPlan {
        let error = result.as_ref().err().map(ToString::to_string);
        let success = error.is_none();
        self.finish_write(error, |error| BackendEvent::AttentionActionFinished {
            target,
            error,
        });
        self.finish_action(label, result);
        if success {
            RefreshPlan::work()
        } else {
            RefreshPlan::default()
        }
    }

    async fn run_again(
        &self,
        run_id: String,
        loaded: Option<EditAndRetryRequest>,
        item_key: Option<String>,
        project: Option<String>,
        open_on_claim: bool,
    ) -> RefreshPlan {
        let request = match loaded {
            Some(request) => Ok(request),
            None => self
                .client
                .run_detail(&run_id)
                .await
                .map(|detail| EditAndRetryRequest {
                    task: detail.run.task,
                    agent: detail.run.agent,
                }),
        };
        let result = match request {
            Ok(request) => self.client.run_again(&run_id, &request).await,
            Err(error) => Err(error),
        };
        match &result {
            Ok(RunAgainResult::Claimed {
                run_id: new_run_id, ..
            }) => {
                info!(from_run = %run_id, new_run = %new_run_id, "Run again claimed new run");
            }
            Ok(RunAgainResult::CycleBlocked { .. }) => {
                info!(from_run = %run_id, "Run again blocked by cycle budget");
            }
            Err(err) => {
                self.observe_api_error(err);
                warn!(from_run = %run_id, error = %err, "Run again failed");
            }
        }
        let success = result.is_ok();
        self.emit(BackendEvent::RunAgainFinished {
            item_key,
            run_id,
            project,
            result: result.map_err(|err| err.to_string()),
            open_on_claim,
        });
        if success {
            RefreshPlan::work()
        } else {
            RefreshPlan::default()
        }
    }

    pub(crate) async fn save_walkthrough_review(
        &self,
        run_id: &str,
        name: &str,
        seq: u64,
        state: &WalkthroughReviewState,
    ) -> Option<String> {
        let _ = self.ensure_member_session().await;
        match self
            .client
            .save_walkthrough_review(run_id, name, state)
            .await
        {
            Ok(()) => {
                debug!(
                    run_id = %run_id,
                    output = %name,
                    seq,
                    "Saved walkthrough review marks"
                );
                None
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(
                    run_id = %run_id,
                    output = %name,
                    seq,
                    error = %err,
                    "Failed to save walkthrough review marks"
                );
                Some(err.to_string())
            }
        }
    }

    async fn execute_save_setup_identity(&self, identity: &str) -> RefreshPlan {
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

    async fn execute_activate_setup(&self) {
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

    /// Answers comments on diff lines. The rows of the comments show the outcome, so it has no
    /// `ActionFinished`, which would show a toast.
    fn finish_review(&self, request: u64, result: Result<(), ApiError>) {
        let outcome = match result {
            Ok(()) => ReviewOutcome::Accepted,
            Err(err) => {
                self.observe_api_error(&err);
                let unconfirmed = err.leaves_request_in_doubt();
                warn!(request, unconfirmed, error = %err, "Failed to send comments on diff lines");
                if unconfirmed {
                    ReviewOutcome::Unconfirmed(err.to_string())
                } else {
                    ReviewOutcome::Refused(err.to_string())
                }
            }
        };
        self.emit(BackendEvent::TaskReviewSent { request, outcome });
    }

    pub(super) fn finish_action(&self, label: &str, result: Result<(), ApiError>) {
        match result {
            Ok(()) => {
                info!(action = label, "Operator action completed");
                self.emit(BackendEvent::ActionFinished {
                    label: label.to_owned(),
                    error: None,
                });
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(action = label, error = %err, "Operator action failed");
                self.emit(BackendEvent::ActionFinished {
                    label: label.to_owned(),
                    error: Some(err.to_string()),
                });
            }
        }
    }
}

pub(crate) fn is_supervisor_not_ready(err: &ApiError) -> bool {
    match err {
        ApiError::Http {
            status,
            code,
            message,
        } => {
            if matches!(
                code.as_deref(),
                Some("conversation.supervisor_not_ready" | "SupervisorNotReady")
            ) || *status == 503
            {
                return true;
            }
            if *status == 409 {
                let lower_code = code.as_deref().unwrap_or("").to_ascii_lowercase();
                let lower_msg = message.to_ascii_lowercase();
                return lower_code.contains("setup")
                    || lower_code.contains("notready")
                    || lower_code.contains("not_ready")
                    || lower_msg.contains("setup-required")
                    || lower_msg.contains("not set up")
                    || lower_msg.contains("not ready");
            }
            false
        }
        _ => false,
    }
}

/// Whether the server refused an action because of the state of the run.
fn is_operation_rejected(err: &ApiError) -> bool {
    matches!(err, ApiError::Http { code: Some(code), .. } if code == "run.operation_rejected")
}

pub(crate) fn run_action_label(action: &RunActionKind) -> &'static str {
    match action {
        RunActionKind::Approve => "Approve run",
        RunActionKind::Cancel => "Cancel run",
        RunActionKind::Retry => "Retry run",
        RunActionKind::RetryWithCurrentAgent => "Retry with current agent",
        RunActionKind::ResolveFailure { .. } => "Resolve failure",
        RunActionKind::ApplyCiLabels { .. } => "Apply CI labels",
        RunActionKind::PickOutcome { .. } => "Pick outcome",
        RunActionKind::EditAndRetry { .. } => "Edit and retry",
        RunActionKind::RunAgain { .. } => "Run again",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_supervisor_not_ready_across_tag_and_status_codes() {
        assert!(is_supervisor_not_ready(&ApiError::Http {
            status: 409,
            code: Some("conversation.supervisor_not_ready".to_owned()),
            message: "Supervisor isn't ready.".to_owned(),
        }));
        assert!(is_supervisor_not_ready(&ApiError::Http {
            status: 409,
            code: Some("SupervisorNotReady".to_owned()),
            message: "Only instance admins can ask it.".to_owned(),
        }));
        assert!(is_supervisor_not_ready(&ApiError::Http {
            status: 503,
            code: None,
            message: "Service Unavailable".to_owned(),
        }));
        assert!(is_supervisor_not_ready(&ApiError::Http {
            status: 409,
            code: Some("SetupRequired".to_owned()),
            message: "setup-required".to_owned(),
        }));
        assert!(!is_supervisor_not_ready(&ApiError::Http {
            status: 409,
            code: Some("TurnConflict".to_owned()),
            message: "Turn already ended".to_owned(),
        }));
        assert!(!is_supervisor_not_ready(&ApiError::Http {
            status: 500,
            code: None,
            message: "Internal error".to_owned(),
        }));
    }
}
