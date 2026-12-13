//! Hardened HTTP client builder, bounded manifest reads, and streaming SHA-256 downloads.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use reqwest::Client;

use crate::updater::protocol::{Target, is_loopback_host};
use crate::updater::verify::StreamingHasher;

/// Timeout applied to manifest and detached-signature HTTP requests.
pub(crate) const MANIFEST_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);
const MAX_REDIRECTS: usize = 5;

/// Builds a `reqwest::Client` whose redirect policy rejects HTTPS->HTTP downgrades and
/// cross-origin redirects outside the release host and official GitHub asset CDNs.
pub(crate) fn build_http_client(
    client_version: &str,
    allow_http_loopback: bool,
) -> Result<Client, reqwest::Error> {
    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("too many redirects");
        }
        let next = attempt.url();
        let Some(prev) = attempt.previous().last() else {
            return attempt.follow();
        };
        if prev.scheme() == "https" && next.scheme() != "https" {
            return attempt.error("refused HTTPS to HTTP redirect downgrade");
        }
        if next.scheme() == "http" {
            if allow_http_loopback && is_loopback_host(next) {
                return attempt.follow();
            }
            return attempt.error("refused non-loopback HTTP redirect");
        }
        if next.scheme() != "https" {
            return attempt.error("refused non-HTTPS redirect scheme");
        }
        let same_host = next.host() == prev.host();
        let github_cdn = prev
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("github.com"))
            && next.host_str().is_some_and(is_github_asset_host);
        if same_host || github_cdn {
            attempt.follow()
        } else {
            attempt.error("refused cross-host redirect outside release origin")
        }
    });

    let mut builder = Client::builder()
        .user_agent(format!("usine-rune/{client_version}"))
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(redirect_policy);
    if allow_http_loopback {
        builder = builder.no_proxy();
    }
    builder.build()
}

/// Reads an HTTP response body into memory while enforcing a hard `max_bytes` ceiling.
pub(crate) async fn read_bounded_bytes(
    response: reqwest::Response,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    if let Some(len) = response.content_length()
        && len > max_bytes
    {
        return Err(format!(
            "Response Content-Length ({len}) exceeds limit ({max_bytes})"
        ));
    }
    let mut out = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(item) = stream.next().await {
        let chunk = item.map_err(|err| format!("Failed reading response stream: {err}"))?;
        let next_len = (out.len() as u64).saturating_add(chunk.len() as u64);
        if next_len > max_bytes {
            return Err(format!("Response body exceeded limit of {max_bytes} bytes"));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Streams a manifest [`Target`] directly to `dest_path` while enforcing exact byte size and
/// SHA-256 verification and emitting throttled progress updates.
pub(crate) async fn stream_and_verify_to_file<C, P>(
    client: &Client,
    target: &Target,
    dest_path: &Path,
    is_current: C,
    mut on_progress: P,
) -> Result<(), String>
where
    C: Fn() -> bool,
    P: FnMut(u64, u64),
{
    let response = client
        .get(&target.url)
        .send()
        .await
        .map_err(|err| format!("Failed to download update archive: {err}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Update archive download returned HTTP {}",
            response.status()
        ));
    }
    if let Some(content_len) = response.content_length()
        && content_len > target.size
    {
        return Err(format!(
            "Update archive Content-Length ({content_len}) exceeds manifest size ({})",
            target.size
        ));
    }

    let file = File::create(dest_path)
        .map_err(|err| format!("Failed to create temp download file: {err}"))?;
    let mut writer = BufWriter::new(file);
    let mut hasher = StreamingHasher::new(target.size);
    let mut stream = response.bytes_stream();
    let mut last_progress_emit = Instant::now();

    while let Some(item) = stream.next().await {
        if !is_current() {
            return Err("download superseded by newer update attempt".to_owned());
        }
        let chunk = item.map_err(|err| format!("Update stream interrupted: {err}"))?;
        let downloaded = hasher.update(&chunk).map_err(|err| err.to_string())?;
        writer
            .write_all(&chunk)
            .map_err(|err| format!("Failed to write downloaded update chunk: {err}"))?;

        if downloaded == target.size || last_progress_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
            last_progress_emit = Instant::now();
            on_progress(downloaded, target.size);
        }
    }

    writer
        .flush()
        .map_err(|err| format!("Failed to flush downloaded update file: {err}"))?;
    let inner = writer
        .into_inner()
        .map_err(|err| format!("Failed to finalize download writer: {err}"))?;
    inner
        .sync_all()
        .map_err(|err| format!("Failed to sync downloaded update file: {err}"))?;
    drop(inner);

    let _verified_sha = hasher
        .finalize(&target.sha256)
        .map_err(|err| err.to_string())?;
    Ok(())
}

/// Downloads a small auxiliary artifact (such as a detached `.sig` file) and verifies its size
/// and SHA-256 digest before returning its bytes.
pub(crate) async fn download_verified_bytes(
    client: &Client,
    target: &Target,
) -> Result<Vec<u8>, String> {
    let response = client
        .get(&target.url)
        .timeout(MANIFEST_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|err| format!("Failed to download signature file: {err}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Signature download returned HTTP {}",
            response.status()
        ));
    }
    let bytes = read_bounded_bytes(response, target.size).await?;
    let mut hasher = StreamingHasher::new(target.size);
    let _hashed = hasher.update(&bytes).map_err(|err| err.to_string())?;
    let _verified = hasher
        .finalize(&target.sha256)
        .map_err(|err| err.to_string())?;
    Ok(bytes)
}

fn is_github_asset_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("objects.githubusercontent.com")
        || host.eq_ignore_ascii_case("release-assets.githubusercontent.com")
        || host.eq_ignore_ascii_case("github-releases.githubusercontent.com")
        || host.eq_ignore_ascii_case("github.com")
}
