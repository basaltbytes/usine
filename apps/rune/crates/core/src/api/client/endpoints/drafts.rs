use super::{ApiError, Method, UsineClient, validate_entity_params};
use crate::api::types::{ConfigurationDraft, ConfigurationDraftView};

impl UsineClient {
    pub async fn configuration_template(
        &self,
        kind: &str,
        identifier: &str,
    ) -> Result<ConfigurationDraftView, ApiError> {
        validate_entity_params(kind, identifier)?;
        self.get_json(
            &["api", "configuration", "templates", kind, identifier],
            &[],
        )
        .await
    }

    pub async fn configuration_draft(
        &self,
        kind: &str,
        identifier: &str,
        draft: &ConfigurationDraft,
    ) -> Result<ConfigurationDraftView, ApiError> {
        validate_entity_params(kind, identifier)?;
        self.send_json(
            Method::POST,
            &[
                "api",
                "configuration",
                "entities",
                kind,
                identifier,
                "draft",
            ],
            draft,
        )
        .await
    }
}
