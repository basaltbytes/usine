//! Pure attempt-fenced state machine driving desktop update checks, downloads, and channel switches.

use crate::updater::policy::{InstallSource, PolicyDecision};
use crate::updater::protocol::{Target, UpdateDecision};
use crate::updater::snapshot::{UpdaterSnapshot, UpdaterStatus};
use crate::version_gate::{ApiContract, UpdateChannel};

/// Monotonic generation counter fencing async updater operations against stale completions.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Attempt(pub u64);

impl Attempt {
    /// Returns the next monotonic attempt identifier.
    pub const fn next(self) -> Self {
        Self(self.0.wrapping_add(1))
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

impl AvailableUpdate {
    fn status(&self) -> UpdaterStatus {
        UpdaterStatus::UpdateAvailable {
            version: self.version.clone(),
            notes_url: self.notes_url.clone(),
            required: self.required,
            is_channel_switch: self.is_channel_switch,
        }
    }
}

/// The instance that the app is connected to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectedInstance {
    /// Fingerprint of its API, unless the app doesn't know it: older instances don't send one.
    pub contract: Option<ApiContract>,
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
    pub instance: Option<ConnectedInstance>,
    /// [`Release::needed_contract`](crate::updater::Release::needed_contract) of the release that
    /// the channel offers.
    pub needed_contract: Option<ApiContract>,
    /// Whether the operator started the current download, which no instance then stops.
    pub download_by_hand: bool,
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
            instance: None,
            needed_contract: None,
            download_by_hand: false,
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
            held: self.is_held(),
        }
    }

    /// Returns whether an update waits that the connected instance can't talk to.
    pub fn is_held(&self) -> bool {
        self.status.is_actionable() && self.instance_lags()
    }

    fn instance_lags(&self) -> bool {
        self.instance.as_ref().is_some_and(|instance| {
            self.needed_contract.is_some() && instance.contract != self.needed_contract
        })
    }

    /// Returns whether the update on offer stays on screen while a check runs in the background, and
    /// after one that failed.
    pub fn keeps_offer(&self) -> bool {
        self.is_held() || matches!(self.status, UpdaterStatus::ReadyToRestart { .. })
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
        needed_contract: Option<ApiContract>,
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
    /// Switches without a confirmation, and drops a request that awaits one.
    SwitchChannel {
        target: UpdateChannel,
    },
    ApplyRequested,
    ApplyFailed {
        attempt: Attempt,
        message: String,
    },
    /// The app connected to an instance, or no longer has one.
    InstanceChanged(Option<ConnectedInstance>),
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
    pub needed_contract: Option<ApiContract>,
}

/// Side effects requested by [`step`] for the async service layer to execute.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdaterEffect {
    FetchManifest {
        attempt: Attempt,
        channel: UpdateChannel,
    },
    DownloadAndStage(Box<DownloadStagePlan>),
    ApplyAndRelaunch {
        attempt: Attempt,
        channel: UpdateChannel,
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

            let silent_refresh = !manual && state.keeps_offer();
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
            needed_contract,
        } => {
            if attempt != state.attempt {
                return (state, Vec::new());
            }
            state.last_checked_at = Some(checked_at);
            state.needed_contract = needed_contract;
            handle_decision(state, decision, signature_target)
        }

        UpdaterEvent::CheckFailed { attempt, message } => {
            if attempt != state.attempt {
                return (state, Vec::new());
            }
            if state.keeps_offer() {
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
            state.download_by_hand = true;
            start_download(state, available)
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
            let Some(target) = state.pending_channel_switch else {
                return (state, Vec::new());
            };
            follow_channel(state, target)
        }

        UpdaterEvent::SwitchChannel { target } => {
            if target == state.active_channel {
                return step(state, UpdaterEvent::CancelChannelSwitch);
            }
            if matches!(state.status, UpdaterStatus::Applying { .. })
                || matches!(state.install_source, InstallSource::PackageManager { .. })
            {
                return (state, Vec::new());
            }
            follow_channel(state, target)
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
            let channel = state.active_channel;
            state.status = UpdaterStatus::Applying {
                version: version.clone(),
            };
            (
                state,
                vec![
                    UpdaterEffect::ApplyAndRelaunch {
                        attempt,
                        channel,
                        version,
                    },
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

        UpdaterEvent::InstanceChanged(instance) => follow_instance(state, instance),
    }
}

/// Holds the update that `instance` can't talk to, or goes on with the one that no longer waits.
fn follow_instance(
    mut state: MachineState,
    instance: Option<ConnectedInstance>,
) -> (MachineState, Vec<UpdaterEffect>) {
    let was_held = state.is_held();
    state.instance = instance;

    let downloads = matches!(
        state.status,
        UpdaterStatus::Downloading { .. } | UpdaterStatus::Verifying { .. }
    );
    if downloads
        && !state.download_by_hand
        && state.instance_lags()
        && let Some(available) = &state.available_install
    {
        state.status = available.status();
        // Ends the download.
        state.attempt = state.attempt.next();
        return (state, vec![UpdaterEffect::EmitSnapshot]);
    }

    if was_held == state.is_held() {
        return (state, Vec::new());
    }
    if was_held
        && state.auto_download
        && matches!(state.status, UpdaterStatus::UpdateAvailable { .. })
        && let Some(available) = state.available_install.clone()
    {
        state.attempt = state.attempt.next();
        state.download_by_hand = false;
        return start_download(state, available);
    }
    (state, vec![UpdaterEffect::EmitSnapshot])
}

/// Downloads `available` as the current attempt.
fn start_download(
    mut state: MachineState,
    available: AvailableUpdate,
) -> (MachineState, Vec<UpdaterEffect>) {
    state.status = UpdaterStatus::Downloading {
        version: available.version.clone(),
        downloaded_bytes: 0,
        total_bytes: available.target.size,
    };
    let plan = DownloadStagePlan {
        attempt: state.attempt,
        channel: state.active_channel,
        version: available.version,
        target: available.target,
        signature_target: available.signature_target,
        notes_url: available.notes_url,
        is_channel_switch: available.is_channel_switch,
        needed_contract: state.needed_contract.clone(),
    };
    (
        state,
        vec![
            UpdaterEffect::DownloadAndStage(Box::new(plan)),
            UpdaterEffect::EmitSnapshot,
        ],
    )
}

/// Makes `target` the active channel, drops what the previous one offered, and checks its manifest.
fn follow_channel(
    mut state: MachineState,
    target: UpdateChannel,
) -> (MachineState, Vec<UpdaterEffect>) {
    state.active_channel = target;
    state.pending_channel_switch = None;
    state.available_install = None;
    state.staged_version = None;
    state.staged_notes_url = None;
    state.staged_is_channel_switch = false;
    state.needed_contract = None;
    state.attempt = state.attempt.next();
    let attempt = state.attempt;
    state.status = UpdaterStatus::Checking;
    (
        state,
        // The fetch can wait for the network, and the UI shows the new channel before it.
        vec![
            UpdaterEffect::EmitSnapshot,
            UpdaterEffect::FetchManifest {
                attempt,
                channel: target,
            },
        ],
    )
}

fn handle_decision(
    mut state: MachineState,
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
            let available = AvailableUpdate {
                version,
                target,
                signature_target,
                notes_url,
                required,
                is_channel_switch,
            };
            state.available_install = Some(available.clone());

            if state.auto_download && !state.instance_lags() {
                state.download_by_hand = false;
                start_download(state, available)
            } else {
                state.status = available.status();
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
                needed_contract: None,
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
                needed_contract: None,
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
                UpdaterEffect::EmitSnapshot,
                UpdaterEffect::FetchManifest {
                    attempt: state.attempt,
                    channel: UpdateChannel::Next,
                },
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
                needed_contract: None,
            },
        );
        assert!(stale.is_empty());
        assert_eq!(state.status, UpdaterStatus::Checking);
    }

    /// Catches a direct switch that first asks for a confirmation, which another task can publish
    /// between the two steps, and one that leaves an earlier request to confirm.
    #[test]
    fn a_direct_switch_takes_one_step_and_drops_an_earlier_request() {
        let request = |state, target| step(state, UpdaterEvent::RequestChannelSwitch { target }).0;
        let switch = |state, target| step(state, UpdaterEvent::SwitchChannel { target });

        let state = request(direct_state(true), UpdateChannel::Next);
        let (state, effects) = switch(state, UpdateChannel::Stable);
        assert_eq!(state.pending_channel_switch, None);
        assert_eq!(state.active_channel, UpdateChannel::Stable);
        assert_eq!(effects, [UpdaterEffect::EmitSnapshot]);

        let state = request(state, UpdateChannel::Next);
        let (state, effects) = switch(state, UpdateChannel::Next);
        assert_eq!(state.pending_channel_switch, None);
        assert_eq!(state.active_channel, UpdateChannel::Next);
        let channel = UpdateChannel::Next;
        let attempt = state.attempt;
        assert_eq!(
            effects,
            [
                UpdaterEffect::EmitSnapshot,
                UpdaterEffect::FetchManifest { attempt, channel },
            ]
        );
    }

    fn offer(version: &str) -> UpdateDecision {
        UpdateDecision::Install {
            version: version.to_owned(),
            target: sample_target(version),
            notes_url: None,
            required: false,
        }
    }

    fn check_finished(state: &MachineState, decision: UpdateDecision) -> UpdaterEvent {
        UpdaterEvent::CheckFinished {
            attempt: state.attempt,
            checked_at: "2026-12-13T12:00:00Z".to_owned(),
            decision,
            signature_target: None,
            needed_contract: None,
        }
    }

    const OLD_API: &str = "0123456789abcdef";
    const NEW_API: &str = "fedcba9876543210";

    fn connect(state: MachineState, contract: Option<&str>) -> (MachineState, Vec<UpdaterEffect>) {
        let contract = contract.and_then(ApiContract::parse);
        let instance = Some(ConnectedInstance { contract });
        step(state, UpdaterEvent::InstanceChanged(instance))
    }

    /// `state` after a background check that finds 0.11.0, which needs the API `needed`.
    fn offered(state: MachineState, needed: Option<&str>) -> (MachineState, Vec<UpdaterEffect>) {
        decided(state, offer("0.11.0"), needed)
    }

    fn decided(
        state: MachineState,
        decision: UpdateDecision,
        needed: Option<&str>,
    ) -> (MachineState, Vec<UpdaterEffect>) {
        let (state, _) = step(state, UpdaterEvent::CheckRequested { manual: false });
        let mut finished = check_finished(&state, decision);
        if let UpdaterEvent::CheckFinished {
            needed_contract, ..
        } = &mut finished
        {
            *needed_contract = needed.and_then(ApiContract::parse);
        }
        step(state, finished)
    }

    fn downloads(effects: &[UpdaterEffect]) -> bool {
        let download =
            |effect: &UpdaterEffect| matches!(effect, UpdaterEffect::DownloadAndStage(_));
        effects.iter().any(download)
    }

    fn staged(state: MachineState) -> MachineState {
        let finished = UpdaterEvent::StageFinished {
            attempt: state.attempt,
            version: "0.11.0".to_owned(),
            notes_url: None,
            is_channel_switch: false,
        };
        step(state, finished).0
    }

    /// 0.11.0, which waits for the connected instance.
    fn held() -> MachineState {
        let (state, _) = connect(direct_state(true), Some(OLD_API));
        let (state, _) = offered(state, Some(NEW_API));
        assert!(state.is_held());
        state
    }

    /// Catches an update that the app installs although it can't talk to the instance afterwards,
    /// and one that waits for no reason. A required release needs no contract.
    #[test]
    fn an_update_waits_only_for_a_connected_instance_with_another_api() {
        let instance = |contract| connect(direct_state(true), contract).0;
        for (name, state, needed, waits) in [
            ("another API", instance(Some(OLD_API)), Some(NEW_API), true),
            ("no fingerprint", instance(None), Some(NEW_API), true),
            ("same API", instance(Some(NEW_API)), Some(NEW_API), false),
            ("older manifest", instance(Some(OLD_API)), None, false),
            ("no connection", direct_state(true), Some(NEW_API), false),
        ] {
            let (state, effects) = offered(state, needed);
            assert_eq!(state.snapshot().held, waits, "{name}");
            assert_eq!(downloads(&effects), !waits, "{name}");
        }
    }

    /// Catches an installation that the app doesn't update itself, and that offers the new version
    /// without a word about the instance.
    #[test]
    fn an_update_that_the_operator_installs_waits_too() {
        let version = || "0.11.0".to_owned();
        for decision in [
            UpdateDecision::DownloadOnly {
                version: version(),
                url: "https://releases.usine.dev/Usine.dmg".to_owned(),
                notes_url: None,
            },
            UpdateDecision::PackageManaged {
                version: version(),
                command: None,
                notes_url: None,
            },
        ] {
            let (state, _) = connect(direct_state(true), Some(OLD_API));
            let (state, _) = decided(state, decision, Some(NEW_API));
            assert!(state.snapshot().held, "{:?}", state.status);
            let (state, effects) = connect(state, Some(NEW_API));
            assert!(!state.snapshot().held, "{:?}", state.status);
            assert_eq!(effects, [UpdaterEffect::EmitSnapshot]);
        }
    }

    /// Catches a release that downloads the update although the operator turned that off.
    #[test]
    fn without_automatic_downloads_a_released_update_waits_for_the_operator() {
        let (state, _) = connect(direct_state(false), Some(OLD_API));
        let (state, _) = offered(state, Some(NEW_API));
        assert!(state.is_held());
        let (state, effects) = connect(state, Some(NEW_API));
        assert!(!state.is_held());
        assert_eq!(effects, [UpdaterEffect::EmitSnapshot]);
        let is_offered = matches!(state.status, UpdaterStatus::UpdateAvailable { .. });
        assert!(is_offered, "{:?}", state.status);
    }

    /// Catches an update that stays behind after the upgrade it waited for, or after the operator
    /// left the instance.
    #[test]
    fn an_update_goes_on_once_no_instance_holds_it() {
        let (upgraded, effects) = connect(held(), Some(NEW_API));
        assert!(!upgraded.is_held());
        assert!(downloads(&effects));

        let (disconnected, effects) = step(held(), UpdaterEvent::InstanceChanged(None));
        assert!(!disconnected.is_held());
        assert!(downloads(&effects));
    }

    /// Catches a download that stages an update for an instance that connected in the meantime, and
    /// one that still asks for a restart after the operator went to another instance.
    #[test]
    fn an_instance_that_connects_later_holds_the_update() {
        let (downloading, _) = offered(direct_state(true), Some(NEW_API));
        let attempt = downloading.attempt;
        let verification = UpdaterEvent::VerificationStarted { attempt };
        let (verifying, _) = step(downloading.clone(), verification);
        assert!(matches!(verifying.status, UpdaterStatus::Verifying { .. }));
        for unfinished in [downloading.clone(), verifying] {
            let (stopped, effects) = connect(unfinished, Some(OLD_API));
            assert_eq!(effects, [UpdaterEffect::EmitSnapshot]);
            assert!(stopped.is_held());
            assert!(stopped.attempt > attempt);
        }

        let (ready, effects) = connect(staged(downloading), Some(OLD_API));
        assert_eq!(effects, [UpdaterEffect::EmitSnapshot]);
        assert!(ready.is_held());
        let (ready, effects) = connect(ready, Some(NEW_API));
        assert_eq!(effects, [UpdaterEffect::EmitSnapshot]);
        assert!(!ready.is_held());
        assert!(matches!(ready.status, UpdaterStatus::ReadyToRestart { .. }));
    }

    /// Catches a held update that the operator can't install, or whose download an instance stops.
    #[test]
    fn the_operator_installs_a_held_update_by_hand() {
        let (downloading, effects) = step(held(), UpdaterEvent::DownloadRequested);
        assert!(downloads(&effects));
        let (downloading, effects) = connect(downloading, None);
        assert!(effects.is_empty());
        let ready = staged(downloading);
        assert!(ready.is_held());
        let (_, effects) = step(ready, UpdaterEvent::ApplyRequested);
        assert!(matches!(
            effects.first(),
            Some(UpdaterEffect::ApplyAndRelaunch { .. })
        ));
    }

    /// Catches a badge that blinks at each background check, or that an offline check removes.
    #[test]
    fn a_background_check_keeps_a_held_update_on_screen() {
        let held = held();
        let (checking, effects) =
            step(held.clone(), UpdaterEvent::CheckRequested { manual: false });
        assert_eq!(checking.snapshot(), held.snapshot());
        assert!(!effects.contains(&UpdaterEffect::EmitSnapshot));
        let failed = UpdaterEvent::CheckFailed {
            attempt: checking.attempt,
            message: "offline".to_owned(),
        };
        let (failed, _) = step(checking, failed);
        assert_eq!(failed.snapshot(), held.snapshot());
    }

    /// Catches a switch under an update that the app is already installing.
    #[test]
    fn a_direct_switch_waits_for_an_update_that_installs() {
        let staged = direct_state(true).with_preexisting_staged("0.11.0".to_owned(), None, false);
        let (applying, _) = step(staged, UpdaterEvent::ApplyRequested);
        assert!(matches!(applying.status, UpdaterStatus::Applying { .. }));
        let target = UpdateChannel::Next;
        let (after, effects) = step(applying.clone(), UpdaterEvent::SwitchChannel { target });
        assert_eq!(effects, []);
        assert_eq!(after.snapshot(), applying.snapshot());
    }

    /// Catches a late result of the previous channel that replaces the status of the new one, and
    /// an offer of the previous channel that can still be downloaded or installed.
    #[test]
    fn a_direct_switch_drops_the_offer_and_the_late_results_of_the_previous_channel() {
        let (state, _) = step(
            direct_state(false),
            UpdaterEvent::CheckRequested { manual: true },
        );
        let found = check_finished(&state, offer("0.11.0"));
        let (state, _) = step(state, found);
        assert!(matches!(
            state.status,
            UpdaterStatus::UpdateAvailable { .. }
        ));
        let attempt = state.attempt;

        let target = UpdateChannel::Next;
        let (mut state, _) = step(state, UpdaterEvent::SwitchChannel { target });
        let switched = state.snapshot();
        assert_eq!(switched.status, UpdaterStatus::Checking);
        for late in [
            UpdaterEvent::CheckFailed {
                attempt,
                message: "offline".to_owned(),
            },
            UpdaterEvent::StageFailed {
                attempt,
                message: "sha256 mismatch".to_owned(),
            },
            UpdaterEvent::StageFinished {
                attempt,
                version: "0.11.0".to_owned(),
                notes_url: None,
                is_channel_switch: false,
            },
        ] {
            let (after, effects) = step(state, late.clone());
            assert_eq!(effects, [], "{late:?}");
            assert_eq!(after.snapshot(), switched, "{late:?}");
            state = after;
        }

        let failed = UpdaterEvent::CheckFailed {
            attempt: state.attempt,
            message: "offline".to_owned(),
        };
        let (mut state, _) = step(state, failed);
        let offline = state.snapshot();
        assert!(matches!(offline.status, UpdaterStatus::Error { .. }));
        for request in [
            UpdaterEvent::DownloadRequested,
            UpdaterEvent::ApplyRequested,
        ] {
            let (after, effects) = step(state, request.clone());
            assert_eq!(effects, [], "{request:?}");
            assert_eq!(after.snapshot(), offline, "{request:?}");
            state = after;
        }
    }

    /// Catches a return to a channel that offers the update that was staged there before the switch
    /// discarded its files.
    #[test]
    fn a_return_to_a_channel_downloads_its_update_again() {
        let mut state =
            direct_state(true).with_preexisting_staged("0.11.0".to_owned(), None, false);
        for target in [UpdateChannel::Next, UpdateChannel::Stable] {
            state = step(state, UpdaterEvent::SwitchChannel { target }).0;
        }
        let found = check_finished(&state, offer("0.11.0"));
        let (state, effects) = step(state, found);
        assert!(matches!(state.status, UpdaterStatus::Downloading { .. }));
        assert!(matches!(
            effects.first(),
            Some(UpdaterEffect::DownloadAndStage(plan)) if plan.version == "0.11.0"
        ));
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
                needed_contract: None,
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
                needed_contract: None,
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
                needed_contract: None,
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
        let (brew, direct_effects) = step(
            brew,
            UpdaterEvent::SwitchChannel {
                target: UpdateChannel::Next,
            },
        );
        assert!(direct_effects.is_empty());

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
                needed_contract: None,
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
