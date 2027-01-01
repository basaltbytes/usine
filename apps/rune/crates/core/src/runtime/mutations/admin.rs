use super::*;
use crate::api::types::{Message, UpgradeView};

impl RefreshPlan {
    fn conversation(view: &ActiveView, id: &str) -> Self {
        Self {
            active_conversation: view.conversation_id.as_deref() == Some(id),
            conversations: true,
            unread: true,
            supervisor_grants: true,
            supervisor_actions: true,
            ..Self::default()
        }
    }

    fn credentials(view: &ActiveView) -> Self {
        Self {
            setup: view.setup_open,
            providers: !view.setup_open,
            ..Self::default()
        }
    }
}

impl FetchCtx {
    fn finish_turn_action(
        &self,
        conversation_id: &str,
        turn_id: String,
        result: Result<(), ApiError>,
    ) {
        self.emit(BackendEvent::TurnActionFinished {
            conversation_id: conversation_id.to_owned(),
            turn_id,
            error: result.as_ref().err().map(ToString::to_string),
        });
        self.finish_action("Run the message again", result);
    }

    /// Reads the upgrade after a request about it ended with `err` and without an answer. Returns
    /// it if it waits or installs, because the failure of the request then says nothing about it.
    async fn upgrade_in_doubt(&self, err: &ApiError) -> Option<UpgradeView> {
        if !err.leaves_request_in_doubt() {
            return None;
        }
        match self.client.upgrade().await {
            Ok(view) => {
                let under_way = view.is_under_way();
                info!(error = %err, phase = %view.phase, under_way, "Read the upgrade after a request without an answer");
                under_way.then_some(view)
            }
            Err(read) => {
                self.observe_api_error(&read);
                warn!(error = %err, read_error = %read, "Could not read the upgrade after a request without an answer");
                None
            }
        }
    }

    pub(super) async fn execute_admin_mutation(
        &self,
        cmd: AppCommand,
        view: ActiveView,
    ) -> RefreshPlan {
        let mut plan = RefreshPlan::default();
        match cmd {
            AppCommand::DownloadStepOutput {
                run_id,
                name,
                destination,
            } => {
                let body = self.client.step_output_body(&run_id, &name).await;
                self.save_download("Download JSON", destination, body).await;
            }
            AppCommand::DownloadAttachment {
                conversation_id,
                file,
                destination,
            } => {
                self.download_attachment(conversation_id, file, destination)
                    .await;
            }
            AppCommand::CreateConversation {
                uploads,
                project,
                title,
                anchor,
                body,
                place,
                origin,
            } => {
                let _ = self.ensure_member_session().await;
                match self
                    .client
                    .create_conversation(
                        project.as_deref(),
                        title.as_deref(),
                        anchor,
                        &body,
                        uploads,
                        place,
                    )
                    .await
                {
                    Ok(conv) => {
                        let reviews = matches!(
                            origin,
                            crate::commands::ConversationCreateOrigin::TaskReview(_)
                        );
                        if !reviews {
                            self.send_internal(InternalEvent::ConversationSelected {
                                generation: self.my_gen,
                                conversation_id: conv.conversation.id.clone(),
                            });
                            plan.active_conversation = true;
                        }
                        self.emit(BackendEvent::ConversationCreated {
                            conversation: conv,
                            origin,
                        });
                        if !reviews {
                            self.finish_action("Start conversation", Ok(()));
                        }
                        plan.conversations = true;
                        plan.unread = true;
                    }
                    Err(err) => {
                        let not_ready = is_supervisor_not_ready(&err);
                        let message = err.to_string();
                        match origin {
                            crate::commands::ConversationCreateOrigin::TaskReview(request) => {
                                self.finish_review(request, Err(err));
                                return plan;
                            }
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
                review_request,
                uploads,
                conversation_id,
                body,
                place,
            } => {
                let _ = self.ensure_member_session().await;
                let res = self
                    .client
                    .send_conversation_message(&conversation_id, &body, &uploads, place)
                    .await;
                let success = res.is_ok();
                if let Some(request) = review_request {
                    self.finish_review(request, res.map(|_| ()));
                } else {
                    match res {
                        Ok(sequence) => {
                            self.emit(BackendEvent::ConversationMessagePosted {
                                sequence,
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
                }
                if success {
                    plan = RefreshPlan::conversation(&view, &conversation_id);
                }
            }
            AppCommand::MoveTurnToInstance {
                conversation_id,
                turn_id,
            } => {
                let _ = self.ensure_member_session().await;
                let result = self
                    .client
                    .move_turn_to_instance(&conversation_id, &turn_id)
                    .await;
                self.finish_turn_action(&conversation_id, turn_id, result.map(|_| ()));
                // A refusal can say that the turn already runs.
                plan = RefreshPlan::conversation(&view, &conversation_id);
            }
            AppCommand::RunTurnAgain {
                conversation_id,
                turn_id,
                body,
                format,
                place,
            } => {
                let _ = self.ensure_member_session().await;
                let result = self
                    .client
                    .repeat_conversation_message(&conversation_id, body, format, place)
                    .await;
                self.finish_turn_action(&conversation_id, turn_id, result.map(|_| ()));
                plan = RefreshPlan::conversation(&view, &conversation_id);
            }
            AppCommand::RemoveComputer { id } => {
                let _ = self.ensure_member_session().await;
                let result = self.client.remove_computer(&id).await;
                self.finish_action("Remove computer", result);
                plan.computers = true;
            }
            AppCommand::RenameComputer { id, name } => {
                let _ = self.ensure_member_session().await;
                match self.client.rename_computer(&id, name).await {
                    // The instance learns the name when the computer connects for the first time.
                    Err(ApiError::Http { status: 404, .. }) => {}
                    result => self.finish_action("Rename computer", result.map(|_| ())),
                }
                plan.computers = true;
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
                let success = res.is_ok();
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
                if success {
                    plan = RefreshPlan::conversation(&view, &conversation_id);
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
                let success = res.is_ok();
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
                if success {
                    plan = RefreshPlan::conversation(&view, &conversation_id);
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
                    plan.conversations = true;
                    plan.unread = true;
                }
            }
            AppCommand::SetConversationArchived {
                conversation_id,
                archived,
            } => {
                let _ = self.ensure_member_session().await;
                let (label, result) = if archived {
                    let result = self.client.archive_conversation(&conversation_id).await;
                    ("Archive", result)
                } else {
                    let result = self.client.unarchive_conversation(&conversation_id).await;
                    ("Unarchive", result)
                };
                // The lists changed before the answer: a refusal reads them again as well.
                plan.conversations = true;
                plan.unread = true;
                if let Err(err) = result {
                    self.emit(BackendEvent::ConversationArchiveFailed {
                        conversation_id,
                        archived,
                    });
                    self.finish_action(label, Err(err));
                } else {
                    self.emit(BackendEvent::ConversationArchiveChanged {
                        conversation_id,
                        archived,
                    });
                }
            }
            AppCommand::SaveSetupIdentity { identity } => {
                plan = self.execute_save_setup_identity(&identity).await;
            }
            AppCommand::RestoreSetup { credentials } => {
                let result = self.client.restore_setup(&credentials).await;
                self.finish_action("Restore GitHub App credentials", result.map(|_| ()));
                plan.setup = true;
            }
            AppCommand::ReplaceSetupApp => {
                let result = self.client.replace_setup_app().await;
                self.finish_action("Set aside GitHub App credentials", result.map(|_| ()));
                plan.setup = true;
            }
            AppCommand::ActivateSetup => {
                self.execute_activate_setup().await;
            }
            AppCommand::SaveProviderKey {
                target,
                provider,
                key,
            } => {
                let res = self
                    .client
                    .save_provider_key(&target, &provider, &key)
                    .await;
                self.finish_action("Save credential", res.map(|_| ()));
                plan = RefreshPlan::credentials(&view);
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
                plan = RefreshPlan::credentials(&view);
            }
            AppCommand::SubmitProviderCode { id, code } => {
                let res = self.client.submit_provider_code(&id, &code).await;
                self.finish_action("Submit sign-in code", res.map(|_| ()));
                plan = RefreshPlan::credentials(&view);
            }
            AppCommand::CancelProviderLogin { id } => {
                let res = self.client.cancel_provider_login(&id).await;
                self.finish_action("Cancel sign-in", res.map(|_| ()));
                plan = RefreshPlan::credentials(&view);
            }
            AppCommand::DisconnectProvider { target, provider } => {
                let res = self.client.disconnect_provider(&target, &provider).await;
                self.finish_action("Disconnect credential", res.map(|_| ()));
                plan = RefreshPlan::credentials(&view);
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
                    save: replacement.save,
                    result: mapped,
                });
                if succeeded {
                    plan = RefreshPlan::configuration_write(&kind, &view);
                } else if is_stale {
                    plan.configuration = true;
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
                    save: None,
                    result: mapped,
                });
                if succeeded {
                    plan = RefreshPlan::configuration_write("repository", &view);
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
                    save: write.save,
                    result: mapped,
                });
                if succeeded {
                    plan = RefreshPlan::configuration_write(&kind, &view);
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
                    plan = RefreshPlan::configuration_write("revision", &view);
                }
            }
            AppCommand::RunWorkerPreflight { worker } => {
                let _ = self.ensure_member_session().await;
                let result = self
                    .client
                    .run_worker_preflight(&worker)
                    .await
                    .map_err(|err| err.to_string());
                self.emit(BackendEvent::WorkerPreflightFinished { worker, result });
                plan = RefreshPlan {
                    workers: true,
                    configuration: true,
                    desk: true,
                    ..RefreshPlan::navigation()
                };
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
                    plan.members = true;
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
                    plan.members = true;
                }
            }
            AppCommand::CheckUpgrade => {
                let _ = self.ensure_member_session().await;
                let result = match self.client.check_upgrade().await {
                    Ok(view) => Ok(view),
                    Err(err) => self.upgrade_in_doubt(&err).await.ok_or_else(|| {
                        self.observe_api_error(&err);
                        warn!(error = %err, "Failed to check for server upgrades");
                        err.to_string()
                    }),
                };
                self.emit(BackendEvent::UpgradeLoaded(result));
            }
            AppCommand::StartUpgrade { timing, version } => {
                let _ = self.ensure_member_session().await;
                let mut res = self
                    .client
                    .start_upgrade(&UpgradeRequest { timing, version })
                    .await
                    .map(|_| ());
                if let Err(err) = &res
                    && let Some(view) = self.upgrade_in_doubt(err).await
                {
                    self.emit(BackendEvent::UpgradeLoaded(Ok(view)));
                    res = Ok(());
                }
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::UpgradeStarted { error });
                self.finish_action("Start upgrade", res);
                plan.upgrade = true;
            }
            AppCommand::CancelUpgrade => {
                let _ = self.ensure_member_session().await;
                let res = self.client.cancel_upgrade().await;
                let error = res.as_ref().err().map(ToString::to_string);
                self.emit(BackendEvent::UpgradeCancelled { error });
                self.finish_action("Cancel upgrade", res.map(|_| ()));
                plan.upgrade = true;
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
                plan.supervisor_grants = true;
                plan.supervisor_actions = true;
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
                    plan.tokens = true;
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
                    plan.tokens = true;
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
                    plan.tokens = true;
                }
            }
            AppCommand::CallOperation {
                request_id,
                operation,
                parameters,
                repository,
                label,
            } => {
                let _ = self.ensure_member_session().await;
                let mut res = self
                    .client
                    .call_operation(&operation, parameters, repository.as_deref())
                    .await;
                if operation == "usine.approve" && res.as_ref().is_err_and(is_operation_rejected) {
                    info!(operation = %operation, "Someone else approved or ended the run");
                    res = Ok(Message {
                        message: NO_LONGER_WAITS.to_owned(),
                        ..Message::default()
                    });
                }
                match &res {
                    Ok(msg) => {
                        info!(operation = %operation, code = %msg.code, "Declared operation completed");
                        // An operation can also change a worker or a plugin.
                        plan = RefreshPlan {
                            workers: true,
                            configuration: true,
                            run_tail: true,
                            plugins: true,
                            ..RefreshPlan::work()
                        };
                    }
                    Err(err) => {
                        self.observe_api_error(err);
                        warn!(operation = %operation, error = %err, "Declared operation failed");
                    }
                }
                let label = if label.trim().is_empty() {
                    operation.clone()
                } else {
                    label
                };
                let result = res.map_err(|err| err.to_string());
                let error = result.as_ref().err().cloned();
                self.finish_write(error, |_| BackendEvent::OperationResult {
                    request_id,
                    operation,
                    label,
                    result,
                });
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
                    plan = RefreshPlan::navigation();
                    plan.plugins = true;
                }
            }
            _ => {}
        }
        plan
    }
}
