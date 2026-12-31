//! Deterministic headless UI scenes (part 4): desktop multi-connection manager,
//! remote browser PKCE sign-in, and API version gate screens (`#1634` / `#1645`).

use std::path::PathBuf;

use usine_rune_core::commands::{
    BrowserAuthState, InstanceUpgrade, LogLine, LogStream, ServerPhase, ServerSnapshot, TokenView,
    UpgradePhase,
};
use usine_rune_core::config::{ConnectionKind, SavedConnection};
use usine_rune_core::keychain::KeychainStatus;
use usine_rune_core::updater::{InstallSource, UpdaterSnapshot, UpdaterStatus};
use usine_rune_core::version_gate::{UpdateChannel, VersionGateState};

use crate::state::{AppState, Route};
use crate::ui::scenes::seed_ready_base;

/// Deterministic anchor instant (`2026-12-10T18:00:00Z`) matching `scenes_full`.
pub(super) const SCENE_NOW_MS: i64 = 1_796_925_600_000;
const REMOTE_CONN_ID: &str = "conn-remote-example";
const REMOTE_ORIGIN: &str = "https://usine.example.com";
const REMOTE_HOST: &str = "usine.example.com";
const DEVICE_TOKEN_NAME: &str = "usine desktop on macbook";

pub(super) fn scene_boot(state: &mut AppState) {
    state.mark_scene_fixture();
    state.server = ServerSnapshot {
        phase: ServerPhase::Starting,
        instance_dir: PathBuf::from("/Users/operator/usine-factory"),
        remote_origin: None,
        url: None,
        port: Some(4190),
        version: Some("0.9.0".to_owned()),
        pid: Some(42180),
        log_file: Some(PathBuf::from("/Users/operator/usine-factory/server.log")),
        error: None,
        restart_attempt: 0,
        member_login: None,
    };
    state.overview = None;
    state.logs = vec![
        LogLine {
            stream: LogStream::System,
            text: "[usine] Bootstrapping local server in /Users/operator/usine-factory".to_owned(),
        },
        LogLine {
            stream: LogStream::Stdout,
            text: "Opening SQLite instance database (WAL mode)".to_owned(),
        },
        LogLine {
            stream: LogStream::Stdout,
            text: "Loading 1 project and 3 loops from instance storage".to_owned(),
        },
        LogLine {
            stream: LogStream::Stdout,
            text: "HTTP listener binding to 127.0.0.1:4190…".to_owned(),
        },
    ];
}

pub(super) fn scene_boot_error(state: &mut AppState) {
    scene_boot(state);
    state.server.phase = ServerPhase::Error;
    state.server.error = Some(
        "Server exited with code 1: SQLite database is locked by another running orchestrator process."
            .to_owned(),
    );
    state.logs.push(LogLine {
        stream: LogStream::Stderr,
        text: "Error: SQLITE_BUSY: database is locked (check for another active usine server)"
            .to_owned(),
    });
}

/// A remote instance that doesn't answer while it restarts.
pub(super) fn scene_boot_reconnecting(state: &mut AppState) {
    state.mark_scene_fixture();
    state.server = remote_server_snapshot(ServerPhase::Reconnecting, None);
    state.server.restart_attempt = 2;
    state.overview = None;
    state.connections = demo_saved_connections();
    state.active_connection_id = Some(REMOTE_CONN_ID.to_owned());
}

pub(crate) fn ready_server(dir: &str) -> ServerSnapshot {
    ServerSnapshot {
        phase: ServerPhase::Ready,
        instance_dir: PathBuf::from(dir),
        remote_origin: None,
        url: Some("http://127.0.0.1:4190".to_owned()),
        port: Some(4190),
        version: Some("0.9.0".to_owned()),
        pid: Some(42180),
        log_file: Some(PathBuf::from(format!("{dir}/server.log"))),
        error: None,
        restart_attempt: 0,
        member_login: Some("operator".to_owned()),
    }
}

fn demo_saved_connections() -> Vec<SavedConnection> {
    vec![
        SavedConnection {
            id: "conn-local-factory".to_owned(),
            name: "usine-factory".to_owned(),
            kind: ConnectionKind::Local {
                instance_dir: PathBuf::from("/Users/operator/usine-factory"),
            },
            last_used_at: Some(SCENE_NOW_MS - 3_600_000),
            computer: None,
        },
        SavedConnection {
            id: REMOTE_CONN_ID.to_owned(),
            name: REMOTE_HOST.to_owned(),
            kind: ConnectionKind::Remote {
                origin: REMOTE_ORIGIN.to_owned(),
                device_token_name: Some(DEVICE_TOKEN_NAME.to_owned()),
            },
            last_used_at: Some(SCENE_NOW_MS),
            computer: None,
        },
    ]
}

fn remote_server_snapshot(phase: ServerPhase, version: Option<&str>) -> ServerSnapshot {
    ServerSnapshot {
        phase,
        instance_dir: PathBuf::from("/Users/operator/usine-factory"),
        remote_origin: Some(REMOTE_HOST.to_owned()),
        url: Some(REMOTE_ORIGIN.to_owned()),
        port: None,
        version: version.map(ToOwned::to_owned),
        pid: None,
        log_file: None,
        error: None,
        restart_attempt: 0,
        member_login: (phase == ServerPhase::Ready).then(|| "operator".to_owned()),
    }
}

pub(crate) fn scene_connections(state: &mut AppState) {
    seed_ready_base(state);
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.route = Route::Overview;
    state.server = remote_server_snapshot(ServerPhase::Ready, Some("0.10.0"));
    state.connections = demo_saved_connections();
    state.active_connection_id = Some(REMOTE_CONN_ID.to_owned());
    state.keychain_status = KeychainStatus::Unavailable("No OS keychain service found".to_owned());
    state.current_device_token = Some(TokenView {
        id: "tok-device-macbook".to_owned(),
        name: DEVICE_TOKEN_NAME.to_owned(),
        created_at: SCENE_NOW_MS - 86_400_000 * 7,
        last_used_at: Some(SCENE_NOW_MS - 600_000),
        kind: "device".to_owned(),
        scopes: Vec::new(),
        operations: None,
        plugin_operations: Vec::new(),
        unknown_operations: None,
        expires_at: Some(SCENE_NOW_MS + 86_400_000 * 90),
    });
    state.signed_out = false;
    state.version_gate = VersionGateState::Compatible;
    state.connections_modal_open = true;
}

pub(crate) fn scene_browser_sign_in(state: &mut AppState) {
    state.mark_scene_fixture();
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.server = remote_server_snapshot(ServerPhase::Idle, None);
    state.overview = None;
    state.connections = demo_saved_connections();
    state.active_connection_id = Some(REMOTE_CONN_ID.to_owned());
    state.signed_out = true;
    state.keychain_status = KeychainStatus::Unavailable("No OS keychain service found".to_owned());
    state.browser_auth = BrowserAuthState::Waiting {
        connection_id: REMOTE_CONN_ID.to_owned(),
        origin: REMOTE_ORIGIN.to_owned(),
        request_id: "req-desktop-sign-in-1".to_owned(),
        authorize_url: format!("{REMOTE_ORIGIN}/auth/link/req-desktop-sign-in-1"),
        enrolling_first_member: false,
        expires_at_ms: SCENE_NOW_MS + 600_000,
    };
}

pub(crate) fn scene_version_mismatch(state: &mut AppState) {
    state.mark_scene_fixture();
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.server = remote_server_snapshot(ServerPhase::Idle, Some("0.11.0"));
    state.overview = None;
    state.connections = demo_saved_connections();
    state.active_connection_id = Some(REMOTE_CONN_ID.to_owned());
    state.version_gate = VersionGateState::Mismatched {
        server: "0.11.0".to_owned(),
        client: "0.10.0".to_owned(),
    };
}

pub(crate) fn scene_desktop_updates(state: &mut AppState) {
    seed_ready_base(state);
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.route = Route::Overview;
    state.updater = UpdaterSnapshot {
        current_version: "0.10.0".to_owned(),
        build_channel: "stable".to_owned(),
        active_channel: UpdateChannel::Stable,
        install_source: InstallSource::DirectAutoUpdate,
        status: UpdaterStatus::ReadyToRestart {
            version: "0.11.0".to_owned(),
            notes_url: Some("https://github.com/basaltbytes/usine/releases/tag/v0.11.0".to_owned()),
            is_channel_switch: false,
        },
        last_checked_at: Some("2026-12-10T17:55:00Z".to_owned()),
        pending_channel_switch: None,
        held: false,
    };
    state.updates_modal_open = true;
}

/// An update that waits for an upgrade of the instance, with the way there in the sidebar.
pub(crate) fn scene_update_held_badge(state: &mut AppState) {
    scene_settings_updates_held(state);
    state.updates_modal_open = false;
}

/// The same update, which the operator can still install by hand.
pub(crate) fn scene_settings_updates_held(state: &mut AppState) {
    scene_desktop_updates(state);
    state.updater.held = true;
    state.updater.status = UpdaterStatus::UpdateAvailable {
        version: "0.11.0".to_owned(),
        notes_url: Some("https://github.com/basaltbytes/usine/releases/tag/v0.11.0".to_owned()),
        required: false,
        is_channel_switch: false,
    };
}

/// A pre-release build with nothing to install.
pub(crate) fn scene_desktop_updates_pre_release(state: &mut AppState) {
    scene_desktop_updates(state);
    state.updater.current_version = "0.10.1-next.1045.g1a2b3c4.1.1".to_owned();
    state.updater.build_channel = "next".to_owned();
    state.updater.active_channel = UpdateChannel::Next;
    state.updater.status = UpdaterStatus::UpToDate;
}

pub(crate) fn scene_version_mismatch_channel(state: &mut AppState) {
    state.mark_scene_fixture();
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.server = remote_server_snapshot(ServerPhase::Idle, Some("0.10.1-next.42.g1a2b3c4.1.1"));
    state.overview = None;
    state.connections = demo_saved_connections();
    state.active_connection_id = Some(REMOTE_CONN_ID.to_owned());
    state.version_gate = VersionGateState::Mismatched {
        server: "0.10.1-next.42.g1a2b3c4.1.1".to_owned(),
        client: "0.10.0".to_owned(),
    };
    state.updater = UpdaterSnapshot {
        current_version: "0.10.0".to_owned(),
        build_channel: "stable".to_owned(),
        active_channel: UpdateChannel::Stable,
        install_source: InstallSource::DirectAutoUpdate,
        status: UpdaterStatus::Idle,
        last_checked_at: None,
        pending_channel_switch: None,
        held: false,
    };
}

pub(crate) fn scene_version_mismatch_server_older(state: &mut AppState) {
    state.mark_scene_fixture();
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.server = remote_server_snapshot(ServerPhase::Idle, Some("0.10.1-next.901.gcfdb0ee.1.1"));
    state.overview = None;
    state.connections = demo_saved_connections();
    state.active_connection_id = Some(REMOTE_CONN_ID.to_owned());
    state.version_gate = VersionGateState::Mismatched {
        server: "0.10.1-next.901.gcfdb0ee.1.1".to_owned(),
        client: "0.10.1-next.903.g7376d45.1.1".to_owned(),
    };
    state.updater = UpdaterSnapshot {
        current_version: "0.10.1-next.903.g7376d45.1.1".to_owned(),
        build_channel: "next".to_owned(),
        active_channel: UpdateChannel::Next,
        install_source: InstallSource::DirectAutoUpdate,
        status: UpdaterStatus::Idle,
        last_checked_at: None,
        pending_channel_switch: None,
        held: false,
    };
}

/// An instance that is too old, with a saved sign-in to upgrade it.
pub(crate) fn scene_version_gate_upgrade(state: &mut AppState) {
    scene_version_mismatch_server_older(state);
    state.instance_upgrade = InstanceUpgrade::Available;
}

pub(crate) fn scene_version_gate_upgrade_confirm(state: &mut AppState) {
    scene_version_gate_upgrade(state);
    state.instance_upgrade = InstanceUpgrade::Confirming {
        version: "0.10.1-next.903.g7376d45.1.1".to_owned(),
        effect: Some(
            "2 attempts stop their current command and resume. The restart waits at most 5 minutes for 1 attempt that starts or finishes."
                .to_owned(),
        ),
        sent: false,
    };
}

pub(crate) fn scene_version_gate_upgrading(state: &mut AppState) {
    scene_version_gate_upgrade(state);
    state.instance_upgrade = InstanceUpgrade::Running {
        phase: Some(UpgradePhase::Installing),
        message: Some(
            "usine upgrades to 0.10.1-next.903.g7376d45.1.1 and starts no other attempt. It then restarts for a moment, and this page reconnects by itself."
                .to_owned(),
        ),
    };
}

pub(crate) fn scene_version_gate_no_sign_in(state: &mut AppState) {
    scene_version_mismatch_server_older(state);
    state.instance_upgrade = InstanceUpgrade::NoSignIn;
}

pub(crate) fn scene_version_mismatch_next_on_stable(state: &mut AppState) {
    state.mark_scene_fixture();
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.server = remote_server_snapshot(ServerPhase::Idle, Some("0.10.0"));
    state.overview = None;
    state.connections = demo_saved_connections();
    state.active_connection_id = Some(REMOTE_CONN_ID.to_owned());
    state.version_gate = VersionGateState::Mismatched {
        server: "0.10.0".to_owned(),
        client: "0.10.1-next.42.g1a2b3c4.1.1".to_owned(),
    };
    state.updater = UpdaterSnapshot {
        current_version: "0.10.1-next.42.g1a2b3c4.1.1".to_owned(),
        build_channel: "next".to_owned(),
        active_channel: UpdateChannel::Next,
        install_source: InstallSource::DirectAutoUpdate,
        status: UpdaterStatus::Idle,
        last_checked_at: None,
        pending_channel_switch: None,
        held: false,
    };
}

pub(crate) fn scene_first_launch(state: &mut AppState) {
    state.mark_scene_fixture();
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.server = ServerSnapshot::idle(PathBuf::from("/Users/operator/usine"));
    state.overview = None;
    state.connections.clear();
    state.active_connection_id = None;
    state.connections_loaded = true;
    state.explicit_cli_target = false;
    state.signed_out = false;
    state.version_gate = VersionGateState::Compatible;
}
