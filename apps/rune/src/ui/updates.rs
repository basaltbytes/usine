//! Desktop auto-updater entry in the account menu and Updates modal (`#1712`).

use chrono::{DateTime, Local};
use rune::{Cursor, El, Icon, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::updater::{InstallSource, UpdaterStatus};
use usine_rune_core::version_gate::{ChannelMismatchHint, UpdateChannel};

use crate::commands::{OpensPage, ids};
use crate::state::AppState;
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{
    Callout, Pill, ProgressBar, SwitchRow, open_external_url, panel_card, standard_card,
    surface_card, tone_pill, usine_mark_el,
};
use crate::ui::shell;

/// The label of the switch that follows the pre-release channel, and of its command while off.
pub(crate) const PRE_RELEASE_LABEL: &str = "Get pre-release versions";

/// The badge of an update that waits for an upgrade of the instance, and the command it runs.
pub(crate) const HELD_LABEL: &str = "Update needs an instance upgrade";

/// Follows the other release channel, without a confirmation: an update installs only when the
/// operator restarts the app.
pub(crate) fn toggle_channel(state: &AppState) {
    state.send(AppCommand::ToggleUpdateChannel);
}

/// Opens the Desktop updates dialog and closes mutually-exclusive overlays.
pub fn open_updates_modal(state: &mut AppState) {
    shell::make_room_for_dialog(state);
    state.updates_modal_open = true;
}

/// Renders the version-gate callout describing how to resolve a release channel mismatch
/// for the current installation source.
pub(crate) fn version_gate_channel_callout(
    state: &AppState,
    hint: ChannelMismatchHint,
    theme: &UsineTheme,
) -> El {
    Callout::warning()
        .role("note")
        .description(state.updater.channel_mismatch_description(hint))
        .build(&theme.kit)
        .key("version-gate-channel-hint")
}

/// Renders the primary update action for the blocking version-gate screen, if the current
/// installation source and updater state support one.
pub(crate) fn version_gate_update_action(
    state: &AppState,
    channel_hint: Option<ChannelMismatchHint>,
    theme: &UsineTheme,
) -> Option<El> {
    if state.updater.has_active_update_flow() {
        let (label, glyph) = match &state.updater.status {
            UpdaterStatus::ReadyToRestart { .. } => ("Restart to update…", &icons::REFRESH),
            UpdaterStatus::Error { .. } => ("Retry update…", &icons::REFRESH),
            UpdaterStatus::Checking
            | UpdaterStatus::Downloading { .. }
            | UpdaterStatus::Verifying { .. }
            | UpdaterStatus::Applying { .. } => ("View update progress…", &icons::ARROW_DOWN),
            _ => ("Open updates…", &icons::REFRESH),
        };
        return Some(
            Button::new(label)
                .icon(glyph)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState, tx: &mut Tx| {
                    s.run_command(ids::UPDATES_OPEN, tx);
                })
                .build(&theme.kit)
                .key("version-gate-open-updates-btn"),
        );
    }

    if let Some(hint) = channel_hint
        && state.updater.supports_channel_switch()
    {
        let target = hint.suggested_channel;
        return Some(
            Button::new(format!("Switch to {}…", target.label()))
                .icon(&icons::REFRESH)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(move |s: &mut AppState| {
                    open_updates_modal(s);
                    s.updater.pending_channel_switch = Some(target);
                    s.send(AppCommand::RequestUpdateChannelSwitch(target));
                })
                .build(&theme.kit)
                .key("version-gate-switch-channel-btn"),
        );
    }

    if !state.version_gate.requires_instance_upgrade()
        && channel_hint.is_none()
        && state.updater.supports_update_check()
    {
        return Some(
            Button::new("Check for updates…")
                .icon(&icons::ARROW_DOWN)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| {
                    open_updates_modal(s);
                    s.send(AppCommand::CheckForUpdates);
                })
                .build(&theme.kit)
                .key("version-gate-check-updates-btn"),
        );
    }

    None
}

/// What the account row and its menu say about the version of the app.
pub(crate) enum UpdateBadge {
    Ready,
    New,
    /// A new version that the package manager of the machine installs.
    NewFromPackageManager,
    /// The installed version, while no update waits for the operator.
    Installed(String),
}

impl UpdateBadge {
    pub fn text(&self) -> &str {
        match self {
            Self::Ready => "Ready",
            Self::New | Self::NewFromPackageManager => "New",
            Self::Installed(version) => version,
        }
    }
}

/// The account menu's entry for desktop updates.
pub(crate) struct UpdatesMenuEntry {
    pub label: &'static str,
    pub glyph: &'static Icon,
    pub badge: Option<UpdateBadge>,
}

/// Says on the account row that an update waits for the operator.
pub(crate) fn notice(state: &AppState, theme: &UsineTheme) -> Option<El> {
    let badge = menu_entry(state).badge?;
    let pill = Pill::new(badge.text());
    match badge {
        UpdateBadge::Ready | UpdateBadge::New => Some(pill.tone(theme.colors.accent).build(theme)),
        UpdateBadge::NewFromPackageManager => Some(pill.build(theme)),
        UpdateBadge::Installed(_) => None,
    }
}

/// Says above the account row that an update waits for an upgrade of the instance. A press opens the
/// page of that upgrade.
pub(crate) fn held_badge(state: &AppState, theme: &UsineTheme) -> Option<El> {
    if !state.updater.held {
        return None;
    }
    let k = &theme.kit;
    let ink = theme.ink(theme.colors.accent);
    let badge = row()
        .key("sidebar-update-held")
        .label(HELD_LABEL)
        .w_full()
        .px(16.0)
        .py(8.0)
        .gap(8.0)
        .center_y()
        .cursor(Cursor::Pointer)
        .focusable(true)
        // The row fills the pane's width, which would clip a ring around it.
        .focus_ring(2.0, -2.0, k.c.border_focus)
        .press_on_return()
        .child(
            icon(&icons::ARROW_DOWN, 16.0)
                .color(ink)
                .shrink_by(0.0)
                .a11y_hidden(),
        )
        .child(
            text(HELD_LABEL)
                .font(k.ty.small_medium)
                .color(ink)
                .wrap()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .a11y_hidden(),
        )
        .on_press(|s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::UPDATES_OPEN_INSTANCE_UPGRADE, tx);
        });
    Some(
        k.interactive(badge)
            .opens_page(ids::UPDATES_OPEN_INSTANCE_UPGRADE)
            .role("button"),
    )
}

/// Describes the update status for the account menu, which opens the Updates modal.
pub(crate) fn menu_entry(state: &AppState) -> UpdatesMenuEntry {
    if state.updater.held {
        // `held_badge` says why it waits.
        return UpdatesMenuEntry {
            label: "Update available",
            glyph: &icons::ARROW_DOWN,
            badge: None,
        };
    }
    let (label, glyph, badge) = match &state.updater.status {
        UpdaterStatus::ReadyToRestart { .. } => (
            "Restart to update",
            &icons::REFRESH,
            Some(UpdateBadge::Ready),
        ),
        UpdaterStatus::UpdateAvailable { .. } | UpdaterStatus::DownloadRequired { .. } => (
            "Update available",
            &icons::ARROW_DOWN,
            Some(UpdateBadge::New),
        ),
        UpdaterStatus::PackageManaged {
            available_version: Some(_),
            ..
        } => (
            "Update available",
            &icons::ARROW_DOWN,
            Some(UpdateBadge::NewFromPackageManager),
        ),
        UpdaterStatus::Downloading { .. } => ("Downloading update…", &icons::ARROW_DOWN, None),
        UpdaterStatus::Verifying { .. } => ("Verifying update…", &icons::REFRESH, None),
        UpdaterStatus::Applying { .. } => ("Applying update…", &icons::REFRESH, None),
        _ => {
            let version = sidebar_version_tag(&state.updater.current_version);
            (
                "Updates…",
                &icons::REFRESH,
                Some(UpdateBadge::Installed(version)),
            )
        }
    };
    UpdatesMenuEntry {
        label,
        glyph,
        badge,
    }
}

/// Mounts the Desktop updates dialog whenever `state.updates_modal_open` is `true`.
pub fn mount_updates_modal(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.updates_modal_open {
        return;
    }

    let body = col()
        .w_full()
        .gap(16.0)
        .child(version_and_source_card(state, theme))
        .child(status_section(state, theme))
        .child(channel_section(state, theme));

    Dialog::new("updates-modal", "Desktop updates")
        .open(true)
        .fit()
        .body_padded(true)
        .body_scrollable(true)
        .on_close(|s: &mut AppState| {
            s.updates_modal_open = false;
        })
        .child(body)
        .mount(theme, overlays);
}

fn version_and_source_card(state: &AppState, theme: &UsineTheme) -> El {
    let version_label = text(format!("usine {}", state.updater.current_version))
        .key("updates-current-version")
        .font(theme.mono_sm())
        .color(theme.colors.text)
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .truncate();
    let mut top_row = row().w_full().center_y().justify_between().gap(12.0).child(
        row()
            .gap(8.0)
            .center_y()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .child(usine_mark_el(20.0, theme))
            .child(version_label),
    );
    if state.updater.running_build_channel() == UpdateChannel::Next {
        let badge = tone_pill(UpdateChannel::Next.label(), theme.colors.warning, theme);
        top_row = top_row.child(badge.key("updates-build-channel"));
    }

    let source_label = match (&state.updater.install_source, &state.updater.status) {
        (InstallSource::SourceCheckout, UpdaterStatus::SourceCheckout) => {
            "Local source checkout".to_owned()
        }
        (
            InstallSource::PackageManager { display_name, .. },
            UpdaterStatus::PackageManaged { .. },
        ) => format!("Managed by {display_name}"),
        _ => state.updater.install_source.summary(),
    };

    let mut card = panel_card(col(), theme)
        .key("updates-summary-card")
        .w_full()
        .padding(12.0)
        .gap(8.0)
        .child(top_row)
        .child(
            text(source_label)
                .key("updates-install-source")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
        );

    if let Some(checked) = state.updater.last_checked_at.as_deref() {
        let deterministic = state.deterministic_now_ms.is_some() || state.is_scene_fixture;
        let formatted = format_checked_at(checked, deterministic);
        card = card.child(
            text(format!("Last checked {formatted}"))
                .key("updates-last-checked")
                .font(theme.kit.ty.small)
                .color(theme.detail_ink),
        );
    }

    card
}

fn status_section(state: &AppState, theme: &UsineTheme) -> El {
    let status = status_card(state, theme);
    if !state.updater.held {
        return status;
    }
    col().w_full().gap(8.0).child(status).child(
        text("This instance needs an upgrade before this version can connect to it.")
            .key("updates-held")
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted)
            .wrap()
            .w_full(),
    )
}

fn status_card(state: &AppState, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    match &state.updater.status {
        UpdaterStatus::ReadyToRestart {
            version,
            notes_url,
            is_channel_switch,
        } => {
            let title = if *is_channel_switch {
                format!("Ready to switch to usine {version}")
            } else {
                format!("Update ready: usine {version}")
            };
            let restart_btn = Button::new("Restart to update")
                .icon(&icons::REFRESH)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(AppState::restart_to_update)
                .build(k)
                .key("updates-restart-btn");

            let mut callout = Callout::success()
                .role("status")
                .title(title)
                .description("Restart required.")
                .action(restart_btn);
            if let Some(url) = notes_url.as_deref() {
                callout = callout.action(release_notes_button(url, theme));
            }
            callout.build(k).key("updates-status-ready")
        }

        UpdaterStatus::UpdateAvailable {
            version,
            notes_url,
            required,
            is_channel_switch,
        } => {
            let title = if *is_channel_switch {
                format!("Channel release available: usine {version}")
            } else {
                format!("Update available: usine {version}")
            };
            let description = if *required {
                "This release is required to remain compatible with your usine instance."
            } else {
                "A newer desktop release is ready to download and verify."
            };
            let download_btn = Button::new("Download update")
                .icon(&icons::ARROW_DOWN)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.send(AppCommand::DownloadUpdate))
                .build(k)
                .key("updates-download-btn");

            let mut callout = if *required {
                Callout::warning()
            } else {
                Callout::info()
            }
            .role("status")
            .title(title)
            .description(description)
            .action(download_btn);
            if let Some(url) = notes_url.as_deref() {
                callout = callout.action(release_notes_button(url, theme));
            }
            callout.build(k).key("updates-status-available")
        }

        UpdaterStatus::Downloading {
            version,
            downloaded_bytes,
            total_bytes,
        } => {
            let fraction = (*total_bytes > 0)
                .then(|| (*downloaded_bytes as f32 / *total_bytes as f32).clamp(0.0, 1.0));
            let readout = format_download_progress(*downloaded_bytes, *total_bytes);
            let name = format!("Downloading {}…", compact_version_tag(version));
            let bar = ProgressBar::new(name, fraction)
                .value(readout)
                .captioned()
                .build(theme)
                .key("updates-download-progress");
            panel_card(col(), theme)
                .key("updates-status-downloading")
                .w_full()
                .padding(12.0)
                .gap(8.0)
                .child(bar)
        }

        UpdaterStatus::Verifying { version } => Callout::info()
            .role("status")
            .title(format!("Verifying usine {version}…"))
            .description("Verifying update…")
            .build(k)
            .key("updates-status-verifying"),

        UpdaterStatus::Checking => Callout::info()
            .role("status")
            .title("Checking for updates…")
            .description(format!(
                "Checking {} channel…",
                state.updater.active_channel.label()
            ))
            .build(k)
            .key("updates-status-checking"),

        UpdaterStatus::Applying { version } => Callout::info()
            .role("status")
            .title(format!("Applying usine {version}…"))
            .description(
                "Stopping the local server and handing off to the installer. usine will reopen automatically.",
            )
            .build(k)
            .key("updates-status-applying"),

        UpdaterStatus::DownloadRequired {
            version,
            download_url,
            notes_url,
            reason,
        } => {
            let url = download_url.clone();
            let download_btn = Button::new("Download release")
                .icon(&icons::EXTERNAL)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    open_external_url(s, &url, tx);
                })
                .build(k)
                .key("updates-download-release-btn");

            let mut callout = Callout::warning()
                .role("note")
                .title(format!("Update available: usine {version}"))
                .description(reason.clone())
                .action(download_btn);
            if let Some(notes) = notes_url.as_deref() {
                callout = callout.action(release_notes_button(notes, theme));
            }
            callout.build(k).key("updates-status-download-required")
        }

        UpdaterStatus::PackageManaged {
            available_version,
            manager,
            command,
            notes_url,
        } => {
            let title = match available_version {
                Some(version) => format!("usine {version} available via {manager}"),
                None => "Updated by your package manager".to_owned(),
            };
            let description = format!("Managed by {manager}.");
            let mut callout = if available_version.is_some() {
                Callout::info()
            } else {
                Callout::neutral()
            }
            .role("note")
            .title(title)
            .description(description);

            if let Some(cmd) = command.as_deref().filter(|c| !c.trim().is_empty()) {
                let cmd_owned = cmd.to_owned();
                let copy_value = cmd_owned.clone();
                callout = callout.child(
                    surface_card(col(), theme)
                        .key("updates-package-command")
                        .w_full()
                        .padding(8.0)
                        .child(
                            text(cmd_owned)
                                .font(k.ty.mono)
                                .color(theme.colors.text)
                                .wrap_anywhere()
                                .w_full(),
                        ),
                );
                let copy_btn = Button::new("Copy command")
                    .icon(&icons::COPY)
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Regular)
                    .on_press(move |s: &mut AppState, tx: &mut Tx| {
                        tx.copy(copy_value.clone());
                        s.push_toast_tx("Copied upgrade command", false, tx);
                    })
                    .build(k)
                    .key("updates-copy-command-btn");
                callout = callout.action(copy_btn);
            }
            if let Some(notes) = notes_url.as_deref() {
                callout = callout.action(release_notes_button(notes, theme));
            }
            callout.build(k).key("updates-status-package-managed")
        }

        UpdaterStatus::SourceCheckout => Callout::neutral()
            .role("note")
            .title("Updated from your source checkout")
            .description("Pull and rebuild from source to update.")
            .build(k)
            .key("updates-status-source-checkout"),

        UpdaterStatus::Disabled { reason } => Callout::neutral()
            .role("note")
            .title("Automatic updates disabled")
            .description(reason.clone())
            .build(k)
            .key("updates-status-disabled"),

        UpdaterStatus::UpToDate => status_action_card(
            "updates-status-uptodate",
            icon(&icons::GREEN_CHECK, 16.0)
                .color(theme.colors.run_succeeded)
                .a11y_hidden(),
            "You are up to date",
            "Check for updates",
            "updates-check-btn",
            theme,
        ),

        UpdaterStatus::Idle => status_action_card(
            "updates-status-idle",
            icon(&icons::INFO, 16.0)
                .color(theme.colors.text_muted)
                .a11y_hidden(),
            "Ready to check for desktop updates.",
            "Check for updates",
            "updates-check-btn",
            theme,
        ),

        UpdaterStatus::Error { message } => {
            let retry_btn = Button::new("Try again")
                .icon(&icons::REFRESH)
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.send(AppCommand::CheckForUpdates))
                .build(k)
                .key("updates-retry-btn");
            Callout::danger()
                .role("alert")
                .title("Update check failed")
                .description(message.clone())
                .action(retry_btn)
                .build(k)
                .key("updates-status-error")
        }
    }
}

fn status_action_card(
    key: &'static str,
    lead: El,
    message: &'static str,
    button_label: &'static str,
    button_key: &'static str,
    theme: &UsineTheme,
) -> El {
    let check_btn = Button::new(button_label)
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .on_press(|s: &mut AppState| s.send(AppCommand::CheckForUpdates))
        .build(&theme.kit)
        .shrink_by(0.0)
        .key(button_key);

    panel_card(row(), theme)
        .key(key)
        .w_full()
        .padding(12.0)
        .gap(12.0)
        .center_y()
        .justify_between()
        .child(
            row()
                .gap(8.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(lead)
                .child(
                    text(message)
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.text)
                        .wrap_anywhere()
                        .shrink()
                        .min_w(0.0),
                ),
        )
        .child(check_btn)
}

fn channel_section(state: &AppState, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    let active = state.updater.active_channel;
    let channel_switch = SwitchRow::new(
        PRE_RELEASE_LABEL,
        active == UpdateChannel::Next,
        ids::UPDATE_CHANNEL_TOGGLE,
    )
    .disabled(!state.updater.supports_channel_switch())
    .build(theme)
    .key("updates-channel-switch");
    let mut section = standard_card(theme)
        .key("updates-channel-section")
        .child(channel_switch);

    if let Some(target) = state
        .updater
        .pending_channel_switch
        .filter(|target| *target != active)
    {
        let confirm_btn = Button::new("Confirm switch")
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut AppState| s.send(AppCommand::ConfirmUpdateChannelSwitch))
            .build(k)
            .key("updates-channel-confirm-btn");
        let cancel_btn = Button::new("Cancel")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut AppState| {
                s.updater.pending_channel_switch = None;
                s.send(AppCommand::CancelUpdateChannelSwitch);
            })
            .build(k)
            .key("updates-channel-cancel-btn");

        let confirm = Callout::warning()
            .role("note")
            .title(format!("Switch to {} channel?", target.label()))
            .description(format!(
                "Downloads and installs the current {} release.",
                target.label(),
            ))
            .action(confirm_btn)
            .action(cancel_btn)
            .build(k)
            .key("updates-channel-confirm");
        section = section.child(confirm);
    }

    section
}

fn release_notes_button(url: &str, theme: &UsineTheme) -> El {
    let owned = url.to_owned();
    Button::new("Release notes")
        .icon(&icons::EXTERNAL)
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            open_external_url(s, &owned, tx);
        })
        .build(&theme.kit)
        .key("updates-release-notes-btn")
}

/// Formats a version compactly for progress readouts (`0.10.1-next.901.gcfdb0ee.1.1` -> `v0.10.1-next.901`).
fn compact_version_tag(version: &str) -> String {
    let trimmed = version.trim();
    let stripped = trimmed.strip_prefix(['v', 'V']).unwrap_or(trimmed);
    let compact = if let Some((base, pre)) = stripped.split_once("-next.") {
        let build = pre.split('.').next().unwrap_or(pre);
        format!("{base}-next.{build}")
    } else {
        stripped.to_owned()
    };
    format!("v{compact}")
}

/// Formats an ultra-compact version label for the narrow 188px minimum sidebar footer.
fn sidebar_version_tag(version: &str) -> String {
    let trimmed = version.trim();
    let stripped = trimmed.strip_prefix(['v', 'V']).unwrap_or(trimmed);
    if let Some((_, pre)) = stripped.split_once("-next.") {
        let build = pre.split('.').next().unwrap_or(pre);
        format!("next.{build}")
    } else {
        format!("v{stripped}")
    }
}

fn format_bytes_mb(bytes: u64) -> String {
    let mb = bytes as f64 / (1024.0 * 1024.0);
    format!("{mb:.1} MB")
}

fn format_download_progress(downloaded: u64, total: u64) -> String {
    if total > 0 {
        format!(
            "{} / {}",
            format_bytes_mb(downloaded),
            format_bytes_mb(total)
        )
    } else {
        format_bytes_mb(downloaded)
    }
}

fn format_checked_at(iso: &str, deterministic: bool) -> String {
    let Ok(parsed) = DateTime::parse_from_rfc3339(iso) else {
        return iso.to_owned();
    };
    if deterministic {
        parsed.format("%Y-%m-%d %H:%M UTC").to_string()
    } else {
        parsed
            .with_timezone(&Local)
            .format("%Y-%m-%d %H:%M")
            .to_string()
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::rune_json::Value;
    use rune::{Cursor, Env, Key, KeyEvent, Runtime, TextEdit, Tx};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{PermissionGrant, PermissionScope};
    use usine_rune_core::commands::{AppCommand, BackendEvent};
    use usine_rune_core::updater::{
        InstallSource, MachineState, PolicyDecision, Target, UpdateDecision, UpdaterEvent,
        UpdaterSnapshot, UpdaterStatus, step,
    };
    use usine_rune_core::version_gate::{UpdateChannel, VersionGateState};

    use super::HELD_LABEL;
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
                        notes_url: Some("https://github.com/basaltbytes/usine/releases/tag/v0.11.0".to_owned()),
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
                        notes_url: Some("https://github.com/basaltbytes/usine/releases/tag/v0.11.0".to_owned()),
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
                        reason: "Move Usine.app to Applications to enable automatic updates.".to_owned(),
                    },
                    UpdaterStatus::DownloadRequired {
                        version: "0.11.0".to_owned(),
                        download_url: "https://github.com/basaltbytes/usine/releases/download/v0.11.0/Usine.dmg".to_owned(),
                        notes_url: Some("https://github.com/basaltbytes/usine/releases/tag/v0.11.0".to_owned()),
                        reason: "Move Usine.app to Applications to enable automatic updates.".to_owned(),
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
                        notes_url: Some("https://github.com/basaltbytes/usine/releases/tag/v0.11.0".to_owned()),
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

    /// Catches a badge that still asks for a restart, one that opens another page, an update window
    /// that no longer installs the update, and an upgrade that the app starts by itself.
    #[test]
    fn a_held_update_leads_to_the_upgrade_page_and_still_installs_by_hand() {
        let direct = |status| UpdaterSnapshot {
            held: true,
            ..sample_snapshot(InstallSource::DirectAutoUpdate, status)
        };
        let version = || "0.11.0".to_owned();
        let available = direct(UpdaterStatus::UpdateAvailable {
            version: version(),
            notes_url: None,
            required: false,
            is_channel_switch: false,
        });
        let staged = direct(UpdaterStatus::ReadyToRestart {
            version: version(),
            notes_url: None,
            is_channel_switch: false,
        });
        for (snapshot, button) in [
            (available, "updates-download-btn"),
            (staged, "updates-restart-btn"),
        ] {
            let (mut rt, mut rx) = overview_runtime();
            rt.state.updater = snapshot.clone();
            rt.invalidate();
            rt.settle_all();
            rt.frame(1.0 / 60.0);
            let texts = collect_text(&rt);
            assert!(texts.iter().any(|text| text == HELD_LABEL));
            assert!(!texts.iter().any(|text| text == "Ready" || text == "New"));
            assert_a11y_clean(&rt, button);
            rt.click("sidebar-update-held");
            assert_eq!(rt.state.route, Route::InstanceSettings);

            show(&mut rt, snapshot);
            let line = "This instance needs an upgrade before this version can connect to it.";
            assert!(collect_text(&rt).iter().any(|text| text == line));
            rt.click(button);
            let sent: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
            let sends = |wanted: fn(&AppCommand) -> bool| sent.iter().any(wanted);
            // The app asks before a restart that interrupts the runs of this scene.
            assert!(sends(|c| matches!(c, AppCommand::DownloadUpdate)) || rt.state.asks_to_quit());
            assert!(!sends(|c| matches!(c, AppCommand::StartUpgrade { .. })));
        }
    }

    /// Catches a badge that does nothing for a member, whom the link to the settings refuses.
    #[test]
    fn the_held_badge_opens_the_same_page_for_a_member() {
        let (mut rt, _rx) = overview_runtime();
        rt.state.session_loaded = true;
        rt.state.session_permissions = vec![PermissionGrant {
            permission: "read".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        }];
        rt.state.updater.held = true;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(!rt.state.is_admin());
        rt.click("sidebar-update-held");
        assert_eq!(rt.state.route, Route::InstanceSettings);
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
}
