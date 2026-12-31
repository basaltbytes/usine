use super::{ApiError, UsineClient, decode_json_response, split_repository};
use crate::api::types::{
    AttentionView, ConfigurationCapabilitiesView, ConfigurationView, ConversationListResponse,
    DeskView, FactoryOverview, ModelCatalog, ProjectView, RunStatisticsView, StatisticsView,
    StatisticsWindow, TaskView,
};
use reqwest::header::{ETAG, IF_NONE_MATCH};
use reqwest::{Method, StatusCode};
use serde::de::DeserializeOwned;

#[derive(Clone, Debug)]
pub struct Tagged<T> {
    pub value: T,
    pub etag: Option<String>,
}

#[derive(Debug)]
pub enum Conditional<T> {
    Modified(Tagged<T>),
    NotModified,
}

impl UsineClient {
    /// Pass the validator from the same resource and query only while retaining its value.
    pub async fn get_conditional<T: DeserializeOwned>(
        &self,
        segments: &[&str],
        query: &[(&str, &str)],
        etag: Option<&str>,
    ) -> Result<Conditional<T>, ApiError> {
        let url = self.endpoint_url(segments, query)?;
        let response = self
            .send_with_local_retry(|| {
                let request = self.req(Method::GET, url.clone(), true)?;
                Ok(match etag {
                    Some(tag) => request.header(IF_NONE_MATCH, tag),
                    None => request,
                })
            })
            .await?;
        if response.status() == StatusCode::NOT_MODIFIED && etag.is_some() {
            return Ok(Conditional::NotModified);
        }
        let etag = response
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let value = decode_json_response(response).await?;
        Ok(Conditional::Modified(Tagged { value, etag }))
    }

    pub(crate) async fn task_conditional(
        &self,
        repository: &str,
        number: u64,
        etag: Option<&str>,
    ) -> Result<Conditional<TaskView>, ApiError> {
        let (owner, repo) = split_repository(repository)?;
        self.get_conditional(
            &["api", "views", "tasks", owner, repo, &number.to_string()],
            &[],
            etag,
        )
        .await
    }
}

impl<T> Conditional<T> {
    pub(super) fn into_value(self) -> Result<T, ApiError> {
        match self {
            Self::Modified(body) => Ok(body.value),
            Self::NotModified => Err(ApiError::Protocol(
                "Unexpected 304 without a validator".into(),
            )),
        }
    }
}

impl UsineClient {
    pub(crate) async fn overview_shell_conditional(
        &self,
        etag: Option<&str>,
    ) -> Result<Conditional<FactoryOverview>, ApiError> {
        self.get_conditional(&["api", "views", "navigation"], &[], etag)
            .await
    }

    pub(crate) async fn overview_attention_conditional(
        &self,
        etag: Option<&str>,
    ) -> Result<Conditional<AttentionView>, ApiError> {
        self.get_conditional(&["api", "views", "attention"], &[], etag)
            .await
    }

    pub(crate) async fn desk_conditional(
        &self,
        etag: Option<&str>,
    ) -> Result<Conditional<DeskView>, ApiError> {
        self.get_conditional(&["api", "views", "desk"], &[], etag)
            .await
    }

    pub(crate) async fn project_conditional(
        &self,
        project: &str,
        etag: Option<&str>,
    ) -> Result<Conditional<ProjectView>, ApiError> {
        self.get_conditional(&["api", "views", "projects", project, "board"], &[], etag)
            .await
    }

    pub(crate) async fn project_full_conditional(
        &self,
        project: &str,
        etag: Option<&str>,
    ) -> Result<Conditional<ProjectView>, ApiError> {
        self.get_conditional(&["api", "views", "projects", project], &[], etag)
            .await
    }

    pub(crate) async fn configuration_conditional(
        &self,
        etag: Option<&str>,
    ) -> Result<Conditional<ConfigurationView>, ApiError> {
        self.get_conditional(&["api", "views", "configuration"], &[], etag)
            .await
    }

    pub(crate) async fn configuration_capabilities_conditional(
        &self,
        etag: Option<&str>,
    ) -> Result<Conditional<ConfigurationCapabilitiesView>, ApiError> {
        self.get_conditional(&["api", "configuration", "capabilities"], &[], etag)
            .await
    }

    pub(crate) async fn configuration_models_conditional(
        &self,
        etag: Option<&str>,
    ) -> Result<Conditional<ModelCatalog>, ApiError> {
        self.get_conditional(&["api", "configuration", "models"], &[], etag)
            .await
    }

    pub(crate) async fn conversations_conditional(
        &self,
        etag: Option<&str>,
    ) -> Result<Conditional<ConversationListResponse>, ApiError> {
        self.get_conditional(&["api", "conversations"], &[], etag)
            .await
    }

    pub(crate) async fn statistics_conditional(
        &self,
        window: StatisticsWindow,
        etag: Option<&str>,
    ) -> Result<Conditional<StatisticsView>, ApiError> {
        self.get_conditional(
            &["api", "statistics"],
            &[("window", window.as_query_str())],
            etag,
        )
        .await
    }

    pub(crate) async fn run_statistics_conditional(
        &self,
        window: StatisticsWindow,
        etag: Option<&str>,
    ) -> Result<Conditional<RunStatisticsView>, ApiError> {
        self.get_conditional(
            &["api", "statistics", "runs"],
            &[("window", window.as_query_str())],
            etag,
        )
        .await
    }
}
