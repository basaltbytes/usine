use super::*;

impl FetchCtx {
    pub(super) async fn execute_admin_mutation(&self, cmd: AppCommand, view: ActiveView) {
        match cmd {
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
            AppCommand::CheckUpgrade => {
                let _ = self.ensure_member_session().await;
                let result = self.client.check_upgrade().await.map_err(|err| {
                    self.observe_api_error(&err);
                    warn!(error = %err, "Failed to check for server upgrades");
                    err.to_string()
                });
                self.emit(BackendEvent::UpgradeLoaded(result));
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
}
