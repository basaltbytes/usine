//! PKCE browser authorization, return URL parsing, and ephemeral loopback callbacks (#1645).

use std::fmt;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::digest::{SHA256, digest};
use ring::rand::{SecureRandom, SystemRandom};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tracing::{debug, warn};
use url::{Host, Url};
use zeroize::Zeroizing;

/// Custom URI scheme registered by the desktop app for browser return callbacks.
pub const DESKTOP_URL_SCHEME: &str = "usine-desktop";
/// Logical origin identifying the desktop app in server allowlists (`packages/api/src/desktop.ts`).
pub const DESKTOP_APP_ORIGIN: &str = "usine-desktop://app";
/// Custom-scheme return URL for browser PKCE sign-in (`packages/api/src/desktop.ts`).
pub const DESKTOP_APP_RETURN: &str = "usine-desktop://auth";
/// Custom-scheme return URL for GitHub App setup callbacks (`packages/api/src/desktop.ts`).
pub const DESKTOP_APP_SETUP_RETURN: &str = "usine-desktop://setup";
/// Server-side validity window in seconds for a pending browser sign-in request (10 minutes).
pub const AUTH_REQUEST_TTL_SECS: u64 = 600;
/// Server-side validity window in seconds for a prepared GitHub App setup manifest (10 minutes).
pub const SETUP_MANIFEST_TTL_SECS: u64 = 600;

const MAX_TOKEN_NAME_LEN: usize = 100;
const MAX_LOOPBACK_REQUESTS: usize = 10;
const MAX_LOOPBACK_HEADER_BYTES: usize = 8192;
const LOOPBACK_READ_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_SETUP_ERROR: &str = "GitHub App creation failed.";

const LOOPBACK_SUCCESS_HTML: &str = concat!(
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
    "<title>usine</title></head>",
    "<body><p>Return to usine — you can close this tab.</p></body></html>"
);

/// Ephemeral PKCE S256 verifier and base64url-unpadded SHA-256 challenge.
///
/// The verifier is zeroized on drop and redacted from `Debug` output.
pub struct PkcePair {
    verifier: Zeroizing<String>,
    pub challenge: String,
}

impl fmt::Debug for PkcePair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PkcePair")
            .field("verifier", &"[REDACTED]")
            .field("challenge", &self.challenge)
            .finish()
    }
}

impl PkcePair {
    /// Generates 32 cryptographically secure random bytes as a base64url verifier and derives its
    /// exact 43-character SHA-256 base64url challenge.
    pub fn generate() -> Result<Self, String> {
        let rng = SystemRandom::new();
        let mut raw = Zeroizing::new([0u8; 32]);
        rng.fill(&mut *raw)
            .map_err(|_| "failed to generate cryptographic entropy for PKCE verifier".to_owned())?;
        let verifier = Zeroizing::new(URL_SAFE_NO_PAD.encode(*raw));
        let challenge = challenge_for_verifier(&verifier);
        Ok(Self {
            verifier,
            challenge,
        })
    }

    /// Computes the base64url-unpadded SHA-256 challenge for `verifier`.
    pub fn challenge_for_verifier(verifier: &str) -> String {
        challenge_for_verifier(verifier)
    }

    /// Returns the secret PKCE verifier for the `POST /api/auth/app/token` exchange.
    pub fn verifier(&self) -> &str {
        self.verifier.as_str()
    }
}

/// Computes the exact 43-character base64url-unpadded SHA-256 challenge matching `@usine/server`'s
/// `verifierChallenge` (`/^[a-zA-Z0-9_-]{43}$/`).
pub fn challenge_for_verifier(verifier: &str) -> String {
    let hash = digest(&SHA256, verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(hash.as_ref())
}

/// Builds the default device token name (`"usine desktop on <host>"`) using the machine hostname,
/// sanitized to printable UTF-8 and truncated safely to at most 100 characters.
pub fn default_device_token_name() -> String {
    let host = gethostname::gethostname().to_string_lossy().into_owned();
    device_token_name_for_host(&host)
}

/// Formats and sanitizes a device token name for `host` within the server's `1..=100` character
/// `TokenName` limit.
pub fn device_token_name_for_host(host: &str) -> String {
    let cleaned: String = host
        .trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .collect();
    let trimmed = cleaned.trim();
    let raw = if trimmed.is_empty() {
        "usine desktop".to_owned()
    } else {
        format!("usine desktop on {trimmed}")
    };
    truncate_token_name(&raw)
}

fn truncate_token_name(raw: &str) -> String {
    let mut out = String::new();
    let mut utf16_units = 0usize;
    let mut char_count = 0usize;
    for ch in raw.chars() {
        let next_utf16 = utf16_units + ch.len_utf16();
        let next_bytes = out.len() + ch.len_utf8();
        let next_chars = char_count + 1;
        if next_utf16 > MAX_TOKEN_NAME_LEN
            || next_bytes > MAX_TOKEN_NAME_LEN
            || next_chars > MAX_TOKEN_NAME_LEN
        {
            break;
        }
        out.push(ch);
        utf16_units = next_utf16;
        char_count = next_chars;
    }
    let trimmed = out.trim_end();
    if trimmed.is_empty() {
        "usine desktop".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Builds the browser authorization page URL (`{origin}/api/auth/app/authorize?request={id}`).
pub fn authorize_url(origin: &str, request_id: &str) -> String {
    let trimmed = origin.trim().trim_end_matches('/');
    let encoded_id = percent_encode_component(request_id);
    format!("{trimmed}/api/auth/app/authorize?request={encoded_id}")
}

fn percent_encode_component(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push('%');
            out.push(char::from(HEX[usize::from(byte >> 4)]));
            out.push(char::from(HEX[usize::from(byte & 0x0F)]));
        }
    }
    out
}

/// Decoded browser return outcome for the `#1645` PKCE desktop sign-in flow.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthCallback {
    Approved { request: String, code: String },
    Denied { request: String, error: String },
}

/// Parses an incoming browser return URL for desktop PKCE sign-in.
///
/// Accepts `usine-desktop://auth?...` as well as loopback callbacks on
/// `http://127.0.0.1:<port>/...` or `http://[::1]:<port>/...`.
pub fn parse_auth_callback(raw_url: &str) -> Option<AuthCallback> {
    let url = Url::parse(raw_url.trim()).ok()?;
    if !is_allowed_return_url(&url, "auth") {
        return None;
    }

    let mut request: Option<String> = None;
    let mut code: Option<String> = None;
    let mut error: Option<String> = None;

    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "request" if !value.trim().is_empty() => request = Some(value.into_owned()),
            "code" if !value.trim().is_empty() => code = Some(value.into_owned()),
            "error" if !value.trim().is_empty() => error = Some(value.into_owned()),
            _ => {}
        }
    }

    let request = request?;
    if let Some(code) = code {
        return Some(AuthCallback::Approved { request, code });
    }
    if let Some(error) = error {
        return Some(AuthCallback::Denied { request, error });
    }
    None
}

/// Decoded browser return outcome for cookie-free GitHub App setup (`POST /api/setup/manifest`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SetupCallback {
    Created,
    Failed { error: String },
}

/// Parses an incoming browser return URL for GitHub App setup completion.
///
/// Accepts `usine-desktop://setup?...` as well as loopback callbacks on
/// `http://127.0.0.1:<port>/...` or `http://[::1]:<port>/...`.
pub fn parse_setup_callback(raw_url: &str) -> Option<SetupCallback> {
    let url = Url::parse(raw_url.trim()).ok()?;
    if !is_allowed_return_url(&url, "setup") {
        return None;
    }

    let mut result: Option<String> = None;
    let mut error: Option<String> = None;

    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "result" => result = Some(value.into_owned()),
            "error" if !value.trim().is_empty() => error = Some(value.into_owned()),
            _ => {}
        }
    }

    match result.as_deref() {
        Some("created") => Some(SetupCallback::Created),
        Some("failed") => Some(SetupCallback::Failed {
            error: error.unwrap_or_else(|| DEFAULT_SETUP_ERROR.to_owned()),
        }),
        _ => None,
    }
}

fn is_allowed_return_url(url: &Url, desktop_host: &str) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.scheme() == DESKTOP_URL_SCHEME {
        return url.host_str() == Some(desktop_host) && matches!(url.path(), "" | "/");
    }
    if url.scheme() == "http" {
        let loopback_ip = match url.host() {
            Some(Host::Ipv4(ip)) => ip == Ipv4Addr::LOCALHOST,
            Some(Host::Ipv6(ip)) => ip == Ipv6Addr::LOCALHOST,
            _ => false,
        };
        return loopback_ip && url.port().is_some_and(|port| port > 0);
    }
    false
}

/// Ephemeral one-shot loopback HTTP listener that receives a single browser return redirect.
///
/// Dropping the server cancels the background listener immediately and releases its TCP port.
pub struct LoopbackCallbackServer {
    return_url: String,
    cancel: oneshot::Sender<()>,
    rx: oneshot::Receiver<String>,
}

impl fmt::Debug for LoopbackCallbackServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoopbackCallbackServer")
            .field("return_url", &self.return_url)
            .finish()
    }
}

impl LoopbackCallbackServer {
    /// Binds an ephemeral listener on `127.0.0.1:0` expecting a `GET` callback on `path`.
    pub async fn bind(path: &str) -> std::io::Result<Self> {
        let clean_path = path.trim().trim_start_matches('/');
        let expected_path = format!("/{clean_path}");

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let return_url = format!("http://127.0.0.1:{port}{expected_path}");

        let (cancel_tx, cancel_rx) = oneshot::channel();
        let (url_tx, url_rx) = oneshot::channel();

        tokio::spawn(run_loopback_listener(
            listener,
            port,
            expected_path,
            cancel_rx,
            url_tx,
        ));

        debug!(return_url = %return_url, "Bound ephemeral loopback callback listener");
        Ok(Self {
            return_url,
            cancel: cancel_tx,
            rx: url_rx,
        })
    }

    /// Returns the loopback URL (`http://127.0.0.1:<port>/<path>`) to pass as `returnTo`.
    pub fn return_url(&self) -> &str {
        &self.return_url
    }

    /// Waits until the expected browser callback arrives or the listener stops.
    pub async fn wait(self) -> Option<String> {
        let _cancel = self.cancel;
        self.rx.await.ok()
    }

    /// Splits the listener into its cancellation sender and callback URL receiver.
    ///
    /// Dropping or sending on the cancellation sender stops the listener task immediately.
    pub fn into_receiver(self) -> (oneshot::Sender<()>, oneshot::Receiver<String>) {
        (self.cancel, self.rx)
    }

    /// Explicitly cancels the background listener without waiting for a callback.
    pub fn cancel(self) {
        if self.cancel.send(()).is_err() {
            debug!(
                return_url = %self.return_url,
                "Loopback callback listener already stopped before cancel"
            );
        }
    }
}

async fn run_loopback_listener(
    listener: TcpListener,
    port: u16,
    expected_path: String,
    mut cancel_rx: oneshot::Receiver<()>,
    url_tx: oneshot::Sender<String>,
) {
    let mut handled = 0usize;
    while handled < MAX_LOOPBACK_REQUESTS {
        let accepted = tokio::select! {
            biased;
            _ = &mut cancel_rx => {
                debug!(port, "Loopback callback listener cancelled");
                return;
            }
            res = listener.accept() => res,
        };

        let Ok((mut stream, _)) = accepted else {
            warn!(port, "Loopback callback listener accept failed");
            return;
        };
        handled += 1;

        let Some((method, target)) = read_request_line(&mut stream).await else {
            if let Err(err) =
                write_http_response(&mut stream, "400 Bad Request", "text/plain", "").await
            {
                debug!(port, error = %err, "Failed to write 400 loopback response");
            }
            continue;
        };

        let request_path = target.split_once('?').map_or(target.as_str(), |(p, _)| p);
        if method != "GET" || request_path != expected_path {
            debug!(
                port,
                method = %method,
                path = %request_path,
                "Ignoring non-callback request on loopback listener"
            );
            if let Err(err) =
                write_http_response(&mut stream, "404 Not Found", "text/plain", "").await
            {
                debug!(port, error = %err, "Failed to write 404 loopback response");
            }
            continue;
        }

        let full_url = format!("http://127.0.0.1:{port}{target}");
        if let Err(err) = write_http_response(
            &mut stream,
            "200 OK",
            "text/html; charset=utf-8",
            LOOPBACK_SUCCESS_HTML,
        )
        .await
        {
            debug!(port, error = %err, "Failed to write 200 loopback callback response");
        }
        if url_tx.send(full_url).is_err() {
            debug!(port, "Loopback callback receiver dropped before delivery");
        }
        return;
    }

    warn!(
        port,
        max_requests = MAX_LOOPBACK_REQUESTS,
        "Loopback callback listener stopped after maximum unrelated requests"
    );
}

async fn read_request_line(stream: &mut TcpStream) -> Option<(String, String)> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];

    let read_res = tokio::time::timeout(LOOPBACK_READ_TIMEOUT, async {
        while buf.len() < MAX_LOOPBACK_HEADER_BYTES {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                break;
            }
            let remaining = MAX_LOOPBACK_HEADER_BYTES - buf.len();
            let take = n.min(remaining);
            buf.extend_from_slice(&chunk[..take]);
            if buf.contains(&b'\n') {
                break;
            }
        }
        Some(())
    })
    .await;

    if !matches!(read_res, Ok(Some(()))) {
        return None;
    }

    let line_end = buf.iter().position(|&b| b == b'\n').unwrap_or(buf.len());
    let line_bytes = buf[..line_end].strip_suffix(b"\r").unwrap_or(&buf[..line_end]);
    let line = std::str::from_utf8(line_bytes).ok()?;
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();
    if !target.starts_with('/') {
        return None;
    }
    Some((method, target))
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &str,
) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 {status}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Content-Security-Policy: default-src 'none'\r\n\
         Connection: close\r\n\r\n\
         {body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    use super::*;

    #[test]
    fn pkce_pair_produces_exact_43_char_s256_challenge_and_redacts_debug() {
        let pair = PkcePair::generate().expect("generate PKCE pair");
        assert_eq!(pair.verifier().len(), 43);
        assert_eq!(pair.challenge.len(), 43);
        assert!(
            pair.challenge
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        );
        assert_eq!(pair.challenge, challenge_for_verifier(pair.verifier()));
        assert_eq!(
            pair.challenge,
            PkcePair::challenge_for_verifier(pair.verifier())
        );

        let debug_output = format!("{pair:?}");
        assert!(!debug_output.contains(pair.verifier()));
        assert!(debug_output.contains("[REDACTED]"));
        assert!(debug_output.contains(&pair.challenge));

        // RFC 7636 Appendix B test vector:
        // SHA256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
        // -> base64url = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        assert_eq!(
            challenge_for_verifier("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn device_token_name_sanitizes_and_truncates_safely() {
        let actual = default_device_token_name();
        assert!(!actual.is_empty());
        assert!(actual.chars().count() <= 100);
        assert!(actual.starts_with("usine desktop"));

        assert_eq!(
            device_token_name_for_host("  workstation-01\n\t "),
            "usine desktop on workstation-01"
        );
        assert_eq!(device_token_name_for_host("   \u{0007}  "), "usine desktop");

        // Multi-byte UTF-8 host exceeding 100 chars truncates on a valid char boundary.
        let long_unicode = "é".repeat(120);
        let truncated = device_token_name_for_host(&long_unicode);
        assert!(truncated.len() <= 100);
        assert!(truncated.chars().count() <= 100);
        assert!(truncated.starts_with("usine desktop on "));
    }

    #[test]
    fn authorize_url_trims_origin_and_percent_encodes_request_id() {
        assert_eq!(
            authorize_url("https://usine.example.com/", "req-123_abc"),
            "https://usine.example.com/api/auth/app/authorize?request=req-123_abc"
        );
        assert_eq!(
            authorize_url("http://127.0.0.1:7331///", "a/b+c=d e"),
            "http://127.0.0.1:7331/api/auth/app/authorize?request=a%2Fb%2Bc%3Dd%20e"
        );
    }

    #[test]
    fn parses_auth_callbacks_for_desktop_scheme_and_loopback() {
        assert_eq!(
            parse_auth_callback("usine-desktop://auth?request=req-1&code=code-xyz"),
            Some(AuthCallback::Approved {
                request: "req-1".to_owned(),
                code: "code-xyz".to_owned(),
            })
        );
        assert_eq!(
            parse_auth_callback("usine-desktop://auth?request=req-2&error=denied"),
            Some(AuthCallback::Denied {
                request: "req-2".to_owned(),
                error: "denied".to_owned(),
            })
        );
        assert_eq!(
            parse_auth_callback("http://127.0.0.1:51234/return?request=req-3&code=abc%2B123"),
            Some(AuthCallback::Approved {
                request: "req-3".to_owned(),
                code: "abc+123".to_owned(),
            })
        );
        assert_eq!(
            parse_auth_callback("http://[::1]:51234/return?request=req-4&error=denied"),
            Some(AuthCallback::Denied {
                request: "req-4".to_owned(),
                error: "denied".to_owned(),
            })
        );

        // Reject wrong host, wrong scheme, portless loopback, missing request, or missing outcome.
        assert_eq!(
            parse_auth_callback("usine-desktop://setup?request=req-1&code=abc"),
            None
        );
        assert_eq!(
            parse_auth_callback("https://evil.example.com/return?request=req-1&code=abc"),
            None
        );
        assert_eq!(
            parse_auth_callback("http://127.0.0.1/return?request=req-1&code=abc"),
            None
        );
        assert_eq!(
            parse_auth_callback("usine-desktop://auth?code=abc"),
            None
        );
        assert_eq!(
            parse_auth_callback("usine-desktop://auth?request=req-1"),
            None
        );
        assert_eq!(
            parse_auth_callback("usine-desktop://auth?request=&code=abc"),
            None
        );
        assert_eq!(parse_auth_callback("not-a-url"), None);
    }

    #[test]
    fn parses_setup_callbacks_for_desktop_scheme_and_loopback() {
        assert_eq!(
            parse_setup_callback("usine-desktop://setup?result=created"),
            Some(SetupCallback::Created)
        );
        assert_eq!(
            parse_setup_callback("usine-desktop://setup?result=failed&error=App+name+taken"),
            Some(SetupCallback::Failed {
                error: "App name taken".to_owned(),
            })
        );
        assert_eq!(
            parse_setup_callback("http://127.0.0.1:49152/setup?result=failed&error=Rate%20limited"),
            Some(SetupCallback::Failed {
                error: "Rate limited".to_owned(),
            })
        );
        assert_eq!(
            parse_setup_callback("http://[::1]:49152/setup?result=created"),
            Some(SetupCallback::Created)
        );
        assert_eq!(
            parse_setup_callback("usine-desktop://setup?result=failed"),
            Some(SetupCallback::Failed {
                error: "GitHub App creation failed.".to_owned(),
            })
        );

        // Reject malformed or non-setup return URLs.
        assert_eq!(
            parse_setup_callback("usine-desktop://auth?result=created"),
            None
        );
        assert_eq!(
            parse_setup_callback("usine-desktop://setup?result=unknown"),
            None
        );
        assert_eq!(
            parse_setup_callback("https://example.com/setup?result=created"),
            None
        );
    }

    #[tokio::test]
    async fn loopback_callback_server_ignores_favicon_and_delivers_matching_callback() {
        let server = LoopbackCallbackServer::bind("/return")
            .await
            .expect("bind loopback server");
        let return_url = server.return_url().to_owned();
        let parsed = Url::parse(&return_url).expect("parse return url");
        let port = parsed.port().expect("ephemeral port");
        assert_eq!(parsed.host_str(), Some("127.0.0.1"));
        assert_eq!(parsed.path(), "/return");

        let wait_handle = tokio::spawn(server.wait());

        // 1. Unrelated browser request (/favicon.ico) returns 404 and does not stop waiting.
        let mut favicon_conn = TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect favicon");
        favicon_conn
            .write_all(b"GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .expect("write favicon");
        let mut fav_resp = String::new();
        favicon_conn
            .read_to_string(&mut fav_resp)
            .await
            .expect("read favicon resp");
        assert!(fav_resp.starts_with("HTTP/1.1 404 Not Found"));

        // 2. Real callback on /return responds with 200 HTML and resolves the full URL.
        let mut cb_conn = TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect callback");
        cb_conn
            .write_all(
                b"GET /return?request=req-9&code=code-77 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
            )
            .await
            .expect("write callback");
        let mut cb_resp = String::new();
        cb_conn
            .read_to_string(&mut cb_resp)
            .await
            .expect("read callback resp");
        assert!(cb_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(cb_resp.contains("text/html; charset=utf-8"));
        assert!(cb_resp.contains("Return to usine"));
        assert!(!cb_resp.contains("<script"));

        let delivered = tokio::time::timeout(Duration::from_secs(5), wait_handle)
            .await
            .expect("wait timeout")
            .expect("task join")
            .expect("received callback url");
        assert_eq!(
            parse_auth_callback(&delivered),
            Some(AuthCallback::Approved {
                request: "req-9".to_owned(),
                code: "code-77".to_owned(),
            })
        );
    }

    #[tokio::test]
    async fn loopback_callback_server_cancels_cleanly_on_drop() {
        let server = LoopbackCallbackServer::bind("return")
            .await
            .expect("bind loopback server");
        let (cancel_tx, url_rx) = server.into_receiver();
        drop(cancel_tx);

        let outcome = tokio::time::timeout(Duration::from_secs(2), url_rx)
            .await
            .expect("cancel finishes promptly");
        assert!(outcome.is_err());
    }
}
