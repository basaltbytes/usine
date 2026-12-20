use super::*;
use crate::api::types::FactoryOverview;

impl FetchCtx {
    pub async fn fetch_overview(&self, upgrade_member_if_ready: bool) -> Option<FactoryOverview> {
        match self.client.overview().await {
            Ok(overview) => {
                self.reads.navigation.clear().await;
                self.reads.attention.clear().await;
                let is_ready = !overview.is_needs_setup();
                self.emit(BackendEvent::ErrorBanner(None));
                self.emit(BackendEvent::OverviewLoaded(overview.clone()));
                if is_ready && upgrade_member_if_ready {
                    let _ = self.ensure_member_session().await;
                }
                Some(overview)
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/views/overview");
                self.emit(BackendEvent::ErrorBanner(Some(err.to_string())));
                None
            }
        }
    }

    pub async fn fetch_overview_shell(
        &self,
        upgrade_member_if_ready: bool,
    ) -> Option<FactoryOverview> {
        match self
            .reads
            .navigation
            .refresh(async |tag| self.client.overview_shell_conditional(tag).await)
            .await
        {
            Ok(None) => {
                info!(
                    slot = "Overview",
                    full = false,
                    status = 304,
                    "Navigation unchanged"
                );
                None
            }
            Ok(Some(overview)) => {
                let is_ready = !overview.is_needs_setup();
                self.emit(BackendEvent::ErrorBanner(None));
                self.emit(BackendEvent::OverviewShellLoaded(overview.clone()));
                if is_ready && upgrade_member_if_ready {
                    let _ = self.ensure_member_session().await;
                }
                Some(overview)
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/views/navigation");
                self.emit(BackendEvent::ErrorBanner(Some(err.to_string())));
                None
            }
        }
    }

    pub async fn fetch_attention(&self) -> bool {
        match self
            .reads
            .attention
            .refresh(async |tag| self.client.overview_attention_conditional(tag).await)
            .await
        {
            Ok(None) => info!(slot = "Attention", status = 304, "Read unchanged"),
            Ok(Some(attention)) => {
                self.emit(BackendEvent::AttentionLoaded {
                    needs_you: attention.needs_you,
                    dismissed_needs: attention.dismissed_needs,
                });
            }
            Err(err) => {
                self.observe_api_error(&err);
                warn!(error = %err, "Failed to fetch /api/views/attention");
                self.emit(BackendEvent::AttentionLoadFailed(err.to_string()));
                return false;
            }
        }
        true
    }
}
