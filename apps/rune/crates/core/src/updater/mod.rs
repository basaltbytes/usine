//! Pure-Rust cross-platform desktop auto-updater core (`#1712`).

mod http;
pub mod machine;
pub mod platform;
pub mod policy;
pub mod protocol;
pub mod service;
pub mod snapshot;
pub mod verify;

pub use machine::{
    Attempt, AvailableUpdate, DownloadStagePlan, MachineState, UpdaterEffect, UpdaterEvent, step,
};
pub use platform::macos::{APPLY_UPDATE_FLAG, ApplyUpdateArgs, run_apply_update};
pub use platform::{
    PlatformError, PlatformTarget, StageRequest, StagedUpdate, detect_install_source,
    finish_on_launch, handoff_apply, load_staged_receipt, run_apply_update_cli, stage_archive,
};
pub use policy::{
    DISABLE_UPDATES_ENV, InstallSource, PolicyDecision, StartInputs, evaluate_start_policy,
    updates_disabled_by_env, updates_disabled_by_os_policy,
};
pub use protocol::{
    DEFAULT_MANIFEST_BASE_URL, Distribution, InstallContext, KNOWN_TARGETS, Manifest,
    ProtocolError, Release, Target, UPDATE_BASE_URL_ENV, UpdateDecision,
    allow_http_loopback_default, channel_manifest_url, decide, is_sha256_hex, is_target_name,
    is_version_name, parse_manifest, resolve_manifest_base_url, rollout_bucket,
};
pub use service::{
    DEFAULT_NEXT_CHECK_INTERVAL, DEFAULT_STABLE_CHECK_INTERVAL, PlatformStageBackend,
    UpdaterConfig, UpdaterError, UpdaterService, UpdaterStageBackend, is_actionable_status,
    load_or_create_rollout_bucket,
};
pub use snapshot::{UpdaterSnapshot, UpdaterStatus};
pub use verify::{
    LINUX_SIGNATURE_DOMAIN, MACOS_BUNDLE_ID, StreamingHasher, VerifyError, sha256_hex,
    verify_file_sha256, verify_linux_ed25519, verify_macos_bundle, verify_windows_authenticode,
};
