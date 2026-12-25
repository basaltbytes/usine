use super::*;
use crate::api::types::FactoryOverview;

impl FetchCtx {
    pub async fn fetch_overview(&self, upgrade_member_if_ready: bool) -> Option<FactoryOverview> {
        let start = self.read_start();
        match self.client.overview().await {
            Ok(overview) => {
                self.reads.navigation.clear().await;
                self.reads.attention.clear().await;
                let is_ready = !overview.is_needs_setup();
                self.emit(BackendEvent::ErrorBanner(None));
                let loaded = BackendEvent::OverviewLoaded(overview.clone());
                if !self.emit_read(start, "Overview", loaded) {
                    // The app keeps its own entries when it merges this read, but takes those of
                    // the first one.
                    let mut rest = overview.clone();
                    rest.set_attention(Vec::new(), Vec::new());
                    self.emit(BackendEvent::OverviewLoadedWithoutAttention(rest));
                }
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
        let start = self.read_start();
        match self
            .reads
            .attention
            .refresh(async |tag| self.client.overview_attention_conditional(tag).await)
            .await
        {
            Ok(None) => info!(slot = "Attention", status = 304, "Read unchanged"),
            Ok(Some(attention)) => {
                let loaded = BackendEvent::AttentionLoaded {
                    needs_you: attention.needs_you,
                    dismissed_needs: attention.dismissed_needs,
                };
                if !self.emit_read(start, "Attention", loaded) {
                    // The server must not answer "unchanged" about a list that the app never got.
                    self.reads.attention.clear().await;
                }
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
