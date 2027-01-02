//! The requests that `init.js` sends to other services with `http.fetch`.
//!
//! [`PluginRequest::new`] checks what the script gave, and [`check_address`] each address, also
//! that of a redirect. [`PluginHttp`] follows the redirects itself, so that no request goes to an
//! address which that function didn't see.

mod proxy;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt;
use std::sync::Weak;
use std::time::{Duration, Instant};

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, LOCATION, SET_COOKIE};
use reqwest::redirect::Policy;
use reqwest::{Client, ClientBuilder, Method, Response, StatusCode, Url};
use tracing::info;

use self::proxy::{ChosenProxy, HttpsProxy};
use super::one_line;
use crate::env;

/// The time for the connection, all redirects, and the body together.
pub(crate) const TIME_LIMIT: Duration = Duration::from_secs(15);
const MAX_REDIRECTS: usize = 10;
/// The most that the address, the headers, and the body of a request have together, in bytes.
const MAX_REQUEST: usize = 1 << 20;
/// How many headers a request has. `reqwest` and `hyper` add theirs to the same [`HeaderMap`], which
/// panics when it's full.
const MAX_HEADERS: usize = 1_000;
/// The longest body of a response after decompression, in bytes. Its text can be three times as long,
/// because each byte that isn't UTF-8 becomes a character of three bytes.
const MAX_RESPONSE: usize = 2 << 20;
const USER_AGENT: &str = "usine-desktop";

/// How much of what a script supplied its refusal shows, in characters. A host has at most 253.
const SHOWN_NAME: usize = 60;
const SHOWN_HOST: usize = 270;

/// What a script can't send besides the names that start with one of [`REFUSED_STARTS`].
const REFUSED_HEADERS: [&str; 6] = [
    "host",
    "cookie",
    "connection",
    "content-length",
    "transfer-encoding",
    "upgrade",
];
const REFUSED_STARTS: [&str; 2] = ["proxy-", "x-usine-"];

/// What a script gave to `http.fetch`. A value of another type than the contract has is `None`, or
/// [`GivenBody::Other`].
pub struct GivenRequest {
    pub url: Option<String>,
    pub method: Option<String>,
    /// `None` when they aren't an object.
    pub headers: Option<Vec<(String, Option<String>)>>,
    pub body: GivenBody,
}

pub enum GivenBody {
    Nothing,
    Text(String),
    Other,
}

/// A request that a script can send, as far as that doesn't depend on the saved connections.
#[derive(Clone)]
pub struct PluginRequest {
    method: Method,
    url: Url,
    headers: HeaderMap,
    body: Option<String>,
}

/// Leaves out the path, the query, the headers, and the body, which can hold secrets.
impl fmt::Debug for PluginRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PluginRequest")
            .field("method", &self.method)
            .field("host", &shown_host(&self.url))
            .finish_non_exhaustive()
    }
}

/// What a service answered, with any status.
#[derive(Clone)]
pub struct PluginResponse {
    pub status: u16,
    /// By lowercase name, without `set-cookie`.
    pub headers: BTreeMap<String, String>,
    pub text: String,
}

/// Leaves out the headers and the body, which can hold secrets.
impl fmt::Debug for PluginResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PluginResponse")
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

/// Why a request was refused or failed. The message has no path, no query, and no value of a header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpError {
    pub code: HttpErrorCode,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HttpErrorCode {
    NotAllowed,
    InvalidRequest,
    HeaderNotAllowed,
    RequestTooLarge,
    TooManyRequests,
    NotSecure,
    InstanceNotAllowed,
    TooManyRedirects,
    Timeout,
    ResponseTooLarge,
    ConnectionFailed,
}

impl HttpErrorCode {
    /// The value of `HttpErrorCode` in the contract.
    pub fn name(self) -> &'static str {
        match self {
            Self::NotAllowed => "not_allowed",
            Self::InvalidRequest => "invalid_request",
            Self::HeaderNotAllowed => "header_not_allowed",
            Self::RequestTooLarge => "request_too_large",
            Self::TooManyRequests => "too_many_requests",
            Self::NotSecure => "not_secure",
            Self::InstanceNotAllowed => "instance_not_allowed",
            Self::TooManyRedirects => "too_many_redirects",
            Self::Timeout => "timeout",
            Self::ResponseTooLarge => "response_too_large",
            Self::ConnectionFailed => "connection_failed",
        }
    }
}

impl HttpError {
    fn new(code: HttpErrorCode, message: impl Into<String>) -> Self {
        let message = message.into();
        Self { code, message }
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new(HttpErrorCode::InvalidRequest, message)
    }

    /// The refusal of every request of a plugin folder.
    pub fn not_allowed() -> Self {
        Self::new(HttpErrorCode::NotAllowed, "Plugins can't send requests")
    }

    /// The refusal of a request whose options aren't an object.
    pub fn invalid_options() -> Self {
        Self::invalid("The options must be an object")
    }

    /// The refusal of a request over the limit of `most` in a minute.
    pub fn too_many_requests(most: usize) -> Self {
        let message = format!("Too many requests: {most} in a minute");
        Self::new(HttpErrorCode::TooManyRequests, message)
    }

    /// The failure of `request` when the app can't send any.
    pub(crate) fn no_client(request: &PluginRequest, error: reqwest::Error) -> Self {
        Self::connection_failed(&request.url, error)
    }

    fn connection_failed(url: &Url, error: reqwest::Error) -> Self {
        let error = error.without_url();
        let mut cause: &dyn Error = &error;
        // The outer errors only say that the request failed.
        while let Some(source) = cause.source() {
            cause = source;
        }
        let message = format!("No connection to {}: {cause}", shown_host(url));
        Self::new(HttpErrorCode::ConnectionFailed, message)
    }
}

impl PluginRequest {
    /// Checks everything about a request but its host.
    pub fn new(given: GivenRequest) -> Result<Self, HttpError> {
        let url = read_address(&given.url.unwrap_or_default(), None)?;
        let method = given
            .method
            .ok_or_else(|| HttpError::invalid("The method must be text"))?;
        let method = match method.to_ascii_uppercase().as_str() {
            "GET" => Method::GET,
            "HEAD" => Method::HEAD,
            "POST" => Method::POST,
            "PUT" => Method::PUT,
            "PATCH" => Method::PATCH,
            "DELETE" => Method::DELETE,
            _ => {
                let method = one_line(&method, SHOWN_NAME);
                return Err(HttpError::invalid(format!(
                    "The method {method} isn't allowed"
                )));
            }
        };
        let body = match given.body {
            GivenBody::Nothing => None,
            GivenBody::Text(_) if [Method::GET, Method::HEAD].contains(&method) => {
                return Err(HttpError::invalid(format!(
                    "A {method} request can't have a body"
                )));
            }
            GivenBody::Text(text) => Some(text),
            GivenBody::Other => {
                let message = "The body must be text. Use JSON.stringify.";
                return Err(HttpError::invalid(message));
            }
        };
        let given = given
            .headers
            .ok_or_else(|| HttpError::invalid("The headers must be an object"))?;
        let too_large = |message: String| HttpError::new(HttpErrorCode::RequestTooLarge, message);
        if given.len() > MAX_HEADERS {
            let message = format!("The request has more than {MAX_HEADERS} headers");
            return Err(too_large(message));
        }
        let mut size = url.as_str().len() + body.as_ref().map_or(0, String::len);
        let mut headers = HeaderMap::new();
        for (name, value) in given {
            size += name.len() + value.as_ref().map_or(0, String::len);
            let (name, value) = read_header(&name, value.as_deref())?;
            // Two names can differ only in their case.
            headers.append(name, value);
        }
        if size > MAX_REQUEST {
            return Err(too_large("The request is over 1 MiB".to_owned()));
        }
        Ok(Self {
            method,
            url,
            headers,
            body,
        })
    }

    pub fn url(&self) -> &Url {
        &self.url
    }

    /// Changes this to the request that follows a redirect to `url`.
    fn redirect(&mut self, status: StatusCode, url: Url) {
        let keeps = [
            StatusCode::TEMPORARY_REDIRECT,
            StatusCode::PERMANENT_REDIRECT,
        ];
        if !keeps.contains(&status) {
            if self.method != Method::HEAD {
                self.method = Method::GET;
            }
            self.body = None;
            let names: Vec<HeaderName> = self.headers.keys().cloned().collect();
            for name in names.iter().filter(|n| n.as_str().starts_with("content-")) {
                self.headers.remove(name);
            }
        }
        if self.url.origin() != url.origin() {
            self.headers.clear();
        }
        self.url = url;
    }
}

/// Reads an address, which can be relative to `before` in a redirect.
fn read_address(address: &str, before: Option<&Url>) -> Result<Url, HttpError> {
    let url = Url::options().base_url(before).parse(address).ok();
    let url = url.filter(|url| matches!(url.scheme(), "http" | "https"));
    let Some(url) = url else {
        let message = "The address isn't valid. Start it with https://.";
        return Err(HttpError::invalid(message));
    };
    if !url.username().is_empty() || url.password().is_some() {
        let message = "The address can't have a user name or a password";
        return Err(HttpError::invalid(message));
    }
    Ok(url)
}

fn read_header(name: &str, value: Option<&str>) -> Result<(HeaderName, HeaderValue), HttpError> {
    let shown = || one_line(name, SHOWN_NAME);
    let invalid = || HttpError::invalid(format!("The header {} isn't valid", shown()));
    let read = HeaderName::from_bytes(name.as_bytes()).map_err(|_| invalid())?;
    let starts = |start: &&str| read.as_str().starts_with(start);
    if REFUSED_HEADERS.contains(&read.as_str()) || REFUSED_STARTS.iter().any(starts) {
        let message = format!("The header {} isn't allowed", shown());
        return Err(HttpError::new(HttpErrorCode::HeaderNotAllowed, message));
    }
    let value = value.and_then(|value| HeaderValue::from_str(value).ok());
    Ok((read, value.ok_or_else(invalid)?))
}

/// Decides whether a request can go to `url`, of which `before` is the address that redirected
/// there. `instances` are the addresses of the instances that the app knows.
fn check_address(url: &Url, before: Option<&Url>, instances: &[Url]) -> Result<(), HttpError> {
    if url.scheme() != "https" {
        let refuse = |message: String| Err(HttpError::new(HttpErrorCode::NotSecure, message));
        if before.is_some_and(|before| before.scheme() == "https") {
            return refuse("A redirect from https to http isn't allowed".to_owned());
        }
        if !is_this_computer(url) {
            let host = shown_host(url);
            return refuse(format!("http isn't allowed for {host}. Use https."));
        }
    }
    let place = place_of(url);
    if instances.iter().any(|instance| place_of(instance) == place) {
        let message = format!(
            "{} is a usine instance. Scripts can't send requests to it.",
            shown_host(url)
        );
        return Err(HttpError::new(HttpErrorCode::InstanceNotAllowed, message));
    }
    Ok(())
}

/// Whether the host of `url` is a name without a dot, such as `build`.
fn has_short_name(url: &Url) -> bool {
    url.domain().is_some_and(|name| !name.contains('.'))
}

fn is_this_computer(url: &Url) -> bool {
    place_of(url).0 == "localhost"
}

/// The host and the port of `url`. Every name of this computer is `localhost`, and a dot at the end
/// of a host is left out.
fn place_of(url: &Url) -> (&str, Option<u16>) {
    let host = url.host_str().unwrap_or_default().trim_end_matches('.');
    let host = match host {
        "127.0.0.1" | "[::1]" => "localhost",
        host => host,
    };
    (host, url.port_or_known_default())
}

/// The host of `url`, with its port when the address has one.
fn shown_host(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    let host = match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    one_line(&host, SHOWN_HOST)
}

/// Sends the requests of scripts. It has no token of an instance and keeps no cookie.
pub(crate) struct PluginHttp {
    /// For this computer, which no proxy reaches, and for each host that needs no proxy.
    direct: Client,
    proxied: Option<Proxied>,
}

/// What sends the requests that go through the proxy.
struct Proxied {
    client: Client,
    skips_short_names: bool,
}

/// How far a request got.
struct Progress {
    url: Url,
    redirects: usize,
}

impl PluginHttp {
    pub(crate) async fn new() -> Result<Self, reqwest::Error> {
        Self::from_settings(Client::builder, env::proxy_variable, proxy::read()).await
    }

    /// Makes the clients from what `base` returns, with the proxy that the environment `variable`s
    /// or the settings of the `system` name.
    async fn from_settings(
        base: impl Fn() -> ClientBuilder,
        variable: impl Fn(&str) -> Option<String>,
        system: impl Future<Output = Option<HttpsProxy>>,
    ) -> Result<Self, reqwest::Error> {
        let client = || {
            base()
                .redirect(Policy::none())
                .referer(false)
                .user_agent(USER_AGENT)
        };
        let proxied = match proxy::choose(variable, system).await {
            Some(ChosenProxy {
                proxy,
                skips_short_names,
            }) => Some(Proxied {
                client: client().proxy(proxy).build()?,
                skips_short_names,
            }),
            None => None,
        };
        Ok(Self {
            direct: client().no_proxy().build()?,
            proxied,
        })
    }

    fn client_for(&self, url: &Url) -> &Client {
        match &self.proxied {
            Some(proxied)
                if !(is_this_computer(url)
                    || (proxied.skips_short_names && has_short_name(url))) =>
            {
                &proxied.client
            }
            _ => &self.direct,
        }
    }

    /// Sends `request` of the script `plugin`, and follows its redirects for as long as something
    /// holds `wanted`. All of it has `limit` as its time.
    pub(crate) async fn fetch(
        &self,
        plugin: &str,
        request: PluginRequest,
        wanted: &Weak<()>,
        instances: &[Url],
        limit: Duration,
    ) -> Result<PluginResponse, HttpError> {
        let started = Instant::now();
        let (host, method) = (shown_host(&request.url), request.method.clone());
        let mut progress = Progress {
            url: request.url.clone(),
            redirects: 0,
        };
        let sent = self.follow(request, wanted, instances, &mut progress);
        let result = tokio::time::timeout(limit, sent).await;
        let result = result.unwrap_or_else(|_| {
            let host = shown_host(&progress.url);
            let message = format!("No answer from {host} in {} seconds", limit.as_secs());
            Err(HttpError::new(HttpErrorCode::Timeout, message))
        });
        let answer = match &result {
            Ok(response) => response.status.to_string(),
            Err(error) => error.code.name().to_owned(),
        };
        let redirects = progress.redirects;
        let milliseconds = started.elapsed().as_millis();
        info!(%plugin, %host, %method, %answer, redirects, milliseconds, "Request of a script");
        result
    }

    async fn follow(
        &self,
        mut request: PluginRequest,
        wanted: &Weak<()>,
        instances: &[Url],
        progress: &mut Progress,
    ) -> Result<PluginResponse, HttpError> {
        check_address(&request.url, None, instances)?;
        loop {
            let response = self.send(&request).await?;
            let location = location_of(&response);
            let Some(location) = location.filter(|_| wanted.strong_count() > 0) else {
                return read(response, &request.url).await;
            };
            if progress.redirects == MAX_REDIRECTS {
                let host = shown_host(&request.url);
                let message = format!("More than {MAX_REDIRECTS} redirects from {host}");
                return Err(HttpError::new(HttpErrorCode::TooManyRedirects, message));
            }
            let url = read_address(&location, Some(&request.url))?;
            check_address(&url, Some(&request.url), instances)?;
            progress.redirects += 1;
            progress.url = url.clone();
            request.redirect(response.status(), url);
        }
    }

    async fn send(&self, request: &PluginRequest) -> Result<Response, HttpError> {
        let mut sent = self
            .client_for(&request.url)
            .request(request.method.clone(), request.url.clone())
            .headers(request.headers.clone());
        if let Some(body) = &request.body {
            sent = sent.body(body.clone());
        }
        let response = sent.send().await;
        response.map_err(|error| HttpError::connection_failed(&request.url, error))
    }
}

/// Where a redirect leads, or `None` for every other response.
fn location_of(response: &Response) -> Option<String> {
    if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
        return None;
    }
    let location = response.headers().get(LOCATION)?;
    Some(String::from_utf8_lossy(location.as_bytes()).into_owned())
}

/// Reads the response to the request to `url`, up to the limit of its body.
async fn read(mut response: Response, url: &Url) -> Result<PluginResponse, HttpError> {
    let status = response.status().as_u16();
    let mut headers = BTreeMap::<String, String>::new();
    for (name, value) in response.headers() {
        if name == SET_COOKIE {
            continue;
        }
        let value = String::from_utf8_lossy(value.as_bytes());
        headers
            .entry(name.as_str().to_owned())
            .and_modify(|all| {
                all.push_str(", ");
                all.push_str(&value);
            })
            .or_insert_with(|| value.into_owned());
    }
    let mut body = Vec::new();
    loop {
        let chunk = response.chunk().await;
        let chunk = chunk.map_err(|error| HttpError::connection_failed(url, error))?;
        let Some(chunk) = chunk else {
            break;
        };
        if body.len() + chunk.len() > MAX_RESPONSE {
            let message = "The answer is over 2 MiB";
            return Err(HttpError::new(HttpErrorCode::ResponseTooLarge, message));
        }
        body.extend_from_slice(&chunk);
    }
    let text = String::from_utf8_lossy(&body);
    // JSON.parse refuses the mark that some services put before their text.
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text).to_owned();
    Ok(PluginResponse {
        status,
        headers,
        text,
    })
}
