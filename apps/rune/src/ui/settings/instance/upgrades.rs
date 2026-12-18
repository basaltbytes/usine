//! Admin-only server release inspection, compare URL formatting, and upgrade scheduling card.

use rune::{El, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize};
use usine_rune_core::api::types::{UpgradeOutcomeView, UpgradeView};
use usine_rune_core::commands::AppCommand;

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{loading_skeleton_panel, open_external_url, usine_mark_running_el};
use crate::ui::settings::editor::{fact_row, field_divider, settings_card, status_pill};

pub(crate) fn release_ref(version: &str) -> String {
    if let Some((_, tail)) = version.rsplit_once("-next.")
        && let Some((seq, sha)) = tail.split_once(".g")
        && !seq.is_empty()
        && seq.chars().all(|c| c.is_ascii_digit())
        && (7..=40).contains(&sha.len())
        && sha.chars().all(|c| c.is_ascii_hexdigit())
    {
        return sha.to_owned();
    }
    format!("@usine/server@{version}")
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub(crate) fn upgrade_compare_url(running: &str, available: &str) -> String {
    let from = percent_encode_component(&release_ref(running));
    let to = percent_encode_component(&release_ref(available));
    format!("https://github.com/basaltbytes/usine/compare/{from}...{to}")
}

fn upgrade_phase_pill(view: &UpgradeView, theme: &UsineTheme) -> El {
    match view.phase.as_str() {
        "waiting" => row()
            .gap(6.0)
            .center_y()
            .child(usine_mark_running_el(12.0, theme))
            .child(status_pill("Waiting for idle", theme.colors.warning, theme)),
        "installing" => row()
            .gap(6.0)
            .center_y()
            .child(usine_mark_running_el(12.0, theme))
            .child(status_pill("Installing", theme.colors.run_active, theme)),
        "failed" => status_pill("Failed", theme.colors.run_failed, theme),
        _ if view.available.is_some() => status_pill("Update available", theme.colors.mauve, theme),
        _ => status_pill("Up to date", theme.colors.run_succeeded, theme),
    }
}

pub(super) fn server_upgrades_card(state: &AppState, theme: &UsineTheme) -> El {
    let ui = &state.upgrade_ui;

    let refresh_btn = Button::new("Check")
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .disabled(ui.loading || !ui.can_check)
        .on_press(|s: &mut AppState| {
            s.upgrade_ui.loading = true;
            s.upgrade_ui.error = None;
            s.send(AppCommand::CheckUpgrade);
        })
        .build(&theme.kit)
        .key("instance-upgrade-refresh");

    let body = if ui.loading && ui.data.is_none() {
        loading_skeleton_panel(
            "Checking server release…",
            "Inspecting current version and upgrade channel.",
            3,
            theme,
        )
    } else if let Some(err) = &ui.error {
        Callout::danger()
            .role("alert")
            .title("Could not load upgrade status")
            .description(err.clone())
            .build(&theme.kit)
            .key("instance-upgrade-error")
    } else if let Some(view) = &ui.data {
        let phase_busy = matches!(view.phase.as_str(), "waiting" | "installing");
        let mut content = col()
            .key("instance-upgrade-content")
            .w_full()
            .gap(12.0)
            .child(
                col()
                    .w_full()
                    .gap(2.0)
                    .child(fact_row(
                        "Running version",
                        text(view.running.clone())
                            .font(theme.mono_sm())
                            .color(theme.colors.text)
                            .truncate()
                            .shrink()
                            .min_w(0.0)
                            .help(view.running.clone()),
                        theme,
                    ))
                    .child(field_divider(theme))
                    .child(fact_row(
                        "Channel",
                        text(view.channel.clone())
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text),
                        theme,
                    ))
                    .child(field_divider(theme))
                    .child(fact_row(
                        "Mode",
                        text(view.mode.clone())
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text),
                        theme,
                    ))
                    .child(field_divider(theme))
                    .child(fact_row("Status", upgrade_phase_pill(view, theme), theme)),
            );

        if !view.supported {
            content = content.child(
                text("App upgrades require a global npm install managed by systemd. Use usine status and usine upgrade for this instance.")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .wrap(),
            );
        } else {
            let status_copy = match view.phase.as_str() {
                "waiting" => {
                    "Waiting for running attempts to finish. No new attempts will start.".to_owned()
                }
                "installing" => {
                    "Installing and restarting. The client will reconnect when the server answers."
                        .to_owned()
                }
                _ if view.mode == "off" => "Upgrade checks are off.".to_owned(),
                _ => match &view.available {
                    Some(ver) => format!("Version {ver} is available."),
                    None => "No newer version is available.".to_owned(),
                },
            };

            let mut status_row = row()
                .w_full()
                .justify_between()
                .center_y()
                .flex_wrap()
                .gap(8.0)
                .child(
                    text(status_copy)
                        .role("status")
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.text)
                        .wrap(),
                );

            if let Some(avail) = &view.available {
                let compare_url = upgrade_compare_url(&view.running, avail);
                status_row = status_row.child(
                    Button::new("View changes")
                        .icon(&icons::EXTERNAL)
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                            open_external_url(s, &compare_url, tx);
                        })
                        .build(&theme.kit)
                        .key("instance-upgrade-compare"),
                );
            }
            content = content.child(status_row);

            if let Some(target) = &view.target {
                content = content.child(
                    text(format!("Requested version: {target}"))
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext1)
                        .truncate()
                        .w_full()
                        .help(target.clone()),
                );
            }

            if view.phase == "waiting" {
                content = content.child(
                    row().child(
                        Button::new("Cancel pending upgrade")
                            .variant(ButtonVariant::Outline)
                            .control_size(ControlSize::Regular)
                            .disabled(ui.busy)
                            .on_press(|s: &mut AppState| {
                                s.upgrade_ui.busy = true;
                                s.upgrade_ui.action_error = None;
                                s.send(AppCommand::CancelUpgrade);
                            })
                            .build(&theme.kit)
                            .key("instance-upgrade-cancel"),
                    ),
                );
            } else if view.available.is_some() && !phase_busy && view.phase != "failed" {
                content = content.child(
                    row()
                        .w_full()
                        .gap(12.0)
                        .flex_wrap()
                        .child(
                            col()
                                .grow(1.0)
                                .shrink()
                                .min_w(240.0)
                                .padding(12.0)
                                .gap(6.0)
                                .radius(theme.kit.radius.sm)
                                .fill(theme.colors.surface0.alpha(0.32))
                                .border(1.0, theme.colors.border_subtle)
                                .child(
                                    Button::new("Upgrade when idle")
                                        .variant(ButtonVariant::Contrast)
                                        .control_size(ControlSize::Regular)
                                        .disabled(ui.busy)
                                        .on_press(|s: &mut AppState| {
                                            s.upgrade_ui.busy = true;
                                            s.upgrade_ui.action_error = None;
                                            s.send(AppCommand::StartUpgrade {
                                                timing: "idle".to_owned(),
                                                version: None,
                                            });
                                        })
                                        .build(&theme.kit)
                                        .key("instance-upgrade-idle"),
                                )
                                .child(
                                    text("Wait for running attempts to finish. No new attempt starts while waiting.")
                                        .font(theme.kit.ty.small)
                                        .color(theme.colors.subtext0)
                                        .wrap(),
                                ),
                        )
                        .child(
                            col()
                                .grow(1.0)
                                .shrink()
                                .min_w(240.0)
                                .padding(12.0)
                                .gap(6.0)
                                .radius(theme.kit.radius.sm)
                                .fill(theme.colors.surface0.alpha(0.32))
                                .border(1.0, theme.colors.border_subtle)
                                .child(
                                    Button::new("Upgrade now")
                                        .variant(ButtonVariant::Outline)
                                        .control_size(ControlSize::Regular)
                                        .disabled(ui.busy)
                                        .on_press(|s: &mut AppState| {
                                            s.upgrade_ui.busy = true;
                                            s.upgrade_ui.action_error = None;
                                            s.send(AppCommand::StartUpgrade {
                                                timing: "now".to_owned(),
                                                version: None,
                                            });
                                        })
                                        .build(&theme.kit)
                                        .key("instance-upgrade-now"),
                                )
                                .child(
                                    text("Restart immediately. Running attempts reattach after the server restarts.")
                                        .font(theme.kit.ty.small)
                                        .color(theme.colors.subtext0)
                                        .wrap(),
                                ),
                        ),
                );
            }
        }

        match &view.outcome {
            Some(UpgradeOutcomeView::RolledBack {
                previous,
                target,
                reason,
                failure_stage,
            }) => {
                content = content.child(
                    Callout::danger()
                        .role("alert")
                        .title(format!("Upgrade to {target} rolled back to {previous}"))
                        .description(format!("{reason} (stage: {failure_stage})"))
                        .build(&theme.kit)
                        .key("instance-upgrade-rolled-back"),
                );
            }
            Some(UpgradeOutcomeView::Failed {
                previous,
                target,
                reason,
            }) => {
                content = content.child(
                    Callout::danger()
                        .role("alert")
                        .title(format!("Upgrade from {previous} to {target} failed"))
                        .description(reason.clone())
                        .build(&theme.kit)
                        .key("instance-upgrade-failed"),
                );
            }
            Some(UpgradeOutcomeView::Good { previous, target }) => {
                content = content.child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .child(icon(&icons::GREEN_CHECK, 14.0).color(theme.colors.run_succeeded))
                        .child(
                            text(format!("Last upgrade succeeded ({previous} -> {target})."))
                                .font(theme.kit.ty.small)
                                .color(theme.colors.subtext1),
                        ),
                );
            }
            Some(UpgradeOutcomeView::Installing { previous, target }) => {
                content = content.child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .child(usine_mark_running_el(14.0, theme))
                        .child(
                            text(format!("Installing {target} (replacing {previous})…"))
                                .font(theme.kit.ty.small)
                                .color(theme.colors.subtext1),
                        ),
                );
            }
            None => {}
        }

        if let Some(msg) = &view.message
            && !msg.trim().is_empty()
        {
            if view.phase == "failed" {
                content = content.child(
                    Callout::danger()
                        .role("alert")
                        .title("Upgrade notice")
                        .description(msg.clone())
                        .build(&theme.kit)
                        .key("instance-upgrade-message-err"),
                );
            } else {
                content = content.child(
                    text(msg.clone())
                        .role("status")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .wrap(),
                );
            }
        }

        if let Some(action_err) = &ui.action_error {
            content = content.child(
                Callout::danger()
                    .role("alert")
                    .title("Upgrade request failed")
                    .description(action_err.clone())
                    .build(&theme.kit)
                    .key("instance-upgrade-action-err"),
            );
        }

        content
    } else {
        text("Upgrade status has not loaded yet.")
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
    };

    settings_card(
        "Server upgrades",
        Some("Inspect the running release and schedule zero-interruption or immediate upgrades."),
        Some(refresh_btn),
        body,
        theme,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Cx, Env, Runtime};
    use tokio::sync::mpsc;
    use usine_rune_core::commands::BackendEvent;

    #[test]
    fn upgrade_check_button_only_requests_a_registry_lookup_when_permitted() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let state = AppState::new("/tmp/usine-upgrade".into(), Some(tx));
        let mut rt = Runtime::new(
            state,
            |s: &AppState, _: &mut Cx<AppState>| server_upgrades_card(s, &s.theme),
            (800.0, 520.0),
            Env::new(true, 1.0),
        );
        for allowed in [false, true] {
            let session = serde_json::from_value(serde_json::json!({
                "can": {"checkUpgrade": {"allowed": allowed}}
            }))
            .unwrap_or_else(|err| panic!("session: {err}"));
            rt.state
                .apply_backend_event(BackendEvent::SessionLoaded(session), &mut Tx::default());
            rt.invalidate();
            rt.frame(0.1);
            rt.settle_all();
            rt.click("instance-upgrade-refresh");
            if allowed {
                assert!(matches!(rx.try_recv(), Ok(AppCommand::CheckUpgrade)));
            } else {
                assert!(rx.try_recv().is_err());
            }
        }
    }
}
