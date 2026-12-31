//! The updater state that the UI shows, and what an installation can do in it.

use serde::{Deserialize, Serialize};

use crate::updater::policy::InstallSource;
use crate::version_gate::{ChannelMismatchHint, UpdateChannel};

/// UI-facing status of the desktop updater.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum UpdaterStatus {
    Disabled {
        reason: String,
    },
    Idle,
    Checking,
    UpToDate,
    UpdateAvailable {
        version: String,
        notes_url: Option<String>,
        required: bool,
        is_channel_switch: bool,
    },
    Downloading {
        version: String,
        downloaded_bytes: u64,
        total_bytes: u64,
    },
    Verifying {
        version: String,
    },
    ReadyToRestart {
        version: String,
        notes_url: Option<String>,
        is_channel_switch: bool,
    },
    DownloadRequired {
        version: String,
        download_url: String,
        notes_url: Option<String>,
        reason: String,
    },
    PackageManaged {
        available_version: Option<String>,
        manager: String,
        command: Option<String>,
        notes_url: Option<String>,
    },
    SourceCheckout,
    Applying {
        version: String,
    },
    Error {
        message: String,
    },
}

impl UpdaterStatus {
    /// Returns whether an update waits for the operator.
    pub fn is_actionable(&self) -> bool {
        matches!(
            self,
            Self::UpdateAvailable { .. }
                | Self::ReadyToRestart { .. }
                | Self::DownloadRequired { .. }
                | Self::PackageManaged {
                    available_version: Some(_),
                    ..
                }
        )
    }
}

/// Complete immutable snapshot emitted to the UI whenever updater state changes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpdaterSnapshot {
    pub current_version: String,
    pub build_channel: String,
    pub active_channel: UpdateChannel,
    pub install_source: InstallSource,
    pub status: UpdaterStatus,
    pub last_checked_at: Option<String>,
    pub pending_channel_switch: Option<UpdateChannel>,
    /// Whether the update on offer waits for an upgrade of the connected instance.
    pub held: bool,
}

impl UpdaterSnapshot {
    /// Returns whether this installation supports switching between Stable and Next in-app.
    pub fn supports_channel_switch(&self) -> bool {
        !matches!(
            self.install_source,
            InstallSource::PackageManager { .. } | InstallSource::SourceCheckout
        ) && !matches!(
            self.status,
            UpdaterStatus::Disabled { .. }
                | UpdaterStatus::SourceCheckout
                | UpdaterStatus::Applying { .. }
        )
    }

    /// Returns whether this installation can check for updates from the Updates modal.
    pub fn supports_update_check(&self) -> bool {
        !matches!(self.install_source, InstallSource::SourceCheckout)
            && !matches!(
                self.status,
                UpdaterStatus::Disabled { .. }
                    | UpdaterStatus::SourceCheckout
                    | UpdaterStatus::Applying { .. }
            )
    }

    /// Returns the update channel implied by the currently running desktop binary.
    pub fn running_build_channel(&self) -> UpdateChannel {
        if self.build_channel == "next"
            || crate::version_gate::is_next_version(&self.current_version)
        {
            UpdateChannel::Next
        } else {
            UpdateChannel::Stable
        }
    }

    /// Returns `true` when an in-app update or channel switch is active, staged, or awaiting retry.
    pub fn has_active_update_flow(&self) -> bool {
        if matches!(self.install_source, InstallSource::SourceCheckout)
            || matches!(
                self.status,
                UpdaterStatus::Disabled { .. } | UpdaterStatus::SourceCheckout
            )
        {
            return false;
        }
        (self.supports_channel_switch()
            && (self.pending_channel_switch.is_some()
                || self.active_channel != self.running_build_channel()))
            || matches!(
                self.status,
                UpdaterStatus::Checking
                    | UpdaterStatus::UpdateAvailable { .. }
                    | UpdaterStatus::Downloading { .. }
                    | UpdaterStatus::Verifying { .. }
                    | UpdaterStatus::ReadyToRestart { .. }
                    | UpdaterStatus::DownloadRequired { .. }
                    | UpdaterStatus::Applying { .. }
                    | UpdaterStatus::Error { .. }
            )
    }

    /// Returns user-facing recovery copy for a Stable/Next version mismatch tailored to this
    /// installation source and updater policy.
    pub fn channel_mismatch_description(&self, hint: ChannelMismatchHint) -> String {
        if self.supports_channel_switch() {
            return hint.message();
        }
        let target = hint.suggested_channel.label();
        if let InstallSource::PackageManager {
            display_name,
            update_command,
            ..
        } = &self.install_source
        {
            return match update_command
                .as_deref()
                .filter(|cmd| !cmd.trim().is_empty())
            {
                Some(cmd) => format!(
                    "This app is managed by {display_name}, so in-app channel switching is \
                     disabled. Install a compatible {target} package through {display_name} \
                     (upgrade command: {cmd}), or upgrade this instance."
                ),
                None => format!(
                    "This app is managed by {display_name}, so in-app channel switching is \
                     disabled. Install a compatible {target} package through {display_name}, or \
                     upgrade this instance."
                ),
            };
        }
        if matches!(self.install_source, InstallSource::SourceCheckout)
            || matches!(self.status, UpdaterStatus::SourceCheckout)
        {
            return format!(
                "This build runs from a local source checkout, so in-app channel switching is \
                 disabled. Rebuild a compatible {target} version from git, or upgrade this \
                 instance."
            );
        }
        if let UpdaterStatus::Disabled { reason } = &self.status {
            return format!(
                "{reason} Install a compatible {target} release manually, or upgrade this instance."
            );
        }
        hint.message()
    }
}
