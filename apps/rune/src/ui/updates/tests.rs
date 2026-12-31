use std::path::PathBuf;

use rune::rune_json::Value;
use rune::{Cursor, Env, Key, KeyEvent, Runtime, TextEdit, Tx};
use tokio::sync::mpsc;
use usine_rune_core::api::types::{FactoryOverview, PermissionGrant, PermissionScope};
use usine_rune_core::commands::{AppCommand, BackendEvent};
use usine_rune_core::updater::{
    InstallSource, MachineState, PolicyDecision, Target, UpdateDecision, UpdaterEvent,
    UpdaterSnapshot, UpdaterStatus, step,
};
use usine_rune_core::version_gate::{UpdateChannel, VersionGateState};

use super::HELD_LABEL;
use crate::commands::ids;
use crate::state::{AppState, Route, scenes};
use crate::ui::tests_design::keyed;
use crate::ui::tests_layout::accessibility_node;
use crate::ui::{on_key, view};

const INTERACTIVE_ROLES: &[&str] = &[
    "button",
    "default-button",
    "tab",
    "switch",
    "check-box",
    "combo-box",
    "editable-combo-box",
    "text-input",
    "multiline-text-input",
    "search-input",
    "password-input",
    "radio-button",
    "slider",
    "spin-button",
    "menu-item",
];

fn collect_text(rt: &Runtime<AppState>) -> Vec<String> {
    let mut out = Vec::new();
    for el in rt.elements() {
        if let Some(t) = el.text {
            out.push(t);
        }
        if let Some(l) = el.label {
            out.push(l);
        }
    }
    out
}

fn collect_unlabeled_interactive(node: &Value, path: &mut Vec<String>, out: &mut Vec<String>) {
    let role = node.get("role").and_then(Value::as_str).unwrap_or("");
    let key = node.get("key").and_then(Value::as_str).unwrap_or("");
    path.push(if key.is_empty() {
        role.to_owned()
    } else {
        format!("{role}#{key}")
    });
    if INTERACTIVE_ROLES.contains(&role) {
        let name = node
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if name.is_empty() {
            out.push(format!("{} (role={role}, key={key:?})", path.join(" > ")));
        }
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for child in children {
            collect_unlabeled_interactive(child, path, out);
        }
    }
    path.pop();
}

fn assert_a11y_clean(rt: &Runtime<AppState>, context: &str) {
    let tree = rt.accessibility_json();
    let mut path = Vec::new();
    let mut unlabeled = Vec::new();
    collect_unlabeled_interactive(&tree, &mut path, &mut unlabeled);
    assert!(
        unlabeled.is_empty(),
        "[{context}] found unlabeled interactive nodes: {unlabeled:?}"
    );
}

fn overview_runtime() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-updates-test"), Some(tx));
    let (_, setup_fn) = scenes()
        .iter()
        .find(|(name, _)| *name == "overview")
        .expect("overview scene");
    setup_fn(&mut state);
    let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
    rt.set_paint_keep_strict(true);
    rt.on_key = Some(on_key);
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    (rt, rx)
}

fn sample_snapshot(install_source: InstallSource, status: UpdaterStatus) -> UpdaterSnapshot {
    UpdaterSnapshot {
        current_version: "0.10.0".to_owned(),
        build_channel: "stable".to_owned(),
        active_channel: UpdateChannel::Stable,
        install_source,
        status,
        last_checked_at: Some("2026-12-10T17:55:00Z".to_owned()),
        pending_channel_switch: None,
        held: false,
    }
}

#[test]
fn updates_modal_renders_all_primary_states_with_zero_paint_keep_mismatches() {
    let (mut rt, mut rx) = overview_runtime();
    while rx.try_recv().is_ok() {}

    // The last value of a case is the button beside **Release notes**.
    let cases: Vec<(&str, UpdaterSnapshot, &str, Option<&str>)> = vec![
        (
            "ready-to-restart",
            sample_snapshot(
                InstallSource::DirectAutoUpdate,
                UpdaterStatus::ReadyToRestart {
                    version: "0.11.0".to_owned(),
                    notes_url: Some(
                        "https://github.com/basaltbytes/usine/releases/tag/v0.11.0".to_owned(),
                    ),
                    is_channel_switch: false,
                },
            ),
            "updates-status-ready",
            Some("updates-restart-btn"),
        ),
        (
            "update-available",
            sample_snapshot(
                InstallSource::DirectAutoUpdate,
                UpdaterStatus::UpdateAvailable {
                    version: "0.11.0".to_owned(),
                    notes_url: Some(
                        "https://github.com/basaltbytes/usine/releases/tag/v0.11.0".to_owned(),
                    ),
                    required: false,
                    is_channel_switch: false,
                },
            ),
            "updates-status-available",
            Some("updates-download-btn"),
        ),
        (
            "download-required",
            sample_snapshot(
                InstallSource::DownloadOnly {
                    reason: "Move Usine.app to Applications to enable automatic updates."
                        .to_owned(),
                },
                UpdaterStatus::DownloadRequired {
                    version: "0.11.0".to_owned(),
                    download_url:
                        "https://github.com/basaltbytes/usine/releases/download/v0.11.0/Usine.dmg"
                            .to_owned(),
                    notes_url: Some(
                        "https://github.com/basaltbytes/usine/releases/tag/v0.11.0".to_owned(),
                    ),
                    reason: "Move Usine.app to Applications to enable automatic updates."
                        .to_owned(),
                },
            ),
            "updates-status-download-required",
            Some("updates-download-release-btn"),
        ),
        (
            "package-managed",
            sample_snapshot(
                InstallSource::PackageManager {
                    kind: "brew".to_owned(),
                    display_name: "Homebrew".to_owned(),
                    update_command: Some("brew upgrade --cask basaltbytes/tap/usine".to_owned()),
                },
                UpdaterStatus::PackageManaged {
                    available_version: Some("0.11.0".to_owned()),
                    manager: "Homebrew".to_owned(),
                    command: Some("brew upgrade --cask basaltbytes/tap/usine".to_owned()),
                    notes_url: Some(
                        "https://github.com/basaltbytes/usine/releases/tag/v0.11.0".to_owned(),
                    ),
                },
            ),
            "updates-package-command",
            Some("updates-copy-command-btn"),
        ),
        (
            "source-checkout",
            sample_snapshot(InstallSource::SourceCheckout, UpdaterStatus::SourceCheckout),
            "updates-status-source-checkout",
            None,
        ),
        (
            "downloading",
            sample_snapshot(
                InstallSource::DirectAutoUpdate,
                UpdaterStatus::Downloading {
                    version: "0.11.0".to_owned(),
                    downloaded_bytes: 15 * 1024 * 1024,
                    total_bytes: 30 * 1024 * 1024,
                },
            ),
            "updates-download-progress",
            None,
        ),
    ];

    rt.state.updates_modal_open = true;
    for (label, snapshot, expected_key, beside_notes) in cases {
        rt.state.updater = snapshot;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(
            rt.find(expected_key).is_some(),
            "[{label}] expected element `{expected_key}` in updates modal"
        );
        assert_a11y_clean(&rt, label);
        // Catches a button that is taller or shorter than **Release notes** beside it.
        if let Some(key) = beside_notes {
            let elements = rt.elements();
            let height = |key| keyed(&elements, key).rect[3];
            let notes = height("updates-release-notes-btn");
            assert_eq!(height(key), notes, "[{label}] {key}");
        }
    }

    // Trigger restart from ReadyToRestart state and verify RestartToUpdate command.
    rt.state.updater = sample_snapshot(
        InstallSource::DirectAutoUpdate,
        UpdaterStatus::ReadyToRestart {
            version: "0.11.0".to_owned(),
            notes_url: None,
            is_channel_switch: false,
        },
    );
    // Nothing on this computer ends with the app, so it doesn't ask first.
    rt.state.server.pid = None;
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    rt.click("updates-restart-btn");
    assert!(matches!(rx.try_recv(), Ok(AppCommand::RestartToUpdate)));

    // Escape dismisses updates modal cleanly.
    rt.key(KeyEvent::from(Key::Escape));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.updates_modal_open);
    assert_eq!(rt.paint_keep_mismatches(), 0);
}

fn show(rt: &mut Runtime<AppState>, updater: UpdaterSnapshot) {
    rt.state.updater = updater;
    rt.state.updates_modal_open = true;
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

/// The part of the bar `key` that its fill covers.
fn drawn_part(rt: &Runtime<AppState>, key: &str) -> f32 {
    let elements = rt.elements();
    let bar = elements.iter().find(|e| e.key.as_deref() == Some(key));
    let path = &bar.unwrap_or_else(|| panic!("missing {key}")).path;
    let width = |part: &str| {
        let mut inside = elements.iter().filter(|e| e.path.starts_with(path));
        let found = inside.find(|e| e.key.as_deref() == Some(part));
        found.unwrap_or_else(|| panic!("missing {part}")).rect[2]
    };
    width("fill") / width("track")
}

/// Catches a bar that tells a screen reader another part than the one that is downloaded, such as
/// the least that it draws, that looks started before the first byte, or that looks empty after
/// it.
#[test]
fn the_download_bar_reports_the_part_that_is_downloaded() {
    let (mut rt, _rx) = overview_runtime();
    for (downloaded_bytes, total_bytes, part) in [
        (0, 100, Some((0.0, 0.0))),
        (1, 100, Some((0.01, 0.02))),
        (2, 100, Some((0.02, 0.02))),
        (50, 100, Some((0.5, 0.5))),
        (50, 0, None),
    ] {
        let status = UpdaterStatus::Downloading {
            version: "0.11.0".to_owned(),
            downloaded_bytes,
            total_bytes,
        };
        show(
            &mut rt,
            sample_snapshot(InstallSource::DirectAutoUpdate, status),
        );
        let bar = accessibility_node(&rt, "updates-download-progress");
        let reported = bar["range"][0].as_f64();
        let reported = reported.map(|value| (value * 1e4).round() / 1e4);
        assert_eq!(
            reported,
            part.map(|(reported, _)| reported),
            "{downloaded_bytes} of {total_bytes}: {bar}"
        );
        if let Some((_, expected)) = part {
            let drawn = drawn_part(&rt, "updates-download-progress");
            assert!(
                (drawn - expected).abs() < 0.002,
                "{downloaded_bytes} of {total_bytes} draws {drawn}"
            );
        }
    }
}

/// The updater `launched` after a check that ends in `decision`.
fn checked(launched: MachineState, decision: UpdateDecision) -> MachineState {
    let (checking, _) = step(launched, UpdaterEvent::CheckRequested { manual: true });
    let finished = UpdaterEvent::CheckFinished {
        attempt: checking.attempt,
        checked_at: "2026-12-10T17:55:00Z".to_owned(),
        decision,
        signature_target: None,
        needed_contract: None,
    };
    step(checking, finished).0
}

/// Catches an account row that is silent about an update that waits for the operator, or that
/// says something else than the menu.
#[test]
fn the_account_row_and_its_menu_say_the_same_about_an_update() {
    let (mut rt, _rx) = overview_runtime();
    rt.state.sidebar_ui.account_menu_open = true;
    let version = || "0.11.0".to_owned();
    let url = || "https://usine.example/usine-rune-0.11.0.zip".to_owned();
    let launched = |source| launched(source, PolicyDecision::Allowed);
    let direct = || launched(InstallSource::DirectAutoUpdate);
    let install = UpdateDecision::Install {
        version: version(),
        target: Target {
            url: url(),
            size: 100,
            sha256: "0".repeat(64),
        },
        notes_url: None,
        required: false,
    };
    let download = UpdateDecision::DownloadOnly {
        version: version(),
        url: url(),
        notes_url: None,
    };
    let managed = UpdateDecision::PackageManaged {
        version: version(),
        command: None,
        notes_url: None,
    };
    let asks_first = MachineState {
        auto_download: false,
        ..direct()
    };
    let read_only = InstallSource::DownloadOnly {
        reason: "The app is on a read-only volume.".to_owned(),
    };
    for (name, updater, in_row, in_menu) in [
        (
            "staged",
            direct().with_preexisting_staged(version(), None, false),
            Some("Ready"),
            "Ready",
        ),
        ("direct", checked(asks_first, install), Some("New"), "New"),
        (
            "download only",
            checked(launched(read_only), download),
            Some("New"),
            "New",
        ),
        (
            "package manager",
            checked(launched(apt()), managed),
            Some("New"),
            "New",
        ),
        (
            "package manager, up to date",
            checked(launched(apt()), UpdateDecision::UpToDate),
            None,
            "v0.10.0",
        ),
        (
            "direct, up to date",
            checked(direct(), UpdateDecision::UpToDate),
            None,
            "v0.10.0",
        ),
    ] {
        rt.state.updater = updater.snapshot();
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let elements = rt.elements();
        let says = |key: &str, text: &str| {
            let item = elements.iter().find(|e| e.key.as_deref() == Some(key));
            let path = &item.unwrap_or_else(|| panic!("missing {key}")).path;
            let mut inside = elements.iter().filter(|e| e.path.starts_with(path));
            inside.any(|e| e.text.as_deref() == Some(text))
        };
        let notice = ["Ready", "New"].into_iter();
        let notice = notice.filter(|text| says("sidebar-account", text));
        assert_eq!(notice.collect::<Vec<_>>(), Vec::from_iter(in_row), "{name}");
        assert!(
            says("sidebar-account-menu-item-updates", in_menu),
            "{name}: {in_menu}"
        );
    }
}

fn held(install_source: InstallSource, status: UpdaterStatus) -> UpdaterSnapshot {
    UpdaterSnapshot {
        held: true,
        ..sample_snapshot(install_source, status)
    }
}

fn available() -> UpdaterStatus {
    UpdaterStatus::UpdateAvailable {
        version: "0.11.0".to_owned(),
        notes_url: None,
        required: false,
        is_channel_switch: false,
    }
}

fn staged() -> UpdaterStatus {
    UpdaterStatus::ReadyToRestart {
        version: "0.11.0".to_owned(),
        notes_url: None,
        is_channel_switch: false,
    }
}

fn draw(rt: &mut Runtime<AppState>) {
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn set_web_pages(state: &mut AppState, mode: &str) {
    let Some(FactoryOverview::Ready { web_pages, .. }) = state.overview.as_mut() else {
        panic!("the overview isn't ready");
    };
    *web_pages = mode.to_owned();
}

/// Catches a badge that still asks for a restart, one that opens a page without the upgrade, an
/// update window that no longer installs the update or doesn't say why it waits, and an upgrade that
/// the app starts by itself.
#[test]
fn a_held_update_leads_to_the_upgrade_and_still_installs_by_hand() {
    let version = || "0.11.0".to_owned();
    let direct = || InstallSource::DirectAutoUpdate;
    let read_only = || "The app is on a read-only volume.".to_owned();
    for (snapshot, button) in [
        (held(direct(), available()), Some("updates-download-btn")),
        (held(direct(), staged()), Some("updates-restart-btn")),
        (
            held(
                InstallSource::DownloadOnly {
                    reason: read_only(),
                },
                UpdaterStatus::DownloadRequired {
                    version: version(),
                    download_url: "https://usine.example/Usine.dmg".to_owned(),
                    notes_url: None,
                    reason: read_only(),
                },
            ),
            None,
        ),
        (
            held(
                apt(),
                UpdaterStatus::PackageManaged {
                    available_version: Some(version()),
                    manager: "APT".to_owned(),
                    command: None,
                    notes_url: None,
                },
            ),
            None,
        ),
    ] {
        let name = format!("{:?}", snapshot.status);
        let (mut rt, mut rx) = overview_runtime();
        rt.state.updater = snapshot.clone();
        draw(&mut rt);
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|text| text == HELD_LABEL), "{name}");
        assert!(!texts.iter().any(|text| text == "Ready" || text == "New"));
        assert_a11y_clean(&rt, &name);
        rt.click("sidebar-update-held");
        draw(&mut rt);
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|text| text == "Server upgrades"), "{name}");

        show(&mut rt, snapshot);
        let line = "This instance needs an upgrade before this version can connect to it.";
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|text| text == line), "{name}");
        if let Some(button) = button {
            rt.click(button);
        }
        // The app asks before a restart that interrupts the runs of this scene.
        let restarts = button == Some("updates-restart-btn");
        assert_eq!(rt.state.asks_to_quit(), restarts, "{name}");
        if restarts {
            draw(&mut rt);
            rt.click("quit-confirm-btn");
        }
        let sent: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        let sends = |wanted: fn(&AppCommand) -> bool| sent.iter().any(wanted);
        let downloads = button == Some("updates-download-btn");
        let sends_download = sends(|c| matches!(c, AppCommand::DownloadUpdate));
        assert_eq!(sends_download, downloads, "{name}");
        let sends_restart = sends(|c| matches!(c, AppCommand::RestartToUpdate));
        assert_eq!(sends_restart, restarts, "{name}");
        assert!(!sends(|c| matches!(c, AppCommand::StartUpgrade { .. })));
    }
}

/// Catches an upgrade that essential mode hides, and one that brings the other settings with it.
#[test]
fn essential_mode_shows_only_the_upgrade_of_the_settings() {
    for (mode, shows_settings) in [("essential", false), ("all", true)] {
        let (mut rt, _rx) = overview_runtime();
        set_web_pages(&mut rt.state, mode);
        rt.state.updater = held(InstallSource::DirectAutoUpdate, available());
        draw(&mut rt);
        rt.click("sidebar-update-held");
        draw(&mut rt);
        assert_eq!(rt.state.route, Route::InstanceSettings);
        assert!(rt.find("instance-upgrade-refresh").is_some(), "{mode}");
        let settings = rt.find("instance-settings-content").is_some();
        assert_eq!(settings, shows_settings, "{mode}");
        assert_a11y_clean(&rt, mode);
    }
}

/// Catches a badge that is missing or does nothing for a member who isn't an admin, and one that
/// lets the member upgrade the instance.
#[test]
fn the_held_badge_tells_a_member_that_the_page_is_restricted() {
    let reads_core = PermissionGrant {
        permission: "read".to_owned(),
        scope: PermissionScope::Project {
            project: "core".to_owned(),
        },
    };
    for permissions in [vec![], vec![reads_core]] {
        for mode in ["essential", "all"] {
            let name = format!("{permissions:?} {mode}");
            let (mut rt, _rx) = overview_runtime();
            set_web_pages(&mut rt.state, mode);
            rt.state.session_loaded = true;
            rt.state.session_permissions.clone_from(&permissions);
            rt.state.updater = held(InstallSource::DirectAutoUpdate, available());
            draw(&mut rt);
            rt.click("sidebar-update-held");
            draw(&mut rt);
            assert!(rt.find("access-restricted").is_some(), "{name}");
            assert!(rt.find("instance-upgrade-refresh").is_none(), "{name}");
            let back = rt.find("access-restricted-overview-btn").is_some();
            assert_eq!(back, rt.state.can_read_overview(), "{name}");
            assert_a11y_clean(&rt, &name);
        }
    }
}

/// Catches a command that sends the operator to an upgrade that no update waits for.
#[test]
fn the_upgrade_command_runs_only_while_an_update_is_held() {
    let direct = |status| sample_snapshot(InstallSource::DirectAutoUpdate, status);
    let (mut rt, _rx) = overview_runtime();
    for (snapshot, runs) in [
        (direct(UpdaterStatus::UpToDate), false),
        (direct(available()), false),
        (direct(staged()), false),
        (held(InstallSource::DirectAutoUpdate, available()), true),
    ] {
        let name = format!("{snapshot:?}");
        rt.state.updater = snapshot;
        let upgrade = ids::UPDATES_OPEN_INSTANCE_UPGRADE;
        let ran = rt.state.run_command(upgrade, &mut Tx::at(1.0));
        assert_eq!(ran, runs, "{name}");
        assert_eq!(rt.state.route == Route::InstanceSettings, runs, "{name}");
    }
}

fn snapshot_on(active_channel: UpdateChannel) -> UpdaterSnapshot {
    UpdaterSnapshot {
        active_channel,
        ..sample_snapshot(InstallSource::DirectAutoUpdate, UpdaterStatus::UpToDate)
    }
}

/// Catches a switch that shows the other channel than the one in use, and a press that toggles
/// twice.
#[test]
fn the_pre_release_switch_shows_the_channel_and_each_press_toggles_it_once() {
    let (mut rt, mut rx) = overview_runtime();
    for (channel, state) in [
        (UpdateChannel::Stable, "unchecked"),
        (UpdateChannel::Next, "checked"),
    ] {
        show(&mut rt, snapshot_on(channel));
        let row = accessibility_node(&rt, "updates-channel-switch").to_string();
        assert!(row.contains("Get pre-release versions"), "{row}");
        assert!(row.contains(&format!("\"{state}\"")), "{row}");
        assert!(!collect_text(&rt).iter().any(|text| text == "Next"));

        while rx.try_recv().is_ok() {}
        rt.click("updates-channel-switch");
        assert!(
            matches!(rx.try_recv(), Ok(AppCommand::ToggleUpdateChannel)),
            "{channel}"
        );
        assert!(rx.try_recv().is_err(), "{channel}: one press, one switch");
    }
}

/// Starts version 0.10.0, on Stable, as the updater does.
fn launched(install_source: InstallSource, policy: PolicyDecision) -> MachineState {
    MachineState::new(
        "0.10.0".to_owned(),
        "stable".to_owned(),
        UpdateChannel::Stable,
        install_source,
        policy,
        true,
    )
}

fn apt() -> InstallSource {
    InstallSource::PackageManager {
        kind: "apt".to_owned(),
        display_name: "APT".to_owned(),
        update_command: None,
    }
}

/// Catches a switch, a row around it or a palette entry that looks usable where the app can't
/// change its own channel.
#[test]
fn the_pre_release_switch_is_usable_only_where_the_app_can_switch() {
    let direct = || launched(InstallSource::DirectAutoUpdate, PolicyDecision::Allowed);
    let staged = direct().with_preexisting_staged("0.11.0".to_owned(), None, false);
    let (applying, _) = step(staged, UpdaterEvent::ApplyRequested);
    assert!(matches!(applying.status, UpdaterStatus::Applying { .. }));

    let (mut rt, mut rx) = overview_runtime();
    for (name, updater, usable) in [
        ("direct", direct(), true),
        ("apt", launched(apt(), PolicyDecision::Allowed), false),
        (
            "source checkout",
            launched(InstallSource::SourceCheckout, PolicyDecision::Allowed),
            false,
        ),
        (
            "disabled by policy",
            launched(
                InstallSource::DirectAutoUpdate,
                PolicyDecision::DisabledByEnv,
            ),
            false,
        ),
        ("applying", applying, false),
    ] {
        show(&mut rt, updater.snapshot());
        let row = accessibility_node(&rt, "updates-channel-switch").to_string();
        assert_eq!(!row.contains("disabled"), usable, "{name}: {row}");

        let (x, y) = rt.find("updates-channel-switch").expect("row");
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.cursor() == Cursor::Pointer, usable, "{name}: row");
        while rx.try_recv().is_ok() {}
        rt.click("updates-channel-switch");
        assert_eq!(rx.try_recv().is_ok(), usable, "{name}: press");

        rt.state.updates_modal_open = false;
        rt.state.palette_open = true;
        rt.state.palette_query = TextEdit::new("pre-release versions");
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("command-palette-panel").is_some(), "{name}");
        let entry = rt.find("palette-item-update-channel.toggle");
        assert_eq!(entry.is_some(), usable, "{name}: palette");
        rt.state.palette_open = false;
    }
}

/// Catches a badge that follows the chosen channel instead of the installed build.
#[test]
fn only_a_pre_release_build_has_the_badge() {
    let (mut rt, _rx) = overview_runtime();
    show(&mut rt, snapshot_on(UpdateChannel::Next));
    assert!(rt.find("updates-build-channel").is_none());

    let installed = UpdaterSnapshot {
        current_version: "0.10.1-next.1045.g1a2b3c4.1.1".to_owned(),
        build_channel: "next".to_owned(),
        ..snapshot_on(UpdateChannel::Stable)
    };
    show(&mut rt, installed);
    let badge = accessibility_node(&rt, "updates-build-channel").to_string();
    assert!(badge.contains("Pre-release"), "{badge}");
}

#[test]
fn a_requested_channel_switch_is_confirmed_or_canceled() {
    let (mut rt, mut rx) = overview_runtime();
    let requested = || UpdaterSnapshot {
        pending_channel_switch: Some(UpdateChannel::Next),
        ..snapshot_on(UpdateChannel::Stable)
    };
    show(&mut rt, requested());
    while rx.try_recv().is_ok() {}
    assert_a11y_clean(&rt, "channel-switch-confirm");

    rt.click("updates-channel-cancel-btn");
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(matches!(
        rx.try_recv(),
        Ok(AppCommand::CancelUpdateChannelSwitch)
    ));
    assert!(rt.find("updates-channel-confirm").is_none());

    show(&mut rt, requested());
    rt.click("updates-channel-confirm-btn");
    assert!(matches!(
        rx.try_recv(),
        Ok(AppCommand::ConfirmUpdateChannelSwitch)
    ));
    assert_eq!(rt.paint_keep_mismatches(), 0);
}

#[test]
fn version_gate_shows_channel_hint_and_opens_prearmed_updates_modal() {
    let (mut rt, mut rx) = overview_runtime();
    while rx.try_recv().is_ok() {}

    rt.state.updater = sample_snapshot(InstallSource::DirectAutoUpdate, UpdaterStatus::Idle);
    rt.state.version_gate = VersionGateState::Mismatched {
        server: "0.10.1-next.42.g1a2b3c4.1.1".to_owned(),
        client: "0.10.0".to_owned(),
    };
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    assert!(rt.find("version-gate-channel-hint").is_some());
    assert!(rt.find("version-gate-switch-channel-btn").is_some());
    let texts = collect_text(&rt);
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Switch to the Pre-release update channel")),
        "expected Stable->Pre-release channel mismatch guidance, got: {texts:?}"
    );
    assert_a11y_clean(&rt, "version-gate-channel-hint");

    rt.click("version-gate-switch-channel-btn");
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    assert!(rt.state.updates_modal_open);
    assert_eq!(
        rt.state.updater.pending_channel_switch,
        Some(UpdateChannel::Next)
    );
    assert!(rt.find("updates-channel-confirm").is_some());
    assert!(matches!(
        rx.try_recv(),
        Ok(AppCommand::RequestUpdateChannelSwitch(UpdateChannel::Next))
    ));
    assert_a11y_clean(&rt, "version-gate-updates-modal");
    assert_eq!(rt.paint_keep_mismatches(), 0);
}

#[test]
fn backend_updater_restart_requested_triggers_clean_tx_quit_and_reset_preserves_updater() {
    let mut state = AppState::new(PathBuf::from("/tmp/usine-quit-test"), None);
    let snap = sample_snapshot(
        InstallSource::DirectAutoUpdate,
        UpdaterStatus::ReadyToRestart {
            version: "0.11.0".to_owned(),
            notes_url: None,
            is_channel_switch: false,
        },
    );
    let mut tx = Tx::at(1.0);
    state.apply_backend_event(BackendEvent::UpdaterChanged(snap.clone()), &mut tx);
    assert_eq!(state.updater, snap);

    // Switching instances must preserve app-wide desktop updater state.
    state.reset_instance_state();
    assert_eq!(state.updater, snap);

    // UpdaterRestartRequested must ask Rune for a clean app quit (running on_quit_cleanup).
    let mut quit_tx = Tx::at(2.0);
    state.apply_backend_event(BackendEvent::UpdaterRestartRequested, &mut quit_tx);
    assert_eq!(quit_tx.requested().shell(), Some(rune::Shell::Quit));
}

#[test]
fn boot_error_callout_wraps_missing_server_install_command_without_truncation() {
    use usine_rune_core::commands::ServerPhase;

    let mut state = AppState::new(PathBuf::from("/tmp/usine-missing-server"), None);
    state.mark_scene_fixture();
    state.server.phase = ServerPhase::Error;
    let expected_cmd = "npm install -g @usine/server@0.10.0";
    state.server.error = Some(format!(
        "Unable to locate a local @usine/server installation (v0.10.0). \
         Install the matching CLI with `{expected_cmd}`, pass `--server-entry <path>`, \
         or connect to a remote usine instance (remote instances do not require a local server)."
    ));

    let mut rt = Runtime::new(state, view, (960.0, 620.0), Env::new(true, 1.0));
    rt.set_paint_keep_strict(true);
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    assert!(rt.find("boot-error-callout").is_some());
    assert!(
        rt.find("boot-log-empty").is_none(),
        "boot error screen must not mount an empty Server logs box when 0 lines exist"
    );
    let texts = collect_text(&rt);
    assert!(
        texts.iter().any(|t| t.contains(expected_cmd)),
        "boot error callout must render full missing-server install command"
    );
    assert_eq!(rt.paint_keep_mismatches(), 0);
    assert_a11y_clean(&rt, "boot-missing-server-error");
}

#[test]
fn compact_version_tag_and_updates_summary_card_handle_long_next_versions_without_overflow() {
    assert_eq!(
        super::compact_version_tag("0.10.1-next.901.gcfdb0ee.1.1"),
        "v0.10.1-next.901"
    );
    assert_eq!(super::compact_version_tag("0.10.0"), "v0.10.0");

    let (mut rt, _rx) = overview_runtime();
    let mut snap = sample_snapshot(InstallSource::DirectAutoUpdate, UpdaterStatus::UpToDate);
    snap.current_version = "0.10.1-next.901.gcfdb0ee.1.1".to_owned();
    snap.build_channel = "next".to_owned();
    snap.active_channel = UpdateChannel::Next;
    rt.state.updater = snap;
    rt.state.updates_modal_open = true;
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let card_rect = rt
        .presented("updates-summary-card")
        .expect("summary card")
        .0;
    let card_right = card_rect[0] + card_rect[2];
    for key in ["updates-current-version", "updates-build-channel"] {
        let rect = rt.presented(key).expect(key).0;
        assert!(
            rect[0] + rect[2] <= card_right + 0.5,
            "`{key}` overflowed updates-summary-card ({} > {card_right})",
            rect[0] + rect[2]
        );
    }
    assert_eq!(rt.paint_keep_mismatches(), 0);
    assert_a11y_clean(&rt, "updates-long-next-version");
}
