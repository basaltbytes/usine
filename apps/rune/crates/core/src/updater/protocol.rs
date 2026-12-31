//! Release manifest schema, URL safety validation, and pure update decision logic.

use std::collections::BTreeMap;

use ring::digest::{SHA256, digest};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracing::warn;
use url::{Host, ParseError as UrlParseError, Url};

pub use crate::env::UPDATE_BASE_URL_ENV;
use crate::updater::policy::InstallSource;
use crate::version_gate::{ApiContract, UpdateChannel};

/// Default release manifest base URL on GitHub Releases.
pub const DEFAULT_MANIFEST_BASE_URL: &str =
    "https://github.com/basaltbytes/usine/releases/download";

/// Supported manifest schema version.
pub const MANIFEST_SCHEMA_VERSION: u32 = 1;

/// Expected manifest `app` identifier.
pub const MANIFEST_APP: &str = "usine";

/// Expected manifest `artifact` identifier.
pub const MANIFEST_ARTIFACT: &str = "desktop";

/// Required GitHub Releases path prefix when hosting manifests or artifacts on `github.com`.
pub const GITHUB_RELEASE_PATH_PREFIX: &str = "/basaltbytes/usine/releases/download/";

/// Upper bound for any single desktop update artifact (2 GiB).
pub const MAX_ARTIFACT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Maximum accepted raw manifest JSON size (1 MiB).
pub const MAX_MANIFEST_BYTES: usize = 1024 * 1024;

/// All canonical desktop release target identifiers emitted by `.github/release/generate-manifest.mjs`.
pub const KNOWN_TARGETS: &[&str] = &[
    "macos-arm64",
    "macos-arm64-dmg",
    "macos-x64",
    "macos-x64-dmg",
    "linux-x64",
    "linux-x64-sig",
    "linux-x64-deb",
    "linux-x64-rpm",
    "linux-arm64",
    "linux-arm64-sig",
    "linux-arm64-deb",
    "linux-arm64-rpm",
    "windows-x64",
    "windows-x64-setup",
    "windows-arm64",
    "windows-arm64-setup",
];

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ProtocolError {
    #[error("invalid manifest base URL `{url}`: {reason}")]
    InvalidBaseUrl { url: String, reason: String },
    #[error("invalid manifest URL `{url}`: {reason}")]
    InvalidManifestUrl { url: String, reason: String },
    #[error("manifest exceeds maximum size of {MAX_MANIFEST_BYTES} bytes")]
    ManifestTooLarge,
    #[error("failed to parse manifest JSON: {0}")]
    InvalidJson(String),
    #[error("unsupported manifest schema `{0}` (expected {MANIFEST_SCHEMA_VERSION})")]
    UnsupportedSchema(u32),
    #[error("unexpected manifest app `{0}` (expected `{MANIFEST_APP}`)")]
    UnexpectedApp(String),
    #[error("unexpected manifest artifact `{0}` (expected `{MANIFEST_ARTIFACT}`)")]
    UnexpectedArtifact(String),
    #[error("unsupported manifest channel `{0}`")]
    UnsupportedChannel(String),
    #[error("manifest channel `{manifest}` does not match URL channel `{url_channel}`")]
    ManifestUrlChannelMismatch {
        manifest: String,
        url_channel: String,
    },
    #[error("invalid release version `{0}`")]
    InvalidVersion(String),
    #[error("invalid api_contract `{0}` (expected 16 lowercase hex digits)")]
    InvalidApiContract(String),
    #[error("invalid rollout_percent `{0}` (expected 0..=100)")]
    InvalidRolloutPercent(u16),
    #[error("invalid release notes URL `{url}`: {reason}")]
    InvalidNotesUrl { url: String, reason: String },
    #[error("invalid target name `{0}`")]
    InvalidTargetName(String),
    #[error("unsafe target URL `{url}` for target `{target}`: {reason}")]
    UnsafeTargetUrl {
        target: String,
        url: String,
        reason: String,
    },
    #[error("invalid size `{size}` for target `{target}`")]
    InvalidTargetSize { target: String, size: u64 },
    #[error("invalid sha256 digest for target `{target}`")]
    InvalidTargetSha256 { target: String },
}

/// Returns whether HTTP loopback manifest/artifact URLs are permitted in the current build.
pub const fn allow_http_loopback_default() -> bool {
    cfg!(any(debug_assertions, test))
}

/// Validates and resolves `USINE_UPDATE_BASE_URL` or falls back to [`DEFAULT_MANIFEST_BASE_URL`].
pub fn resolve_manifest_base_url(allow_http_loopback: bool) -> String {
    let override_val = crate::env::update_base_url();
    match resolve_manifest_base_url_from(override_val.as_deref(), allow_http_loopback) {
        Ok(url) => url,
        Err(err) => {
            warn!(
                env = UPDATE_BASE_URL_ENV,
                error = %err,
                "Ignoring invalid update base URL override; using default release host"
            );
            DEFAULT_MANIFEST_BASE_URL.to_owned()
        }
    }
}

/// Pure helper resolving an optional base URL override against scheme and loopback rules.
pub fn resolve_manifest_base_url_from(
    override_val: Option<&str>,
    allow_http_loopback: bool,
) -> Result<String, ProtocolError> {
    let raw = match override_val.map(str::trim).filter(|v| !v.is_empty()) {
        Some(v) => v,
        None => return Ok(DEFAULT_MANIFEST_BASE_URL.to_owned()),
    };
    let parsed = parse_origin_url(raw, allow_http_loopback).map_err(|reason| {
        ProtocolError::InvalidBaseUrl {
            url: raw.to_owned(),
            reason,
        }
    })?;
    Ok(parsed.as_str().trim_end_matches('/').to_owned())
}

/// Builds the channel manifest URL from a validated base URL.
///
/// GitHub Releases base URLs (`.../releases/download`) resolve to
/// `{base}/desktop-{channel}/{channel}.json`; generic release hosts resolve to
/// `{base}/{channel}.json`.
pub fn channel_manifest_url(
    base_url: &str,
    channel: UpdateChannel,
    allow_http_loopback: bool,
) -> Result<String, ProtocolError> {
    let normalized = base_url.trim().trim_end_matches('/');
    let parsed = parse_origin_url(normalized, allow_http_loopback).map_err(|reason| {
        ProtocolError::InvalidBaseUrl {
            url: base_url.to_owned(),
            reason,
        }
    })?;

    let trimmed_path = parsed.path().trim_end_matches('/');
    let ch = channel.as_str();
    if trimmed_path.ends_with("/releases/download") {
        Ok(format!("{normalized}/desktop-{ch}/{ch}.json"))
    } else {
        Ok(format!("{normalized}/{ch}.json"))
    }
}

/// Validates a release version string as a safe single path segment.
///
/// Accepts `1..=128` ASCII characters in `[A-Za-z0-9._+-]`, never starting with `.` and never
/// containing `..`.
pub fn is_version_name(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 128
        && !version.starts_with('.')
        && !version.contains("..")
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-'))
}

/// Validates a 64-character lowercase hexadecimal SHA-256 digest.
pub fn is_sha256_hex(hex: &str) -> bool {
    hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Validates a target identifier (`1..=64` lowercase ASCII `[a-z0-9-]`, no leading/trailing/double `-`).
pub fn is_target_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 64 {
        return false;
    }
    let bytes = name.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    if !bytes[bytes.len() - 1].is_ascii_lowercase() && !bytes[bytes.len() - 1].is_ascii_digit() {
        return false;
    }
    if name.contains("--") {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Deterministically maps an installation identifier to a rollout bucket in `0..100`.
pub fn rollout_bucket(install_id: &str) -> u8 {
    let input = format!("usine.updater.rollout.v1:{install_id}");
    let hash = digest(&SHA256, input.as_bytes());
    let bytes = hash.as_ref();
    let prefix = [
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ];
    (u64::from_be_bytes(prefix) % 100) as u8
}

/// Verified downloadable release artifact entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Target {
    pub url: String,
    pub size: u64,
    pub sha256: String,
}

/// External distribution entry advertised alongside direct artifacts (e.g. Homebrew cask).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Distribution {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cask: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

/// Validated release metadata inside a schema-1 desktop manifest.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Release {
    pub version: String,
    /// Fingerprint of the API that the build speaks. Earlier manifests don't have it.
    pub api_contract: Option<ApiContract>,
    pub published_at: String,
    pub notes_url: Option<String>,
    pub rollout_percent: u8,
    pub required: bool,
    pub targets: BTreeMap<String, Target>,
    pub distributions: Vec<Distribution>,
}

impl Release {
    /// Returns the API fingerprint that a connected instance needs before the app installs this
    /// release by itself. Returns `None` for a required release, which waits for no instance.
    pub fn needed_contract(&self) -> Option<&ApiContract> {
        self.api_contract.as_ref().filter(|_| !self.required)
    }
}

/// Validated schema-1 desktop release manifest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Manifest {
    pub schema: u32,
    pub app: String,
    pub artifact: String,
    pub channel: UpdateChannel,
    pub release: Release,
}

/// Description of the currently running installation used to evaluate a manifest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstallContext {
    /// Running client version string (opaque display version; never semver-ordered).
    pub current_version: String,
    /// Build-time channel identifier (`"stable"`, `"next"`, `"dev"`).
    pub build_channel: String,
    /// Optional SHA-256 of the currently installed release archive, when known.
    pub installed_sha256: Option<String>,
    /// Target key used for direct auto-update on this platform (e.g. `"macos-arm64"`).
    pub update_target: String,
    /// Optional fallback target key for manual download (e.g. `"macos-arm64-dmg"`).
    pub download_target: Option<String>,
    /// Installation source governing whether in-place updates can be applied.
    pub install_source: InstallSource,
    /// Deterministic rollout bucket in `0..100`.
    pub rollout_bucket: u8,
}

/// Pure update evaluation outcome produced by [`decide`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdateDecision {
    UpToDate,
    Install {
        version: String,
        target: Target,
        notes_url: Option<String>,
        required: bool,
    },
    DownloadOnly {
        version: String,
        url: String,
        notes_url: Option<String>,
    },
    PackageManaged {
        version: String,
        command: Option<String>,
        notes_url: Option<String>,
    },
    RolloutDeferred {
        version: String,
    },
    NoTarget,
    Reject {
        reason: String,
    },
}

#[derive(Deserialize)]
struct RawManifest {
    schema: u32,
    app: String,
    artifact: String,
    channel: String,
    release: RawRelease,
}

#[derive(Deserialize)]
struct RawRelease {
    version: String,
    #[serde(default)]
    api_contract: Option<String>,
    #[serde(default)]
    published_at: String,
    #[serde(default)]
    notes_url: Option<String>,
    #[serde(default = "default_rollout_percent")]
    rollout_percent: u16,
    #[serde(default)]
    required: bool,
    #[serde(default)]
    targets: BTreeMap<String, RawTarget>,
    #[serde(default)]
    distributions: Vec<Distribution>,
}

#[derive(Deserialize)]
struct RawTarget {
    url: String,
    size: u64,
    sha256: String,
}

const fn default_rollout_percent() -> u16 {
    100
}

/// Parses and validates a schema-1 release manifest JSON payload.
///
/// Unknown extra fields are ignored for forward-compatibility. Target URLs are resolved against
/// `manifest_url` with strict same-origin, HTTPS, traversal, and GitHub path prefix enforcement.
pub fn parse_manifest(
    raw: &str,
    manifest_url: &str,
    allow_http_loopback: bool,
) -> Result<Manifest, ProtocolError> {
    if raw.len() > MAX_MANIFEST_BYTES {
        return Err(ProtocolError::ManifestTooLarge);
    }

    let parsed_manifest_url =
        parse_origin_url(manifest_url, allow_http_loopback).map_err(|reason| {
            ProtocolError::InvalidManifestUrl {
                url: manifest_url.to_owned(),
                reason,
            }
        })?;

    let raw_manifest: RawManifest =
        serde_json::from_str(raw).map_err(|err| ProtocolError::InvalidJson(err.to_string()))?;

    if raw_manifest.schema != MANIFEST_SCHEMA_VERSION {
        return Err(ProtocolError::UnsupportedSchema(raw_manifest.schema));
    }
    if raw_manifest.app != MANIFEST_APP {
        return Err(ProtocolError::UnexpectedApp(raw_manifest.app));
    }
    if raw_manifest.artifact != MANIFEST_ARTIFACT {
        return Err(ProtocolError::UnexpectedArtifact(raw_manifest.artifact));
    }

    let channel = UpdateChannel::parse(&raw_manifest.channel)
        .ok_or_else(|| ProtocolError::UnsupportedChannel(raw_manifest.channel.clone()))?;

    if let Some(url_channel) = channel_from_manifest_url(&parsed_manifest_url)
        && url_channel != channel
    {
        return Err(ProtocolError::ManifestUrlChannelMismatch {
            manifest: channel.as_str().to_owned(),
            url_channel: url_channel.as_str().to_owned(),
        });
    }

    if !is_version_name(&raw_manifest.release.version) {
        return Err(ProtocolError::InvalidVersion(raw_manifest.release.version));
    }
    let api_contract = match raw_manifest.release.api_contract {
        Some(raw) => Some(ApiContract::parse(&raw).ok_or(ProtocolError::InvalidApiContract(raw))?),
        None => None,
    };
    if raw_manifest.release.rollout_percent > 100 {
        return Err(ProtocolError::InvalidRolloutPercent(
            raw_manifest.release.rollout_percent,
        ));
    }

    let notes_url = match raw_manifest.release.notes_url {
        Some(raw_notes) => {
            let trimmed = raw_notes.trim();
            if trimmed.is_empty() {
                None
            } else {
                let validated =
                    parse_origin_url(trimmed, allow_http_loopback).map_err(|reason| {
                        ProtocolError::InvalidNotesUrl {
                            url: trimmed.to_owned(),
                            reason,
                        }
                    })?;
                Some(validated.into())
            }
        }
        None => None,
    };

    let mut targets = BTreeMap::new();
    for (name, raw_target) in raw_manifest.release.targets {
        if !is_target_name(&name) {
            return Err(ProtocolError::InvalidTargetName(name));
        }
        if raw_target.size == 0 || raw_target.size > MAX_ARTIFACT_BYTES {
            return Err(ProtocolError::InvalidTargetSize {
                target: name,
                size: raw_target.size,
            });
        }
        if !is_sha256_hex(&raw_target.sha256) {
            return Err(ProtocolError::InvalidTargetSha256 { target: name });
        }
        let resolved_url = resolve_target_url(
            &name,
            &raw_target.url,
            &parsed_manifest_url,
            allow_http_loopback,
        )?;
        targets.insert(
            name,
            Target {
                url: resolved_url,
                size: raw_target.size,
                sha256: raw_target.sha256,
            },
        );
    }

    Ok(Manifest {
        schema: raw_manifest.schema,
        app: raw_manifest.app,
        artifact: raw_manifest.artifact,
        channel,
        release: Release {
            version: raw_manifest.release.version,
            api_contract,
            published_at: raw_manifest.release.published_at,
            notes_url,
            rollout_percent: raw_manifest.release.rollout_percent as u8,
            required: raw_manifest.release.required,
            targets,
            distributions: raw_manifest.release.distributions,
        },
    })
}

/// Evaluates a validated manifest against `expected_channel` and the running [`InstallContext`].
///
/// Versions are never ordered as semver: the updater follows the active channel's current release
/// by exact version/SHA-256 equality so rollbacks and `stable` <-> `next` switches work cleanly.
pub fn decide(
    manifest: &Manifest,
    expected_channel: UpdateChannel,
    install: &InstallContext,
) -> UpdateDecision {
    if manifest.channel != expected_channel {
        return UpdateDecision::Reject {
            reason: format!(
                "manifest channel `{}` does not match expected channel `{}`",
                manifest.channel.as_str(),
                expected_channel.as_str()
            ),
        };
    }

    if !is_version_name(&manifest.release.version) {
        return UpdateDecision::Reject {
            reason: format!("invalid release version `{}`", manifest.release.version),
        };
    }

    if matches!(install.install_source, InstallSource::SourceCheckout) {
        return UpdateDecision::Reject {
            reason: "Updates are managed from your source checkout.".to_owned(),
        };
    }

    let is_channel_switch = install.build_channel != expected_channel.as_str();
    let direct_target = manifest.release.targets.get(&install.update_target);
    let download_target = install
        .download_target
        .as_deref()
        .and_then(|key| manifest.release.targets.get(key))
        .or(direct_target);

    if !is_channel_switch {
        let same_version = manifest.release.version == install.current_version;
        let same_sha256 = install
            .installed_sha256
            .as_deref()
            .is_some_and(|installed| {
                direct_target.is_some_and(|target| target.sha256 == installed)
            });
        if same_version || same_sha256 {
            return UpdateDecision::UpToDate;
        }
    }

    if let InstallSource::PackageManager {
        kind,
        update_command,
        ..
    } = &install.install_source
    {
        if is_rollout_deferred(
            manifest.release.rollout_percent,
            install.rollout_bucket,
            manifest.release.required,
            is_channel_switch,
        ) {
            return UpdateDecision::RolloutDeferred {
                version: manifest.release.version.clone(),
            };
        }
        let matching_dist = manifest
            .release
            .distributions
            .iter()
            .find(|dist| dist.kind.eq_ignore_ascii_case(kind));
        let version = matching_dist
            .and_then(|dist| dist.version.clone())
            .unwrap_or_else(|| manifest.release.version.clone());
        let command = matching_dist
            .and_then(|dist| dist.command.clone())
            .or_else(|| update_command.clone());
        return UpdateDecision::PackageManaged {
            version,
            command,
            notes_url: manifest.release.notes_url.clone(),
        };
    }

    let has_any_target = match install.install_source {
        InstallSource::DirectAutoUpdate => direct_target.is_some() || download_target.is_some(),
        InstallSource::DownloadOnly { .. } => download_target.is_some(),
        InstallSource::PackageManager { .. } | InstallSource::SourceCheckout => false,
    };
    if !has_any_target {
        return UpdateDecision::NoTarget;
    }

    if is_rollout_deferred(
        manifest.release.rollout_percent,
        install.rollout_bucket,
        manifest.release.required,
        is_channel_switch,
    ) {
        return UpdateDecision::RolloutDeferred {
            version: manifest.release.version.clone(),
        };
    }

    match install.install_source {
        InstallSource::DirectAutoUpdate => {
            if let Some(target) = direct_target {
                UpdateDecision::Install {
                    version: manifest.release.version.clone(),
                    target: target.clone(),
                    notes_url: manifest.release.notes_url.clone(),
                    required: manifest.release.required,
                }
            } else if let Some(target) = download_target {
                UpdateDecision::DownloadOnly {
                    version: manifest.release.version.clone(),
                    url: target.url.clone(),
                    notes_url: manifest.release.notes_url.clone(),
                }
            } else {
                UpdateDecision::NoTarget
            }
        }
        InstallSource::DownloadOnly { .. } => {
            if let Some(target) = download_target {
                UpdateDecision::DownloadOnly {
                    version: manifest.release.version.clone(),
                    url: target.url.clone(),
                    notes_url: manifest.release.notes_url.clone(),
                }
            } else {
                UpdateDecision::NoTarget
            }
        }
        InstallSource::PackageManager { .. } | InstallSource::SourceCheckout => {
            UpdateDecision::NoTarget
        }
    }
}

fn is_rollout_deferred(
    rollout_percent: u8,
    bucket: u8,
    required: bool,
    is_channel_switch: bool,
) -> bool {
    if required || is_channel_switch {
        return false;
    }
    rollout_percent == 0 || bucket >= rollout_percent
}

fn channel_from_manifest_url(url: &Url) -> Option<UpdateChannel> {
    let last = url.path_segments()?.next_back()?;
    let stem = last.strip_suffix(".json")?;
    UpdateChannel::parse(stem)
}

pub(crate) fn is_loopback_host(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

fn parse_origin_url(raw: &str, allow_http_loopback: bool) -> Result<Url, String> {
    if raw.is_empty() || raw.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return Err(
            "URL must be non-empty and free of whitespace or control characters".to_owned(),
        );
    }
    let parsed = Url::parse(raw).map_err(|err| err.to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URL credentials are not allowed".to_owned());
    }
    if parsed.host().is_none() {
        return Err("URL must include a host".to_owned());
    }
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if allow_http_loopback && is_loopback_host(&parsed) => Ok(parsed),
        "http" => {
            Err("HTTP URLs are only permitted for loopback hosts in debug/test builds".into())
        }
        other => Err(format!("unsupported URL scheme `{other}`")),
    }
}

fn resolve_target_url(
    target: &str,
    raw: &str,
    manifest_url: &Url,
    allow_http_loopback: bool,
) -> Result<String, ProtocolError> {
    let fail = |reason: &str| ProtocolError::UnsafeTargetUrl {
        target: target.to_owned(),
        url: raw.to_owned(),
        reason: reason.to_owned(),
    };

    if raw.is_empty() || raw.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return Err(fail(
            "URL must be non-empty and free of whitespace or control characters",
        ));
    }
    if raw.contains('\\') {
        return Err(fail("backslashes are not permitted in target URLs"));
    }
    if raw.starts_with("//") {
        return Err(fail("scheme-relative target URLs are not permitted"));
    }
    if has_path_traversal_segment(raw) {
        return Err(fail("path traversal segments are not permitted"));
    }

    let resolved = match Url::parse(raw) {
        Ok(abs) => abs,
        Err(UrlParseError::RelativeUrlWithoutBase) => {
            if has_relative_scheme_prefix(raw) {
                return Err(fail("scheme changes are not permitted in relative URLs"));
            }
            manifest_url
                .join(raw)
                .map_err(|err| fail(&format!("failed to resolve relative URL: {err}")))?
        }
        Err(err) => return Err(fail(&err.to_string())),
    };

    if !resolved.username().is_empty() || resolved.password().is_some() {
        return Err(fail("URL credentials are not allowed"));
    }
    if resolved.scheme() != manifest_url.scheme() {
        return Err(fail("target URL scheme must match manifest URL scheme"));
    }
    match resolved.scheme() {
        "https" => {}
        "http" if allow_http_loopback && is_loopback_host(&resolved) => {}
        _ => return Err(fail("target URL scheme is not allowed")),
    }
    if resolved.host() != manifest_url.host()
        || resolved.port_or_known_default() != manifest_url.port_or_known_default()
    {
        return Err(fail("target URL origin must match manifest URL origin"));
    }
    if has_path_traversal_segment(resolved.path()) {
        return Err(fail("resolved target URL contains path traversal"));
    }
    if resolved
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("github.com"))
    {
        let suffix = resolved
            .path()
            .strip_prefix(GITHUB_RELEASE_PATH_PREFIX)
            .unwrap_or("");
        if suffix.is_empty() {
            return Err(fail(
                "github.com target URLs must stay under /basaltbytes/usine/releases/download/",
            ));
        }
    }

    Ok(resolved.into())
}

fn has_relative_scheme_prefix(raw: &str) -> bool {
    let prefix = raw.split(['/', '?', '#']).next().unwrap_or("");
    prefix.contains(':')
}

fn has_path_traversal_segment(raw: &str) -> bool {
    let without_query = raw.split(['?', '#']).next().unwrap_or(raw);
    let path_part = match without_query.find("://") {
        Some(idx) => {
            let after_scheme = &without_query[idx + 3..];
            match after_scheme.find('/') {
                Some(slash) => &after_scheme[slash..],
                None => "",
            }
        }
        None => without_query,
    };

    path_part.split('/').any(|segment| {
        let lower = segment.to_ascii_lowercase();
        let decoded = lower.replace("%2e", ".");
        decoded == ".."
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_SHA: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const OTHER_SHA: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

    fn sample_github_manifest_json(channel: &str, version: &str) -> String {
        format!(
            r#"{{
              "schema": 1,
              "app": "usine",
              "artifact": "desktop",
              "channel": "{channel}",
              "future_top_level_field": {{ "ignored": true }},
              "release": {{
                "version": "{version}",
                "published_at": "2026-12-13T12:00:00Z",
                "notes_url": "https://github.com/basaltbytes/usine/releases/tag/desktop-v{version}",
                "rollout_percent": 100,
                "required": false,
                "extra_release_flag": "forward-compat",
                "targets": {{
                  "macos-arm64": {{
                    "url": "https://github.com/basaltbytes/usine/releases/download/desktop-v{version}/Usine-{version}-macos-arm64.zip",
                    "size": 123456,
                    "sha256": "{SAMPLE_SHA}",
                    "extra_target_meta": 42
                  }},
                  "macos-arm64-dmg": {{
                    "url": "https://github.com/basaltbytes/usine/releases/download/desktop-v{version}/Usine-{version}-macos-arm64.dmg",
                    "size": 234567,
                    "sha256": "{OTHER_SHA}"
                  }}
                }},
                "distributions": [
                  {{ "kind": "direct" }},
                  {{
                    "kind": "brew",
                    "cask": "basaltbytes/tap/usine",
                    "version": "{version}",
                    "command": "brew upgrade --cask basaltbytes/tap/usine",
                    "future_dist_field": true
                  }}
                ]
              }}
            }}"#
        )
    }

    fn base_install(version: &str, build_channel: &str) -> InstallContext {
        InstallContext {
            current_version: version.to_owned(),
            build_channel: build_channel.to_owned(),
            installed_sha256: None,
            update_target: "macos-arm64".to_owned(),
            download_target: Some("macos-arm64-dmg".to_owned()),
            install_source: InstallSource::DirectAutoUpdate,
            rollout_bucket: 25,
        }
    }

    #[test]
    fn validates_version_sha256_and_target_names() {
        assert!(is_version_name("0.10.0"));
        assert!(is_version_name("0.10.1-next.1+build.42"));
        assert!(is_version_name("v1_2_3"));
        assert!(!is_version_name(""));
        assert!(!is_version_name(".hidden"));
        assert!(!is_version_name(".."));
        assert!(!is_version_name("1.0..2"));
        assert!(!is_version_name("0.10.0/evil"));
        assert!(!is_version_name("0.10.0\\evil"));
        assert!(!is_version_name("0.10.0 beta"));
        assert!(!is_version_name(&"a".repeat(129)));
        assert!(is_version_name(&"a".repeat(128)));

        assert!(is_sha256_hex(SAMPLE_SHA));
        assert!(!is_sha256_hex(&SAMPLE_SHA.to_uppercase()));
        assert!(!is_sha256_hex("012345"));
        assert!(!is_sha256_hex(&format!("{}g", &SAMPLE_SHA[..63])));

        for target in KNOWN_TARGETS {
            assert!(
                is_target_name(target),
                "expected known target `{target}` to be valid"
            );
        }
        assert!(!is_target_name(""));
        assert!(!is_target_name("-macos-arm64"));
        assert!(!is_target_name("macos-arm64-"));
        assert!(!is_target_name("macos--arm64"));
        assert!(!is_target_name("macOS-arm64"));
        assert!(!is_target_name("../escape"));
    }

    #[test]
    fn builds_channel_manifest_urls_for_github_and_generic_hosts() {
        let gh_stable =
            channel_manifest_url(DEFAULT_MANIFEST_BASE_URL, UpdateChannel::Stable, false)
                .expect("github stable url");
        assert_eq!(
            gh_stable,
            "https://github.com/basaltbytes/usine/releases/download/desktop-stable/stable.json"
        );

        let gh_next = channel_manifest_url(DEFAULT_MANIFEST_BASE_URL, UpdateChannel::Next, false)
            .expect("github next url");
        assert_eq!(
            gh_next,
            "https://github.com/basaltbytes/usine/releases/download/desktop-next/next.json"
        );

        let custom =
            channel_manifest_url("https://releases.usine.dev/", UpdateChannel::Stable, false)
                .expect("custom stable url");
        assert_eq!(custom, "https://releases.usine.dev/stable.json");

        let loopback_ok = channel_manifest_url("http://127.0.0.1:18080", UpdateChannel::Next, true)
            .expect("loopback next url");
        assert_eq!(loopback_ok, "http://127.0.0.1:18080/next.json");

        let loopback_denied_in_release =
            channel_manifest_url("http://127.0.0.1:18080", UpdateChannel::Stable, false);
        assert!(matches!(
            loopback_denied_in_release,
            Err(ProtocolError::InvalidBaseUrl { .. })
        ));
    }

    #[test]
    fn parses_manifest_with_unknown_fields_and_relative_target_urls() {
        let gh_url =
            "https://github.com/basaltbytes/usine/releases/download/desktop-stable/stable.json";
        let manifest = parse_manifest(
            &sample_github_manifest_json("stable", "0.10.0"),
            gh_url,
            false,
        )
        .expect("parse github manifest");
        assert_eq!(manifest.channel, UpdateChannel::Stable);
        assert_eq!(manifest.release.version, "0.10.0");
        assert_eq!(manifest.release.targets.len(), 2);
        assert_eq!(manifest.release.distributions.len(), 2);

        let rel_json = format!(
            r#"{{
              "schema": 1,
              "app": "usine",
              "artifact": "desktop",
              "channel": "next",
              "release": {{
                "version": "0.10.1-next.1",
                "published_at": "2026-12-13T12:00:00Z",
                "targets": {{
                  "macos-arm64": {{
                    "url": "files/Usine-0.10.1-next.1.zip",
                    "size": 555,
                    "sha256": "{SAMPLE_SHA}"
                  }}
                }}
              }}
            }}"#
        );
        let parsed = parse_manifest(&rel_json, "https://releases.usine.dev/next.json", false)
            .expect("parse relative target");
        assert_eq!(
            parsed.release.targets["macos-arm64"].url,
            "https://releases.usine.dev/files/Usine-0.10.1-next.1.zip"
        );
    }

    /// Catches a manifest from before the field that no longer parses, a required release that
    /// waits for an instance, and a value that no instance can have, which would hold each update.
    #[test]
    fn only_a_release_that_can_wait_needs_a_contract() {
        let raw = sample_github_manifest_json("stable", "0.10.0");
        let url =
            "https://github.com/basaltbytes/usine/releases/download/desktop-stable/stable.json";
        let needed = |raw: &str| {
            let manifest = parse_manifest(raw, url, false).expect("manifest");
            manifest.release.needed_contract().cloned()
        };
        assert_eq!(needed(&raw), None);

        let contract = r#""version": "0.10.0", "api_contract": "455bdcdcb7df3ca8","#;
        let raw = raw.replacen(r#""version": "0.10.0","#, contract, 1);
        assert_eq!(needed(&raw), ApiContract::parse("455bdcdcb7df3ca8"));
        assert!(needed(&raw).is_some());

        for invalid in ["", "XYZ", "aaaaaaaaaaaaaaa", "455BDCDCB7DF3CA8"] {
            let raw = raw.replace("455bdcdcb7df3ca8", invalid);
            assert_eq!(
                parse_manifest(&raw, url, false),
                Err(ProtocolError::InvalidApiContract(invalid.to_owned()))
            );
        }

        let raw = raw.replace(r#""required": false"#, r#""required": true"#);
        assert_eq!(needed(&raw), None);
    }

    #[test]
    fn rejects_origin_spoofing_github_repo_spoofing_and_path_traversal() {
        let gh_url =
            "https://github.com/basaltbytes/usine/releases/download/desktop-stable/stable.json";

        let make_with_url = |target_url: &str| {
            format!(
                r#"{{
                  "schema": 1,
                  "app": "usine",
                  "artifact": "desktop",
                  "channel": "stable",
                  "release": {{
                    "version": "0.10.0",
                    "targets": {{
                      "macos-arm64": {{
                        "url": "{target_url}",
                        "size": 100,
                        "sha256": "{SAMPLE_SHA}"
                      }}
                    }}
                  }}
                }}"#
            )
        };

        // Different host
        assert!(matches!(
            parse_manifest(
                &make_with_url("https://evil.example/Usine.zip"),
                gh_url,
                false
            ),
            Err(ProtocolError::UnsafeTargetUrl { .. })
        ));

        // Different GitHub repo on github.com
        assert!(matches!(
            parse_manifest(
                &make_with_url("https://github.com/attacker/usine/releases/download/v1/Usine.zip"),
                gh_url,
                false
            ),
            Err(ProtocolError::UnsafeTargetUrl { .. })
        ));

        // Relative path traversal
        assert!(matches!(
            parse_manifest(&make_with_url("../../evil/Usine.zip"), gh_url, false),
            Err(ProtocolError::UnsafeTargetUrl { .. })
        ));

        // Percent-encoded traversal
        assert!(matches!(
            parse_manifest(&make_with_url("%2e%2e/evil/Usine.zip"), gh_url, false),
            Err(ProtocolError::UnsafeTargetUrl { .. })
        ));

        // Scheme downgrade
        assert!(matches!(
            parse_manifest(
                &make_with_url("http://releases.usine.dev/Usine.zip"),
                "https://releases.usine.dev/stable.json",
                true
            ),
            Err(ProtocolError::UnsafeTargetUrl { .. })
        ));

        // Scheme-relative host hijack
        assert!(matches!(
            parse_manifest(
                &make_with_url("//evil.example/Usine.zip"),
                "https://releases.usine.dev/stable.json",
                false
            ),
            Err(ProtocolError::UnsafeTargetUrl { .. })
        ));

        // Channel mismatch between URL filename and manifest payload
        assert!(matches!(
            parse_manifest(
                &sample_github_manifest_json("next", "0.10.1-next.1"),
                gh_url,
                false
            ),
            Err(ProtocolError::ManifestUrlChannelMismatch { .. })
        ));
    }

    #[test]
    fn decides_rollbacks_channel_switches_rollouts_and_fallbacks() {
        let gh_stable =
            "https://github.com/basaltbytes/usine/releases/download/desktop-stable/stable.json";
        let manifest = parse_manifest(
            &sample_github_manifest_json("stable", "0.10.0"),
            gh_stable,
            false,
        )
        .expect("manifest");

        // Same version on same channel -> UpToDate
        let same = decide(
            &manifest,
            UpdateChannel::Stable,
            &base_install("0.10.0", "stable"),
        );
        assert_eq!(same, UpdateDecision::UpToDate);

        // Rollback from 0.10.1-next.1 to 0.10.0 on stable -> Install (no semver ordering!)
        let rollback = decide(
            &manifest,
            UpdateChannel::Stable,
            &base_install("0.10.1-next.1", "stable"),
        );
        assert!(matches!(
            rollback,
            UpdateDecision::Install { ref version, .. } if version == "0.10.0"
        ));

        // Channel switch from next -> stable even when versions match -> Install
        let channel_switch = decide(
            &manifest,
            UpdateChannel::Stable,
            &base_install("0.10.0", "next"),
        );
        assert!(matches!(
            channel_switch,
            UpdateDecision::Install { ref version, .. } if version == "0.10.0"
        ));

        // Expected channel mismatch -> Reject
        let wrong_channel = decide(
            &manifest,
            UpdateChannel::Next,
            &base_install("0.9.0", "next"),
        );
        assert!(matches!(wrong_channel, UpdateDecision::Reject { .. }));

        // Rollout bucketing: bucket 25 with rollout_percent 20 -> RolloutDeferred
        let mut partial = manifest.clone();
        partial.release.rollout_percent = 20;
        let deferred = decide(
            &partial,
            UpdateChannel::Stable,
            &base_install("0.9.0", "stable"),
        );
        assert_eq!(
            deferred,
            UpdateDecision::RolloutDeferred {
                version: "0.10.0".to_owned()
            }
        );

        // Required release overrides rollout deferral
        partial.release.required = true;
        let forced = decide(
            &partial,
            UpdateChannel::Stable,
            &base_install("0.9.0", "stable"),
        );
        assert!(matches!(
            forced,
            UpdateDecision::Install { required: true, .. }
        ));

        // DownloadOnly uses DMG target URL
        let mut dl_install = base_install("0.9.0", "stable");
        dl_install.install_source = InstallSource::DownloadOnly {
            reason: "Read-only volume".to_owned(),
        };
        let dl_decision = decide(&manifest, UpdateChannel::Stable, &dl_install);
        assert!(matches!(
            dl_decision,
            UpdateDecision::DownloadOnly { ref url, .. } if url.ends_with(".dmg")
        ));

        // PackageManager uses matching brew distribution command
        let mut brew_install = base_install("0.9.0", "stable");
        brew_install.install_source = InstallSource::PackageManager {
            kind: "brew".to_owned(),
            display_name: "Homebrew".to_owned(),
            update_command: None,
        };
        let brew_decision = decide(&manifest, UpdateChannel::Stable, &brew_install);
        assert_eq!(
            brew_decision,
            UpdateDecision::PackageManaged {
                version: "0.10.0".to_owned(),
                command: Some("brew upgrade --cask basaltbytes/tap/usine".to_owned()),
                notes_url: manifest.release.notes_url.clone(),
            }
        );

        // Missing target -> NoTarget
        let mut linux_install = base_install("0.9.0", "stable");
        linux_install.update_target = "linux-x64".to_owned();
        linux_install.download_target = None;
        assert_eq!(
            decide(&manifest, UpdateChannel::Stable, &linux_install),
            UpdateDecision::NoTarget
        );

        // Deterministic rollout bucket in 0..100
        let b1 = rollout_bucket("install-abc-123");
        let b2 = rollout_bucket("install-abc-123");
        assert_eq!(b1, b2);
        assert!(b1 < 100);
    }
}
