//! Pre-flight API version handshake evaluation (#1633 / #1634).

use serde::{Deserialize, Serialize};

use crate::api::types::ApiVersions;

/// Compile-time usine release version resolved by `build.rs`.
pub const CLIENT_VERSION: &str = env!("USINE_CLIENT_VERSION");

/// Request and response header naming the API version contract (`packages/api/src/versions.ts`).
pub const API_VERSION_HEADER: &str = "x-usine-api-version";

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
            Self::Mismatched { .. } => Some("Version mismatch"),
            Self::ClientTooOld { .. } => Some("App update required"),
            Self::ServerTooOld { .. } => Some("Instance upgrade required"),
            Self::Checking | Self::Compatible | Self::OneMajorBehind { .. } => None,
        }
    }

    /// Returns the blocking screen explanation matching `@usine/web`'s desktop copy.
    pub fn detail_message(&self) -> Option<String> {
        match self {
            Self::Mismatched { server, client } => Some(format!(
                "This app is usine {client}, and this instance runs usine {server}. \
                 They must have the same version. \
                 Install the usine app {server} to connect to this instance."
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
}

/// Evaluates a server's `GET /api/versions` payload against the client's release and API contract.
///
/// Before v1 (`versions.major == None`), the server release must match `client_version` unless
/// `allow_mismatch` is set. From v1 onward (`versions.major == Some(_)`), the client supports
/// `supported_major` (respecting `minimum_client_revision`) and warns on `supported_major - 1`.
pub fn evaluate_versions(
    versions: &ApiVersions,
    client_version: &str,
    supported_major: Option<u64>,
    client_revision: Option<u64>,
    allow_mismatch: bool,
) -> VersionGateState {
    if allow_mismatch {
        return VersionGateState::Compatible;
    }

    match versions.major {
        None => {
            if versions.release == client_version {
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
            major: None,
            revision: None,
            minimum_client_revision: None,
        }
    }

    fn post_v1(release: &str, major: u64, revision: u64, min_client: Option<u64>) -> ApiVersions {
        ApiVersions {
            release: release.to_owned(),
            api: format!("{major}.{revision}"),
            major: Some(major),
            revision: Some(revision),
            minimum_client_revision: min_client,
        }
    }

    #[test]
    fn evaluates_pre_v1_match_mismatch_and_override() {
        let matching = evaluate_versions(&pre_v1("0.14.0"), "0.14.0", None, None, false);
        assert_eq!(matching, VersionGateState::Compatible);
        assert!(matching.is_compatible());
        assert!(!matching.blocks_connection());
        assert_eq!(matching.banner_message(), None);
        assert_eq!(matching.headline(), None);
        assert_eq!(matching.detail_message(), None);

        let mismatched = evaluate_versions(&pre_v1("0.15.0"), "0.14.0", None, None, false);
        assert_eq!(
            mismatched,
            VersionGateState::Mismatched {
                server: "0.15.0".to_owned(),
                client: "0.14.0".to_owned(),
            }
        );
        assert!(mismatched.blocks_connection());
        assert!(!mismatched.is_compatible());
        assert_eq!(mismatched.headline(), Some("Version mismatch"));
        assert_eq!(
            mismatched.detail_message().as_deref(),
            Some(
                "This app is usine 0.14.0, and this instance runs usine 0.15.0. \
                 They must have the same version. \
                 Install the usine app 0.15.0 to connect to this instance."
            )
        );

        let overridden = evaluate_versions(&pre_v1("0.15.0"), "0.14.0", None, None, true);
        assert_eq!(overridden, VersionGateState::Compatible);
        assert!(overridden.is_compatible());
    }

    #[test]
    fn evaluates_post_v1_major_and_minimum_revision_rules() {
        // 1. Matching major and sufficient client revision -> Compatible.
        let ok = evaluate_versions(&post_v1("1.4.0", 1, 4, Some(2)), "1.3.0", Some(1), Some(3), false);
        assert_eq!(ok, VersionGateState::Compatible);
        assert!(ok.is_compatible());
        assert!(!ok.blocks_connection());

        // 2. Matching major but client revision below server minimum -> ClientTooOld.
        let rev_old = evaluate_versions(
            &post_v1("1.5.0", 1, 5, Some(4)),
            "1.2.0",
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
            behind
                .banner_message()
                .is_some_and(|m| m.contains("1.9.0") && m.contains("API v1") && m.contains("API v2"))
        );

        // 4. Server ahead by major -> ClientTooOld.
        let server_newer = evaluate_versions(
            &post_v1("2.0.0", 2, 0, Some(0)),
            "1.4.0",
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
    }
}
