//! Pre-flight API version handshake evaluation and release channel metadata (#1633 / #1634 / #1712).

use std::cmp::Ordering;
use std::fmt;

use semver::Version;
use serde::{Deserialize, Serialize};

use crate::api::types::ApiVersions;

/// Compile-time usine release version resolved by `build.rs`.
pub const CLIENT_VERSION: &str = env!("USINE_CLIENT_VERSION");

/// Cargo-only development builds can run before the API artifacts are generated.
pub const API_CONTRACT: Option<&str> = option_env!("USINE_API_CONTRACT_HASH");

/// Compile-time desktop build channel resolved by `build.rs` (`"stable"`, `"next"`, or `"dev"`).
pub const BUILD_CHANNEL: &str = env!("USINE_BUILD_CHANNEL");

/// Compile-time Apple Developer signing Team ID stamped by `build.rs`, or empty for unsigned builds.
pub const SIGNING_TEAM_ID: &str = env!("USINE_SIGNING_TEAM");

/// Compile-time Linux Ed25519 signing public key hex stamped by `build.rs`, or empty for unsigned builds.
pub const LINUX_SIGNING_KEY_HEX: &str = env!("USINE_LINUX_SIGNING_KEY");

/// Compile-time Windows Authenticode publisher stamped by `build.rs`, or empty for unsigned builds.
pub const WINDOWS_PUBLISHER: &str = env!("USINE_WINDOWS_PUBLISHER");

/// Request and response header naming the API version contract (`packages/api/src/versions.ts`).
pub const API_VERSION_HEADER: &str = "x-usine-api-version";

/// The fingerprint of an API before v1: 16 lowercase hex digits.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct ApiContract(String);

impl ApiContract {
    /// Returns `None` when `raw` isn't a fingerprint.
    pub fn parse(raw: &str) -> Option<Self> {
        let valid = raw.len() == 16 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        valid.then(|| Self(raw.to_owned()))
    }
}

impl TryFrom<String> for ApiContract {
    type Error = String;

    fn try_from(raw: String) -> Result<Self, Self::Error> {
        Self::parse(&raw).ok_or_else(|| format!("invalid API fingerprint `{raw}`"))
    }
}

impl From<ApiContract> for String {
    fn from(contract: ApiContract) -> Self {
        contract.0
    }
}

/// Desktop release update channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    Stable,
    Next,
}

impl UpdateChannel {
    /// Returns the canonical lowercase channel identifier (`"stable"` or `"next"`).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Next => "next",
        }
    }

    /// Returns the name that users see (`"Stable"` or `"Pre-release"`).
    pub const fn label(self) -> &'static str {
        match self {
            Self::Stable => "Stable",
            Self::Next => "Pre-release",
        }
    }

    /// Parses a channel identifier case-insensitively (`"stable"` or `"next"`).
    pub fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("stable") {
            Some(Self::Stable)
        } else if trimmed.eq_ignore_ascii_case("next") {
            Some(Self::Next)
        } else {
            None
        }
    }

    /// Returns the opposite update channel.
    pub const fn other(self) -> Self {
        match self {
            Self::Stable => Self::Next,
            Self::Next => Self::Stable,
        }
    }

    /// Returns the npm dist-tag for `@usine/server` matching this channel (`"latest"` or `"next"`).
    pub const fn npm_dist_tag(self) -> &'static str {
        match self {
            Self::Stable => "latest",
            Self::Next => "next",
        }
    }

    /// Returns the channel of an npm dist-tag (`"latest"` or `"next"`), or `None` for another tag.
    pub fn from_npm_dist_tag(tag: &str) -> Option<Self> {
        [Self::Stable, Self::Next]
            .into_iter()
            .find(|channel| channel.npm_dist_tag() == tag)
    }
}

impl fmt::Display for UpdateChannel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Returns whether a semver release string belongs to the Next pre-release channel.
pub fn is_next_version(version: &str) -> bool {
    version.contains("-next.")
}

/// Returns the default update channel inferred from compile-time build metadata.
pub fn default_update_channel() -> UpdateChannel {
    default_update_channel_for(BUILD_CHANNEL, CLIENT_VERSION)
}

fn default_update_channel_for(build_channel: &str, client_version: &str) -> UpdateChannel {
    if build_channel == "next" || is_next_version(client_version) {
        UpdateChannel::Next
    } else {
        UpdateChannel::Stable
    }
}

/// Actionable guidance when a version mismatch crosses the Stable and Next release channels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChannelMismatchHint {
    pub current_channel: UpdateChannel,
    pub suggested_channel: UpdateChannel,
}

impl ChannelMismatchHint {
    /// Returns concise guidance explaining which update channel matches the connected instance.
    pub fn message(&self) -> String {
        match (self.current_channel, self.suggested_channel) {
            (UpdateChannel::Next, UpdateChannel::Stable) => {
                "Switch to the Stable update channel to install a compatible app, or upgrade this instance."
                    .to_owned()
            }
            _ => format!(
                "This instance runs a {} build while this app is on {}. \
                 Switch to the {} update channel to check for a compatible app.",
                self.suggested_channel.label(),
                self.current_channel.label(),
                self.suggested_channel.label(),
            ),
        }
    }
}

/// Result of evaluating a server's `GET /api/versions` response against this desktop client.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum VersionGateState {
    Checking,
    Compatible,
    OneMajorBehind {
        server: String,
        client: String,
        server_major: u64,
        supported_major: u64,
    },
    Mismatched {
        server: String,
        client: String,
    },
    ClientTooOld {
        server: String,
        client: String,
        server_major: u64,
        supported_major: u64,
    },
    ServerTooOld {
        server: String,
        client: String,
        server_major: u64,
        supported_major: u64,
    },
}

impl VersionGateState {
    /// Returns whether this state blocks further authenticated requests to the instance.
    pub fn blocks_connection(&self) -> bool {
        matches!(
            self,
            Self::Mismatched { .. } | Self::ClientTooOld { .. } | Self::ServerTooOld { .. }
        )
    }

    /// Returns whether the client may proceed with requests against the instance.
    pub fn is_compatible(&self) -> bool {
        matches!(self, Self::Compatible | Self::OneMajorBehind { .. })
    }

    /// Returns a non-blocking banner message when the instance is one major version behind.
    pub fn banner_message(&self) -> Option<String> {
        match self {
            Self::OneMajorBehind {
                server,
                server_major,
                supported_major,
                ..
            } => Some(format!(
                "This instance runs usine {server} (API v{server_major}), one major version behind \
                 this app (API v{supported_major}). Upgrade the instance when convenient."
            )),
            _ => None,
        }
    }

    /// Returns the blocking screen headline when connection is refused.
    pub fn headline(&self) -> Option<&'static str> {
        match self {
            Self::Mismatched { .. } => match self.upgrade_direction() {
                Some(Ordering::Less) => Some("App update required"),
                Some(Ordering::Greater) => Some("Instance upgrade required"),
                _ => Some("Version mismatch"),
            },
            Self::ClientTooOld { .. } => Some("App update required"),
            Self::ServerTooOld { .. } => Some("Instance upgrade required"),
            Self::Checking | Self::Compatible | Self::OneMajorBehind { .. } => None,
        }
    }

    /// Compares the client version against the server version when direction can be determined.
    pub fn upgrade_direction(&self) -> Option<Ordering> {
        match self {
            Self::Mismatched { server, client } => {
                let parse = |v: &str| Version::parse(v.trim_start_matches(['v', 'V'])).ok();
                Some(parse(client)?.cmp_precedence(&parse(server)?))
            }
            Self::ClientTooOld { .. } => Some(Ordering::Less),
            Self::ServerTooOld { .. } => Some(Ordering::Greater),
            _ => None,
        }
    }

    /// Returns the release that the instance runs, once the app compared it with its own.
    pub fn instance_release(&self) -> Option<&str> {
        match self {
            Self::OneMajorBehind { server, .. }
            | Self::Mismatched { server, .. }
            | Self::ClientTooOld { server, .. }
            | Self::ServerTooOld { server, .. } => Some(server),
            Self::Checking | Self::Compatible => None,
        }
    }

    /// Returns the command that upgrades the instance on the channel of its release.
    pub fn upgrade_command(&self) -> &'static str {
        if self.instance_release().is_some_and(is_next_version) {
            "usine upgrade --channel next"
        } else {
            "usine upgrade"
        }
    }

    /// Returns `true` when the connected app build is older than the target instance.
    pub fn requires_app_update(&self) -> bool {
        self.upgrade_direction() == Some(Ordering::Less)
    }

    /// Returns `true` when the target instance is older than this desktop app.
    pub fn requires_instance_upgrade(&self) -> bool {
        self.upgrade_direction() == Some(Ordering::Greater)
    }

    pub fn summary(&self) -> &'static str {
        match self.upgrade_direction() {
            Some(Ordering::Greater) => "Upgrade this instance to connect from this app.",
            Some(Ordering::Less) => "Update this app to connect to this instance.",
            _ => "This app and instance use incompatible APIs. Install compatible builds.",
        }
    }

    /// Returns the blocking explanation with the app and instance releases.
    pub fn detail_message(&self) -> Option<String> {
        match self {
            Self::Mismatched { server, client } => Some(format!(
                "This app is usine {client}, and this instance runs usine {server}. {}",
                self.summary()
            )),
            Self::ClientTooOld {
                server,
                client,
                server_major,
                supported_major,
            } => Some(format!(
                "This app is usine {client} (API v{supported_major}), and this instance runs \
                 usine {server} (API v{server_major}). Update the usine app to connect to this \
                 instance."
            )),
            Self::ServerTooOld {
                server,
                client,
                server_major,
                supported_major,
            } => Some(format!(
                "This instance runs usine {server} (API v{server_major}), which is too old for \
                 this app running usine {client} (API v{supported_major}). Upgrade this instance \
                 to connect."
            )),
            Self::Checking | Self::Compatible | Self::OneMajorBehind { .. } => None,
        }
    }

    /// Returns a channel-switch hint when a pre-v1 version mismatch crosses the Stable/Next boundary.
    pub fn channel_mismatch_hint(
        &self,
        active_channel: UpdateChannel,
    ) -> Option<ChannelMismatchHint> {
        let Self::Mismatched { server, client } = self else {
            return None;
        };
        let server_is_next = is_next_version(server);
        let client_is_next = is_next_version(client);
        match (server_is_next, active_channel) {
            (true, UpdateChannel::Stable) if !self.requires_instance_upgrade() => {
                Some(ChannelMismatchHint {
                    current_channel: UpdateChannel::Stable,
                    suggested_channel: UpdateChannel::Next,
                })
            }
            (false, UpdateChannel::Next) if client_is_next || !self.requires_instance_upgrade() => {
                Some(ChannelMismatchHint {
                    current_channel: UpdateChannel::Next,
                    suggested_channel: UpdateChannel::Stable,
                })
            }
            _ => None,
        }
    }
}

/// The request header after checking this specific instance. Older instances and Cargo-only
/// development builds without a fingerprint use exact release matching.
pub(crate) fn version_header<'a>(
    versions: &ApiVersions,
    client_version: &'a str,
    client_contract: Option<&'a str>,
) -> &'a str {
    if versions.major.is_none() && versions.contract.is_some() {
        client_contract.unwrap_or(client_version)
    } else {
        client_version
    }
}

/// Evaluates a server's `GET /api/versions` payload against the client's release and API contract.
///
/// Before v1, compare fingerprints when both builds provide one. From v1, the client supports
/// `supported_major` (respecting `minimum_client_revision`) and warns on `supported_major - 1`.
pub fn evaluate_versions(
    versions: &ApiVersions,
    client_version: &str,
    client_contract: Option<&str>,
    supported_major: Option<u64>,
    client_revision: Option<u64>,
    allow_mismatch: bool,
) -> VersionGateState {
    if allow_mismatch {
        return VersionGateState::Compatible;
    }

    match versions.major {
        None => {
            let matches = match (versions.contract.as_deref(), client_contract) {
                (Some(server), Some(client)) => server == client,
                _ => versions.release == client_version,
            };
            if matches {
                VersionGateState::Compatible
            } else {
                VersionGateState::Mismatched {
                    server: versions.release.clone(),
                    client: client_version.to_owned(),
                }
            }
        }
        Some(server_major) => {
            let supported = supported_major.unwrap_or(1);
            if server_major == supported {
                if let (Some(min_rev), Some(cur_rev)) =
                    (versions.minimum_client_revision, client_revision)
                    && cur_rev < min_rev
                {
                    return VersionGateState::ClientTooOld {
                        server: versions.release.clone(),
                        client: client_version.to_owned(),
                        server_major,
                        supported_major: supported,
                    };
                }
                VersionGateState::Compatible
            } else if server_major.checked_add(1) == Some(supported) {
                VersionGateState::OneMajorBehind {
                    server: versions.release.clone(),
                    client: client_version.to_owned(),
                    server_major,
                    supported_major: supported,
                }
            } else if server_major > supported {
                VersionGateState::ClientTooOld {
                    server: versions.release.clone(),
                    client: client_version.to_owned(),
                    server_major,
                    supported_major: supported,
                }
            } else {
                VersionGateState::ServerTooOld {
                    server: versions.release.clone(),
                    client: client_version.to_owned(),
                    server_major,
                    supported_major: supported,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pre_v1(release: &str) -> ApiVersions {
        ApiVersions {
            release: release.to_owned(),
            api: release.to_owned(),
            contract: None,
            major: None,
            revision: None,
            minimum_client_revision: None,
        }
    }

    fn post_v1(release: &str, major: u64, revision: u64, min_client: Option<u64>) -> ApiVersions {
        ApiVersions {
            release: release.to_owned(),
            api: format!("{major}.{revision}"),
            contract: None,
            major: Some(major),
            revision: Some(revision),
            minimum_client_revision: min_client,
        }
    }

    #[test]
    fn evaluates_pre_v1_match_mismatch_and_override() {
        let matching = evaluate_versions(&pre_v1("0.14.0"), "0.14.0", None, None, None, false);
        assert_eq!(matching, VersionGateState::Compatible);
        assert!(matching.is_compatible());
        assert!(!matching.blocks_connection());
        assert_eq!(matching.banner_message(), None);
        assert_eq!(matching.headline(), None);
        assert_eq!(matching.detail_message(), None);

        let mismatched = evaluate_versions(&pre_v1("0.15.0"), "0.14.0", None, None, None, false);
        assert_eq!(
            mismatched,
            VersionGateState::Mismatched {
                server: "0.15.0".to_owned(),
                client: "0.14.0".to_owned(),
            }
        );
        assert!(mismatched.blocks_connection());
        assert!(!mismatched.is_compatible());
        assert!(mismatched.requires_app_update());
        assert!(!mismatched.requires_instance_upgrade());
        assert_eq!(mismatched.headline(), Some("App update required"));
        assert_eq!(
            mismatched.detail_message().as_deref(),
            Some(
                "This app is usine 0.14.0, and this instance runs usine 0.15.0. \
                 Update this app to connect to this instance."
            )
        );

        let server_older = evaluate_versions(&pre_v1("0.14.0"), "0.15.0", None, None, None, false);
        assert!(server_older.requires_instance_upgrade());
        assert!(!server_older.requires_app_update());
        assert_eq!(server_older.headline(), Some("Instance upgrade required"));

        let unknown_dir = VersionGateState::Mismatched {
            server: "dev-abc".to_owned(),
            client: "0.14.0".to_owned(),
        };
        assert_eq!(unknown_dir.headline(), Some("Version mismatch"));
        assert!(!unknown_dir.requires_app_update());
        assert!(!unknown_dir.requires_instance_upgrade());

        let overridden = evaluate_versions(&pre_v1("0.15.0"), "0.14.0", None, None, None, true);
        assert_eq!(overridden, VersionGateState::Compatible);
        assert!(overridden.is_compatible());
    }

    #[test]
    fn cargo_only_builds_require_an_exact_release_when_the_server_has_a_fingerprint() {
        let server = ApiVersions {
            contract: Some("0123456789abcdef".to_owned()),
            ..pre_v1("0.14.0")
        };
        assert!(evaluate_versions(&server, "0.14.0", None, None, None, false).is_compatible());
        assert!(evaluate_versions(&server, "0.14.1", None, None, None, false).blocks_connection());
    }

    #[test]
    fn upgrade_guidance_orders_next_build_numbers_numerically() {
        let older = "0.10.1-next.999.g1234567.1.1";
        let newer = "0.10.1-next.1000.g9876543.1.1";
        let gate = evaluate_versions(&pre_v1(older), newer, None, None, None, false);
        assert!(
            gate.detail_message()
                .is_some_and(|m| m.contains("Upgrade this instance"))
        );
    }

    #[test]
    fn evaluates_post_v1_major_and_minimum_revision_rules() {
        // 1. Matching major and sufficient client revision -> Compatible.
        let ok = evaluate_versions(
            &post_v1("1.4.0", 1, 4, Some(2)),
            "1.3.0",
            None,
            Some(1),
            Some(3),
            false,
        );
        assert_eq!(ok, VersionGateState::Compatible);
        assert!(ok.is_compatible());
        assert!(!ok.blocks_connection());

        // 2. Matching major but client revision below server minimum -> ClientTooOld.
        let rev_old = evaluate_versions(
            &post_v1("1.5.0", 1, 5, Some(4)),
            "1.2.0",
            None,
            Some(1),
            Some(2),
            false,
        );
        assert_eq!(
            rev_old,
            VersionGateState::ClientTooOld {
                server: "1.5.0".to_owned(),
                client: "1.2.0".to_owned(),
                server_major: 1,
                supported_major: 1,
            }
        );
        assert!(rev_old.blocks_connection());
        assert!(!rev_old.is_compatible());
        assert_eq!(rev_old.headline(), Some("App update required"));
        assert!(
            rev_old
                .detail_message()
                .is_some_and(|m| m.contains("1.2.0") && m.contains("1.5.0"))
        );

        // 3. Server one major behind -> OneMajorBehind (compatible with banner).
        let behind = evaluate_versions(
            &post_v1("1.9.0", 1, 9, Some(0)),
            "2.0.0",
            None,
            Some(2),
            Some(0),
            false,
        );
        assert_eq!(
            behind,
            VersionGateState::OneMajorBehind {
                server: "1.9.0".to_owned(),
                client: "2.0.0".to_owned(),
                server_major: 1,
                supported_major: 2,
            }
        );
        assert!(behind.is_compatible());
        assert!(!behind.blocks_connection());
        assert_eq!(behind.headline(), None);
        assert!(
            behind.banner_message().is_some_and(|m| m.contains("1.9.0")
                && m.contains("API v1")
                && m.contains("API v2"))
        );

        // 4. Server ahead by major -> ClientTooOld.
        let server_newer = evaluate_versions(
            &post_v1("2.0.0", 2, 0, Some(0)),
            "1.4.0",
            None,
            Some(1),
            Some(4),
            false,
        );
        assert_eq!(
            server_newer,
            VersionGateState::ClientTooOld {
                server: "2.0.0".to_owned(),
                client: "1.4.0".to_owned(),
                server_major: 2,
                supported_major: 1,
            }
        );
        assert!(server_newer.blocks_connection());

        // 5. Server two majors behind -> ServerTooOld.
        let server_old = evaluate_versions(
            &post_v1("1.0.0", 1, 0, Some(0)),
            "3.0.0",
            None,
            Some(3),
            Some(0),
            false,
        );
        assert_eq!(
            server_old,
            VersionGateState::ServerTooOld {
                server: "1.0.0".to_owned(),
                client: "3.0.0".to_owned(),
                server_major: 1,
                supported_major: 3,
            }
        );
        assert!(server_old.blocks_connection());
        assert!(!server_old.is_compatible());
        assert_eq!(server_old.headline(), Some("Instance upgrade required"));
        assert!(
            server_old
                .detail_message()
                .is_some_and(|m| m.contains("1.0.0") && m.contains("3.0.0"))
        );
    }

    #[test]
    fn client_version_constant_is_non_empty() {
        assert!(!CLIENT_VERSION.trim().is_empty());
        assert_eq!(API_VERSION_HEADER, "x-usine-api-version");
        assert!(matches!(BUILD_CHANNEL, "stable" | "next" | "dev"));
        // Signing identifiers compile cleanly even when empty in local dev builds.
        let _signing = (SIGNING_TEAM_ID, LINUX_SIGNING_KEY_HEX, WINDOWS_PUBLISHER);
    }

    #[test]
    fn update_channel_methods_parse_and_serde_round_trip() {
        assert_eq!(UpdateChannel::Stable.as_str(), "stable");
        assert_eq!(UpdateChannel::Next.as_str(), "next");
        assert_eq!(UpdateChannel::Stable.label(), "Stable");
        assert_eq!(UpdateChannel::Next.label(), "Pre-release");
        assert_eq!(UpdateChannel::Stable.other(), UpdateChannel::Next);
        assert_eq!(UpdateChannel::Next.other(), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::Stable.npm_dist_tag(), "latest");
        assert_eq!(UpdateChannel::Next.npm_dist_tag(), "next");
        assert_eq!(UpdateChannel::Stable.to_string(), "stable");
        assert_eq!(UpdateChannel::Next.to_string(), "next");

        assert_eq!(UpdateChannel::parse("stable"), Some(UpdateChannel::Stable));
        assert_eq!(
            UpdateChannel::parse("  STABLE "),
            Some(UpdateChannel::Stable)
        );
        assert_eq!(UpdateChannel::parse("next"), Some(UpdateChannel::Next));
        assert_eq!(UpdateChannel::parse("NeXt"), Some(UpdateChannel::Next));
        assert_eq!(UpdateChannel::parse("dev"), None);
        assert_eq!(UpdateChannel::parse(""), None);

        let stable_json = serde_json::to_string(&UpdateChannel::Stable).unwrap_or_default();
        assert_eq!(stable_json, "\"stable\"");
        let parsed_stable: Option<UpdateChannel> = serde_json::from_str(&stable_json).ok();
        assert_eq!(parsed_stable, Some(UpdateChannel::Stable));

        let next_json = serde_json::to_string(&UpdateChannel::Next).unwrap_or_default();
        assert_eq!(next_json, "\"next\"");
        let parsed_next: Option<UpdateChannel> = serde_json::from_str(&next_json).ok();
        assert_eq!(parsed_next, Some(UpdateChannel::Next));
    }

    #[test]
    fn next_version_and_default_channel_detection() {
        assert!(is_next_version("0.15.0-next.1"));
        assert!(is_next_version("1.0.0-next.0+abc123"));
        assert!(!is_next_version("0.15.0"));
        assert!(!is_next_version("0.15.0-rc.1"));
        assert!(!is_next_version("next"));

        assert_eq!(
            default_update_channel_for("next", "0.14.0"),
            UpdateChannel::Next
        );
        assert_eq!(
            default_update_channel_for("dev", "0.15.0-next.4"),
            UpdateChannel::Next
        );
        assert_eq!(
            default_update_channel_for("stable", "0.14.0"),
            UpdateChannel::Stable
        );
        assert_eq!(
            default_update_channel_for("dev", "0.14.0"),
            UpdateChannel::Stable
        );
        assert_eq!(
            default_update_channel(),
            default_update_channel_for(BUILD_CHANNEL, CLIENT_VERSION)
        );
    }

    #[test]
    fn channel_mismatch_hint_detects_cross_channel_pre_v1_mismatches() {
        let stable_client_next_server =
            evaluate_versions(&pre_v1("0.15.0-next.2"), "0.14.0", None, None, None, false);
        let hint = stable_client_next_server.channel_mismatch_hint(UpdateChannel::Stable);
        assert_eq!(
            hint,
            Some(ChannelMismatchHint {
                current_channel: UpdateChannel::Stable,
                suggested_channel: UpdateChannel::Next,
            })
        );
        assert_eq!(
            hint.map(|h| h.message()).as_deref(),
            Some(
                "This instance runs a Pre-release build while this app is on Stable. \
                 Switch to the Pre-release update channel to check for a compatible app."
            )
        );
        assert_eq!(
            stable_client_next_server.channel_mismatch_hint(UpdateChannel::Next),
            None
        );

        let next_client_stable_server =
            evaluate_versions(&pre_v1("0.14.0"), "0.15.0-next.2", None, None, None, false);
        assert!(next_client_stable_server.requires_instance_upgrade());
        assert_eq!(
            next_client_stable_server.headline(),
            Some("Instance upgrade required")
        );
        let next_to_stable = next_client_stable_server.channel_mismatch_hint(UpdateChannel::Next);
        assert_eq!(
            next_to_stable,
            Some(ChannelMismatchHint {
                current_channel: UpdateChannel::Next,
                suggested_channel: UpdateChannel::Stable,
            })
        );
        assert_eq!(
            next_to_stable.map(|h| h.message()).as_deref(),
            Some(
                "Switch to the Stable update channel to install a compatible app, or upgrade this instance."
            )
        );
        assert_eq!(
            next_client_stable_server.channel_mismatch_hint(UpdateChannel::Stable),
            None
        );

        // A Stable client ahead of a Stable server does not offer a channel switch even if the
        // active channel setting was switched to Next.
        let stable_ahead_of_stable =
            evaluate_versions(&pre_v1("0.14.0"), "0.15.0", None, None, None, false);
        assert_eq!(
            stable_ahead_of_stable.channel_mismatch_hint(UpdateChannel::Next),
            None
        );

        // Same-channel mismatches and non-Mismatched states produce no channel-switch hint.
        let same_channel = evaluate_versions(&pre_v1("0.15.0"), "0.14.0", None, None, None, false);
        assert_eq!(
            same_channel.channel_mismatch_hint(UpdateChannel::Stable),
            None
        );
        assert_eq!(
            VersionGateState::Compatible.channel_mismatch_hint(UpdateChannel::Stable),
            None
        );
        assert_eq!(
            VersionGateState::Checking.channel_mismatch_hint(UpdateChannel::Next),
            None
        );
        let post_v1_old = evaluate_versions(
            &post_v1("2.0.0-next.1", 2, 0, None),
            "1.0.0",
            None,
            Some(1),
            Some(0),
            false,
        );
        assert_eq!(
            post_v1_old.channel_mismatch_hint(UpdateChannel::Stable),
            None
        );
    }
}
