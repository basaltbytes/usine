//! Shell-level dialogs: entity leave guard, plugin operations, sign-out, quitting, and the wait for
//! the local server to stop.

use rune::{El, Tx, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog};
use tracing::info;
use usine_rune_core::commands::AppCommand;

use crate::state::AppState;
use crate::theme::ThemedOverlay;
use crate::theme::UsineTheme;
use crate::ui::components::{dialog_footer, mono_chip};
use crate::ui::connections;

pub(super) fn mount_entity_leave_guard_dialog(
    state: &AppState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(slot) = state.held_editor() else {
        return;
    };

    let footer = dialog_footer(vec![
        Button::new("Stay")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .on_press(move |s: &mut AppState| s.editor_mut(slot).leave_guard = None)
            .build(&theme.kit)
            .key("entity-leave-guard-stay-btn"),
        Button::new("Discard & leave")
            .variant(ButtonVariant::Danger)
            .control_size(ControlSize::Regular)
            .on_press(AppState::discard_and_leave)
            .build(&theme.kit)
            .key("entity-leave-guard-discard-btn"),
    ]);

    Dialog::new("entity-leave-guard-dialog", "Unsaved changes")
        .open(true)
        .fit()
        .body_padded(true)
        .on_close(move |s: &mut AppState| s.editor_mut(slot).leave_guard = None)
        .child(
            text("You have unsaved configuration changes. Leaving this page will discard them.")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap(),
        )
        .footer(footer)
        .mount(theme, overlays);
}

pub(super) fn mount_operation_confirm_dialog(
    state: &AppState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(pending) = state.pending_operation_confirm.clone() else {
        return;
    };
    let title = if pending.label.trim().is_empty() {
        "Confirm operation".to_owned()
    } else {
        pending.label.clone()
    };
    let confirm_label = if pending.label.trim().is_empty() {
        "Confirm".to_owned()
    } else {
        "Run operation".to_owned()
    };

    let mut prompt_line = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            text("Run operation")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted),
        )
        .child(mono_chip(&pending.operation, theme));
    if let Some(repo) = &pending.repository {
        prompt_line = prompt_line
            .child(
                text("on")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text_muted),
            )
            .child(mono_chip(repo, theme));
    }
    prompt_line = prompt_line.child(
        text("?")
            .font(theme.kit.ty.ui)
            .color(theme.colors.text_muted),
    );

    let footer = dialog_footer(vec![
        Button::new("Cancel")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| s.pending_operation_confirm = None)
            .build(&theme.kit)
            .key("operation-confirm-cancel-btn"),
        Button::new(confirm_label)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .on_press(move |s: &mut AppState| {
                if let Some(call) = s.pending_operation_confirm.take() {
                    s.call_operation(call);
                }
            })
            .build(&theme.kit)
            .key("operation-confirm-submit-btn"),
    ]);

    Dialog::new("operation-confirm-dialog", title)
        .open(true)
        .fit()
        .body_padded(true)
        .on_close(|s: &mut AppState| s.pending_operation_confirm = None)
        .child(prompt_line)
        .footer(footer)
        .mount(theme, overlays);
}

pub(super) fn mount_sign_out_dialog(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.sign_out_confirm_open {
        return;
    }

    let is_remote = state.server.remote_origin.is_some();
    let busy = state.signing_out;

    let mut cancel_btn = Button::new("Cancel")
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .disabled(busy);
    if !busy {
        cancel_btn = cancel_btn.on_press(|s: &mut AppState| s.sign_out_confirm_open = false);
    }

    let mut footer_buttons = vec![cancel_btn.build(&theme.kit).key("sign-out-cancel-btn")];

    if is_remote {
        let mut disconnect_btn = Button::new("Disconnect")
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Regular)
            .disabled(busy);
        if !busy {
            disconnect_btn = disconnect_btn.on_press(|s: &mut AppState| {
                s.signing_out = true;
                s.send(AppCommand::SignOut {
                    revoke_remote: false,
                });
            });
        }
        footer_buttons.push(disconnect_btn.build(&theme.kit).key("sign-out-local-btn"));
    }

    let confirm_label = if is_remote {
        "Sign out & revoke"
    } else {
        "Sign out"
    };
    let mut confirm_btn = Button::new(confirm_label)
        .variant(ButtonVariant::Danger)
        .control_size(ControlSize::Regular)
        .disabled(busy);
    if !busy {
        confirm_btn = confirm_btn.on_press(|s: &mut AppState| {
            s.signing_out = true;
            s.send(AppCommand::SignOut {
                revoke_remote: true,
            });
        });
    }
    footer_buttons.push(confirm_btn.build(&theme.kit).key("sign-out-confirm-btn"));
    let footer = dialog_footer(footer_buttons);

    let (title, body) = if is_remote {
        (
            "Sign out of remote instance?",
            "Signing out revokes this device's access token. Disconnecting keeps it active on the server.",
        )
    } else {
        (
            "Sign out?",
            "You'll need to sign in again to use this instance.",
        )
    };

    let mut dialog = Dialog::new("sign-out-confirm-dialog", title)
        .open(true)
        .fit()
        .body_padded(true)
        .on_close(|s: &mut AppState| {
            if !s.signing_out {
                s.sign_out_confirm_open = false;
            }
        })
        .child(
            text(body)
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap(),
        );
    if is_remote && let Some(tok) = &state.current_device_token {
        dialog = dialog.child(connections::device_token_metadata_row(tok, state, theme));
    }
    dialog.footer(footer).mount(theme, overlays);
}

pub(super) fn mount_quit_dialog(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.asks_to_quit() {
        return;
    }
    let body = match state.running_total() {
        1 => "1 run is in progress on this computer. It continues when you open usine again."
            .to_owned(),
        runs => format!(
            "{runs} runs are in progress on this computer. They continue when you open usine again."
        ),
    };
    let footer = dialog_footer(vec![
        Button::new("Cancel")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .on_press(AppState::stay)
            .build(&theme.kit)
            // A key press that was meant for another window doesn't quit.
            .autofocus()
            .key("quit-cancel-btn"),
        Button::new("Quit")
            .variant(ButtonVariant::Danger)
            .control_size(ControlSize::Regular)
            .on_press_tx(|_: &mut AppState, tx: &mut Tx| {
                info!("Quitting while runs are in progress");
                tx.quit();
            })
            .build(&theme.kit)
            .key("quit-confirm-btn"),
    ]);
    Dialog::new("quit-confirm", "Quit usine?")
        .open(true)
        .fit()
        .body_padded(true)
        .on_close(AppState::stay)
        .child(
            text(body)
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap(),
        )
        .footer(footer)
        .mount(theme, overlays);
}

/// Covers the window while the local server hands its attempts over. Only the server or the
/// operator's skip ends the wait, so the dialog has no other way out.
pub(super) fn mount_server_stop_dialog(
    state: &AppState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    if !state.stops_server() {
        return;
    }
    let (title, skip_label) = if state.quitting() {
        ("Quitting usine…", "Quit now")
    } else {
        ("Stopping the local server…", "Stop now")
    };
    let skipped = state.skips_handover();
    let body = if skipped {
        "The local server skips the wait and closes."
    } else {
        "The local server finishes the short steps of its runs first, for 5 minutes at most. If you \
         don't wait, the steps in progress are interrupted. The runs continue when you open this \
         folder in usine again."
    };
    let mut skip_btn = Button::new(skip_label)
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .disabled(skipped);
    if !skipped {
        skip_btn = skip_btn.on_press(AppState::skip_handover);
    }
    Dialog::new("server-stop", title)
        .open(true)
        .fit()
        .body_padded(true)
        .child(
            text(body)
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap(),
        )
        .footer(dialog_footer(vec![
            skip_btn.build(&theme.kit).key("server-stop-skip-btn"),
        ]))
        .mount(theme, overlays);
}
