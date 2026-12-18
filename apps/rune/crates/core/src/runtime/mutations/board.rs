use super::*;
use crate::api::types::CreateIssuePayload;

impl FetchCtx {
    pub(super) async fn create_issue(
        &self,
        project: String,
        draft: CreateIssuePayload,
        view: &ActiveView,
    ) {
        match self.client.create_issue(&project, &draft).await {
            Ok(issue) => {
                info!(%project, repository = %issue.repository, number = issue.number, "Created issue");
                self.emit(BackendEvent::IssueCreated {
                    project: project.clone(),
                    result: Ok(issue),
                });
                self.refresh_board(&project, view).await;
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(%project, repository = %draft.repository, error = %err, "Failed to create issue");
                self.emit(BackendEvent::IssueCreated {
                    project,
                    result: Err(err.to_string()),
                });
            }
        }
    }

    pub(super) async fn refresh_board(&self, project: &str, view: &ActiveView) {
        let full = view.project_full && view.project.as_deref() == Some(project);
        self.fetch_project_for_view(project, full).await;
        if !full {
            for lane in view.unfolded_lanes_for(project) {
                self.fetch_folded_lane(project, &lane, 0).await;
            }
        }
        self.fetch_overview(false).await;
    }
}
