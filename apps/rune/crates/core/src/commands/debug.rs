//! `Debug` implementations that leave out secrets and what the operator wrote.

use super::{AppCommand, InterveneKind};

impl InterveneKind {
    /// Names the action in a log.
    pub const fn name(&self) -> &'static str {
        match self {
            Self::Steer(_) => "steer",
            Self::Message { .. } => "message",
            Self::Interrupt => "interrupt",
            Self::Release => "release",
            Self::ReturnAnswer => "return_answer",
            Self::Resume { .. } => "resume",
        }
    }
}

impl std::fmt::Debug for InterveneKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut action = f.debug_struct(self.name());
        match self {
            Self::Steer(text) => action.field("characters", &text.chars().count()),
            Self::Message { text, release } => action
                .field("characters", &text.chars().count())
                .field("release", release),
            Self::Resume { release } => action.field("release", release),
            Self::Interrupt | Self::Release | Self::ReturnAnswer => &mut action,
        }
        .finish()
    }
}

impl std::fmt::Debug for AppCommand {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SaveReaderMemory(_) => f.write_str("SaveReaderMemory"),
            Self::SaveWorkspace(_) => f.write_str("SaveWorkspace"),
            Self::SaveReviewComments(_) => f.write_str("SaveReviewComments"),
            Self::SendReview(send) => f
                .debug_struct("SendReview")
                .field("request", &send.request)
                .field("message", &send.message)
                .finish_non_exhaustive(),
            Self::SaveProviderKey {
                target, provider, ..
            } => f
                .debug_struct("SaveProviderKey")
                .field("target", target)
                .field("provider", provider)
                .field("key", &"[REDACTED]")
                .finish(),
            Self::SubmitProviderCode { id, .. } => f
                .debug_struct("SubmitProviderCode")
                .field("id", id)
                .field("code", &"[REDACTED]")
                .finish(),
            Self::SwitchInstance(dir) => f.debug_tuple("SwitchInstance").field(dir).finish(),
            Self::RetryServer => f.write_str("RetryServer"),
            Self::RestartServer => f.write_str("RestartServer"),
            Self::ReadInstanceUpgrade => f.write_str("ReadInstanceUpgrade"),
            Self::UpgradeInstance => f.write_str("UpgradeInstance"),
            Self::EnterOverview => f.write_str("EnterOverview"),
            Self::RefreshAll => f.write_str("RefreshAll"),
            Self::SelectProject(p) => f.debug_tuple("SelectProject").field(p).finish(),
            Self::SelectProjectFull(p) => f.debug_tuple("SelectProjectFull").field(p).finish(),
            Self::LoadProject { project } => f
                .debug_struct("LoadProject")
                .field("project", project)
                .finish(),
            Self::LoadConfiguration => f.write_str("LoadConfiguration"),
            Self::LoadTaskReview { anchor, .. } => {
                f.debug_tuple("LoadTaskReview").field(anchor).finish()
            }
            Self::RefreshConversations => f.write_str("RefreshConversations"),
            Self::LoadFoldedLane {
                project,
                lane,
                offset,
            } => f
                .debug_struct("LoadFoldedLane")
                .field("project", project)
                .field("lane", lane)
                .field("offset", offset)
                .finish(),
            Self::ForgetDetail(key) => f.debug_tuple("ForgetDetail").field(key).finish(),
            Self::HoverDetail { key, hovered } => f
                .debug_tuple("HoverDetail")
                .field(key)
                .field(hovered)
                .finish(),
            Self::WindowVisible(visible) => f.debug_tuple("WindowVisible").field(visible).finish(),
            Self::OpenTask {
                repository, number, ..
            } => f
                .debug_struct("OpenTask")
                .field("repository", repository)
                .field("number", number)
                .finish(),
            Self::SetTaskReviewConversation(id) => f
                .debug_tuple("SetTaskReviewConversation")
                .field(id)
                .finish(),
            Self::CloseTaskReview => f.write_str("CloseTaskReview"),
            Self::CloseTask => f.write_str("CloseTask"),
            Self::LoadMoreTaskRuns {
                repository,
                number,
                offset,
            } => f
                .debug_struct("LoadMoreTaskRuns")
                .field("repository", repository)
                .field("number", number)
                .field("offset", offset)
                .finish(),
            Self::LoadPullRequestFiles {
                project,
                comparison,
            } => f
                .debug_struct("LoadPullRequestFiles")
                .field("project", project)
                .field("comparison", comparison)
                .finish(),
            Self::OpenRun { run_id, .. } => {
                f.debug_struct("OpenRun").field("run_id", run_id).finish()
            }
            Self::CloseRun => f.write_str("CloseRun"),
            Self::LoadEarlierTranscript {
                run_id,
                attempt_id,
                before,
            } => f
                .debug_struct("LoadEarlierTranscript")
                .field("run_id", run_id)
                .field("attempt_id", attempt_id)
                .field("before", before)
                .finish(),
            Self::LoadRunText { task, run_id, part } => f
                .debug_struct("LoadRunText")
                .field("task", task)
                .field("run_id", run_id)
                .field("part", part)
                .finish(),
            Self::LoadStepOutput { task, run_id, name } => f
                .debug_struct("LoadStepOutput")
                .field("task", task)
                .field("run_id", run_id)
                .field("name", name)
                .finish(),
            Self::LoadProjectBlob {
                task,
                project,
                repository,
                sha,
            } => f
                .debug_struct("LoadProjectBlob")
                .field("task", task)
                .field("project", project)
                .field("repository", repository)
                .field("sha", sha)
                .finish(),
            Self::LoadWalkthroughReview { run_id, name, read } => f
                .debug_struct("LoadWalkthroughReview")
                .field("run_id", run_id)
                .field("name", name)
                .field("read", read)
                .finish(),
            Self::SaveWalkthroughReview {
                run_id,
                name,
                seq,
                state,
            } => f
                .debug_struct("SaveWalkthroughReview")
                .field("run_id", run_id)
                .field("name", name)
                .field("seq", seq)
                .field("stamp", &state.stamp)
                .finish(),
            Self::LoadTaskRunHistory { repository, number } => f
                .debug_struct("LoadTaskRunHistory")
                .field("repository", repository)
                .field("number", number)
                .finish(),
            Self::SetLaneFolded {
                project,
                lane_id,
                folded,
            } => f
                .debug_struct("SetLaneFolded")
                .field("project", project)
                .field("lane_id", lane_id)
                .field("folded", folded)
                .finish(),
            Self::SetSidebarFolded { key, folded } => f
                .debug_struct("SetSidebarFolded")
                .field("key", key)
                .field("folded", folded)
                .finish(),
            Self::ChangePresence(change) => f.debug_tuple("ChangePresence").field(change).finish(),
            Self::SetTheme(id) => f.debug_tuple("SetTheme").field(id).finish(),
            Self::SetExperimental { flag, on } => f
                .debug_struct("SetExperimental")
                .field("flag", &flag.name())
                .field("on", on)
                .finish(),
            Self::ReloadConfig => f.write_str("ReloadConfig"),
            Self::LoadDesktopPlugins { id } => f
                .debug_struct("LoadDesktopPlugins")
                .field("id", id)
                .finish(),
            Self::SetPluginEnabled { id, enabled } => f
                .debug_struct("SetPluginEnabled")
                .field("id", id)
                .field("enabled", enabled)
                .finish(),
            Self::ApproveDesktopPlugin { id, permissions } => f
                .debug_struct("ApproveDesktopPlugin")
                .field("id", id)
                .field("permissions", permissions)
                .finish(),
            Self::PreparePluginPath(reveal) => {
                f.debug_tuple("PreparePluginPath").field(reveal).finish()
            }
            Self::CreateDesktopPlugin {
                request,
                plugin,
                hidden,
            } => f
                .debug_struct("CreateDesktopPlugin")
                .field("request", request)
                .field("plugin", plugin)
                .field("hidden", hidden)
                .finish(),
            Self::PluginFetch {
                plugin,
                request,
                what,
                wanted: _,
            } => f
                .debug_struct("PluginFetch")
                .field("plugin", plugin)
                .field("request", request)
                .field("what", what)
                .finish_non_exhaustive(),
            Self::OpenLoops => f.write_str("OpenLoops"),
            Self::FetchFlowProject { project } => f
                .debug_struct("FetchFlowProject")
                .field("project", project)
                .finish(),
            Self::ReloadFlowEntity {
                project,
                kind,
                identifier,
            } => f
                .debug_struct("ReloadFlowEntity")
                .field("project", project)
                .field("kind", kind)
                .field("identifier", identifier)
                .finish(),
            Self::CheckLoopDraft {
                request_id, name, ..
            } => f
                .debug_struct("CheckLoopDraft")
                .field("request_id", request_id)
                .field("name", name)
                .finish(),
            Self::PreviewLoop { name, item_key, .. } => f
                .debug_struct("PreviewLoop")
                .field("name", name)
                .field("item_key", item_key)
                .finish(),
            Self::SaveFlowBatch {
                request_id,
                project,
                saves,
            } => f
                .debug_struct("SaveFlowBatch")
                .field("request_id", request_id)
                .field("project", project)
                .field("saves_len", &saves.len())
                .finish(),
            Self::CreateLoop {
                project,
                short_name,
                ..
            } => f
                .debug_struct("CreateLoop")
                .field("project", project)
                .field("short_name", short_name)
                .finish(),
            Self::SaveLoopText {
                request_id,
                project,
                name,
                expected,
                ..
            } => f
                .debug_struct("SaveLoopText")
                .field("request_id", request_id)
                .field("project", project)
                .field("name", name)
                .field("expected", expected)
                .finish(),
            Self::DeleteLoop {
                project,
                name,
                expected,
                ..
            } => f
                .debug_struct("DeleteLoop")
                .field("project", project)
                .field("name", name)
                .field("expected", expected)
                .finish(),
            Self::OpenConversations => f.write_str("OpenConversations"),
            Self::SelectConversation(id) => f.debug_tuple("SelectConversation").field(id).finish(),
            Self::OpenSetup => f.write_str("OpenSetup"),
            Self::CheckSetup => f.write_str("CheckSetup"),
            Self::DismissNeed { id, .. } => f.debug_struct("DismissNeed").field("id", id).finish(),
            Self::UndoDismissNeed { id, .. } => {
                f.debug_struct("UndoDismissNeed").field("id", id).finish()
            }
            Self::CreateIssue { project, draft } => f
                .debug_struct("CreateIssue")
                .field("project", project)
                .field("repository", &draft.repository)
                .field("to_lane", &draft.to_lane)
                .finish_non_exhaustive(),
            Self::MoveItemLane {
                project,
                repository,
                number,
                item_key,
                to_lane,
            } => f
                .debug_struct("MoveItemLane")
                .field("project", project)
                .field("repository", repository)
                .field("number", number)
                .field("item_key", item_key)
                .field("to_lane", to_lane)
                .finish(),
            Self::CheckMerge {
                task,
                pull_number,
                head,
                request,
            } => f
                .debug_struct("CheckMerge")
                .field("task", task)
                .field("pull_number", pull_number)
                .field("head", head)
                .field("request", request)
                .finish(),
            Self::MergePull {
                task,
                repository,
                pull_number,
                head,
                method,
            } => f
                .debug_struct("MergePull")
                .field("task", task)
                .field("repository", repository)
                .field("pull_number", pull_number)
                .field("head", head)
                .field("method", method)
                .finish(),
            Self::RunAction { run_id, action } => f
                .debug_struct("RunAction")
                .field("run_id", run_id)
                .field("action", action)
                .finish(),
            Self::RunAgainUnchanged {
                item_key,
                run_id,
                project,
                open_on_claim,
                ..
            } => f
                .debug_struct("RunAgainUnchanged")
                .field("item_key", item_key)
                .field("run_id", run_id)
                .field("project", project)
                .field("open_on_claim", open_on_claim)
                .finish(),
            Self::Intervene {
                run_id,
                attempt_id,
                target,
                action,
                review_request,
            } => f
                .debug_struct("Intervene")
                .field("run_id", run_id)
                .field("attempt_id", attempt_id)
                .field("target", target)
                .field("action", action)
                .field("review_request", review_request)
                .finish(),
            Self::ToggleLoopPause { loop_name, pause } => f
                .debug_struct("ToggleLoopPause")
                .field("loop_name", loop_name)
                .field("pause", pause)
                .finish(),
            Self::ReadAttachments { .. } => f.write_str("ReadAttachments"),
            Self::DownloadStepOutput { .. } => f.write_str("DownloadStepOutput"),
            Self::DownloadAttachment { .. } => f.write_str("DownloadAttachment"),
            Self::CreateConversation {
                project,
                title,
                anchor,
                origin,
                ..
            } => f
                .debug_struct("CreateConversation")
                .field("project", project)
                .field("title", title)
                .field("anchor", anchor)
                .field("origin", origin)
                .finish(),
            Self::MoveTurnToInstance { turn_id, .. } => {
                f.debug_tuple("MoveTurnToInstance").field(turn_id).finish()
            }
            Self::RunTurnAgain { turn_id, place, .. } => f
                .debug_struct("RunTurnAgain")
                .field("turn_id", turn_id)
                .field("place", place)
                .finish(),
            Self::Computer(command) => f.debug_tuple("Computer").field(command).finish(),
            Self::RemoveComputer { id } => f.debug_tuple("RemoveComputer").field(id).finish(),
            Self::RenameComputer { id, .. } => f.debug_tuple("RenameComputer").field(id).finish(),
            Self::SendConversationMessage {
                conversation_id, ..
            } => f
                .debug_struct("SendConversationMessage")
                .field("conversation_id", conversation_id)
                .finish(),
            Self::CancelConversationTurn {
                conversation_id,
                turn_id,
            } => f
                .debug_struct("CancelConversationTurn")
                .field("conversation_id", conversation_id)
                .field("turn_id", turn_id)
                .finish(),
            Self::AnswerPermissionRequest {
                conversation_id,
                request_id,
                answer,
            } => f
                .debug_struct("AnswerPermissionRequest")
                .field("conversation_id", conversation_id)
                .field("request_id", request_id)
                .field("answer", answer)
                .finish(),
            Self::MarkConversationRead {
                conversation_id,
                through,
            } => f
                .debug_struct("MarkConversationRead")
                .field("conversation_id", conversation_id)
                .field("through", through)
                .finish(),
            Self::SetConversationArchived {
                conversation_id,
                archived,
            } => f
                .debug_struct("SetConversationArchived")
                .field("conversation_id", conversation_id)
                .field("archived", archived)
                .finish(),
            Self::LoadOwnerAvatar { owner } => f
                .debug_struct("LoadOwnerAvatar")
                .field("owner", owner)
                .finish(),
            Self::SaveSetupIdentity { identity } => f
                .debug_struct("SaveSetupIdentity")
                .field("identity", identity)
                .finish(),
            Self::RestoreSetup { .. } => f.write_str("RestoreSetup"),
            Self::ReplaceSetupApp => f.write_str("ReplaceSetupApp"),
            Self::CheckConfigurationDraft {
                kind, identifier, ..
            } => f
                .debug_struct("CheckConfigurationDraft")
                .field("kind", kind)
                .field("identifier", identifier)
                .finish(),
            Self::ActivateSetup => f.write_str("ActivateSetup"),
            Self::StartProviderLogin { target, provider } => f
                .debug_struct("StartProviderLogin")
                .field("target", target)
                .field("provider", provider)
                .finish(),
            Self::CancelProviderLogin { id } => f
                .debug_struct("CancelProviderLogin")
                .field("id", id)
                .finish(),
            Self::DisconnectProvider { target, provider } => f
                .debug_struct("DisconnectProvider")
                .field("target", target)
                .field("provider", provider)
                .finish(),
            Self::LoadSession => f.write_str("LoadSession"),
            Self::LoadStatistics { window } => f
                .debug_struct("LoadStatistics")
                .field("window", window)
                .finish(),
            Self::CloseRunStatistics => f.write_str("CloseRunStatistics"),
            Self::LoadRunStatistics { window } => f
                .debug_struct("LoadRunStatistics")
                .field("window", window)
                .finish(),
            Self::EnterConfigSection { section } => f
                .debug_struct("EnterConfigSection")
                .field("section", section)
                .finish(),
            Self::LoadConfigurationEntity { kind, identifier } => f
                .debug_struct("LoadConfigurationEntity")
                .field("kind", kind)
                .field("identifier", identifier)
                .finish(),
            Self::ProbeConfigurationEntity { kind, identifier } => f
                .debug_struct("ProbeConfigurationEntity")
                .field("kind", kind)
                .field("identifier", identifier)
                .finish(),
            Self::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            } => f
                .debug_struct("SaveConfigurationEntity")
                .field("kind", kind)
                .field("identifier", identifier)
                .field("expected", &replacement.expected)
                .finish(),
            Self::RegisterConfigurationRepository { repository } => f
                .debug_struct("RegisterConfigurationRepository")
                .field("repository", repository)
                .finish(),
            Self::DeleteConfigurationEntity {
                kind,
                identifier,
                write,
            } => f
                .debug_struct("DeleteConfigurationEntity")
                .field("kind", kind)
                .field("identifier", identifier)
                .field("expected", &write.expected)
                .finish(),
            Self::PollConfigurationWrites => f.write_str("PollConfigurationWrites"),
            Self::LoadConfigurationRevisions {
                project,
                kind,
                identifier,
                before,
            } => f
                .debug_struct("LoadConfigurationRevisions")
                .field("project", project)
                .field("kind", kind)
                .field("identifier", identifier)
                .field("before", before)
                .finish(),
            Self::LoadConfigurationRevision { number } => f
                .debug_struct("LoadConfigurationRevision")
                .field("number", number)
                .finish(),
            Self::RevertConfigurationRevision { number, write } => f
                .debug_struct("RevertConfigurationRevision")
                .field("number", number)
                .field("expected", &write.expected)
                .finish(),
            Self::LoadConfigurationRepositories => f.write_str("LoadConfigurationRepositories"),
            Self::LoadRepositoryLabels { repository } => f
                .debug_struct("LoadRepositoryLabels")
                .field("repository", repository)
                .finish(),
            Self::LoadWorkers => f.write_str("LoadWorkers"),
            Self::RunWorkerPreflight { worker } => f
                .debug_struct("RunWorkerPreflight")
                .field("worker", worker)
                .finish(),
            Self::LoadMembers => f.write_str("LoadMembers"),
            Self::AddMember { login } => f.debug_struct("AddMember").field("login", login).finish(),
            Self::RemoveMember { id } => f.debug_struct("RemoveMember").field("id", id).finish(),
            Self::LoadGitHubIdentity => f.write_str("LoadGitHubIdentity"),
            Self::LoadProviders => f.write_str("LoadProviders"),
            Self::LoadUpgrade => f.write_str("LoadUpgrade"),
            Self::CheckUpgrade => f.write_str("CheckUpgrade"),
            Self::StartUpgrade { timing, version } => f
                .debug_struct("StartUpgrade")
                .field("timing", timing)
                .field("version", version)
                .finish(),
            Self::CancelUpgrade => f.write_str("CancelUpgrade"),
            Self::LoadSupervisorGrants => f.write_str("LoadSupervisorGrants"),
            Self::RevokeStandingGrant { grant_id } => f
                .debug_struct("RevokeStandingGrant")
                .field("grant_id", grant_id)
                .finish(),
            Self::LoadSupervisorActions => f.write_str("LoadSupervisorActions"),
            Self::LoadTokens => f.write_str("LoadTokens"),
            Self::CreateToken(req) => f
                .debug_struct("CreateToken")
                .field("name", &req.name)
                .field("scopes_len", &req.scopes.len())
                .finish(),
            Self::UpdateTokenScopes { id, request } => f
                .debug_struct("UpdateTokenScopes")
                .field("id", id)
                .field("scopes_len", &request.scopes.len())
                .finish(),
            Self::RevokeToken { id } => f.debug_struct("RevokeToken").field("id", id).finish(),
            Self::CallOperation {
                operation,
                repository,
                label,
                ..
            } => f
                .debug_struct("CallOperation")
                .field("operation", operation)
                .field("repository", repository)
                .field("label", label)
                .finish(),
            Self::LoadPlugins => f.write_str("LoadPlugins"),
            Self::RunPluginPreflight { name } => f
                .debug_struct("RunPluginPreflight")
                .field("name", name)
                .finish(),
            Self::LoadPluginOperations => f.write_str("LoadPluginOperations"),
            Self::SignOut { revoke_remote } => f
                .debug_struct("SignOut")
                .field("revoke_remote", revoke_remote)
                .finish(),
            Self::SetUrlSchemeRegistered(registered) => f
                .debug_tuple("SetUrlSchemeRegistered")
                .field(registered)
                .finish(),
            Self::HandleIncomingUrl(_) => f
                .debug_tuple("HandleIncomingUrl")
                .field(&"[REDACTED]")
                .finish(),
            Self::AddLocalConnection { instance_dir, name } => f
                .debug_struct("AddLocalConnection")
                .field("instance_dir", instance_dir)
                .field("name", name)
                .finish(),
            Self::AddRemoteConnection { origin, name } => f
                .debug_struct("AddRemoteConnection")
                .field("origin", origin)
                .field("name", name)
                .finish(),
            Self::SelectConnection { id } => {
                f.debug_struct("SelectConnection").field("id", id).finish()
            }
            Self::RenameConnection { id, name } => f
                .debug_struct("RenameConnection")
                .field("id", id)
                .field("name", name)
                .finish(),
            Self::RemoveConnection { id } => {
                f.debug_struct("RemoveConnection").field("id", id).finish()
            }
            Self::StartRemoteBrowserSignIn { connection_id } => f
                .debug_struct("StartRemoteBrowserSignIn")
                .field("connection_id", connection_id)
                .finish(),
            Self::StartSetupMemberSignIn => f.write_str("StartSetupMemberSignIn"),
            Self::CancelBrowserSignIn => f.write_str("CancelBrowserSignIn"),
            Self::StartSetupManifest { name, organization } => f
                .debug_struct("StartSetupManifest")
                .field("name", name)
                .field("organization", organization)
                .finish(),
            Self::CancelSetupManifest => f.write_str("CancelSetupManifest"),
            Self::CheckForUpdates => f.write_str("CheckForUpdates"),
            Self::DownloadUpdate => f.write_str("DownloadUpdate"),
            Self::RestartToUpdate => f.write_str("RestartToUpdate"),
            Self::RequestUpdateChannelSwitch(channel) => f
                .debug_tuple("RequestUpdateChannelSwitch")
                .field(channel)
                .finish(),
            Self::CancelUpdateChannelSwitch => f.write_str("CancelUpdateChannelSwitch"),
            Self::ConfirmUpdateChannelSwitch => f.write_str("ConfirmUpdateChannelSwitch"),
            Self::ToggleUpdateChannel => f.write_str("ToggleUpdateChannel"),
            Self::Shutdown => f.write_str("Shutdown"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches the message of the operator in the log, through a line that formats the command.
    #[test]
    fn the_text_of_a_message_stays_out_of_debug() {
        let secret = "the deploy key is hunter2";
        for action in [
            InterveneKind::Steer(secret.to_owned()),
            InterveneKind::Message {
                text: secret.to_owned(),
                release: true,
            },
        ] {
            let request = format!("{:?}", action.request());
            let command = AppCommand::Intervene {
                run_id: "run-1".to_owned(),
                attempt_id: "att-1".to_owned(),
                target: None,
                action,
                review_request: None,
            };
            for written in [format!("{command:?}"), request] {
                assert!(!written.contains("hunter2"), "{written}");
            }
        }
    }
}
