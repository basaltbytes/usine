use super::*;

impl FetchCtx {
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
}
