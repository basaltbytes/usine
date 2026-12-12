//! Loopback-only async HTTP client for `@usine/server` in essential mode.

mod endpoints;
#[cfg(test)]
mod tests;

use std::fmt;
use std::sync::RwLock;
use std::time::Duration;

use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderValue, SET_COOKIE};
use reqwest::{Method, Response, Url};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tracing::{debug, info};

use crate::api::types::{
    ApiErrorBody, AuthLinkResponse, AuthSessionResponse, ConfigurationEntityKey,
    ConsumeLinkRequest, ConsumeLinkResponse, EntityConfigProblem, ReloadPreflightCause, plain_text,
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const REMOTE_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Error)]
pub enum ApiError {
    #[error("invalid server URL `{url}`: {reason}")]
    InvalidBaseUrl { url: String, reason: String },
    #[error("invalid API parameter: {0}")]
    InvalidParameter(String),
    #[error("HTTP request failed: {0}")]
    Transport(#[from] reqwest::Error),
    #[error("HTTP {status}{}: {message}", code.as_deref().map(|c| format!(" ({c})")).unwrap_or_default())]
    Http {
        status: u16,
        code: Option<String>,
        message: String,
    },
    #[error("API version mismatch (server {server}, client {client}): {message}")]
    VersionMismatch {
        server: String,
        client: String,
        message: String,
    },
    #[error("configuration changed (expected revision {expected}, current {current}): {message}")]
    StaleRevision {
        expected: u64,
        current: u64,
        message: String,
    },
    #[error("invalid configuration: {message}")]
    ConfigurationInvalid {
        message: String,
        problems: Vec<EntityConfigProblem>,
    },
    #[error("cannot revert configuration: {message}")]
    ConfigurationRevertBlocked {
        message: String,
        entities: Vec<ConfigurationEntityKey>,
    },
    #[error("restart required ({}): {message}", fields.join(", "))]
    RestartRequired {
        message: String,
        blocks: Vec<String>,
        fields: Vec<String>,
    },
    #[error("worker preflight refused configuration reload: {message}")]
    ReloadPreflight {
        message: String,
        agents: Vec<String>,
        workers: Vec<String>,
        cause: Box<ReloadPreflightCause>,
    },
    #[error("configuration file `{file}` failed at {stage}: {message}")]
    FactoryConfig {
        message: String,
        file: String,
        stage: String,
    },
    #[error("failed to decode response JSON: {0}")]
    Decode(#[from] serde_json::Error),
    #[error("protocol error: {0}")]
    Protocol(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AuthMode {
    LocalAdmin,
    DeviceToken,
}

#[derive(Clone)]
struct MemberSession {
    token: String,
    login: String,
}

/// Async HTTP client talking to either a managed local loopback `@usine/server` or an external
/// HTTPS/loopback server authenticated with a device bearer token.
pub struct UsineClient {
    http: reqwest::Client,
    base_url: Url,
    admin_token: String,
    auth_mode: AuthMode,
    member_session: RwLock<Option<MemberSession>>,
}

impl fmt::Debug for UsineClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UsineClient")
            .field("base_url", &self.base_url.as_str())
            .field("auth_mode", &self.auth_mode)
            .field("admin_token", &"[REDACTED]")
            .field("member_login", &self.member_login())
            .finish()
    }
}

impl UsineClient {
    /// Creates a loopback-only client targeting `http://127.0.0.1:<port>` or `http://localhost:<port>`.
    pub fn new(base_url: impl AsRef<str>, admin_token: impl Into<String>) -> Result<Self, ApiError> {
        let validated = validate_loopback_base_url(base_url.as_ref())?;
        let token = admin_token.into();
        if token.trim().is_empty() {
            return Err(ApiError::InvalidParameter(
                "admin token must be non-empty".to_owned(),
            ));
        }

        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .build()?;

        Ok(Self {
            http,
            base_url: validated,
            admin_token: token,
            auth_mode: AuthMode::LocalAdmin,
            member_session: RwLock::new(None),
        })
    }

    /// Creates a client targeting an external `https://...` usine instance or an already-running
    /// loopback `http://127.0.0.1:<port>` / `http://localhost:<port>` server using a device bearer
    /// token (`Authorization: Bearer <token>`).
    pub fn new_remote(
        base_url: impl AsRef<str>,
        bearer_token: impl Into<String>,
    ) -> Result<Self, ApiError> {
        let validated = validate_remote_base_url(base_url.as_ref())?;
        let token = bearer_token.into().trim().to_owned();
        if token.is_empty() {
            return Err(ApiError::InvalidParameter(
                "bearer token must be non-empty".to_owned(),
            ));
        }

        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(REMOTE_CONNECT_TIMEOUT);
        if is_loopback_host(validated.host_str()) {
            builder = builder.no_proxy();
        }
        let http = builder.build()?;

        Ok(Self {
            http,
            base_url: validated,
            admin_token: token,
            auth_mode: AuthMode::DeviceToken,
            member_session: RwLock::new(None),
        })
    }

    pub fn is_remote(&self) -> bool {
        self.auth_mode == AuthMode::DeviceToken
    }

    /// Verifies the active bearer token against `GET /api/auth/session` and caches the member login.
    pub async fn verify_session(&self) -> Result<AuthSessionResponse, ApiError> {
        let session_url = self.endpoint_url(&["api", "auth", "session"], &[])?;
        let bearer = self.active_bearer();
        let resp = self
            .http
            .get(session_url)
            .timeout(REQUEST_TIMEOUT)
            .header(AUTHORIZATION, bearer_header(&bearer)?)
            .send()
            .await?;
        let session: AuthSessionResponse = decode_json_response(resp).await?;
        if let Some(member) = &session.member {
            let mut guard = match self.member_session.write() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            *guard = Some(MemberSession {
                token: bearer,
                login: member.login.clone(),
            });
        }
        Ok(session)
    }

    pub fn base_url(&self) -> &str {
        self.base_url.as_str()
    }

    /// Returns the member session bearer token when upgraded, otherwise the local admin token.
    pub fn active_bearer(&self) -> String {
        let guard = match self.member_session.read() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard
            .as_ref()
            .map(|session| session.token.clone())
            .unwrap_or_else(|| self.admin_token.clone())
    }

    /// Returns the authenticated member login when upgraded to a member session.
    pub fn member_login(&self) -> Option<String> {
        let guard = match self.member_session.read() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.as_ref().map(|session| session.login.clone())
    }

    /// Drops any cached member session so subsequent requests fall back to the admin token.
    pub fn clear_member_session(&self) {
        let mut guard = match self.member_session.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = None;
    }

    /// Clears the local cached session state (alias for [`Self::clear_member_session`]).
    pub fn clear_session(&self) {
        self.clear_member_session();
    }

    /// Upgrades authentication from the local admin token to a member session cookie token.
    ///
    /// Returns `Ok(None)` without switching tokens when the server is still in bootstrap/setup
    /// mode (`bootstrap: true`) or has no enrolled member yet.
    pub async fn upgrade_to_member_session(&self) -> Result<Option<String>, ApiError> {
        if self.auth_mode == AuthMode::DeviceToken {
            return Ok(self.member_login());
        }
        let link_url = self.endpoint_url(&["api", "auth", "link"], &[])?;
        let link_resp = self
            .http
            .post(link_url)
            .timeout(REQUEST_TIMEOUT)
            .header(AUTHORIZATION, bearer_header(&self.admin_token)?)
            .send()
            .await?;
        let link: AuthLinkResponse = decode_json_response(link_resp).await?;

        let one_time_token = extract_link_token(&link.url).ok_or_else(|| {
            ApiError::Protocol("sign-in link response missing #link token".to_owned())
        })?;

        let consume_url = self.endpoint_url(&["api", "auth", "link", "consume"], &[])?;
        let consume_resp = self
            .http
            .post(consume_url)
            .timeout(REQUEST_TIMEOUT)
            .json(&ConsumeLinkRequest {
                token: one_time_token.to_owned(),
            })
            .send()
            .await?;

        let status = consume_resp.status();
        let session_cookie = extract_session_cookie(consume_resp.headers());
        if !status.is_success() {
            return Err(decode_http_error(status, consume_resp).await);
        }
        let body_bytes = consume_resp.bytes().await?;
        let consumed: ConsumeLinkResponse = serde_json::from_slice(&body_bytes)?;

        if consumed.bootstrap {
            debug!("Sign-in link consumed in bootstrap mode; keeping local admin token");
            return Ok(None);
        }

        let session_token = session_cookie.ok_or_else(|| {
            ApiError::Protocol("missing usine_session cookie from /api/auth/link/consume".to_owned())
        })?;

        let session_url = self.endpoint_url(&["api", "auth", "session"], &[])?;
        let session_resp = self
            .http
            .get(session_url)
            .timeout(REQUEST_TIMEOUT)
            .header(AUTHORIZATION, bearer_header(&session_token)?)
            .send()
            .await?;
        let session: AuthSessionResponse = decode_json_response(session_resp).await?;

        let Some(member) = session.member else {
            debug!("Consumed session has no member identity; keeping local admin token");
            return Ok(None);
        };

        {
            let mut guard = match self.member_session.write() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            *guard = Some(MemberSession {
                token: session_token,
                login: member.login.clone(),
            });
        }
        info!(login = %member.login, "Upgraded loopback client to member session");
        Ok(Some(member.login))
    }

    /// Opens the long-lived SSE response stream for `GET /api/changes`.
    pub async fn open_changes_stream(
        &self,
        last_event_id: Option<&str>,
    ) -> Result<Response, ApiError> {
        let url = self.endpoint_url(&["api", "changes"], &[])?;
        let mut req = self
            .http
            .get(url)
            .header(AUTHORIZATION, bearer_header(&self.active_bearer())?)
            .header(ACCEPT, HeaderValue::from_static("text/event-stream"));
        if let Some(id) = last_event_id.filter(|v| !v.is_empty()) {
            let value = HeaderValue::from_str(id).map_err(|_| {
                ApiError::InvalidParameter("invalid Last-Event-ID header value".to_owned())
            })?;
            req = req.header("Last-Event-ID", value);
        }
        let resp = req.send().await?;
        let status = resp.status();
        if !status.is_success() {
            return Err(decode_http_error(status, resp).await);
        }
        Ok(resp)
    }

    pub(super) fn endpoint_url(
        &self,
        segments: &[&str],
        query: &[(&str, &str)],
    ) -> Result<Url, ApiError> {
        let mut url = self.base_url.clone();
        {
            let mut path_segments = url
                .path_segments_mut()
                .map_err(|()| ApiError::Protocol("base URL cannot have path segments".to_owned()))?;
            path_segments.clear();
            for segment in segments {
                path_segments.push(segment);
            }
        }
        if !query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (k, v) in query {
                pairs.append_pair(k, v);
            }
        }
        Ok(url)
    }

    pub(super) async fn get_public<T: DeserializeOwned>(
        &self,
        segments: &[&str],
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, &[])?;
        let resp = self.http.get(url).timeout(REQUEST_TIMEOUT).send().await?;
        decode_json_response(resp).await
    }

    pub(super) async fn get_json<T: DeserializeOwned>(
        &self,
        segments: &[&str],
        query: &[(&str, &str)],
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, query)?;
        let had_member = self.member_login().is_some();
        let resp = self
            .http
            .get(url.clone())
            .timeout(REQUEST_TIMEOUT)
            .header(AUTHORIZATION, bearer_header(&self.active_bearer())?)
            .send()
            .await?;
        if resp.status().as_u16() == 401 && had_member && self.auth_mode == AuthMode::LocalAdmin {
            debug!("Member session returned 401 on GET; clearing and retrying");
            self.clear_member_session();
            if let Err(err) = self.upgrade_to_member_session().await {
                debug!(error = %err, "Re-upgrading member session after 401 failed; falling back to admin token");
            }
            let retry_resp = self
                .http
                .get(url)
                .timeout(REQUEST_TIMEOUT)
                .header(AUTHORIZATION, bearer_header(&self.active_bearer())?)
                .send()
                .await?;
            return decode_json_response(retry_resp).await;
        }
        decode_json_response(resp).await
    }

    pub(super) async fn get_text(
        &self,
        segments: &[&str],
        query: &[(&str, &str)],
    ) -> Result<String, ApiError> {
        let url = self.endpoint_url(segments, query)?;
        let had_member = self.member_login().is_some();
        let resp = self
            .http
            .get(url.clone())
            .timeout(REQUEST_TIMEOUT)
            .header(AUTHORIZATION, bearer_header(&self.active_bearer())?)
            .send()
            .await?;
        if resp.status().as_u16() == 401 && had_member && self.auth_mode == AuthMode::LocalAdmin {
            debug!("Member session returned 401 on GET text; clearing and retrying");
            self.clear_member_session();
            if let Err(err) = self.upgrade_to_member_session().await {
                debug!(error = %err, "Re-upgrading member session after 401 failed; falling back to admin token");
            }
            let retry_resp = self
                .http
                .get(url)
                .timeout(REQUEST_TIMEOUT)
                .header(AUTHORIZATION, bearer_header(&self.active_bearer())?)
                .send()
                .await?;
            return decode_text_response(retry_resp).await;
        }
        decode_text_response(resp).await
    }

    pub(super) async fn send_empty<T: DeserializeOwned>(
        &self,
        method: Method,
        segments: &[&str],
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, &[])?;
        let had_member = self.member_login().is_some();
        let resp = self
            .http
            .request(method.clone(), url.clone())
            .timeout(REQUEST_TIMEOUT)
            .header(AUTHORIZATION, bearer_header(&self.active_bearer())?)
            .send()
            .await?;
        if resp.status().as_u16() == 401 && had_member && self.auth_mode == AuthMode::LocalAdmin {
            debug!("Member session returned 401 on empty request; clearing and retrying");
            self.clear_member_session();
            if let Err(err) = self.upgrade_to_member_session().await {
                debug!(error = %err, "Re-upgrading member session after 401 failed; falling back to admin token");
            }
            let retry_resp = self
                .http
                .request(method, url)
                .timeout(REQUEST_TIMEOUT)
                .header(AUTHORIZATION, bearer_header(&self.active_bearer())?)
                .send()
                .await?;
            return decode_json_response(retry_resp).await;
        }
        decode_json_response(resp).await
    }

    pub(super) async fn send_empty_no_retry<T: DeserializeOwned>(
        &self,
        method: Method,
        segments: &[&str],
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, &[])?;
        let resp = self
            .http
            .request(method, url)
            .timeout(REQUEST_TIMEOUT)
            .header(AUTHORIZATION, bearer_header(&self.active_bearer())?)
            .send()
            .await?;
        decode_json_response(resp).await
    }

    pub(super) async fn send_json<B: Serialize, T: DeserializeOwned>(
        &self,
        method: Method,
        segments: &[&str],
        body: &B,
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, &[])?;
        let had_member = self.member_login().is_some();
        let resp = self
            .http
            .request(method.clone(), url.clone())
            .timeout(REQUEST_TIMEOUT)
            .header(AUTHORIZATION, bearer_header(&self.active_bearer())?)
            .json(body)
            .send()
            .await?;
        if resp.status().as_u16() == 401 && had_member && self.auth_mode == AuthMode::LocalAdmin {
            debug!("Member session returned 401 on JSON request; clearing and retrying");
            self.clear_member_session();
            if let Err(err) = self.upgrade_to_member_session().await {
                debug!(error = %err, "Re-upgrading member session after 401 failed; falling back to admin token");
            }
            let retry_resp = self
                .http
                .request(method, url)
                .timeout(REQUEST_TIMEOUT)
                .header(AUTHORIZATION, bearer_header(&self.active_bearer())?)
                .json(body)
                .send()
                .await?;
            return decode_json_response(retry_resp).await;
        }
        decode_json_response(resp).await
    }
}

fn is_loopback_host(host: Option<&str>) -> bool {
    matches!(host, Some("127.0.0.1" | "localhost" | "[::1]" | "::1"))
}

fn validate_remote_base_url(raw: &str) -> Result<Url, ApiError> {
    let parsed = Url::parse(raw.trim()).map_err(|err| ApiError::InvalidBaseUrl {
        url: raw.to_owned(),
        reason: err.to_string(),
    })?;
    let loopback = is_loopback_host(parsed.host_str());
    match parsed.scheme() {
        "https" => {
            if parsed.host_str().is_none() {
                return Err(ApiError::InvalidBaseUrl {
                    url: raw.to_owned(),
                    reason: "URL must include a hostname".to_owned(),
                });
            }
        }
        "http" => {
            if !loopback {
                return Err(ApiError::InvalidBaseUrl {
                    url: raw.to_owned(),
                    reason: "remote origins must use https:// (cleartext http:// is only allowed on 127.0.0.1 or localhost)".to_owned(),
                });
            }
            if parsed.port().is_none() {
                return Err(ApiError::InvalidBaseUrl {
                    url: raw.to_owned(),
                    reason: "explicit port is required for loopback http:// URLs".to_owned(),
                });
            }
        }
        _ => {
            return Err(ApiError::InvalidBaseUrl {
                url: raw.to_owned(),
                reason: "only https:// (or loopback http://) URLs are allowed".to_owned(),
            });
        }
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.path() != "/" && !parsed.path().is_empty())
    {
        return Err(ApiError::InvalidBaseUrl {
            url: raw.to_owned(),
            reason: "origin URL must not include credentials, path, query, or fragment".to_owned(),
        });
    }
    Ok(parsed)
}

fn validate_loopback_base_url(raw: &str) -> Result<Url, ApiError> {
    let parsed = Url::parse(raw).map_err(|err| ApiError::InvalidBaseUrl {
        url: raw.to_owned(),
        reason: err.to_string(),
    })?;
    if parsed.scheme() != "http" {
        return Err(ApiError::InvalidBaseUrl {
            url: raw.to_owned(),
            reason: "only http:// loopback URLs are allowed".to_owned(),
        });
    }
    match parsed.host_str() {
        Some("127.0.0.1" | "localhost") => {}
        _ => {
            return Err(ApiError::InvalidBaseUrl {
                url: raw.to_owned(),
                reason: "host must be 127.0.0.1 or localhost".to_owned(),
            });
        }
    }
    if parsed.port().is_none() {
        return Err(ApiError::InvalidBaseUrl {
            url: raw.to_owned(),
            reason: "explicit port is required".to_owned(),
        });
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.path() != "/" && !parsed.path().is_empty())
    {
        return Err(ApiError::InvalidBaseUrl {
            url: raw.to_owned(),
            reason: "base URL must not include credentials, path, query, or fragment".to_owned(),
        });
    }
    Ok(parsed)
}

pub(super) fn split_repository(repository: &str) -> Result<(&str, &str), ApiError> {
    let Some((owner, repo)) = repository.split_once('/') else {
        return Err(ApiError::InvalidParameter(format!(
            "expected owner/repo, got `{repository}`"
        )));
    };
    if owner.is_empty() || repo.is_empty() || repo.contains('/') {
        return Err(ApiError::InvalidParameter(format!(
            "expected owner/repo, got `{repository}`"
        )));
    }
    Ok((owner, repo))
}

fn bearer_header(token: &str) -> Result<HeaderValue, ApiError> {
    HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| {
        ApiError::InvalidParameter("bearer token contains invalid header characters".to_owned())
    })
}

fn extract_link_token(url: &str) -> Option<&str> {
    let (_, fragment) = url.split_once("#link=")?;
    let token = fragment.split('&').next()?.trim();
    (!token.is_empty()).then_some(token)
}

fn extract_session_cookie(headers: &reqwest::header::HeaderMap) -> Option<String> {
    for value in headers.get_all(SET_COOKIE) {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        let first_pair = raw.split(';').next().unwrap_or("").trim();
        if let Some(secret) = first_pair.strip_prefix("usine_session=")
            && !secret.is_empty()
        {
            return Some(secret.to_owned());
        }
    }
    None
}

async fn decode_json_response<T: DeserializeOwned>(resp: Response) -> Result<T, ApiError> {
    let status = resp.status();
    if !status.is_success() {
        return Err(decode_http_error(status, resp).await);
    }
    let bytes = resp.bytes().await?;
    Ok(serde_json::from_slice(&bytes)?)
}

async fn decode_text_response(resp: Response) -> Result<String, ApiError> {
    let status = resp.status();
    if !status.is_success() {
        return Err(decode_http_error(status, resp).await);
    }
    Ok(resp.text().await?)
}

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

async fn decode_http_error(status: reqwest::StatusCode, resp: Response) -> ApiError {
    let text = resp.text().await.unwrap_or_default();
    decode_http_error_body(status, &text)
}

pub(crate) fn decode_http_error_body(status: reqwest::StatusCode, text: &str) -> ApiError {
    let status_code = status.as_u16();

    if let Ok(parsed) = serde_json::from_str::<ApiErrorBody>(text)
        && (parsed.code.is_some() || parsed.error.is_some() || parsed.message.is_some())
    {
        let code = parsed.code.or(parsed.error);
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
            && let Some(structured) =
                decode_structured_error(status_code, code_str, data, &message)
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
    match (status_code, code) {
        (426, "api.version_mismatch") => {
            let parsed: VersionMismatchData = serde_json::from_value(data).ok()?;
            Some(ApiError::VersionMismatch {
                server: parsed.server,
                client: parsed.client,
                message: message.to_owned(),
            })
        }
        (409, "configuration.stale_revision") => {
            let parsed: StaleRevisionData = serde_json::from_value(data).ok()?;
            Some(ApiError::StaleRevision {
                expected: parsed.expected,
                current: parsed.current,
                message: message.to_owned(),
            })
        }
        (422, "configuration.invalid") => {
            let parsed: ConfigurationInvalidData = serde_json::from_value(data).ok()?;
            Some(ApiError::ConfigurationInvalid {
                message: message.to_owned(),
                problems: parsed.problems,
            })
        }
        (409, "configuration.revert_blocked") => {
            let parsed: ConfigurationRevertBlockedData = serde_json::from_value(data).ok()?;
            Some(ApiError::ConfigurationRevertBlocked {
                message: message.to_owned(),
                entities: parsed.entities,
            })
        }
        (409, "configuration.restart_required") => {
            let parsed: RestartRequiredData = serde_json::from_value(data).ok()?;
            Some(ApiError::RestartRequired {
                message: message.to_owned(),
                blocks: parsed.blocks,
                fields: parsed.fields,
            })
        }
        (409, "configuration.reload_preflight_failed") => {
            let parsed: ReloadPreflightData = serde_json::from_value(data).ok()?;
            Some(ApiError::ReloadPreflight {
                message: message.to_owned(),
                agents: parsed.agents,
                workers: parsed.workers,
                cause: Box::new(parsed.cause),
            })
        }
        (422, "configuration.load_failed") => {
            let parsed: FactoryConfigData = serde_json::from_value(data).ok()?;
            Some(ApiError::FactoryConfig {
                message: message.to_owned(),
                file: parsed.file,
                stage: parsed.stage,
            })
        }
        _ => None,
    }
}
