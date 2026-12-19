use super::*;
use crate::api::types::CreateIssuePayload;

impl FetchCtx {
    pub(super) async fn create_issue(&self, project: String, draft: CreateIssuePayload) -> bool {
        match self.client.create_issue(&project, &draft).await {
            Ok(issue) => {
                info!(%project, repository = %issue.repository, number = issue.number, "Created issue");
                self.emit(BackendEvent::IssueCreated {
                    project: project.clone(),
                    result: Ok(issue),
                });
                true
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(%project, repository = %draft.repository, error = %err, "Failed to create issue");
                self.emit(BackendEvent::IssueCreated {
                    project,
                    result: Err(err.to_string()),
                });
                false
            }
        }
    }
}
