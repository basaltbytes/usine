use super::*;
use crate::api::types::AttentionRef;
use crate::commands::{
    AttentionTarget, ConversationCreateOrigin, InterveneKind, ReviewOutcome, ReviewSend,
};
use crate::flow::EntitySaveFailure;

fn mutation_family(command: &AppCommand) -> &'static str {
    match command {
        AppCommand::DismissNeed { .. } | AppCommand::UndoDismissNeed { .. } => "attention",
        AppCommand::CreateIssue { .. } | AppCommand::MoveItemLane { .. } => "board",
        AppCommand::MergePull { .. } => "merge",
        AppCommand::RunAction { .. }
        | AppCommand::RunAgainUnchanged { .. }
        | AppCommand::Intervene { .. } => "run",
        AppCommand::ToggleLoopPause { .. }
        | AppCommand::SaveFlowBatch { .. }
        | AppCommand::CreateLoop { .. }
        | AppCommand::SaveLoopText { .. }
        | AppCommand::DeleteLoop { .. } => "flow",
        AppCommand::SaveConfigurationEntity { .. }
        | AppCommand::RegisterConfigurationRepository { .. }
        | AppCommand::DeleteConfigurationEntity { .. }
        | AppCommand::RevertConfigurationRevision { .. } => "configuration",
        AppCommand::CreateConversation { .. }
        | AppCommand::SendConversationMessage { .. }
        | AppCommand::CancelConversationTurn { .. }
        | AppCommand::AnswerPermissionRequest { .. }
        | AppCommand::MarkConversationRead { .. }
        | AppCommand::MoveTurnToInstance { .. }
        | AppCommand::RunTurnAgain { .. }
        | AppCommand::SetConversationArchived { .. } => "conversation",
        AppCommand::RemoveComputer { .. }
        | AppCommand::RenameComputer { .. }
        | AppCommand::ReportComputer { .. } => "computer",
        AppCommand::SaveSetupIdentity { .. }
        | AppCommand::RestoreSetup { .. }
        | AppCommand::ReplaceSetupApp
        | AppCommand::ActivateSetup => "setup",
        AppCommand::SaveProviderKey { .. }
        | AppCommand::StartProviderLogin { .. }
        | AppCommand::SubmitProviderCode { .. }
        | AppCommand::CancelProviderLogin { .. }
        | AppCommand::DisconnectProvider { .. } => "provider",
        AppCommand::RunWorkerPreflight { .. } => "worker",
        AppCommand::AddMember { .. } | AppCommand::RemoveMember { .. } => "member",
        AppCommand::CheckUpgrade | AppCommand::StartUpgrade { .. } | AppCommand::CancelUpgrade => {
            "upgrade"
        }
        AppCommand::CreateToken(_)
        | AppCommand::UpdateTokenScopes { .. }
        | AppCommand::RevokeToken { .. } => "token",
        AppCommand::CallOperation { .. } | AppCommand::RunPluginPreflight { .. } => "operation",
        AppCommand::RevokeStandingGrant { .. } => "supervisor",
        AppCommand::DownloadAttachment { .. } => "attachment",
        AppCommand::DownloadStepOutput { .. } => "output",
        _ => "other",
    }
}

impl RuntimeActor {
    fn attention_offline(&self, target: AttentionTarget) {
        let error = Some("Local server is not running".to_owned());
        self.sink.emit(BackendEvent::AttentionActionFinished {
            target,
            error: error.clone(),
        });
        self.sink.emit(BackendEvent::ActionFinished {
            label: "Server action".to_owned(),
            error,
        });
    }

    /// Posts a message with comments once the disk has them as on their way. Otherwise the app would
    /// take them for unsent after a restart, and send them again.
    pub(super) fn send_review(&mut self, send: ReviewSend) {
        let ReviewSend {
            request,
            comments,
            message,
        } = send;
        if let Err(error) = self.save_review_comments(&comments) {
            warn!(request, %error, "Held back comments on diff lines that aren't on disk");
            let error = format!("Couldn't save your comments: {error}");
            self.sink.emit(BackendEvent::TaskReviewSent {
                request,
                outcome: ReviewOutcome::Refused(error),
            });
            return;
        }
        self.dispatch_mutation(message);
    }

    pub(in crate::runtime) fn dispatch_mutation(&mut self, mutation: AppCommand) {
        if matches!(
            mutation,
            AppCommand::SaveSetupIdentity { .. } | AppCommand::ActivateSetup
        ) {
            self.bootstrap_member_absent = false;
        }
        let tracks_config_write = matches!(
            mutation,
            AppCommand::SaveConfigurationEntity { .. }
                | AppCommand::RegisterConfigurationRepository { .. }
                | AppCommand::DeleteConfigurationEntity { .. }
                | AppCommand::RevertConfigurationRevision { .. }
        );
        if let Some(ctx) = self.fetch_ctx() {
            if tracks_config_write {
                self.config_save_in_flight = self.config_save_in_flight.saturating_add(1);
            }
            let family = mutation_family(&mutation);
            let view = self.active_view.clone();
            tokio::spawn(async move {
                let plan = ctx.execute_mutation(mutation, view).await;
                if tracks_config_write {
                    ctx.send_internal(InternalEvent::ConfigWriteDone {
                        generation: ctx.my_gen,
                    });
                }
                let generation = ctx.my_gen;
                if plan.is_empty() {
                    info!(family, generation, "Write requested no refresh");
                } else {
                    info!(family, generation, ?plan, "Queueing post-write refresh");
                    if ctx
                        .internal_tx
                        .send(InternalEvent::RefreshAfterWrite {
                            family,
                            generation,
                            plan,
                        })
                        .is_err()
                    {
                        info!(
                            family,
                            generation, "Dropped post-write refresh because the actor stopped"
                        );
                    }
                }
            });
        } else {
            match mutation {
                AppCommand::DismissNeed { id, revision }
                | AppCommand::UndoDismissNeed { id, revision } => {
                    self.attention_offline(AttentionTarget::Entry(AttentionRef { id, revision }));
                }
                AppCommand::CheckUpgrade => {
                    self.sink.emit(BackendEvent::UpgradeLoaded(Err(
                        "Local server is not running".to_owned(),
                    )));
                }
                AppCommand::CreateIssue { project, .. } => {
                    self.sink.emit(BackendEvent::IssueCreated {
                        project,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
                AppCommand::MoveItemLane {
                    project, item_key, ..
                } => {
                    self.sink.emit(BackendEvent::BoardMoveFinished {
                        project,
                        item_key,
                        error: Some("Local server is not running".to_owned()),
                    });
                }
                AppCommand::RunAction { run_id, action } => {
                    self.sink.emit(BackendEvent::RunActionFinished {
                        run_id,
                        label: run_action_label(&action).to_owned(),
                        error: Some("Local server is not running".to_owned()),
                    });
                }
                AppCommand::RunAgainUnchanged {
                    item_key,
                    run_id,
                    project,
                    open_on_claim,
                    ..
                } => {
                    self.sink.emit(BackendEvent::RunAgainFinished {
                        item_key,
                        run_id,
                        project,
                        result: Err("Local server is not running".to_owned()),
                        open_on_claim,
                    });
                }
                AppCommand::SaveLoopText {
                    request_id,
                    project,
                    name,
                    ..
                } => {
                    let message = "Local server is not running".to_owned();
                    self.sink.emit(BackendEvent::LoopTextSaveFailed {
                        request_id,
                        project,
                        name,
                        failure: EntitySaveFailure::Failed {
                            message: message.clone(),
                        },
                    });
                    self.sink.emit(BackendEvent::ActionFinished {
                        label: "Save loop".to_owned(),
                        error: Some(message),
                    });
                }
                AppCommand::MergePull {
                    task, pull_number, ..
                } => {
                    self.sink.emit(BackendEvent::MergePullFinished {
                        task,
                        pull_number,
                        error: Some("Local server is not running".to_owned()),
                    });
                }
                AppCommand::Intervene {
                    review_request: Some(request),
                    ..
                }
                | AppCommand::SendConversationMessage {
                    review_request: Some(request),
                    ..
                }
                | AppCommand::CreateConversation {
                    origin: ConversationCreateOrigin::TaskReview(request),
                    ..
                } => {
                    self.sink.emit(BackendEvent::TaskReviewSent {
                        request,
                        outcome: ReviewOutcome::Refused("Local server is not running".into()),
                    });
                }
                AppCommand::Intervene {
                    run_id,
                    action: InterveneKind::ReturnAnswer,
                    ..
                } => self.attention_offline(AttentionTarget::Answer(run_id)),
                AppCommand::Intervene {
                    run_id,
                    attempt_id,
                    action,
                    ..
                } => {
                    let clear_draft = matches!(action, InterveneKind::OperatorMessage(_));
                    self.sink.emit(BackendEvent::InterveneFinished {
                        run_id,
                        attempt_id,
                        clear_draft,
                        error: Some("Local server is not running".to_owned()),
                    });
                    self.sink.emit(BackendEvent::ActionFinished {
                        label: "Send intervention".to_owned(),
                        error: Some("Local server is not running".to_owned()),
                    });
                }
                AppCommand::DownloadAttachment {
                    conversation_id,
                    file,
                    destination: None,
                } => {
                    self.sink.emit(BackendEvent::AttachmentPreview {
                        conversation_id,
                        id: file.id,
                        result: Err("Server is not running".into()),
                    });
                }
                AppCommand::CreateConversation { origin, .. } => {
                    let message = "Local server is not running".to_owned();
                    match origin {
                        ConversationCreateOrigin::RunDrawer => {
                            self.sink.emit(BackendEvent::ConversationCreateFailed {
                                error: message.clone(),
                            });
                        }
                        _ => {
                            self.sink.emit(BackendEvent::ConversationStartFailed {
                                message: message.clone(),
                                not_ready: true,
                            });
                        }
                    }
                    self.sink.emit(BackendEvent::ActionFinished {
                        label: "Start conversation".to_owned(),
                        error: Some(message),
                    });
                }
                AppCommand::SendConversationMessage {
                    conversation_id, ..
                } => {
                    let message = "Local server is not running".to_owned();
                    self.sink.emit(BackendEvent::ConversationPostFailed {
                        conversation_id,
                        message: message.clone(),
                    });
                    self.sink.emit(BackendEvent::ActionFinished {
                        label: "Send message".to_owned(),
                        error: Some(message),
                    });
                }
                AppCommand::MoveTurnToInstance {
                    conversation_id,
                    turn_id,
                }
                | AppCommand::RunTurnAgain {
                    conversation_id,
                    turn_id,
                    ..
                } => {
                    let message = "The server is not running".to_owned();
                    self.sink.emit(BackendEvent::TurnActionFinished {
                        conversation_id,
                        turn_id,
                        error: Some(message.clone()),
                    });
                    self.sink.emit(BackendEvent::ActionFinished {
                        label: "Run the message again".to_owned(),
                        error: Some(message),
                    });
                }
                AppCommand::CancelConversationTurn {
                    conversation_id,
                    turn_id,
                } => {
                    let message = "Local server is not running".to_owned();
                    self.sink.emit(BackendEvent::ConversationTurnCancelFailed {
                        conversation_id,
                        turn_id,
                        message: message.clone(),
                    });
                    self.sink.emit(BackendEvent::ActionFinished {
                        label: "Cancel turn".to_owned(),
                        error: Some(message),
                    });
                }
                AppCommand::SetConversationArchived {
                    conversation_id,
                    archived,
                } => {
                    let label = if archived { "Archive" } else { "Unarchive" };
                    self.sink.emit(BackendEvent::ConversationArchiveFailed {
                        conversation_id,
                        archived,
                    });
                    self.sink.emit(BackendEvent::ActionFinished {
                        label: label.to_owned(),
                        error: Some("Local server is not running".to_owned()),
                    });
                }
                AppCommand::AnswerPermissionRequest {
                    conversation_id,
                    request_id,
                    ..
                } => {
                    let message = "Local server is not running".to_owned();
                    self.sink.emit(BackendEvent::PermissionAnswerFailed {
                        conversation_id,
                        request_id,
                        message: message.clone(),
                    });
                    self.sink.emit(BackendEvent::ActionFinished {
                        label: "Answer permission request".to_owned(),
                        error: Some(message),
                    });
                }
                AppCommand::SaveConfigurationEntity {
                    kind,
                    identifier,
                    replacement,
                } => {
                    self.sink.emit(BackendEvent::ConfigurationEntitySaved {
                        kind,
                        identifier,
                        save: replacement.save,
                        result: Err(ConfigurationWriteError::offline(
                            "Local server is not running",
                        )),
                    });
                }
                AppCommand::RegisterConfigurationRepository { repository } => {
                    self.sink.emit(BackendEvent::ConfigurationEntitySaved {
                        kind: "repository".to_owned(),
                        identifier: repository,
                        save: None,
                        result: Err(ConfigurationWriteError::offline(
                            "Local server is not running",
                        )),
                    });
                }
                AppCommand::DeleteConfigurationEntity {
                    kind,
                    identifier,
                    write,
                } => {
                    self.sink.emit(BackendEvent::ConfigurationEntityDeleted {
                        kind,
                        identifier,
                        save: write.save,
                        result: Err(ConfigurationWriteError::offline(
                            "Local server is not running",
                        )),
                    });
                }
                AppCommand::RevertConfigurationRevision { number, .. } => {
                    self.sink.emit(BackendEvent::ConfigurationRevisionReverted {
                        number,
                        result: Err(ConfigurationWriteError::offline(
                            "Local server is not running",
                        )),
                    });
                }
                AppCommand::RunWorkerPreflight { worker } => {
                    self.sink.emit(BackendEvent::WorkerPreflightFinished {
                        worker,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
                AppCommand::AddMember { login } => {
                    self.sink.emit(BackendEvent::MemberAdded {
                        login,
                        error: Some("Local server is not running".to_owned()),
                    });
                }
                AppCommand::RemoveMember { id } => {
                    self.sink.emit(BackendEvent::MemberRemoved {
                        id,
                        error: Some("Local server is not running".to_owned()),
                    });
                }
                AppCommand::StartUpgrade { .. } => {
                    self.sink.emit(BackendEvent::UpgradeStarted {
                        error: Some("Local server is not running".to_owned()),
                    });
                }
                AppCommand::CancelUpgrade => {
                    self.sink.emit(BackendEvent::UpgradeCancelled {
                        error: Some("Local server is not running".to_owned()),
                    });
                }
                AppCommand::RevokeStandingGrant { grant_id } => {
                    self.sink.emit(BackendEvent::StandingGrantRevoked {
                        grant_id,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
                AppCommand::CreateToken(req) => {
                    self.sink.emit(BackendEvent::TokenCreated {
                        name: req.name,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
                AppCommand::UpdateTokenScopes { id, .. } => {
                    self.sink.emit(BackendEvent::TokenScopesUpdated {
                        id,
                        error: Some("Local server is not running".to_owned()),
                    });
                }
                AppCommand::RevokeToken { id } => {
                    self.sink.emit(BackendEvent::TokenRevoked {
                        id,
                        error: Some("Local server is not running".to_owned()),
                    });
                }
                AppCommand::CallOperation {
                    request_id,
                    operation,
                    label,
                    ..
                } => {
                    self.sink.emit(BackendEvent::OperationResult {
                        request_id,
                        operation,
                        label,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
                AppCommand::RunPluginPreflight { name } => {
                    self.sink.emit(BackendEvent::PluginPreflightLoaded {
                        name,
                        result: Err("Local server is not running".to_owned()),
                    });
                }
                _ => {
                    self.sink.emit(BackendEvent::ActionFinished {
                        label: "Server action".to_owned(),
                        error: Some("Local server is not running".to_owned()),
                    });
                }
            }
        }
    }
}
