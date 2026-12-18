//! Pure attempt-fenced state machine driving desktop update checks, downloads, and channel switches.

use serde::{Deserialize, Serialize};

use crate::updater::policy::{InstallSource, PolicyDecision};
use crate::updater::protocol::{Target, UpdateDecision};
use crate::version_gate::{ChannelMismatchHint, UpdateChannel};

/// Monotonic generation counter fencing async updater operations against stale completions.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Attempt(pub u64);

impl Attempt {
    /// Returns the next monotonic attempt identifier.
    pub const fn next(self) -> Self {
        Self(self.0.wrapping_add(1))
    }
}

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

/// Pending direct-install candidate returned by the latest manifest check.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AvailableUpdate {
    pub version: String,
    pub target: Target,
    pub signature_target: Option<Target>,
    pub notes_url: Option<String>,
    pub required: bool,
    pub is_channel_switch: bool,
}

/// Internal pure state of the updater state machine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MachineState {
    pub current_version: String,
    pub build_channel: String,
    pub active_channel: UpdateChannel,
    pub install_source: InstallSource,
    pub policy: PolicyDecision,
    pub auto_download: bool,
    pub status: UpdaterStatus,
    pub attempt: Attempt,
    pub last_checked_at: Option<String>,
    pub pending_channel_switch: Option<UpdateChannel>,
    pub available_install: Option<AvailableUpdate>,
    pub staged_version: Option<String>,
    pub staged_notes_url: Option<String>,
    pub staged_is_channel_switch: bool,
}

impl MachineState {
    /// Initializes a fresh updater state machine from runtime policy and installation metadata.
    pub fn new(
        current_version: String,
        build_channel: String,
        active_channel: UpdateChannel,
        install_source: InstallSource,
        policy: PolicyDecision,
        auto_download: bool,
    ) -> Self {
        let status = initial_status(&install_source, policy);
        Self {
            current_version,
            build_channel,
            active_channel,
            install_source,
            policy,
            auto_download,
            status,
            attempt: Attempt(0),
            last_checked_at: None,
            pending_channel_switch: None,
            available_install: None,
            staged_version: None,
            staged_notes_url: None,
            staged_is_channel_switch: false,
        }
    }

    /// Restores a previously staged update discovered on startup so the UI immediately offers
    /// restart-to-apply without re-downloading.
    pub fn with_preexisting_staged(
        mut self,
        version: String,
        notes_url: Option<String>,
        is_channel_switch: bool,
    ) -> Self {
        if self.policy.is_allowed() && self.install_source.supports_auto_update() {
            self.staged_version = Some(version.clone());
            self.staged_notes_url = notes_url.clone();
            self.staged_is_channel_switch = is_channel_switch;
            self.status = UpdaterStatus::ReadyToRestart {
                version,
                notes_url,
                is_channel_switch,
            };
        }
        self
    }

    /// Projects the current machine state into a UI-friendly [`UpdaterSnapshot`].
    pub fn snapshot(&self) -> UpdaterSnapshot {
        UpdaterSnapshot {
            current_version: self.current_version.clone(),
            build_channel: self.build_channel.clone(),
            active_channel: self.active_channel,
            install_source: self.install_source.clone(),
            status: self.status.clone(),
            last_checked_at: self.last_checked_at.clone(),
            pending_channel_switch: self.pending_channel_switch,
        }
    }

    fn is_non_updatable(&self) -> bool {
        !self.policy.is_allowed() || matches!(self.install_source, InstallSource::SourceCheckout)
    }

    fn is_busy_in_flight(&self) -> bool {
        matches!(
            self.status,
            UpdaterStatus::Checking
                | UpdaterStatus::Downloading { .. }
                | UpdaterStatus::Verifying { .. }
                | UpdaterStatus::Applying { .. }
        )
    }
}

/// Inputs driving [`step`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdaterEvent {
    CheckRequested {
        manual: bool,
    },
    CheckFinished {
        attempt: Attempt,
        checked_at: String,
        decision: UpdateDecision,
        signature_target: Option<Target>,
    },
    CheckFailed {
        attempt: Attempt,
        message: String,
    },
    DownloadRequested,
    DownloadProgress {
        attempt: Attempt,
        downloaded_bytes: u64,
        total_bytes: u64,
    },
    VerificationStarted {
        attempt: Attempt,
    },
    StageFinished {
        attempt: Attempt,
        version: String,
        notes_url: Option<String>,
        is_channel_switch: bool,
    },
    StageFailed {
        attempt: Attempt,
        message: String,
    },
    RequestChannelSwitch {
        target: UpdateChannel,
    },
    CancelChannelSwitch,
    ConfirmChannelSwitch,
    ApplyRequested,
    ApplyFailed {
        attempt: Attempt,
        message: String,
    },
}

/// Parameters describing a verified archive download and platform staging operation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DownloadStagePlan {
    pub attempt: Attempt,
    pub channel: UpdateChannel,
    pub version: String,
    pub target: Target,
    pub signature_target: Option<Target>,
    pub notes_url: Option<String>,
    pub is_channel_switch: bool,
}

/// Side effects requested by [`step`] for the async service layer to execute.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdaterEffect {
    FetchManifest {
        attempt: Attempt,
        channel: UpdateChannel,
    },
    DownloadAndStage(Box<DownloadStagePlan>),
    PersistChannel {
        channel: UpdateChannel,
    },
    ApplyAndRelaunch {
        attempt: Attempt,
        version: String,
    },
    EmitSnapshot,
}

/// Advances the updater state machine purely for `event`, returning the updated state and effects.
pub fn step(mut state: MachineState, event: UpdaterEvent) -> (MachineState, Vec<UpdaterEffect>) {
    if state.is_non_updatable() {
        return (state, Vec::new());
    }

    match event {
        UpdaterEvent::CheckRequested { manual } => {
            if matches!(state.status, UpdaterStatus::Applying { .. }) {
                return (state, Vec::new());
            }
            if !manual && state.is_busy_in_flight() {
                return (state, Vec::new());
            }
            if manual
                && matches!(
                    state.status,
                    UpdaterStatus::Downloading { .. } | UpdaterStatus::Verifying { .. }
                )
            {
                return (state, Vec::new());
            }

            let silent_refresh =
                !manual && matches!(state.status, UpdaterStatus::ReadyToRestart { .. });
            state.attempt = state.attempt.next();
            let attempt = state.attempt;
            let channel = state.active_channel;

            if silent_refresh {
                (
                    state,
                    vec![UpdaterEffect::FetchManifest { attempt, channel }],
                )
            } else {
                state.status = UpdaterStatus::Checking;
                (
                    state,
                    vec![
                        UpdaterEffect::FetchManifest { attempt, channel },
                        UpdaterEffect::EmitSnapshot,
                    ],
                )
            }
        }

        UpdaterEvent::CheckFinished {
            attempt,
            checked_at,
            decision,
            signature_target,
        } => {
            if attempt != state.attempt {
                return (state, Vec::new());
            }
            state.last_checked_at = Some(checked_at);
            handle_decision(state, attempt, decision, signature_target)
        }

        UpdaterEvent::CheckFailed { attempt, message } => {
            if attempt != state.attempt {
                return (state, Vec::new());
            }
            if state.staged_version.is_some()
                && matches!(state.status, UpdaterStatus::ReadyToRestart { .. })
            {
                return (state, Vec::new());
            }
            state.status = UpdaterStatus::Error { message };
            (state, vec![UpdaterEffect::EmitSnapshot])
        }

        UpdaterEvent::DownloadRequested => {
            if !state.install_source.supports_auto_update() || state.is_busy_in_flight() {
                return (state, Vec::new());
            }
            let Some(available) = state.available_install.clone() else {
                return (state, Vec::new());
            };
            state.attempt = state.attempt.next();
            let attempt = state.attempt;
            let channel = state.active_channel;
            let total_bytes = available.target.size;
            state.status = UpdaterStatus::Downloading {
                version: available.version.clone(),
                downloaded_bytes: 0,
                total_bytes,
            };
            (
                state,
                vec![
                    UpdaterEffect::DownloadAndStage(Box::new(DownloadStagePlan {
                        attempt,
                        channel,
                        version: available.version,
                        target: available.target,
                        signature_target: available.signature_target,
                        notes_url: available.notes_url,
                        is_channel_switch: available.is_channel_switch,
                    })),
                    UpdaterEffect::EmitSnapshot,
                ],
            )
        }

        UpdaterEvent::DownloadProgress {
            attempt,
            downloaded_bytes,
            total_bytes,
        } => {
            if attempt != state.attempt {
                return (state, Vec::new());
            }
            let UpdaterStatus::Downloading { version, .. } = &state.status else {
                return (state, Vec::new());
            };
            let clamped = if total_bytes > 0 {
                downloaded_bytes.min(total_bytes)
            } else {
                downloaded_bytes
            };
            state.status = UpdaterStatus::Downloading {
                version: version.clone(),
                downloaded_bytes: clamped,
                total_bytes,
            };
            (state, vec![UpdaterEffect::EmitSnapshot])
        }

        UpdaterEvent::VerificationStarted { attempt } => {
            if attempt != state.attempt {
                return (state, Vec::new());
            }
            let UpdaterStatus::Downloading { version, .. } = &state.status else {
                return (state, Vec::new());
            };
            state.status = UpdaterStatus::Verifying {
                version: version.clone(),
            };
            (state, vec![UpdaterEffect::EmitSnapshot])
        }

        UpdaterEvent::StageFinished {
            attempt,
            version,
            notes_url,
            is_channel_switch,
        } => {
            if attempt != state.attempt {
                return (state, Vec::new());
            }
            state.staged_version = Some(version.clone());
            state.staged_notes_url = notes_url.clone();
            state.staged_is_channel_switch = is_channel_switch;
            state.status = UpdaterStatus::ReadyToRestart {
                version,
                notes_url,
                is_channel_switch,
            };
            (state, vec![UpdaterEffect::EmitSnapshot])
        }

        UpdaterEvent::StageFailed { attempt, message } => {
            if attempt != state.attempt {
                return (state, Vec::new());
            }
            state.status = UpdaterStatus::Error { message };
            (state, vec![UpdaterEffect::EmitSnapshot])
        }

        UpdaterEvent::RequestChannelSwitch { target } => {
            if matches!(state.status, UpdaterStatus::Applying { .. })
                || matches!(state.install_source, InstallSource::PackageManager { .. })
            {
                return (state, Vec::new());
            }
            let next_pending = if target == state.active_channel {
                None
            } else {
                Some(target)
            };
            if state.pending_channel_switch == next_pending {
                return (state, Vec::new());
            }
            state.pending_channel_switch = next_pending;
            (state, vec![UpdaterEffect::EmitSnapshot])
        }

        UpdaterEvent::CancelChannelSwitch => {
            if state.pending_channel_switch.is_none() {
                return (state, Vec::new());
            }
            state.pending_channel_switch = None;
            (state, vec![UpdaterEffect::EmitSnapshot])
        }

        UpdaterEvent::ConfirmChannelSwitch => {
            if matches!(state.status, UpdaterStatus::Applying { .. })
                || matches!(state.install_source, InstallSource::PackageManager { .. })
            {
                return (state, Vec::new());
            }
            let Some(target) = state.pending_channel_switch.take() else {
                return (state, Vec::new());
            };
            state.active_channel = target;
            state.available_install = None;
            state.staged_version = None;
            state.staged_notes_url = None;
            state.staged_is_channel_switch = false;
            state.attempt = state.attempt.next();
            let attempt = state.attempt;
            state.status = UpdaterStatus::Checking;
            (
                state,
                vec![
                    UpdaterEffect::PersistChannel { channel: target },
                    UpdaterEffect::FetchManifest {
                        attempt,
                        channel: target,
                    },
                    UpdaterEffect::EmitSnapshot,
                ],
            )
        }

        UpdaterEvent::ApplyRequested => {
            if !state.install_source.supports_auto_update()
                || !matches!(state.status, UpdaterStatus::ReadyToRestart { .. })
            {
                return (state, Vec::new());
            }
            let Some(version) = state.staged_version.clone() else {
                return (state, Vec::new());
            };
            state.attempt = state.attempt.next();
            let attempt = state.attempt;
            state.status = UpdaterStatus::Applying {
                version: version.clone(),
            };
            (
                state,
                vec![
                    UpdaterEffect::ApplyAndRelaunch { attempt, version },
                    UpdaterEffect::EmitSnapshot,
                ],
            )
        }

        UpdaterEvent::ApplyFailed { attempt, message } => {
            if attempt != state.attempt {
                return (state, Vec::new());
            }
            state.status = UpdaterStatus::Error { message };
            (state, vec![UpdaterEffect::EmitSnapshot])
        }
    }
}

fn handle_decision(
    mut state: MachineState,
    attempt: Attempt,
    decision: UpdateDecision,
    signature_target: Option<Target>,
) -> (MachineState, Vec<UpdaterEffect>) {
    match decision {
        UpdateDecision::UpToDate
        | UpdateDecision::RolloutDeferred { .. }
        | UpdateDecision::NoTarget => {
            state.available_install = None;
            state.staged_version = None;
            state.staged_notes_url = None;
            state.staged_is_channel_switch = false;
            state.status = match &state.install_source {
                InstallSource::PackageManager {
                    display_name,
                    update_command,
                    ..
                } => UpdaterStatus::PackageManaged {
                    available_version: None,
                    manager: display_name.clone(),
                    command: update_command.clone(),
                    notes_url: None,
                },
                _ => UpdaterStatus::UpToDate,
            };
            (state, vec![UpdaterEffect::EmitSnapshot])
        }

        UpdateDecision::Install {
            version,
            target,
            notes_url,
            required,
        } => {
            let is_channel_switch = state.build_channel != state.active_channel.as_str();
            if state.staged_version.as_deref() == Some(version.as_str())
                && state.staged_is_channel_switch == is_channel_switch
            {
                state.staged_notes_url = notes_url.clone();
                state.status = UpdaterStatus::ReadyToRestart {
                    version,
                    notes_url,
                    is_channel_switch,
                };
                return (state, vec![UpdaterEffect::EmitSnapshot]);
            }

            state.staged_version = None;
            state.staged_notes_url = None;
            state.staged_is_channel_switch = false;
            state.available_install = Some(AvailableUpdate {
                version: version.clone(),
                target: target.clone(),
                signature_target: signature_target.clone(),
                notes_url: notes_url.clone(),
                required,
                is_channel_switch,
            });

            if state.auto_download {
                let channel = state.active_channel;
                state.status = UpdaterStatus::Downloading {
                    version: version.clone(),
                    downloaded_bytes: 0,
                    total_bytes: target.size,
                };
                (
                    state,
                    vec![
                        UpdaterEffect::DownloadAndStage(Box::new(DownloadStagePlan {
                            attempt,
                            channel,
                            version,
                            target,
                            signature_target,
                            notes_url,
                            is_channel_switch,
                        })),
                        UpdaterEffect::EmitSnapshot,
                    ],
                )
            } else {
                state.status = UpdaterStatus::UpdateAvailable {
                    version,
                    notes_url,
                    required,
                    is_channel_switch,
                };
                (state, vec![UpdaterEffect::EmitSnapshot])
            }
        }

        UpdateDecision::DownloadOnly {
            version,
            url,
            notes_url,
        } => {
            state.available_install = None;
            state.staged_version = None;
            state.staged_notes_url = None;
            state.staged_is_channel_switch = false;
            let reason = match &state.install_source {
                InstallSource::DownloadOnly { reason } => reason.clone(),
                _ => "Download the installer to update this installation.".to_owned(),
            };
            state.status = UpdaterStatus::DownloadRequired {
                version,
                download_url: url,
                notes_url,
                reason,
            };
            (state, vec![UpdaterEffect::EmitSnapshot])
        }

        UpdateDecision::PackageManaged {
            version,
            command,
            notes_url,
        } => {
            state.available_install = None;
            state.staged_version = None;
            state.staged_notes_url = None;
            state.staged_is_channel_switch = false;
            let manager = match &state.install_source {
                InstallSource::PackageManager { display_name, .. } => display_name.clone(),
                _ => "Package manager".to_owned(),
            };
            state.status = UpdaterStatus::PackageManaged {
                available_version: Some(version),
                manager,
                command,
                notes_url,
            };
            (state, vec![UpdaterEffect::EmitSnapshot])
        }

        UpdateDecision::Reject { reason } => {
            state.status = UpdaterStatus::Error { message: reason };
            (state, vec![UpdaterEffect::EmitSnapshot])
        }
    }
}

fn initial_status(install_source: &InstallSource, policy: PolicyDecision) -> UpdaterStatus {
    if let Some(reason) = policy.reason() {
        return UpdaterStatus::Disabled {
            reason: reason.to_owned(),
        };
    }
    match install_source {
        InstallSource::SourceCheckout => UpdaterStatus::SourceCheckout,
        InstallSource::PackageManager {
            display_name,
            update_command,
            ..
        } => UpdaterStatus::PackageManaged {
            available_version: None,
            manager: display_name.clone(),
            command: update_command.clone(),
            notes_url: None,
        },
        InstallSource::DirectAutoUpdate | InstallSource::DownloadOnly { .. } => UpdaterStatus::Idle,
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn sample_target(version: &str) -> Target {
        Target {
            url: format!("https://releases.usine.dev/Usine-{version}.zip"),
            size: 1024,
            sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_owned(),
        }
    }

    fn direct_state(auto_download: bool) -> MachineState {
        MachineState::new(
            "0.10.0".to_owned(),
            "stable".to_owned(),
            UpdateChannel::Stable,
            InstallSource::DirectAutoUpdate,
            PolicyDecision::Allowed,
            auto_download,
        )
    }

    #[test]
    fn fences_stale_attempt_completions() {
        let state = direct_state(false);
        let (state, effects) = step(state, UpdaterEvent::CheckRequested { manual: true });
        let first_attempt = state.attempt;
        assert_eq!(first_attempt, Attempt(1));
        assert!(matches!(
            effects.first(),
            Some(UpdaterEffect::FetchManifest { attempt, .. }) if *attempt == first_attempt
        ));

        // Start a second check before the first finishes.
        let (state, _) = step(state, UpdaterEvent::CheckRequested { manual: true });
        let second_attempt = state.attempt;
        assert_eq!(second_attempt, Attempt(2));

        // Stale completion from attempt 1 must be ignored completely.
        let (state, stale_effects) = step(
            state,
            UpdaterEvent::CheckFinished {
                attempt: first_attempt,
                checked_at: "2026-12-13T12:00:00Z".to_owned(),
                decision: UpdateDecision::UpToDate,
                signature_target: None,
            },
        );
        assert!(stale_effects.is_empty());
        assert_eq!(state.status, UpdaterStatus::Checking);
        assert_eq!(state.last_checked_at, None);

        // Current attempt 2 completion applies cleanly.
        let (state, ok_effects) = step(
            state,
            UpdaterEvent::CheckFinished {
                attempt: second_attempt,
                checked_at: "2026-12-13T12:01:00Z".to_owned(),
                decision: UpdateDecision::Install {
                    version: "0.11.0".to_owned(),
                    target: sample_target("0.11.0"),
                    notes_url: None,
                    required: false,
                },
                signature_target: None,
            },
        );
        assert_eq!(ok_effects, vec![UpdaterEffect::EmitSnapshot]);
        assert_eq!(
            state.status,
            UpdaterStatus::UpdateAvailable {
                version: "0.11.0".to_owned(),
                notes_url: None,
                required: false,
                is_channel_switch: false,
            }
        );
    }

    #[test]
    fn channel_switch_requires_explicit_confirmation_and_fences_old_attempt() {
        let state = direct_state(true);
        let (state, _) = step(state, UpdaterEvent::CheckRequested { manual: true });
        let old_attempt = state.attempt;

        // Requesting channel switch sets pending state without switching yet.
        let (state, effects) = step(
            state,
            UpdaterEvent::RequestChannelSwitch {
                target: UpdateChannel::Next,
            },
        );
        assert_eq!(effects, vec![UpdaterEffect::EmitSnapshot]);
        assert_eq!(state.active_channel, UpdateChannel::Stable);
        assert_eq!(state.pending_channel_switch, Some(UpdateChannel::Next));

        // Cancelling clears pending without switching.
        let (state, effects) = step(state, UpdaterEvent::CancelChannelSwitch);
        assert_eq!(effects, vec![UpdaterEffect::EmitSnapshot]);
        assert_eq!(state.pending_channel_switch, None);

        // Request again and confirm.
        let (state, _) = step(
            state,
            UpdaterEvent::RequestChannelSwitch {
                target: UpdateChannel::Next,
            },
        );
        let (state, effects) = step(state, UpdaterEvent::ConfirmChannelSwitch);
        assert_eq!(state.active_channel, UpdateChannel::Next);
        assert_eq!(state.pending_channel_switch, None);
        assert!(state.attempt > old_attempt);
        assert_eq!(
            effects,
            vec![
                UpdaterEffect::PersistChannel {
                    channel: UpdateChannel::Next,
                },
                UpdaterEffect::FetchManifest {
                    attempt: state.attempt,
                    channel: UpdateChannel::Next,
                },
                UpdaterEffect::EmitSnapshot,
            ]
        );

        // Old stable check completing late is ignored.
        let (state, stale) = step(
            state,
            UpdaterEvent::CheckFinished {
                attempt: old_attempt,
                checked_at: "2026-12-13T12:00:00Z".to_owned(),
                decision: UpdateDecision::UpToDate,
                signature_target: None,
            },
        );
        assert!(stale.is_empty());
        assert_eq!(state.status, UpdaterStatus::Checking);
    }

    #[test]
    fn recovers_from_download_failure_and_supports_retry() {
        let state = direct_state(false);
        let (state, _) = step(state, UpdaterEvent::CheckRequested { manual: true });
        let a1 = state.attempt;
        let (state, _) = step(
            state,
            UpdaterEvent::CheckFinished {
                attempt: a1,
                checked_at: "2026-12-13T12:00:00Z".to_owned(),
                decision: UpdateDecision::Install {
                    version: "0.11.0".to_owned(),
                    target: sample_target("0.11.0"),
                    notes_url: None,
                    required: false,
                },
                signature_target: None,
            },
        );

        let (state, effects) = step(state, UpdaterEvent::DownloadRequested);
        let dl_attempt = state.attempt;
        assert!(matches!(
            effects.first(),
            Some(UpdaterEffect::DownloadAndStage(plan)) if plan.attempt == dl_attempt
        ));

        let (state, _) = step(
            state,
            UpdaterEvent::DownloadProgress {
                attempt: dl_attempt,
                downloaded_bytes: 512,
                total_bytes: 1024,
            },
        );
        assert_eq!(
            state.status,
            UpdaterStatus::Downloading {
                version: "0.11.0".to_owned(),
                downloaded_bytes: 512,
                total_bytes: 1024,
            }
        );

        let (state, _) = step(
            state,
            UpdaterEvent::StageFailed {
                attempt: dl_attempt,
                message: "sha256 mismatch".to_owned(),
            },
        );
        assert_eq!(
            state.status,
            UpdaterStatus::Error {
                message: "sha256 mismatch".to_owned()
            }
        );

        // Retrying download uses preserved available_install with a fresh attempt.
        let (state, retry_effects) = step(state, UpdaterEvent::DownloadRequested);
        assert!(state.attempt > dl_attempt);
        assert!(matches!(
            retry_effects.first(),
            Some(UpdaterEffect::DownloadAndStage(_))
        ));
    }

    #[test]
    fn supersedes_or_rolls_back_previously_staged_update() {
        let state = direct_state(true).with_preexisting_staged("0.11.0".to_owned(), None, false);
        assert!(matches!(
            state.status,
            UpdaterStatus::ReadyToRestart { ref version, .. } if version == "0.11.0"
        ));

        // Silent background check keeps ReadyToRestart visible without UI flicker.
        let (state, effects) = step(state, UpdaterEvent::CheckRequested { manual: false });
        assert_eq!(
            effects,
            vec![UpdaterEffect::FetchManifest {
                attempt: state.attempt,
                channel: UpdateChannel::Stable,
            }]
        );
        assert!(matches!(state.status, UpdaterStatus::ReadyToRestart { .. }));

        // If the channel supersedes 0.11.0 with 0.12.0, auto-download starts for 0.12.0.
        let attempt = state.attempt;
        let (state, effects) = step(
            state,
            UpdaterEvent::CheckFinished {
                attempt,
                checked_at: "2026-12-13T12:15:00Z".to_owned(),
                decision: UpdateDecision::Install {
                    version: "0.12.0".to_owned(),
                    target: sample_target("0.12.0"),
                    notes_url: None,
                    required: false,
                },
                signature_target: None,
            },
        );
        assert!(matches!(
            effects.first(),
            Some(UpdaterEffect::DownloadAndStage(plan)) if plan.version == "0.12.0"
        ));

        // Finish staging 0.12.0, then simulate channel rollback back to running 0.10.0.
        let (state, _) = step(state, UpdaterEvent::VerificationStarted { attempt });
        assert_eq!(
            state.status,
            UpdaterStatus::Verifying {
                version: "0.12.0".to_owned()
            }
        );
        let (state, _) = step(
            state,
            UpdaterEvent::StageFinished {
                attempt,
                version: "0.12.0".to_owned(),
                notes_url: None,
                is_channel_switch: false,
            },
        );
        assert!(matches!(
            state.status,
            UpdaterStatus::ReadyToRestart { ref version, .. } if version == "0.12.0"
        ));

        let (state, _) = step(state, UpdaterEvent::CheckRequested { manual: false });
        let rollback_attempt = state.attempt;
        let (state, _) = step(
            state,
            UpdaterEvent::CheckFinished {
                attempt: rollback_attempt,
                checked_at: "2026-12-13T12:30:00Z".to_owned(),
                decision: UpdateDecision::UpToDate,
                signature_target: None,
            },
        );
        assert_eq!(state.status, UpdaterStatus::UpToDate);
        assert_eq!(state.staged_version, None);
    }

    #[test]
    fn enforces_source_checkout_disabled_and_package_manager_guards() {
        // SourceCheckout is a strict no-op.
        let source = MachineState::new(
            "0.10.0".to_owned(),
            "dev".to_owned(),
            UpdateChannel::Stable,
            InstallSource::SourceCheckout,
            PolicyDecision::Allowed,
            true,
        );
        assert_eq!(source.status, UpdaterStatus::SourceCheckout);
        let (source, effects) = step(source, UpdaterEvent::CheckRequested { manual: true });
        assert!(effects.is_empty());
        assert_eq!(source.status, UpdaterStatus::SourceCheckout);

        // Disabled by policy is a strict no-op.
        let disabled = MachineState::new(
            "0.10.0".to_owned(),
            "stable".to_owned(),
            UpdateChannel::Stable,
            InstallSource::DirectAutoUpdate,
            PolicyDecision::DisabledByEnv,
            true,
        );
        assert!(matches!(disabled.status, UpdaterStatus::Disabled { .. }));
        let (disabled, effects) = step(disabled, UpdaterEvent::CheckRequested { manual: true });
        assert!(effects.is_empty());
        assert!(matches!(disabled.status, UpdaterStatus::Disabled { .. }));

        // PackageManager allows checks to show available upgrades, but ignores download/apply/channel switch.
        let brew = MachineState::new(
            "0.10.0".to_owned(),
            "stable".to_owned(),
            UpdateChannel::Stable,
            InstallSource::PackageManager {
                kind: "brew".to_owned(),
                display_name: "Homebrew".to_owned(),
                update_command: Some("brew upgrade --cask basaltbytes/tap/usine".to_owned()),
            },
            PolicyDecision::Allowed,
            true,
        );
        assert!(matches!(
            brew.status,
            UpdaterStatus::PackageManaged {
                available_version: None,
                ..
            }
        ));
        let (brew, switch_effects) = step(
            brew,
            UpdaterEvent::RequestChannelSwitch {
                target: UpdateChannel::Next,
            },
        );
        assert!(switch_effects.is_empty());

        let (brew, _) = step(brew, UpdaterEvent::CheckRequested { manual: true });
        let check_attempt = brew.attempt;
        let (brew, _) = step(
            brew,
            UpdaterEvent::CheckFinished {
                attempt: check_attempt,
                checked_at: "2026-12-13T12:00:00Z".to_owned(),
                decision: UpdateDecision::PackageManaged {
                    version: "0.11.0".to_owned(),
                    command: Some("brew upgrade --cask basaltbytes/tap/usine".to_owned()),
                    notes_url: None,
                },
                signature_target: None,
            },
        );
        assert_eq!(
            brew.status,
            UpdaterStatus::PackageManaged {
                available_version: Some("0.11.0".to_owned()),
                manager: "Homebrew".to_owned(),
                command: Some("brew upgrade --cask basaltbytes/tap/usine".to_owned()),
                notes_url: None,
            }
        );
        let (_, apply_effects) = step(brew, UpdaterEvent::ApplyRequested);
        assert!(apply_effects.is_empty());
    }
}
