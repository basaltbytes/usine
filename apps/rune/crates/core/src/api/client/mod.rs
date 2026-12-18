//! Async HTTP client for local loopback and remote HTTPS `@usine/server` instances.

mod endpoints;
#[cfg(test)]
pub(crate) mod tests;

use std::fmt;
use std::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::Duration;

use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderValue};
use reqwest::{Method, RequestBuilder, Response, Url};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tracing::{debug, info};

use crate::api::types::{
    ApiErrorBody, AuthLinkResponse, AuthSessionResponse, ConfigurationEntityKey,
    ConsumeLinkRequest, ConsumeLinkResponse, EntityConfigProblem, ReloadPreflightCause, plain_text,
};
use crate::version_gate::API_VERSION_HEADER;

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

/// Credential mode held by a [`UsineClient`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthMode {
    /// Unauthenticated client for public pre-flight and PKCE sign-in endpoints.
    Public,
    /// Loopback managed-server client carrying the local admin bearer token.
    LocalAdmin,
    /// Remote or external server client carrying a member device bearer token.
    DeviceToken,
}

#[derive(Clone)]
struct MemberSession {
    token: String,
    login: String,
}

/// Async HTTP client talking to a managed local loopback `@usine/server` or an external
/// HTTPS/loopback server.
///
/// Requests are pinned to the validated origin and use `redirect::Policy::none()` so bearer
/// credentials can never leak across hosts on redirects.
pub struct UsineClient {
    http: reqwest::Client,
    base_url: Url,
    admin_token: String,
    auth_mode: AuthMode,
    client_version: Option<String>,
    member_session: RwLock<Option<MemberSession>>,
}

impl fmt::Debug for UsineClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UsineClient")
            .field("base_url", &self.base_url.as_str())
            .field("auth_mode", &self.auth_mode)
            .field("client_version", &self.client_version)
            .field("admin_token", &"[REDACTED]")
            .field("member_login", &self.member_login())
            .finish()
    }
}

impl UsineClient {
    /// Creates a loopback-only client targeting `http://127.0.0.1:<port>` or `http://localhost:<port>`.
    pub fn new(
        base_url: impl AsRef<str>,
        admin_token: impl Into<String>,
    ) -> Result<Self, ApiError> {
        let validated = validate_origin_url(base_url.as_ref(), false)?;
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
        Ok(Self::from_parts(
            http,
            validated,
            token,
            AuthMode::LocalAdmin,
        ))
    }

    /// Creates a client targeting an external `https://...` usine instance or an already-running
    /// loopback `http://...` server using a device bearer token.
    pub fn new_remote(
        base_url: impl AsRef<str>,
        bearer_token: impl Into<String>,
    ) -> Result<Self, ApiError> {
        let validated = validate_origin_url(base_url.as_ref(), true)?;
        let token = bearer_token.into().trim().to_owned();
        if token.is_empty() {
            return Err(ApiError::InvalidParameter(
                "bearer token must be non-empty".to_owned(),
            ));
        }
        let http = build_remote_http_client(&validated)?;
        Ok(Self::from_parts(
            http,
            validated,
            token,
            AuthMode::DeviceToken,
        ))
    }

    /// Creates an unauthenticated client targeting an `https://...` or loopback `http://...`
    /// origin for public pre-flight and PKCE sign-in endpoints.
    ///
    /// A client constructed with `new_public` never attaches an `Authorization` header.
    pub fn new_public(base_url: impl AsRef<str>) -> Result<Self, ApiError> {
        let validated = validate_origin_url(base_url.as_ref(), true)?;
        let http = build_remote_http_client(&validated)?;
        Ok(Self::from_parts(
            http,
            validated,
            String::new(),
            AuthMode::Public,
        ))
    }

    fn from_parts(
        http: reqwest::Client,
        base_url: Url,
        admin_token: String,
        auth_mode: AuthMode,
    ) -> Self {
        Self {
            http,
            base_url,
            admin_token,
            auth_mode,
            client_version: None,
            member_session: RwLock::new(None),
        }
    }

    /// Configures the `x-usine-api-version` header sent on every HTTP and SSE request.
    pub fn with_client_version(mut self, version: Option<String>) -> Self {
        self.client_version = version.and_then(|v| {
            let trimmed = v.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        });
        self
    }

    pub fn client_version(&self) -> Option<&str> {
        self.client_version.as_deref()
    }
    pub fn auth_mode(&self) -> AuthMode {
        self.auth_mode
    }
    pub fn is_local_admin_mode(&self) -> bool {
        self.auth_mode == AuthMode::LocalAdmin
    }
    pub fn is_public(&self) -> bool {
        self.auth_mode == AuthMode::Public
    }
    pub fn is_remote(&self) -> bool {
        self.auth_mode == AuthMode::DeviceToken
    }
    pub fn base_url(&self) -> &str {
        self.base_url.as_str()
    }
    pub fn origin_url(&self) -> &Url {
        &self.base_url
    }

    fn read_session(&self) -> RwLockReadGuard<'_, Option<MemberSession>> {
        self.member_session
            .read()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn write_session(&self) -> RwLockWriteGuard<'_, Option<MemberSession>> {
        self.member_session
            .write()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// Verifies the active bearer token against `GET /api/auth/session` and caches the member login.
    pub async fn verify_session(&self) -> Result<AuthSessionResponse, ApiError> {
        let url = self.endpoint_url(&["api", "auth", "session"], &[])?;
        let bearer = self.optional_bearer();
        let resp = self.req(Method::GET, url, true)?.send().await?;
        let session: AuthSessionResponse = decode_json_response(resp).await?;
        if let (Some(member), Some(token)) = (&session.member, bearer) {
            *self.write_session() = Some(MemberSession {
                token,
                login: member.login.clone(),
            });
        }
        Ok(session)
    }

    pub fn active_bearer(&self) -> String {
        self.optional_bearer().unwrap_or_default()
    }
    pub fn member_login(&self) -> Option<String> {
        self.read_session().as_ref().map(|s| s.login.clone())
    }
    pub fn clear_member_session(&self) {
        *self.write_session() = None;
    }
    pub fn clear_session(&self) {
        self.clear_member_session();
    }

    fn optional_bearer(&self) -> Option<String> {
        if self.auth_mode == AuthMode::Public {
            return None;
        }
        if let Some(session) = self.read_session().as_ref()
            && !session.token.is_empty()
        {
            return Some(session.token.clone());
        }
        (!self.admin_token.is_empty()).then(|| self.admin_token.clone())
    }

    /// Upgrades authentication from the local admin token to a member device token using
    /// `POST /api/auth/link` and `POST /api/auth/link/consume` (`as: "token"`).
    ///
    /// Returns `Ok(None)` without switching tokens when the server is still in bootstrap/setup
    /// mode (`bootstrap: true` or `403 auth.not_a_member`) or has no enrolled member yet.
    pub async fn upgrade_to_member_session(&self) -> Result<Option<String>, ApiError> {
        match self.auth_mode {
            AuthMode::DeviceToken => return Ok(self.member_login()),
            AuthMode::Public => return Ok(None),
            AuthMode::LocalAdmin => {}
        }

        let link_url = self.endpoint_url(&["api", "auth", "link"], &[])?;
        let link_resp = self
            .req(Method::POST, link_url, false)?
            .header(AUTHORIZATION, bearer_header(&self.admin_token)?)
            .send()
            .await?;
        let link: AuthLinkResponse = decode_json_response(link_resp).await?;
        let one_time_token = extract_link_token(&link.url).ok_or_else(|| {
            ApiError::Protocol("sign-in link response missing link token".to_owned())
        })?;

        let consume_url = self.endpoint_url(&["api", "auth", "link", "consume"], &[])?;
        let consume_resp = self
            .req(Method::POST, consume_url, false)?
            .json(&ConsumeLinkRequest {
                token: one_time_token,
                as_mode: Some("token".to_owned()),
            })
            .send()
            .await?;
        let status = consume_resp.status();
        if !status.is_success() {
            let err = decode_http_error(status, consume_resp).await;
            if matches!(&err, ApiError::Http { status: 403, code: Some(c), .. } if c == "auth.not_a_member")
            {
                debug!("Sign-in link returned auth.not_a_member; keeping local admin token");
                return Ok(None);
            }
            return Err(err);
        }

        let consumed: ConsumeLinkResponse = serde_json::from_slice(&consume_resp.bytes().await?)?;
        if consumed.bootstrap {
            debug!("Sign-in link consumed in bootstrap mode; keeping local admin token");
            return Ok(None);
        }
        let member_token = consumed
            .token
            .filter(|t| !t.trim().is_empty())
            .ok_or_else(|| {
                ApiError::Protocol("missing member token from /api/auth/link/consume".to_owned())
            })?;

        let session = self.adopt_member_token(member_token).await?;
        if session.member.is_none() {
            debug!("Consumed token session has no member identity; keeping local admin token");
        }
        Ok(session.member.map(|m| m.login))
    }

    /// Verifies `token` via `GET /api/auth/session` and adopts it as the active member session.
    pub async fn adopt_member_token(&self, token: String) -> Result<AuthSessionResponse, ApiError> {
        let token = token.trim().to_owned();
        if token.is_empty() {
            return Err(ApiError::InvalidParameter(
                "member token must be non-empty".to_owned(),
            ));
        }
        let url = self.endpoint_url(&["api", "auth", "session"], &[])?;
        let resp = self
            .req(Method::GET, url, false)?
            .header(AUTHORIZATION, bearer_header(&token)?)
            .send()
            .await?;
        let session: AuthSessionResponse = decode_json_response(resp).await?;
        if let Some(member) = &session.member {
            *self.write_session() = Some(MemberSession {
                token,
                login: member.login.clone(),
            });
            info!(login = %member.login, "Adopted member device token session");
        }
        Ok(session)
    }

    /// Opens the long-lived SSE response stream for `GET /api/changes`.
    pub async fn open_changes_stream(
        &self,
        last_event_id: Option<&str>,
    ) -> Result<Response, ApiError> {
        self.open_changes_stream_with_version(last_event_id, None)
            .await
    }

    /// Opens the long-lived SSE response stream for `GET /api/changes`, optionally overriding the
    /// `x-usine-api-version` header for this request.
    pub async fn open_changes_stream_with_version(
        &self,
        last_event_id: Option<&str>,
        client_version_override: Option<&str>,
    ) -> Result<Response, ApiError> {
        let url = self.endpoint_url(&["api", "changes"], &[])?;
        let mut req = self.apply_headers(
            self.http
                .get(url)
                .header(ACCEPT, HeaderValue::from_static("text/event-stream")),
            true,
            client_version_override,
        )?;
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
            let mut path_segments = url.path_segments_mut().map_err(|()| {
                ApiError::Protocol("base URL cannot have path segments".to_owned())
            })?;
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
        if url.scheme() != self.base_url.scheme()
            || url.host_str() != self.base_url.host_str()
            || url.port_or_known_default() != self.base_url.port_or_known_default()
        {
            return Err(ApiError::Protocol(
                "request URL escaped pinned server origin".to_owned(),
            ));
        }
        Ok(url)
    }

    fn req(
        &self,
        method: Method,
        url: Url,
        include_auth: bool,
    ) -> Result<RequestBuilder, ApiError> {
        self.apply_headers(
            self.http.request(method, url).timeout(REQUEST_TIMEOUT),
            include_auth,
            None,
        )
    }

    fn apply_headers(
        &self,
        mut req: RequestBuilder,
        include_auth: bool,
        version_override: Option<&str>,
    ) -> Result<RequestBuilder, ApiError> {
        if let Some(version) = version_override
            .or(self.client_version.as_deref())
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            let value = HeaderValue::from_str(version).map_err(|_| {
                ApiError::InvalidParameter(
                    "client version contains invalid header characters".to_owned(),
                )
            })?;
            req = req.header(API_VERSION_HEADER, value);
        }
        if include_auth && let Some(bearer) = self.optional_bearer() {
            req = req.header(AUTHORIZATION, bearer_header(&bearer)?);
        }
        Ok(req)
    }

    async fn send_with_local_retry<F>(&self, build: F) -> Result<Response, ApiError>
    where
        F: Fn() -> Result<RequestBuilder, ApiError>,
    {
        let had_member = self.member_login().is_some();
        let resp = build()?.send().await?;
        if resp.status().as_u16() == 401 && had_member && self.auth_mode == AuthMode::LocalAdmin {
            debug!("Member session returned 401; clearing and retrying");
            self.clear_member_session();
            if let Err(err) = self.upgrade_to_member_session().await {
                debug!(
                    error = %err,
                    "Re-upgrading member session after 401 failed; falling back to admin token"
                );
            }
            return Ok(build()?.send().await?);
        }
        Ok(resp)
    }

    pub(super) async fn get_public<T: DeserializeOwned>(
        &self,
        segments: &[&str],
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, &[])?;
        decode_json_response(self.req(Method::GET, url, false)?.send().await?).await
    }

    pub(super) async fn post_public<B: Serialize, T: DeserializeOwned>(
        &self,
        segments: &[&str],
        body: &B,
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, &[])?;
        decode_json_response(
            self.req(Method::POST, url, false)?
                .json(body)
                .send()
                .await?,
        )
        .await
    }

    pub(super) async fn send_json_optional_auth<B: Serialize, T: DeserializeOwned>(
        &self,
        method: Method,
        segments: &[&str],
        body: &B,
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, &[])?;
        decode_json_response(self.req(method, url, true)?.json(body).send().await?).await
    }

    pub(super) async fn get_json<T: DeserializeOwned>(
        &self,
        segments: &[&str],
        query: &[(&str, &str)],
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, query)?;
        let resp = self
            .send_with_local_retry(|| self.req(Method::GET, url.clone(), true))
            .await?;
        decode_json_response(resp).await
    }

    pub(super) async fn get_text(
        &self,
        segments: &[&str],
        query: &[(&str, &str)],
    ) -> Result<String, ApiError> {
        let url = self.endpoint_url(segments, query)?;
        let resp = self
            .send_with_local_retry(|| self.req(Method::GET, url.clone(), true))
            .await?;
        decode_text_response(resp).await
    }

    pub(super) async fn send_empty<T: DeserializeOwned>(
        &self,
        method: Method,
        segments: &[&str],
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, &[])?;
        let resp = self
            .send_with_local_retry(|| self.req(method.clone(), url.clone(), true))
            .await?;
        decode_json_response(resp).await
    }

    pub(super) async fn send_empty_no_retry<T: DeserializeOwned>(
        &self,
        method: Method,
        segments: &[&str],
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, &[])?;
        decode_json_response(self.req(method, url, true)?.send().await?).await
    }

    pub(super) async fn send_json<B: Serialize, T: DeserializeOwned>(
        &self,
        method: Method,
        segments: &[&str],
        body: &B,
    ) -> Result<T, ApiError> {
        let url = self.endpoint_url(segments, &[])?;
        let resp = self
            .send_with_local_retry(|| Ok(self.req(method.clone(), url.clone(), true)?.json(body)))
            .await?;
        decode_json_response(resp).await
    }
}

fn build_remote_http_client(validated: &Url) -> Result<reqwest::Client, ApiError> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(REMOTE_CONNECT_TIMEOUT);
    if is_loopback_host(validated.host_str()) {
        builder = builder.no_proxy();
    }
    Ok(builder.build()?)
}

fn is_loopback_host(host: Option<&str>) -> bool {
    matches!(host, Some("127.0.0.1" | "localhost" | "[::1]" | "::1"))
}

fn invalid_url(raw: &str, reason: impl Into<String>) -> ApiError {
    ApiError::InvalidBaseUrl {
        url: raw.to_owned(),
        reason: reason.into(),
    }
}

/// Validates a remote server base URL (`https://...` or loopback `http://127.0.0.1:<port>` /
/// `http://[::1]:<port>` / `http://localhost:<port>`) and returns it without trailing slashes.
pub fn validate_remote_base_url(raw: &str) -> Result<String, ApiError> {
    let normalized = crate::config::normalize_origin(raw);
    let _ = validate_origin_url(&normalized, true)?;
    Ok(normalized)
}

fn validate_origin_url(raw: &str, allow_remote_https: bool) -> Result<Url, ApiError> {
    let parsed = Url::parse(if allow_remote_https { raw.trim() } else { raw })
        .map_err(|err| invalid_url(raw, err.to_string()))?;
    match parsed.scheme() {
        "https" if allow_remote_https && parsed.host_str().is_some() => {}
        "https" if allow_remote_https => {
            return Err(invalid_url(raw, "URL must include a hostname"));
        }
        "http" => {
            let ok_host = if allow_remote_https {
                is_loopback_host(parsed.host_str())
            } else {
                matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"))
            };
            if !ok_host {
                return Err(invalid_url(
                    raw,
                    "cleartext http:// is only allowed on loopback",
                ));
            }
            if parsed.port().is_none() {
                return Err(invalid_url(
                    raw,
                    "explicit port is required for http:// URLs",
                ));
            }
        }
        _ => {
            let reason = if allow_remote_https {
                "only https:// (or loopback http://) URLs are allowed"
            } else {
                "only http:// loopback URLs are allowed"
            };
            return Err(invalid_url(raw, reason));
        }
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.path() != "/" && !parsed.path().is_empty())
    {
        return Err(invalid_url(
            raw,
            "origin URL must not include credentials, path, query, or fragment",
        ));
    }
    Ok(parsed)
}

pub(super) fn split_repository(repository: &str) -> Result<(&str, &str), ApiError> {
    let invalid = || ApiError::InvalidParameter(format!("expected owner/repo, got `{repository}`"));
    let (owner, repo) = repository.split_once('/').ok_or_else(invalid)?;
    if owner.is_empty() || repo.is_empty() || repo.contains('/') {
        return Err(invalid());
    }
    Ok((owner, repo))
}

fn bearer_header(token: &str) -> Result<HeaderValue, ApiError> {
    HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| {
        ApiError::InvalidParameter("bearer token contains invalid header characters".to_owned())
    })
}

fn extract_link_token(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some((_, fragment)) = trimmed.split_once('#') {
        for pair in fragment.split('&') {
            if let Some(value) = pair.strip_prefix("link=") {
                let decoded = percent_decode(value);
                let token = decoded.trim();
                if !token.is_empty() {
                    return Some(token.to_owned());
                }
            }
        }
        return None;
    }
    if !trimmed.contains("://")
        && !trimmed.contains('/')
        && !trimmed.chars().any(char::is_whitespace)
    {
        return Some(trimmed.to_owned());
    }
    None
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (
                char::from(bytes[i + 1]).to_digit(16),
                char::from(bytes[i + 2]).to_digit(16),
            )
        {
            out.push(((hi as u8) << 4) | (lo as u8));
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

async fn decode_json_response<T: DeserializeOwned>(resp: Response) -> Result<T, ApiError> {
    let status = resp.status();
    if !status.is_success() {
        return Err(decode_http_error(status, resp).await);
    }
    Ok(serde_json::from_slice(&resp.bytes().await?)?)
}

async fn decode_text_response(resp: Response) -> Result<String, ApiError> {
    let status = resp.status();
    if !status.is_success() {
        return Err(decode_http_error(status, resp).await);
    }
    Ok(resp.text().await?)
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
