use super::*;

pub(crate) const MAX_AVATAR_BYTES: usize = 256 * 1024;
const AVATAR_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Validates a GitHub owner/organization handle for avatar fetching: 1..=39 ASCII `[A-Za-z0-9-]`,
/// never starting or ending with `-`, and guaranteed free of path/query/fragment characters.
pub fn is_valid_github_owner(owner: &str) -> bool {
    let bytes = owner.as_bytes();
    if bytes.is_empty() || bytes.len() > 39 {
        return false;
    }
    if bytes.first() == Some(&b'-') || bytes.last() == Some(&b'-') {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

/// Returns `true` when `host` is `github.com` or a subdomain of `githubusercontent.com`.
pub(crate) fn is_allowed_avatar_redirect_host(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    lower == "github.com"
        || (lower.ends_with(".githubusercontent.com")
            && lower.len() > ".githubusercontent.com".len())
}

/// Builds a lightweight unauthenticated HTTP client for fetching GitHub owner avatars.
///
/// Enforces a 5-second timeout, suppresses `Referer`, never attaches `Authorization`, and allows
/// at most 5 HTTPS-only redirects restricted strictly to `github.com` and
/// `*.githubusercontent.com`.
pub(crate) fn build_avatar_http_client() -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        .timeout(AVATAR_TIMEOUT)
        .connect_timeout(AVATAR_TIMEOUT)
        .referer(false)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                attempt.error("too many avatar redirects")
            } else if attempt.url().scheme() != "https" {
                attempt.error("refused non-HTTPS avatar redirect")
            } else if attempt
                .url()
                .host_str()
                .is_some_and(is_allowed_avatar_redirect_host)
            {
                attempt.follow()
            } else {
                attempt.error("refused avatar redirect outside GitHub host allowlist")
            }
        }))
        .build()
}

pub(crate) fn has_image_magic(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.starts_with(&[0xFF, 0xD8, 0xFF])
        || bytes.starts_with(b"GIF87a")
        || bytes.starts_with(b"GIF89a")
        || (bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP")
}

pub(crate) fn is_valid_avatar_payload(content_type: Option<&str>, bytes: &[u8]) -> bool {
    if bytes.is_empty() || bytes.len() > MAX_AVATAR_BYTES {
        return false;
    }
    if content_type.is_some_and(|ct| {
        ct.split(';')
            .next()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case("image/svg+xml")
    }) {
        return false;
    }
    has_image_magic(bytes)
}

pub(crate) async fn fetch_owner_avatar(client: &reqwest::Client, owner: &str) -> Option<Vec<u8>> {
    if !is_valid_github_owner(owner) {
        debug!(owner = %owner, "Skipping avatar fetch for invalid GitHub owner handle");
        return None;
    }
    let url = format!("https://github.com/{owner}.png?size=64");
    fetch_owner_avatar_from_url(client, &url, owner).await
}

pub(crate) async fn fetch_owner_avatar_from_url(
    client: &reqwest::Client,
    url: &str,
    owner: &str,
) -> Option<Vec<u8>> {
    let mut resp = match client
        .get(url)
        .header(
            reqwest::header::ACCEPT,
            "image/png,image/webp,image/jpeg,image/*;q=0.8",
        )
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            debug!(owner = %owner, error = %err, "Avatar fetch failed; keeping monogram fallback");
            return None;
        }
    };
    if !resp.status().is_success() {
        debug!(owner = %owner, status = resp.status().as_u16(), "Avatar fetch returned non-success status");
        return None;
    }
    if resp
        .content_length()
        .is_some_and(|len| len > MAX_AVATAR_BYTES as u64)
    {
        debug!(owner = %owner, "Avatar response Content-Length exceeds 256 KiB limit");
        return None;
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);

    let mut bytes = Vec::new();
    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len().saturating_add(chunk.len()) > MAX_AVATAR_BYTES {
                    debug!(owner = %owner, "Avatar response body exceeded 256 KiB limit");
                    return None;
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(err) => {
                debug!(owner = %owner, error = %err, "Failed while reading avatar response body");
                return None;
            }
        }
    }

    if !is_valid_avatar_payload(content_type.as_deref(), &bytes) {
        debug!(
            owner = %owner,
            content_type = ?content_type,
            len = bytes.len(),
            "Avatar response failed image validation; keeping monogram fallback"
        );
        return None;
    }

    Some(bytes)
}
