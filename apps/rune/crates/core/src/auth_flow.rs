//! PKCE browser authorization, return URL parsing, and ephemeral loopback callbacks (#1645).

use std::fmt;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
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

const LOOPBACK_LOGO_SVG: &str = concat!(
    "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 64 64\">",
    "<rect width=\"64\" height=\"64\" rx=\"14\" fill=\"#1e1e2e\"/>",
    "<g transform=\"translate(4 4) scale(0.875)\">",
    "<rect x=\"4\" y=\"4\" width=\"16\" height=\"16\" rx=\"4\" fill=\"#585b70\"/>",
    "<rect x=\"4\" y=\"24\" width=\"16\" height=\"16\" rx=\"4\" fill=\"#6c7086\"/>",
    "<rect x=\"4\" y=\"44\" width=\"16\" height=\"16\" rx=\"4\" fill=\"#7f849c\"/>",
    "<rect x=\"24\" y=\"44\" width=\"16\" height=\"16\" rx=\"4\" fill=\"#9399b2\"/>",
    "<rect x=\"44\" y=\"44\" width=\"16\" height=\"16\" rx=\"4\" fill=\"#a6adc8\"/>",
    "<rect x=\"44\" y=\"24\" width=\"16\" height=\"16\" rx=\"4\" fill=\"#bac2de\"/>",
    "<rect x=\"44\" y=\"4\" width=\"16\" height=\"16\" rx=\"4\" fill=\"#cdd6f4\"/>",
    "<circle cx=\"32\" cy=\"32\" r=\"6\" fill=\"#cba6f7\"/>",
    "</g></svg>"
);

// Mirrors @usine/web/auth-page tokens (Catppuccin Latte light, Catppuccin Mocha dark) and
// layout rules from apps/web/src/index.css and apps/web/src/auth-page.css.
const LOOPBACK_STYLESHEET: &str = concat!(
    ":root{",
    "--background:#eff1f5;",
    "--foreground:#4c4f69;",
    "--muted-foreground:#6c6f85;",
    "--border:rgb(76 79 105 / 12%);",
    "--radius-md:6px;",
    "--text-sm:0.8125rem;",
    "--text-sm--line-height:1.25rem;",
    "--text-lg:1rem;",
    "--text-xl:1.25rem;",
    "--text-xl--line-height:1.75rem;",
    "--text-xl--letter-spacing:-0.01em;",
    "}",
    "@media (prefers-color-scheme: dark){:root{",
    "--background:#1e1e2e;",
    "--foreground:#cdd6f4;",
    "--muted-foreground:#a6adc8;",
    "--border:rgb(255 255 255 / 7%);",
    "}}",
    "*{box-sizing:border-box}",
    "body{",
    "margin:0;display:grid;grid-template-columns:minmax(0,1fr);place-items:center;",
    "min-height:100svh;padding:1.5rem;color-scheme:light dark;",
    "color:var(--foreground);background:var(--background);",
    "font:var(--text-sm)/var(--text-sm--line-height) system-ui,sans-serif;",
    "overflow-wrap:anywhere;",
    "}",
    "main{display:grid;gap:1.5rem;width:100%;max-width:24rem;min-width:0}",
    "header{display:flex;align-items:center;gap:0.5rem;font-size:var(--text-lg);font-weight:600}",
    "svg{display:block;width:2rem;height:2rem}",
    ".copy{display:grid;gap:0.5rem}",
    "h1{",
    "margin:0;font-size:var(--text-xl);line-height:var(--text-xl--line-height);",
    "letter-spacing:var(--text-xl--letter-spacing);font-weight:600;",
    "}",
    "p{margin:0;color:var(--muted-foreground)}"
);

/// Expected callback flow accepted by a [`LoopbackCallbackServer`] instance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoopbackCallbackKind {
    /// Desktop PKCE sign-in (`request` plus `code` or `error`).
    Auth,
    /// GitHub App manifest setup (`result=created` or `result=failed`).
    Setup,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LoopbackReturnOutcome {
    SignInApproved,
    SignInDenied,
    SetupCreated,
    SetupFailed,
}

impl LoopbackReturnOutcome {
    fn copy(self) -> (&'static str, &'static str) {
        match self {
            Self::SignInApproved => (
                "Sign-in approved",
                "Return to usine. You can close this tab.",
            ),
            Self::SignInDenied => ("Sign-in denied", "Return to usine. You can close this tab."),
            Self::SetupCreated => (
                "GitHub App created",
                "Return to usine. You can close this tab.",
            ),
            Self::SetupFailed => (
                "GitHub App creation failed",
                "Return to usine for details. You can close this tab.",
            ),
        }
    }
}

fn classify_loopback_callback(
    full_url: &str,
    kind: LoopbackCallbackKind,
) -> Option<LoopbackReturnOutcome> {
    match kind {
        LoopbackCallbackKind::Auth => parse_auth_callback(full_url).map(|cb| match cb {
            AuthCallback::Approved { .. } => LoopbackReturnOutcome::SignInApproved,
            AuthCallback::Denied { .. } => LoopbackReturnOutcome::SignInDenied,
        }),
        LoopbackCallbackKind::Setup => parse_setup_callback(full_url).map(|cb| match cb {
            SetupCallback::Created => LoopbackReturnOutcome::SetupCreated,
            SetupCallback::Failed { .. } => LoopbackReturnOutcome::SetupFailed,
        }),
    }
}

fn render_loopback_return_page(outcome: LoopbackReturnOutcome) -> (String, String) {
    let (heading, detail) = outcome.copy();
    let rng = SystemRandom::new();
    let mut nonce_bytes = [0u8; 32];
    let (style_tag, style_src) = if rng.fill(&mut nonce_bytes).is_ok() {
        let nonce = URL_SAFE_NO_PAD.encode(nonce_bytes);
        (
            format!("<style nonce=\"{nonce}\">{LOOPBACK_STYLESHEET}</style>"),
            format!("'nonce-{nonce}'"),
        )
    } else {
        // Fallback keeps strict CSP without requiring unsafe-inline if OS entropy fails.
        let hash = STANDARD.encode(digest(&SHA256, LOOPBACK_STYLESHEET.as_bytes()).as_ref());
        (
            format!("<style>{LOOPBACK_STYLESHEET}</style>"),
            format!("'sha256-{hash}'"),
        )
    };
    let csp = format!(
        "default-src 'none'; style-src {style_src}; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
    );
    let html = format!(
        "<!doctype html>\n\
         <html lang=\"en\">\n\
         <head>\n\
         <meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <title>usine</title>\n\
         {style_tag}\n\
         </head>\n\
         <body>\n\
         <main>\n\
         <header><span aria-hidden=\"true\">{LOOPBACK_LOGO_SVG}</span>usine</header>\n\
         <div class=\"copy\">\n\
         <h1>{heading}</h1>\n\
         <p>{detail}</p>\n\
         </div>\n\
         </main>\n\
         </body>\n\
         </html>"
    );
    (html, csp)
}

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
    let cleaned: String = host.trim().chars().filter(|ch| !ch.is_control()).collect();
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
    /// Binds an ephemeral listener on `127.0.0.1:0` expecting a `GET` callback on `path` for `kind`.
    pub async fn bind(path: &str, kind: LoopbackCallbackKind) -> std::io::Result<Self> {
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
            kind,
            cancel_rx,
            url_tx,
        ));

        debug!(return_url = %return_url, ?kind, "Bound ephemeral loopback callback listener");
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
    kind: LoopbackCallbackKind,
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
            if let Err(err) = write_http_response(
                &mut stream,
                "400 Bad Request",
                "text/plain; charset=utf-8",
                PLAIN_CSP,
                "",
            )
            .await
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
            if let Err(err) = write_http_response(
                &mut stream,
                "404 Not Found",
                "text/plain; charset=utf-8",
                PLAIN_CSP,
                "",
            )
            .await
            {
                debug!(port, error = %err, "Failed to write 404 loopback response");
            }
            continue;
        }

        let full_url = format!("http://127.0.0.1:{port}{target}");
        let Some(outcome) = classify_loopback_callback(&full_url, kind) else {
            debug!(
                port,
                path = %request_path,
                ?kind,
                "Rejecting loopback callback that does not match expected flow"
            );
            if let Err(err) = write_http_response(
                &mut stream,
                "400 Bad Request",
                "text/plain; charset=utf-8",
                PLAIN_CSP,
                "",
            )
            .await
            {
                debug!(port, error = %err, "Failed to write 400 loopback callback response");
            }
            continue;
        };

        let (body, csp) = render_loopback_return_page(outcome);
        if let Err(err) = write_http_response(
            &mut stream,
            "200 OK",
            "text/html; charset=utf-8",
            &csp,
            &body,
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
    let line_bytes = buf[..line_end]
        .strip_suffix(b"\r")
        .unwrap_or(&buf[..line_end]);
    let line = std::str::from_utf8(line_bytes).ok()?;
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();
    if !target.starts_with('/') {
        return None;
    }
    Some((method, target))
}

const PLAIN_CSP: &str =
    "default-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

async fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    csp: &str,
    body: &str,
) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 {status}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Content-Security-Policy: {csp}\r\n\
         Referrer-Policy: no-referrer\r\n\
         X-Content-Type-Options: nosniff\r\n\
         X-Frame-Options: DENY\r\n\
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
        assert_eq!(parse_auth_callback("usine-desktop://auth?code=abc"), None);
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

    fn split_http_response(raw: &str) -> (&str, &str) {
        raw.split_once("\r\n\r\n")
            .expect("HTTP response should contain header/body separator")
    }

    fn header_value<'a>(headers: &'a str, name: &str) -> &'a str {
        let prefix = format!("{}: ", name.to_ascii_lowercase());
        headers
            .lines()
            .find_map(|line| {
                let lower = line.to_ascii_lowercase();
                if lower.starts_with(&prefix) {
                    Some(line[prefix.len()..].trim())
                } else {
                    None
                }
            })
            .unwrap_or_else(|| panic!("missing header {name} in:\n{headers}"))
    }

    fn assert_strict_html_response(raw: &str, expected_heading: &str) -> String {
        let (headers, body) = split_http_response(raw);
        assert!(headers.starts_with("HTTP/1.1 200 OK\r\n"));
        assert_eq!(
            header_value(headers, "Content-Type"),
            "text/html; charset=utf-8"
        );
        assert_eq!(header_value(headers, "Cache-Control"), "no-store");
        assert_eq!(header_value(headers, "Referrer-Policy"), "no-referrer");
        assert_eq!(header_value(headers, "X-Content-Type-Options"), "nosniff");
        assert_eq!(header_value(headers, "X-Frame-Options"), "DENY");
        assert_eq!(
            header_value(headers, "Content-Length"),
            body.len().to_string()
        );

        let csp = header_value(headers, "Content-Security-Policy");
        assert!(csp.starts_with("default-src 'none'; style-src 'nonce-"));
        assert!(csp.contains("form-action 'none'"));
        assert!(csp.contains("base-uri 'none'"));
        assert!(csp.contains("frame-ancestors 'none'"));
        assert!(!csp.contains("unsafe-inline"));
        assert!(!csp.contains("script-src"));

        let nonce = csp
            .strip_prefix("default-src 'none'; style-src 'nonce-")
            .and_then(|rest| rest.split_once('\''))
            .map(|(n, _)| n.to_owned())
            .expect("extract CSP nonce");
        assert_eq!(nonce.len(), 43);
        assert!(body.contains(&format!("<style nonce=\"{nonce}\">")));

        assert!(body.starts_with("<!doctype html>"));
        assert!(body.contains("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 64 64\">"));
        assert!(body.contains("--background:#eff1f5;"));
        assert!(body.contains("@media (prefers-color-scheme: dark){:root{--background:#1e1e2e;"));
        assert!(body.contains(&format!("<h1>{expected_heading}</h1>")));
        assert!(body.contains("Return to usine"));
        assert!(!body.contains("<script"));
        assert!(!body.contains("<link"));
        assert!(!body.contains("<img"));
        assert!(!body.contains("url("));
        nonce
    }

    async fn send_loopback_get(port: u16, target: &str) -> String {
        let mut conn = TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect loopback");
        let req = format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        conn.write_all(req.as_bytes()).await.expect("write request");
        let mut resp = String::new();
        conn.read_to_string(&mut resp).await.expect("read response");
        resp
    }

    #[tokio::test]
    async fn loopback_callback_server_ignores_favicon_and_malformed_queries_then_delivers_styled_approved_page()
     {
        let server = LoopbackCallbackServer::bind("/return", LoopbackCallbackKind::Auth)
            .await
            .expect("bind loopback server");
        let return_url = server.return_url().to_owned();
        let parsed = Url::parse(&return_url).expect("parse return url");
        let port = parsed.port().expect("ephemeral port");
        assert_eq!(parsed.host_str(), Some("127.0.0.1"));
        assert_eq!(parsed.path(), "/return");

        let wait_handle = tokio::spawn(server.wait());

        // 1. Unrelated browser request (/favicon.ico) returns 404 and keeps waiting.
        let fav_resp = send_loopback_get(port, "/favicon.ico").await;
        let (fav_headers, _) = split_http_response(&fav_resp);
        assert!(fav_headers.starts_with("HTTP/1.1 404 Not Found\r\n"));
        assert_eq!(header_value(fav_headers, "X-Frame-Options"), "DENY");
        assert_eq!(header_value(fav_headers, "Referrer-Policy"), "no-referrer");

        // 2. Stray request on the callback path without valid params returns 400 and keeps waiting.
        let bad_resp = send_loopback_get(port, "/return?foo=bar").await;
        let (bad_headers, _) = split_http_response(&bad_resp);
        assert!(bad_headers.starts_with("HTTP/1.1 400 Bad Request\r\n"));
        assert_eq!(
            header_value(bad_headers, "X-Content-Type-Options"),
            "nosniff"
        );

        // 3. Setup callback query sent to an auth listener returns 400 and keeps listening.
        let wrong_flow_resp = send_loopback_get(port, "/return?result=created").await;
        let (wrong_headers, _) = split_http_response(&wrong_flow_resp);
        assert!(wrong_headers.starts_with("HTTP/1.1 400 Bad Request\r\n"));

        // 4. Real approved callback renders styled HTML with fresh CSP nonce and delivers the URL.
        let cb_resp = send_loopback_get(port, "/return?request=req-9&code=code-77").await;
        let nonce_a = assert_strict_html_response(&cb_resp, "Sign-in approved");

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

        // Nonces are freshly generated per response.
        let (_, csp_b) = render_loopback_return_page(LoopbackReturnOutcome::SignInApproved);
        assert!(!csp_b.contains(&nonce_a));
    }

    #[tokio::test]
    async fn loopback_callback_server_distinguishes_denied_sign_in_and_setup_outcomes_without_reflecting_errors()
     {
        // Denied sign-in.
        let denied_server = LoopbackCallbackServer::bind("/return", LoopbackCallbackKind::Auth)
            .await
            .expect("bind denied server");
        let denied_port = Url::parse(denied_server.return_url())
            .expect("parse url")
            .port()
            .expect("port");
        let denied_wait = tokio::spawn(denied_server.wait());
        let denied_resp =
            send_loopback_get(denied_port, "/return?request=req-2&error=denied").await;
        assert_strict_html_response(&denied_resp, "Sign-in denied");
        let delivered = tokio::time::timeout(Duration::from_secs(5), denied_wait)
            .await
            .expect("wait timeout")
            .expect("join")
            .expect("url");
        assert_eq!(
            parse_auth_callback(&delivered),
            Some(AuthCallback::Denied {
                request: "req-2".to_owned(),
                error: "denied".to_owned(),
            })
        );

        // Setup created (also verifies auth query on setup listener is rejected with 400 and listener stays alive).
        let created_server =
            LoopbackCallbackServer::bind("/setup-return", LoopbackCallbackKind::Setup)
                .await
                .expect("bind setup created server");
        let created_port = Url::parse(created_server.return_url())
            .expect("parse url")
            .port()
            .expect("port");
        let created_wait = tokio::spawn(created_server.wait());
        let wrong_auth_resp =
            send_loopback_get(created_port, "/setup-return?request=req-9&code=code-77").await;
        let (wrong_auth_headers, _) = split_http_response(&wrong_auth_resp);
        assert!(wrong_auth_headers.starts_with("HTTP/1.1 400 Bad Request\r\n"));
        let created_resp = send_loopback_get(created_port, "/setup-return?result=created").await;
        assert_strict_html_response(&created_resp, "GitHub App created");
        let delivered = tokio::time::timeout(Duration::from_secs(5), created_wait)
            .await
            .expect("wait timeout")
            .expect("join")
            .expect("url");
        assert_eq!(
            parse_setup_callback(&delivered),
            Some(SetupCallback::Created)
        );

        // Setup failed: untrusted error query parameter must not be reflected into the HTML.
        let failed_server =
            LoopbackCallbackServer::bind("/setup-return", LoopbackCallbackKind::Setup)
                .await
                .expect("bind setup failed server");
        let failed_port = Url::parse(failed_server.return_url())
            .expect("parse url")
            .port()
            .expect("port");
        let failed_wait = tokio::spawn(failed_server.wait());
        let failed_resp = send_loopback_get(
            failed_port,
            "/setup-return?result=failed&error=%3Cscript%3Ealert(1)%3C%2Fscript%3ESPOOFED",
        )
        .await;
        assert_strict_html_response(&failed_resp, "GitHub App creation failed");
        assert!(!failed_resp.contains("SPOOFED"));
        assert!(!failed_resp.contains("alert(1)"));
        let delivered = tokio::time::timeout(Duration::from_secs(5), failed_wait)
            .await
            .expect("wait timeout")
            .expect("join")
            .expect("url");
        assert_eq!(
            parse_setup_callback(&delivered),
            Some(SetupCallback::Failed {
                error: "<script>alert(1)</script>SPOOFED".to_owned(),
            })
        );
    }

    #[tokio::test]
    async fn loopback_callback_server_cancels_cleanly_on_drop() {
        let server = LoopbackCallbackServer::bind("return", LoopbackCallbackKind::Auth)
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
