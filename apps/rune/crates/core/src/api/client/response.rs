use reqwest::Response;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use super::ApiError;
use crate::api::types::{
    ApiErrorBody, ConfigurationEntityKey, EntityConfigProblem, ReloadPreflightCause, plain_text,
};

pub(super) async fn decode_json_response<T: DeserializeOwned>(
    resp: Response,
) -> Result<T, ApiError> {
    let status = resp.status();
    if !status.is_success() {
        return Err(decode_http_error(status, resp).await);
    }
    Ok(serde_json::from_slice(&resp.bytes().await?)?)
}

pub(super) async fn decode_text_response(resp: Response) -> Result<String, ApiError> {
    let status = resp.status();
    if !status.is_success() {
        return Err(decode_http_error(status, resp).await);
    }
    Ok(resp.text().await?)
}

pub(super) async fn decode_http_error(status: reqwest::StatusCode, resp: Response) -> ApiError {
    let text = resp.text().await.unwrap_or_default();
    decode_http_error_body(status, &text)
}

pub(super) fn decode_http_error_body(status: reqwest::StatusCode, text: &str) -> ApiError {
    let status_code = status.as_u16();
    if let Ok(parsed) = serde_json::from_str::<ApiErrorBody>(text)
        && (parsed.code.is_some() || parsed.error.is_some() || parsed.message.is_some())
    {
        let code = parsed.code.or(parsed.error);
        if code.as_deref() == Some("conversation.invalid_attachment")
            && let Some(detail) = parsed.data.as_ref().and_then(|d| d["detail"].as_str())
        {
            return ApiError::Http {
                status: status_code,
                code,
                message: plain_text(detail),
            };
        }
        let raw_message = parsed
            .message
            .filter(|m| !m.trim().is_empty())
            .or_else(|| code.clone())
            .unwrap_or_else(|| {
                status
                    .canonical_reason()
                    .unwrap_or("request failed")
                    .to_owned()
            });
        let message = plain_text(&raw_message);
        let data = parsed.data.unwrap_or(Value::Null);
        if let Some(code_str) = code.as_deref()
            && let Some(structured) = decode_structured_error(status_code, code_str, data, &message)
        {
            return structured;
        }
        return ApiError::Http {
            status: status_code,
            code,
            message,
        };
    }

    let trimmed = text.trim();
    let message = if trimmed.is_empty() {
        status
            .canonical_reason()
            .unwrap_or("request failed")
            .to_owned()
    } else if trimmed.len() > 300 {
        let mut end = 300;
        while !trimmed.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...", &trimmed[..end])
    } else {
        trimmed.to_owned()
    };
    ApiError::Http {
        status: status_code,
        code: None,
        message,
    }
}

fn decode_structured_error(
    status_code: u16,
    code: &str,
    data: Value,
    message: &str,
) -> Option<ApiError> {
    #[derive(Deserialize)]
    struct VersionMismatchData {
        server: String,
        client: String,
    }
    #[derive(Deserialize)]
    struct StaleRevisionData {
        expected: u64,
        current: u64,
    }
    #[derive(Deserialize)]
    struct ConfigurationInvalidData {
        #[serde(default)]
        problems: Vec<EntityConfigProblem>,
    }
    #[derive(Deserialize)]
    struct ConfigurationRevertBlockedData {
        #[serde(default)]
        entities: Vec<ConfigurationEntityKey>,
    }
    #[derive(Deserialize)]
    struct RestartRequiredData {
        #[serde(default)]
        blocks: Vec<String>,
        #[serde(default)]
        fields: Vec<String>,
    }
    #[derive(Deserialize)]
    struct ReloadPreflightData {
        #[serde(default)]
        agents: Vec<String>,
        #[serde(default)]
        workers: Vec<String>,
        #[serde(default)]
        cause: ReloadPreflightCause,
    }
    #[derive(Deserialize)]
    struct FactoryConfigData {
        #[serde(default)]
        file: String,
        #[serde(default)]
        stage: String,
    }

    match (status_code, code) {
        (426, "api.version_mismatch") => {
            let d: VersionMismatchData = serde_json::from_value(data).ok()?;
            Some(ApiError::VersionMismatch {
                server: d.server,
                client: d.client,
                message: message.to_owned(),
            })
        }
        (409, "configuration.stale_revision") => {
            let d: StaleRevisionData = serde_json::from_value(data).ok()?;
            Some(ApiError::StaleRevision {
                expected: d.expected,
                current: d.current,
                message: message.to_owned(),
            })
        }
        (422, "configuration.invalid") => {
            let d: ConfigurationInvalidData = serde_json::from_value(data).ok()?;
            Some(ApiError::ConfigurationInvalid {
                message: message.to_owned(),
                problems: d.problems,
            })
        }
        (409, "configuration.revert_blocked") => {
            let d: ConfigurationRevertBlockedData = serde_json::from_value(data).ok()?;
            Some(ApiError::ConfigurationRevertBlocked {
                message: message.to_owned(),
                entities: d.entities,
            })
        }
        (409, "configuration.restart_required") => {
            let d: RestartRequiredData = serde_json::from_value(data).ok()?;
            Some(ApiError::RestartRequired {
                message: message.to_owned(),
                blocks: d.blocks,
                fields: d.fields,
            })
        }
        (409, "configuration.reload_preflight_failed") => {
            let d: ReloadPreflightData = serde_json::from_value(data).ok()?;
            Some(ApiError::ReloadPreflight {
                message: message.to_owned(),
                agents: d.agents,
                workers: d.workers,
                cause: Box::new(d.cause),
            })
        }
        (422, "configuration.load_failed") => {
            let d: FactoryConfigData = serde_json::from_value(data).ok()?;
            Some(ApiError::FactoryConfig {
                message: message.to_owned(),
                file: d.file,
                stage: d.stage,
            })
        }
        _ => None,
    }
}
