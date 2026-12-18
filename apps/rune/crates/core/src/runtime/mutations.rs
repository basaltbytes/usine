//! Operator mutation execution and targeted post-mutation refresh helpers.

mod admin;
mod review;
mod setup;

use std::time::Duration;

use tracing::{debug, info, warn};

use crate::api::client::ApiError;
use crate::api::types::{
    AddMemberRequest, ConfigurationReplacement, ConfigurationWrite, EditAndRetryRequest,
    RunAgainResult, SetupIdentityOutcome, UpgradeRequest,
};
use crate::commands::{AppCommand, BackendEvent, ConfigurationWriteError, RunActionKind};
use crate::flow::{execute_flow_saves, new_save_id, summarize_save_results};
use crate::runtime::fetch::{ActiveView, FetchCtx, InternalEvent};
use crate::walkthrough::WalkthroughReviewState;

impl FetchCtx {
    pub(crate) async fn execute_mutation(&self, cmd: AppCommand, view: ActiveView) {
        match cmd {
            AppCommand::DismissNeed { id, revision } => {
                let res = self.client.dismiss_need(&id, &revision).await;
                self.finish_action("Dismiss attention item", res.map(|_| ()));
                self.fetch_overview(false).await;
                self.fetch_desk().await;
                if let Some(project) = view.project {
                    self.fetch_project_for_view(&project, view.project_full)
                        .await;
                }
                if let Some(task_key) = view.task {
                    self.fetch_task(task_key).await;
                }
            }
            AppCommand::UndoDismissNeed { id, revision } => {
                let res = self.client.undo_dismiss_need(&id, &revision).await;
                self.finish_action("Restore attention item", res.map(|_| ()));
                self.fetch_overview(false).await;
                self.fetch_desk().await;
                if let Some(project) = view.project {
                    self.fetch_project_for_view(&project, view.project_full)
                        .await;
                }
                if let Some(task_key) = view.task {
                    self.fetch_task(task_key).await;
                }
            }
            AppCommand::ResetCycleBudget { ask_id } => {
                match self.client.reset_cycle_budget(&ask_id).await {
                    Ok(reset) => {
                        let count = reset.replayed_ci_fix_event_ids.len();
                        let label = if count == 0 {
                            "Reset cycle budget".to_owned()
                        } else {
                            let noun = if count == 1 { "fix" } else { "fixes" };
                            format!("Reset cycle budget · Replayed {count} CI {noun}")
                        };
                        self.finish_action(&label, Ok(()));
                    }
                    Err(err) => self.finish_action("Reset cycle budget", Err(err)),
                }
                self.fetch_overview(false).await;
                self.fetch_desk().await;
                if let Some(project) = view.project {
                    self.fetch_project_for_view(&project, view.project_full)
                        .await;
                }
                if let Some(task_key) = view.task {
                    self.fetch_task(task_key).await;
                }
            }
            AppCommand::MoveItemLane {
                project,
                repository,
                number,
                item_key,
                to_lane,
            } => match self.client.move_item_lane(&repository, number, &to_lane).await {
                Ok(_) => {
                    info!(
                        project = %project,
                        repository = %repository,
                        number,
                        to_lane = %to_lane,
                        "Moved item to lane"
                    );
                    let use_full =
                        view.project_full && view.project.as_deref() == Some(project.as_str());
                    self.fetch_project_for_view(&project, use_full).await;
                    if !use_full {
                        for lane in view.unfolded_lanes_for(&project) {
                            self.fetch_folded_lane(&project, &lane, 0).await;
                        }
                    }
                    self.fetch_overview(false).await;
                    if let Some(task_key) = view.task
                        && task_key.repository == repository
                    {
                        self.fetch_task(task_key).await;
                    }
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
            AppCommand::CheckMerge {
                repository,
                pull_number,
                head,
            } => match self
                .client
                .check_merge(&repository, pull_number, head.as_deref())
                .await
            {
                Ok(merge) => {
                    self.emit(BackendEvent::MergeCheckLoaded {
                        repository,
                        pull_number,
                        merge,
                    });
                    self.finish_action("Check merge", Ok(()));
                }
                Err(err) => self.finish_action("Check merge", Err(err)),
            },
            AppCommand::MergePull {
                repository,
                pull_number,
                head,
            } => {
                let res = self.client.merge_pull(&repository, pull_number, &head).await;
                if let Err(ref err) = res {
                    self.observe_api_error(err);
                }
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::MergePullFinished {
                    repository,
                    pull_number,
                    error,
                });
                self.fetch_overview(false).await;
                self.fetch_desk().await;
                if let Some(project) = view.project {
                    self.fetch_project_for_view(&project, view.project_full)
                        .await;
                }
                if let Some(task_key) = view.task {
                    self.fetch_task(task_key).await;
                }
            }
            AppCommand::RunAction { run_id, action } => match action {
                RunActionKind::RunAgain { task, agent } => {
                    let result = self
                        .client
                        .run_again(&run_id, &EditAndRetryRequest { task, agent })
                        .await
                        .map_err(|err| err.to_string());
                    match &result {
                        Ok(RunAgainResult::Claimed {
                            run_id: new_run_id, ..
                        }) => {
                            info!(from_run = %run_id, new_run = %new_run_id, "Run again claimed new run");
                            self.refresh_after_run_mutation(&view).await;
                        }
                        Ok(RunAgainResult::CycleBlocked { .. }) => {
                            info!(from_run = %run_id, "Run again blocked by cycle budget");
                            self.refresh_after_run_mutation(&view).await;
                        }
                        Err(err) => {
                            warn!(from_run = %run_id, error = %err, "Run again failed");
                        }
                    }
                    self.emit(BackendEvent::RunAgainFinished {
                        item_key: None,
                        run_id,
                        result,
                        open_on_claim: true,
                    });
                }
                other => {
                    let label = run_action_label(&other);
                    let res = self.client.run_action(&run_id, &other).await;
                    let error = match res {
                        Ok(()) => {
                            info!(action = label, run_id = %run_id, "Run action completed");
                            let gh_ctx = self.clone();
                            let gh_run_id = run_id.clone();
                            tokio::spawn(async move {
                                gh_ctx.fetch_run_github_changes(&gh_run_id).await;
                            });
                            self.fetch_run(&run_id, None).await;
                            self.refresh_after_run_mutation(&view).await;
                            None
                        }
                        Err(err) => {
                            self.observe_api_error(&err);
                            warn!(action = label, run_id = %run_id, error = %err, "Run action failed");
                            Some(err.to_string())
                        }
                    };
                    self.emit(BackendEvent::RunActionFinished {
                        run_id,
                        label: label.to_owned(),
                        error,
                    });
                }
            },
            AppCommand::RunAgainUnchanged {
                item_key,
                run_id,
                open_on_claim,
            } => {
                let result = match self.client.run_detail(&run_id).await {
                    Ok(detail) => {
                        let req = EditAndRetryRequest {
                            task: detail.run.task,
                            agent: detail.run.agent,
                        };
                        self.client
                            .run_again(&run_id, &req)
                            .await
                            .map_err(|err| err.to_string())
                    }
                    Err(err) => Err(err.to_string()),
                };
                match &result {
                    Ok(RunAgainResult::Claimed {
                        run_id: new_run_id, ..
                    }) => {
                        info!(from_run = %run_id, new_run = %new_run_id, "Run again unchanged claimed new run");
                        self.refresh_after_run_mutation(&view).await;
                    }
                    Ok(RunAgainResult::CycleBlocked { .. }) => {
                        info!(from_run = %run_id, "Run again unchanged blocked by cycle budget");
                        self.refresh_after_run_mutation(&view).await;
                    }
                    Err(err) => {
                        warn!(from_run = %run_id, error = %err, "Run again unchanged failed");
                    }
                }
                self.emit(BackendEvent::RunAgainFinished {
                    item_key,
                    run_id,
                    result,
                    open_on_claim,
                });
            }
            AppCommand::Intervene {
                run_id,
                attempt_id,
                target,
                action,
            } => {
                let clear_draft =
                    matches!(action, crate::commands::InterveneKind::OperatorMessage(_));
                let res = self
                    .client
                    .intervene(&run_id, &attempt_id, target, &action)
                    .await;
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::InterveneFinished {
                    run_id: run_id.clone(),
                    attempt_id,
                    clear_draft,
                    error,
                });
                self.finish_action("Send intervention", res.map(|_| ()));
                if matches!(action, crate::commands::InterveneKind::ReturnAnswer) {
                    self.fetch_attention().await;
                    if view.run_id.as_deref() != Some(&run_id) {
                        return;
                    }
                }
                let tail_after = (view.run_id.as_deref() == Some(run_id.as_str())
                    && view.run_last_seq > 0)
                    .then_some(view.run_last_seq);
                self.fetch_run(&run_id, tail_after).await;
            }
            AppCommand::ToggleLoopPause { loop_name, pause } => {
                let label = if pause { "Pause loop" } else { "Resume loop" };
                let res = self.client.toggle_loop_pause(&loop_name, pause).await;
                self.finish_action(label, res.map(|_| ()));
                self.fetch_configuration().await;
                self.fetch_overview(false).await;
                self.fetch_desk().await;
                if let Some(project) = view.project {
                    self.fetch_project_for_view(&project, view.project_full)
                        .await;
                }
                if let Some(task_key) = view.task {
                    self.fetch_task(task_key).await;
                }
            }
            AppCommand::SaveFlowBatch { project, saves } => {
                let _ = self.ensure_member_session().await;
                let results = execute_flow_saves(&self.client, saves).await;
                let summary = summarize_save_results(&results);
                info!(project = %project, summary = %summary, count = results.len(), "Flow save batch finished");
                self.emit(BackendEvent::FlowSaveFinished {
                    project: project.clone(),
                    results,
                    summary,
                });
                self.fetch_flow_project(&project).await;
                self.fetch_overview(false).await;
                self.fetch_project(&project).await;
            }
            AppCommand::CreateLoop {
                project,
                short_name,
                value,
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
                                let entity = match self
                                    .client
                                    .configuration_entity("loop", &full_name)
                                    .await
                                {
                                    Ok(entity) => entity,
                                    Err(err) => {
                                        warn!(
                                            project = %project,
                                            loop_name = %full_name,
                                            error = %err,
                                            "Created loop but post-create entity fetch failed; using local fallback"
                                        );
                                        crate::api::types::ConfigurationEntityView {
                                            key: crate::api::types::ConfigurationEntityKey::new(
                                                "loop",
                                                &full_name,
                                            ),
                                            value,
                                            text: String::new(),
                                            number: rev.number,
                                            quarantine: None,
                                            can: None,
                                        }
                                    }
                                };
                                self.emit(BackendEvent::LoopCreated {
                                    project: project.clone(),
                                    name: full_name,
                                    entity,
                                });
                                self.fetch_flow_project(&project).await;
                                self.fetch_overview(false).await;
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
                                text: Some(text),
                                message,
                                save: Some(save_id),
                                position: None,
                            },
                        )
                        .await;
                }
                let ok = res.is_ok();
                self.finish_action("Save loop", res.map(|_| ()));
                if ok {
                    if let Ok(entity) = self.client.configuration_entity("loop", &name).await {
                        self.emit(BackendEvent::LoopTextSaved {
                            project: project.clone(),
                            entity,
                        });
                    }
                    self.fetch_flow_project(&project).await;
                    self.fetch_overview(false).await;
                }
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
                            self.fetch_flow_project(&project).await;
                            self.fetch_overview(false).await;
                            return;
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
                        self.fetch_flow_project(&project).await;
                        self.fetch_overview(false).await;
                    }
                    Err(err) => self.finish_action("Delete loop", Err(err)),
                }
            }
            AppCommand::CreateConversation {
                project,
                title,
                anchor,
                body,
                origin,
            } => {
                let _ = self.ensure_member_session().await;
                match self
                    .client
                    .create_conversation(project.as_deref(), title.as_deref(), anchor, &body)
                    .await
                {
                    Ok(conv) => {
                        let cid = conv.conversation.id.clone();
                        self.send_internal(InternalEvent::ConversationSelected {
                            generation: self.my_gen,
                            conversation_id: cid.clone(),
                        });
                        self.emit(BackendEvent::ConversationCreated {
                            conversation: conv,
                            origin,
                        });
                        self.finish_action("Start conversation", Ok(()));
                        self.fetch_conversations().await;
                        self.fetch_conversation(&cid, 0).await;
                    }
                    Err(err) => {
                        let not_ready = is_supervisor_not_ready(&err);
                        let message = err.to_string();
                        match origin {
                            crate::commands::ConversationCreateOrigin::RunDrawer => {
                                self.emit(BackendEvent::ConversationCreateFailed {
                                    error: message,
                                });
                            }
                            crate::commands::ConversationCreateOrigin::Page
                            | crate::commands::ConversationCreateOrigin::Panel => {
                                self.emit(BackendEvent::ConversationStartFailed {
                                    message,
                                    not_ready,
                                });
                            }
                        }
                        self.finish_action("Start conversation", Err(err));
                    }
                }
            }
            AppCommand::SendConversationMessage {
                conversation_id,
                body,
            } => {
                let _ = self.ensure_member_session().await;
                let res = self
                    .client
                    .send_conversation_message(&conversation_id, &body)
                    .await;
                match res {
                    Ok(_) => {
                        self.emit(BackendEvent::ConversationMessagePosted {
                            conversation_id: conversation_id.clone(),
                        });
                        self.finish_action("Send message", Ok(()));
                    }
                    Err(err) => {
                        self.emit(BackendEvent::ConversationPostFailed {
                            conversation_id: conversation_id.clone(),
                            message: err.to_string(),
                        });
                        self.finish_action("Send message", Err(err));
                    }
                }
                if view.conversation_id.as_deref() == Some(conversation_id.as_str()) {
                    self.fetch_conversation(&conversation_id, view.conversation_next_event)
                        .await;
                }
                self.fetch_conversations().await;
                if view.is_supervisor_permissions_active() {
                    self.fetch_supervisor_grants().await;
                    self.fetch_supervisor_actions().await;
                }
            }
            AppCommand::CancelConversationTurn {
                conversation_id,
                turn_id,
            } => {
                let _ = self.ensure_member_session().await;
                let res = self
                    .client
                    .cancel_conversation_turn(&conversation_id, &turn_id)
                    .await;
                match res {
                    Ok(_) => self.finish_action("Cancel turn", Ok(())),
                    Err(err) => {
                        self.emit(BackendEvent::ConversationTurnCancelFailed {
                            conversation_id: conversation_id.clone(),
                            turn_id: turn_id.clone(),
                            message: err.to_string(),
                        });
                        self.finish_action("Cancel turn", Err(err));
                    }
                }
                if view.conversation_id.as_deref() == Some(conversation_id.as_str()) {
                    self.fetch_conversation(&conversation_id, view.conversation_next_event)
                        .await;
                }
                self.fetch_conversations().await;
                if view.is_supervisor_permissions_active() {
                    self.fetch_supervisor_grants().await;
                    self.fetch_supervisor_actions().await;
                }
            }
            AppCommand::AnswerPermissionRequest {
                conversation_id,
                request_id,
                answer,
            } => {
                let _ = self.ensure_member_session().await;
                let res = self
                    .client
                    .answer_permission_request(&conversation_id, &request_id, answer)
                    .await;
                match res {
                    Ok(_) => self.finish_action("Answer permission request", Ok(())),
                    Err(err) => {
                        self.emit(BackendEvent::PermissionAnswerFailed {
                            conversation_id: conversation_id.clone(),
                            request_id: request_id.clone(),
                            message: err.to_string(),
                        });
                        self.finish_action("Answer permission request", Err(err));
                    }
                }
                if view.conversation_id.as_deref() == Some(conversation_id.as_str()) {
                    self.fetch_conversation(&conversation_id, view.conversation_next_event)
                        .await;
                }
                self.fetch_conversations().await;
                if view.is_supervisor_permissions_active() {
                    self.fetch_supervisor_grants().await;
                    self.fetch_supervisor_actions().await;
                }
            }
            AppCommand::MarkConversationRead {
                conversation_id,
                through,
            } => {
                let _ = self.ensure_member_session().await;
                if let Err(err) = self
                    .client
                    .mark_conversation_read(&conversation_id, through)
                    .await
                {
                    debug!(
                        conversation_id = %conversation_id,
                        error = %err,
                        "Failed to mark conversation read"
                    );
                } else {
                    self.fetch_conversations().await;
                }
            }
            other => self.execute_admin_mutation(other, view).await,
        }
    }

    async fn refresh_after_run_mutation(&self, view: &ActiveView) {
        self.fetch_overview(false).await;
        self.fetch_desk().await;
        if let Some(project) = view.project.as_deref() {
            self.fetch_project_for_view(project, view.project_full)
                .await;
            if !view.project_full {
                for lane in view.unfolded_lanes_for(project) {
                    self.fetch_folded_lane(project, &lane, 0).await;
                }
            }
        }
        if let Some(task_key) = view.task.clone() {
            self.fetch_task(task_key).await;
        }
    }

    fn finish_action(&self, label: &str, result: Result<(), ApiError>) {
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
