//! Operator mutation execution and targeted post-mutation refresh helpers.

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
            AppCommand::SaveSetupIdentity { identity } => {
                self.execute_save_setup_identity(&identity).await;
            }
            AppCommand::ActivateSetup => {
                self.execute_activate_setup().await;
            }
            AppCommand::SaveProviderKey {
                target,
                provider,
                key,
            } => {
                let res = self.client.save_provider_key(&target, &provider, &key).await;
                self.finish_action("Save credential", res.map(|_| ()));
                self.refresh_providers_for_view(&view).await;
            }
            AppCommand::StartProviderLogin { target, provider } => {
                let res = self.client.start_provider_login(&target, &provider).await;
                let ok = res.is_ok();
                self.finish_action("Start sign-in", res.map(|_| ()));
                if ok {
                    self.send_internal(InternalEvent::ProviderLoginsActive {
                        generation: self.my_gen,
                        active: true,
                    });
                }
                self.refresh_providers_for_view(&view).await;
            }
            AppCommand::SubmitProviderCode { id, code } => {
                let res = self.client.submit_provider_code(&id, &code).await;
                self.finish_action("Submit sign-in code", res.map(|_| ()));
                self.refresh_providers_for_view(&view).await;
            }
            AppCommand::CancelProviderLogin { id } => {
                let res = self.client.cancel_provider_login(&id).await;
                self.finish_action("Cancel sign-in", res.map(|_| ()));
                self.refresh_providers_for_view(&view).await;
            }
            AppCommand::DisconnectProvider { target, provider } => {
                let res = self.client.disconnect_provider(&target, &provider).await;
                self.finish_action("Disconnect credential", res.map(|_| ()));
                self.refresh_providers_for_view(&view).await;
            }
            AppCommand::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            } => {
                let _ = self.ensure_member_session().await;
                let res = self
                    .client
                    .replace_configuration_entity(&kind, &identifier, &replacement)
                    .await;
                if let Err(ref err) = res {
                    self.observe_api_error(err);
                }
                let succeeded = res.is_ok();
                let is_stale = matches!(res, Err(ApiError::StaleRevision { .. }));
                let mapped = res.map_err(|err| ConfigurationWriteError::from_api_error(&err));
                self.emit(BackendEvent::ConfigurationEntitySaved {
                    kind: kind.clone(),
                    identifier: identifier.clone(),
                    result: mapped,
                });
                if succeeded {
                    self.refresh_after_configuration_write(&kind, &view).await;
                } else if is_stale {
                    self.fetch_configuration().await;
                }
            }
            AppCommand::RegisterConfigurationRepository { repository } => {
                let _ = self.ensure_member_session().await;
                let res = match self.client.configuration_head().await {
                    Ok(head) => {
                        let replacement = ConfigurationReplacement {
                            expected: head.number,
                            value: Some(serde_json::json!({
                                "name": repository,
                                "tags": [],
                            })),
                            text: None,
                            message: None,
                            save: Some(new_save_id()),
                            position: None,
                        };
                        self.client
                            .replace_configuration_entity("repository", &repository, &replacement)
                            .await
                    }
                    Err(err) => Err(err),
                };
                let succeeded = res.is_ok();
                let mapped = res.map_err(|err| ConfigurationWriteError::from_api_error(&err));
                self.emit(BackendEvent::ConfigurationEntitySaved {
                    kind: "repository".to_owned(),
                    identifier: repository,
                    result: mapped,
                });
                if succeeded {
                    self.refresh_after_configuration_write("repository", &view)
                        .await;
                }
            }
            AppCommand::DeleteConfigurationEntity {
                kind,
                identifier,
                write,
            } => {
                let _ = self.ensure_member_session().await;
                let res = self
                    .client
                    .delete_configuration_entity(&kind, &identifier, &write)
                    .await;
                if let Err(ref err) = res {
                    self.observe_api_error(err);
                }
                let succeeded = res.is_ok();
                let mapped = res.map_err(|err| ConfigurationWriteError::from_api_error(&err));
                self.emit(BackendEvent::ConfigurationEntityDeleted {
                    kind: kind.clone(),
                    identifier: identifier.clone(),
                    result: mapped,
                });
                if succeeded {
                    self.refresh_after_configuration_write(&kind, &view).await;
                }
            }
            AppCommand::RevertConfigurationRevision { number, mut write } => {
                let _ = self.ensure_member_session().await;
                let res = match self.client.configuration_head().await {
                    Ok(head) => {
                        write.expected = head.number;
                        self.client
                            .revert_configuration_revision(number, &write)
                            .await
                    }
                    Err(err) => Err(err),
                };
                let succeeded = res.is_ok();
                let mapped = res.map_err(|err| ConfigurationWriteError::from_api_error(&err));
                self.emit(BackendEvent::ConfigurationRevisionReverted {
                    number,
                    result: mapped,
                });
                if succeeded {
                    self.refresh_after_configuration_write("revision", &view)
                        .await;
                }
            }
            AppCommand::RunWorkerPreflight { worker } => {
                let _ = self.ensure_member_session().await;
                let result = self
                    .client
                    .run_worker_preflight(&worker)
                    .await
                    .map_err(|err| err.to_string());
                self.emit(BackendEvent::WorkerPreflightFinished {
                    worker,
                    result,
                });
                self.fetch_workers().await;
                self.fetch_configuration().await;
                self.fetch_overview(false).await;
                self.fetch_desk().await;
            }
            AppCommand::DiscardWorkerLeftovers { worker } => {
                let _ = self.ensure_member_session().await;
                let res = self.client.discard_worker_leftovers(&worker).await;
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::WorkerLeftoversDiscarded { worker, error });
                self.finish_action("Discard worker leftovers", res.map(|_| ()));
                self.fetch_workers().await;
                self.fetch_configuration().await;
                self.fetch_overview(false).await;
                self.fetch_desk().await;
            }
            AppCommand::AddMember { login } => {
                let _ = self.ensure_member_session().await;
                let res = self
                    .client
                    .add_member(&AddMemberRequest {
                        login: login.clone(),
                    })
                    .await;
                let ok = res.is_ok();
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::MemberAdded { login, error });
                self.finish_action("Add member", res.map(|_| ()));
                if ok {
                    self.fetch_members().await;
                }
            }
            AppCommand::RemoveMember { id } => {
                let _ = self.ensure_member_session().await;
                let res = self.client.remove_member(id).await;
                let ok = res.is_ok();
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::MemberRemoved { id, error });
                self.finish_action("Remove member", res.map(|_| ()));
                if ok {
                    self.fetch_members().await;
                }
            }
            AppCommand::StartUpgrade { timing, version } => {
                let _ = self.ensure_member_session().await;
                let res = self
                    .client
                    .start_upgrade(&UpgradeRequest { timing, version })
                    .await;
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::UpgradeStarted { error });
                self.finish_action("Start upgrade", res.map(|_| ()));
                self.fetch_upgrade().await;
            }
            AppCommand::CancelUpgrade => {
                let _ = self.ensure_member_session().await;
                let res = self.client.cancel_upgrade().await;
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::UpgradeCancelled { error });
                self.finish_action("Cancel upgrade", res.map(|_| ()));
                self.fetch_upgrade().await;
            }
            AppCommand::RevokeStandingGrant { grant_id } => {
                let _ = self.ensure_member_session().await;
                let res = self.client.revoke_standing_grant(&grant_id).await;
                let result = match res {
                    Ok(grant) => {
                        self.finish_action("Revoke standing grant", Ok(()));
                        Ok(grant)
                    }
                    Err(err) => {
                        let msg = err.to_string();
                        self.finish_action("Revoke standing grant", Err(err));
                        Err(msg)
                    }
                };
                self.emit(BackendEvent::StandingGrantRevoked { grant_id, result });
                self.fetch_supervisor_grants().await;
                self.fetch_supervisor_actions().await;
            }
            AppCommand::CreateToken(request) => {
                let _ = self.ensure_member_session().await;
                let name = request.name.clone();
                let res = self.client.create_token(&request).await;
                let ok = res.is_ok();
                let result = match res {
                    Ok(created) => {
                        self.finish_action("Create token", Ok(()));
                        Ok(created)
                    }
                    Err(err) => {
                        let msg = err.to_string();
                        self.finish_action("Create token", Err(err));
                        Err(msg)
                    }
                };
                self.emit(BackendEvent::TokenCreated { name, result });
                if ok {
                    self.fetch_tokens().await;
                }
            }
            AppCommand::UpdateTokenScopes { id, request } => {
                let _ = self.ensure_member_session().await;
                let res = self.client.set_token_scopes(&id, &request).await;
                let ok = res.is_ok();
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::TokenScopesUpdated { id, error });
                self.finish_action("Update token scopes", res.map(|_| ()));
                if ok {
                    self.fetch_tokens().await;
                }
            }
            AppCommand::RevokeToken { id } => {
                let _ = self.ensure_member_session().await;
                let res = self.client.revoke_token(&id).await;
                let ok = res.is_ok();
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::TokenRevoked { id, error });
                self.finish_action("Revoke token", res.map(|_| ()));
                if ok {
                    self.fetch_tokens().await;
                }
            }
            AppCommand::CallOperation {
                operation,
                parameters,
                repository,
                label,
            } => {
                let _ = self.ensure_member_session().await;
                match self
                    .client
                    .call_operation(&operation, parameters, repository.as_deref())
                    .await
                {
                    Ok(msg) => {
                        info!(operation = %operation, code = %msg.code, "Declared operation completed");
                        let action_label = if label.trim().is_empty() {
                            operation.clone()
                        } else {
                            label
                        };
                        self.emit(BackendEvent::OperationResult {
                            operation,
                            label: action_label.clone(),
                            result: Ok(msg),
                        });
                        self.finish_action(&action_label, Ok(()));
                        self.fetch_attention().await;
                        self.fetch_overview(false).await;
                        self.fetch_desk().await;
                        if let Some(project) = view.project.as_deref() {
                            self.fetch_project_for_view(project, view.project_full)
                                .await;
                        }
                        if let Some(task_key) = view.task.clone() {
                            self.fetch_task(task_key).await;
                        }
                        if let Some(run_id) = view.run_id.as_deref() {
                            self.fetch_run(run_id, None).await;
                        }
                        if view.is_configuration_active() {
                            self.fetch_plugins().await;
                        }
                    }
                    Err(err) => {
                        let action_label = if label.trim().is_empty() {
                            operation.clone()
                        } else {
                            label
                        };
                        let err_msg = err.to_string();
                        self.emit(BackendEvent::OperationResult {
                            operation,
                            label: action_label.clone(),
                            result: Err(err_msg),
                        });
                        self.finish_action(&action_label, Err(err));
                    }
                }
            }
            AppCommand::RunPluginPreflight { name } => {
                let _ = self.ensure_member_session().await;
                let res = self.client.run_plugin_preflight(&name).await;
                let ok = res.is_ok();
                let result = res.map_err(|err| err.to_string());
                if let Err(ref err_msg) = result {
                    warn!(plugin = %name, error = %err_msg, "Plugin preflight failed");
                } else {
                    info!(plugin = %name, "Plugin preflight completed");
                }
                self.emit(BackendEvent::PluginPreflightLoaded { name, result });
                if ok {
                    self.fetch_plugins().await;
                    self.fetch_attention().await;
                    self.fetch_overview(false).await;
                }
            }
            _ => {}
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

    async fn execute_save_setup_identity(&self, identity: &str) {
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

    async fn execute_activate_setup(&self) {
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

    async fn refresh_providers_for_view(&self, view: &ActiveView) {
        if view.setup_open {
            self.fetch_setup().await;
        } else {
            self.fetch_providers().await;
        }
    }

    async fn refresh_after_configuration_write(&self, kind: &str, view: &ActiveView) {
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
