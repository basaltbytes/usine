//! Startup gating, enterprise/OS disable policies, and installation-source classification.

#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};
#[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
use tracing::debug;

/// Environment variable that disables the desktop updater when set to a truthy value (`1`, `true`).
pub const DISABLE_UPDATES_ENV: &str = "USINE_DISABLE_UPDATES";

/// macOS preference domain checked for managed or user-level update suppression.
pub const MACOS_POLICY_DOMAIN: &str = "dev.usine.desktop";

/// macOS managed preferences path checked for enterprise MDM update suppression.
pub const MACOS_MANAGED_PREFS_PATH: &str = "/Library/Managed Preferences/dev.usine.desktop";

/// Preference key disabling desktop updates when set to a truthy boolean or `1`.
pub const MACOS_DISABLE_UPDATES_KEY: &str = "DisableUpdates";

/// Inputs evaluated at startup to decide whether the updater may run.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StartInputs {
    pub headless: bool,
    pub smoke_test: bool,
    pub rooted_scratch: bool,
    pub disabled_by_env: bool,
    pub disabled_by_os_policy: bool,
}

impl StartInputs {
    /// Collects runtime flags together with environment and OS policy disable signals.
    pub fn from_runtime(headless: bool, smoke_test: bool, rooted_scratch: bool) -> Self {
        Self {
            headless,
            smoke_test,
            rooted_scratch,
            disabled_by_env: updates_disabled_by_env(),
            disabled_by_os_policy: updates_disabled_by_os_policy(),
        }
    }
}

/// Startup policy decision controlling whether the updater may perform network or disk operations.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum PolicyDecision {
    Allowed,
    Headless,
    SmokeTest,
    ScratchRootSuppressed,
    DisabledByEnv,
    DisabledByOsPolicy,
}

impl PolicyDecision {
    /// Returns whether automatic and manual update checks are permitted.
    pub fn is_allowed(self) -> bool {
        matches!(self, Self::Allowed)
    }

    /// Returns a user-facing explanation when updates are disabled by policy.
    pub fn reason(self) -> Option<&'static str> {
        match self {
            Self::Allowed => None,
            Self::Headless => Some("Updates are disabled in headless mode."),
            Self::SmokeTest => Some("Updates are disabled during smoke tests."),
            Self::ScratchRootSuppressed => {
                Some("Updates are disabled for temporary scratch sessions.")
            }
            Self::DisabledByEnv => Some("Updates are disabled by USINE_DISABLE_UPDATES."),
            Self::DisabledByOsPolicy => Some("Updates are disabled by system policy."),
        }
    }
}

/// Evaluates startup policy inputs in strict precedence order.
pub fn evaluate_start_policy(inputs: StartInputs) -> PolicyDecision {
    if inputs.headless {
        PolicyDecision::Headless
    } else if inputs.smoke_test {
        PolicyDecision::SmokeTest
    } else if inputs.rooted_scratch {
        PolicyDecision::ScratchRootSuppressed
    } else if inputs.disabled_by_env {
        PolicyDecision::DisabledByEnv
    } else if inputs.disabled_by_os_policy {
        PolicyDecision::DisabledByOsPolicy
    } else {
        PolicyDecision::Allowed
    }
}

/// How the running desktop binary was installed, governing whether in-place updates can apply.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum InstallSource {
    /// Writable macOS `.app` bundle or receipted user-local Linux/Windows installation.
    DirectAutoUpdate,
    /// Read-only or AppTranslocation macOS `.app`, or non-receipted installation.
    DownloadOnly { reason: String },
    /// Managed by an external package manager such as Homebrew, APT, RPM, Pacman, or Nix.
    PackageManager {
        kind: String,
        display_name: String,
        update_command: Option<String>,
    },
    /// Running directly from a local source checkout or Cargo build output.
    SourceCheckout,
}

impl InstallSource {
    /// Returns whether this installation supports direct download-and-apply updates.
    pub fn supports_auto_update(&self) -> bool {
        matches!(self, Self::DirectAutoUpdate)
    }

    /// Returns a concise human-readable description of the installation's update path.
    pub fn summary(&self) -> String {
        match self {
            Self::DirectAutoUpdate => "Automatic updates enabled".to_owned(),
            Self::DownloadOnly { reason } => reason.clone(),
            Self::PackageManager { .. } => "Updated by your package manager".to_owned(),
            Self::SourceCheckout => "Updated from your source checkout".to_owned(),
        }
    }
}

/// Returns whether `USINE_DISABLE_UPDATES` is set to a truthy value.
pub fn updates_disabled_by_env() -> bool {
    let raw = std::env::var(DISABLE_UPDATES_ENV).ok();
    parse_env_truthy(raw.as_deref())
}

/// Parses an environment variable value for truthy disable flags.
pub fn parse_env_truthy(raw: Option<&str>) -> bool {
    let Some(value) = raw else {
        return false;
    };
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

/// Returns whether OS-level or MDM policy disables updates on the current platform.
pub fn updates_disabled_by_os_policy() -> bool {
    #[cfg(target_os = "macos")]
    {
        if read_macos_defaults_bool(MACOS_MANAGED_PREFS_PATH, MACOS_DISABLE_UPDATES_KEY) {
            debug!(
                domain = MACOS_MANAGED_PREFS_PATH,
                key = MACOS_DISABLE_UPDATES_KEY,
                "Updates disabled by macOS managed preferences"
            );
            return true;
        }
        if read_macos_defaults_bool(MACOS_POLICY_DOMAIN, MACOS_DISABLE_UPDATES_KEY) {
            debug!(
                domain = MACOS_POLICY_DOMAIN,
                key = MACOS_DISABLE_UPDATES_KEY,
                "Updates disabled by macOS user defaults"
            );
            return true;
        }
        false
    }

    #[cfg(target_os = "linux")]
    {
        let policy_path = std::path::Path::new("/etc/usine/policy.json");
        match std::fs::read_to_string(policy_path) {
            Ok(raw) => {
                let disabled = parse_linux_policy_json(&raw);
                if disabled {
                    debug!(
                        path = %policy_path.display(),
                        "Updates disabled by Linux system policy file"
                    );
                }
                disabled
            }
            Err(_) => false,
        }
    }

    #[cfg(target_os = "windows")]
    {
        let disabled = read_windows_policy_disable();
        if disabled {
            debug!("Updates disabled by Windows registry policy");
        }
        disabled
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        false
    }
}

#[cfg(target_os = "macos")]
fn read_macos_defaults_bool(domain: &str, key: &str) -> bool {
    let output = Command::new("/usr/bin/defaults")
        .args(["read", domain, key])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    let Ok(output) = output else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_policy_bool_output(&stdout)
}

#[cfg(any(test, target_os = "macos"))]
fn parse_policy_bool_output(stdout: &str) -> bool {
    matches!(
        stdout.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes"
    )
}

#[cfg(any(test, target_os = "linux"))]
fn parse_linux_policy_json(raw: &str) -> bool {
    #[derive(Deserialize)]
    struct LinuxPolicy {
        #[serde(default)]
        disable_updates: bool,
    }
    serde_json::from_str::<LinuxPolicy>(raw).is_ok_and(|policy| policy.disable_updates)
}

#[cfg(target_os = "windows")]
fn read_windows_policy_disable() -> bool {
    let output = Command::new("reg.exe")
        .args([
            "query",
            r"HKLM\SOFTWARE\Policies\Usine\Desktop",
            "/v",
            "DisableUpdates",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    let Ok(output) = output else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_windows_reg_dword(&stdout)
}

#[cfg(any(test, target_os = "windows"))]
fn parse_windows_reg_dword(stdout: &str) -> bool {
    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        let Some(name) = parts.next() else {
            continue;
        };
        if !name.eq_ignore_ascii_case("DisableUpdates") {
            continue;
        }
        let Some(kind) = parts.next() else {
            continue;
        };
        let Some(value) = parts.next() else {
            continue;
        };
        if kind.eq_ignore_ascii_case("REG_DWORD") {
            let trimmed = value.trim();
            if let Some(hex) = trimmed
                .strip_prefix("0x")
                .or_else(|| trimmed.strip_prefix("0X"))
            {
                return u32::from_str_radix(hex, 16).is_ok_and(|n| n != 0);
            }
            return trimmed.parse::<u32>().is_ok_and(|n| n != 0);
        }
    }
    false
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_all_policy_combinations_in_precedence_order() {
        let allowed = evaluate_start_policy(StartInputs::default());
        assert_eq!(allowed, PolicyDecision::Allowed);
        assert!(allowed.is_allowed());
        assert_eq!(allowed.reason(), None);

        let headless = evaluate_start_policy(StartInputs {
            headless: true,
            smoke_test: true,
            rooted_scratch: true,
            disabled_by_env: true,
            disabled_by_os_policy: true,
        });
        assert_eq!(headless, PolicyDecision::Headless);
        assert!(!headless.is_allowed());
        assert!(headless.reason().is_some());

        let smoke = evaluate_start_policy(StartInputs {
            smoke_test: true,
            rooted_scratch: true,
            disabled_by_env: true,
            disabled_by_os_policy: true,
            ..StartInputs::default()
        });
        assert_eq!(smoke, PolicyDecision::SmokeTest);
        assert!(!smoke.is_allowed());

        let scratch = evaluate_start_policy(StartInputs {
            rooted_scratch: true,
            disabled_by_env: true,
            disabled_by_os_policy: true,
            ..StartInputs::default()
        });
        assert_eq!(scratch, PolicyDecision::ScratchRootSuppressed);
        assert!(!scratch.is_allowed());

        let env = evaluate_start_policy(StartInputs {
            disabled_by_env: true,
            disabled_by_os_policy: true,
            ..StartInputs::default()
        });
        assert_eq!(env, PolicyDecision::DisabledByEnv);
        assert!(!env.is_allowed());

        let os = evaluate_start_policy(StartInputs {
            disabled_by_os_policy: true,
            ..StartInputs::default()
        });
        assert_eq!(os, PolicyDecision::DisabledByOsPolicy);
        assert!(!os.is_allowed());
        assert!(os.reason().is_some());
    }

    #[test]
    fn parses_env_truthy_values() {
        assert!(!parse_env_truthy(None));
        assert!(!parse_env_truthy(Some("")));
        assert!(!parse_env_truthy(Some("0")));
        assert!(!parse_env_truthy(Some("false")));
        assert!(!parse_env_truthy(Some("no")));
        assert!(parse_env_truthy(Some("1")));
        assert!(parse_env_truthy(Some("true")));
        assert!(parse_env_truthy(Some("TRUE")));
        assert!(parse_env_truthy(Some(" yes ")));
        assert!(parse_env_truthy(Some("On")));
    }

    #[test]
    fn parses_os_policy_helpers() {
        assert!(parse_policy_bool_output("1\n"));
        assert!(parse_policy_bool_output("true\n"));
        assert!(parse_policy_bool_output("YES"));
        assert!(!parse_policy_bool_output("0\n"));
        assert!(!parse_policy_bool_output("false"));

        assert!(parse_linux_policy_json(r#"{"disable_updates": true}"#));
        assert!(!parse_linux_policy_json(r#"{"disable_updates": false}"#));
        assert!(!parse_linux_policy_json(r#"{}"#));
        assert!(!parse_linux_policy_json("invalid json"));

        assert!(parse_windows_reg_dword(
            "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Usine\\Desktop\n    DisableUpdates    REG_DWORD    0x1\n"
        ));
        assert!(!parse_windows_reg_dword(
            "HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Usine\\Desktop\n    DisableUpdates    REG_DWORD    0x0\n"
        ));
        assert!(!parse_windows_reg_dword(""));
    }

    #[test]
    fn install_source_summaries_and_capabilities() {
        assert!(InstallSource::DirectAutoUpdate.supports_auto_update());
        assert!(!InstallSource::SourceCheckout.supports_auto_update());
        assert_eq!(
            InstallSource::SourceCheckout.summary(),
            "Updated from your source checkout"
        );

        let brew = InstallSource::PackageManager {
            kind: "brew".to_owned(),
            display_name: "Homebrew".to_owned(),
            update_command: Some("brew upgrade --cask basaltbytes/tap/usine".to_owned()),
        };
        assert!(!brew.supports_auto_update());
        assert_eq!(brew.summary(), "Updated by your package manager");

        let ro = InstallSource::DownloadOnly {
            reason: "Read-only volume".to_owned(),
        };
        assert!(!ro.supports_auto_update());
        assert_eq!(ro.summary(), "Read-only volume");
    }
}
