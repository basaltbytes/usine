//! Desktop auto-updater entry in the account menu and Updates modal (`#1712`).

#[cfg(test)]
mod tests;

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
