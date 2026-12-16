//! Shell-level confirmation dialogs: entity leave guard, plugin operations, and sign-out.

use rune::{El, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, PendingEditorLeave};
use crate::theme::UsineTheme;
use crate::ui::connections;

pub(super) fn mount_entity_leave_guard_dialog(
    state: &AppState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(pending) = state.entity_editor.leave_guard.clone() else {
        return;
    };

    let footer = row()
        .gap(8.0)
        .child(
            Button::new("Stay")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.entity_editor.leave_guard = None)
                .build(&theme.kit)
                .key("entity-leave-guard-stay-btn"),
        )
        .child(
            Button::new("Discard & leave")
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Regular)
                .on_press(move |s: &mut AppState| {
                    s.entity_editor.dirty = false;
                    s.entity_editor.leave_guard = None;
                    match pending.clone() {
                        PendingEditorLeave::Route(route) => s.navigate(route),
                        PendingEditorLeave::ConnectionSwitch(switch) => {
                            s.execute_connection_switch(switch);
                        }
                    }
                })
                .build(&theme.kit)
                .key("entity-leave-guard-discard-btn"),
        );

    Dialog::new("entity-leave-guard-dialog", "Unsaved changes")
        .open(true)
        .width(420.0)
        .fit()
        .body_padded(true)
        .on_close(|s: &mut AppState| s.entity_editor.leave_guard = None)
        .child(
            text("You have unsaved configuration changes. Leaving this page will discard them.")
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0)
                .wrap(),
        )
        .footer(footer)
        .build(&theme.kit, overlays);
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

    let code_pill = |val: String| {
        row()
            .px(6.0)
            .py(2.0)
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.surface0)
            .border(1.0, theme.colors.border_subtle)
            .shrink()
            .min_w(0.0)
            .max_w(340.0)
            .child(
                text(val)
                    .font(theme.mono_sm())
                    .color(theme.colors.text)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            )
    };
    let mut prompt_line = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            text("Run operation")
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0),
        )
        .child(code_pill(pending.operation.clone()));
    if let Some(repo) = &pending.repository {
        prompt_line = prompt_line
            .child(
                text("on")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.subtext0),
            )
            .child(code_pill(repo.clone()));
    }
    prompt_line = prompt_line.child(
        text("?")
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0),
    );

    let footer = row()
        .gap(8.0)
        .flex_wrap()
        .child(
            Button::new("Cancel")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.pending_operation_confirm = None)
                .build(&theme.kit)
                .key("operation-confirm-cancel-btn"),
        )
        .child(
            Button::new(confirm_label)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(move |s: &mut AppState| {
                    s.pending_operation_confirm = None;
                    s.send(AppCommand::CallOperation {
                        operation: pending.operation.clone(),
                        parameters: pending.parameters.clone(),
                        repository: pending.repository.clone(),
                        label: pending.label.clone(),
                    });
                })
                .build(&theme.kit)
                .key("operation-confirm-submit-btn"),
        );

    Dialog::new("operation-confirm-dialog", title)
        .open(true)
        .width(420.0)
        .fit()
        .body_padded(true)
        .on_close(|s: &mut AppState| s.pending_operation_confirm = None)
        .child(prompt_line)
        .footer(footer)
        .build(&theme.kit, overlays);
}

pub(super) fn mount_sign_out_dialog(
    state: &AppState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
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

    let mut footer = row()
        .gap(8.0)
        .flex_wrap()
        .justify_end()
        .child(cancel_btn.build(&theme.kit).key("sign-out-cancel-btn"));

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
        footer = footer.child(disconnect_btn.build(&theme.kit).key("sign-out-local-btn"));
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
    footer = footer.child(confirm_btn.build(&theme.kit).key("sign-out-confirm-btn"));

    let (title, body) = if is_remote {
        (
            "Sign out of remote instance?",
            "Signing out on the server revokes this device's access token right away. Disconnecting locally leaves the token active on the server and closes this session.",
        )
    } else {
        (
            "Sign out?",
            "Sign out of the current session on this usine instance.",
        )
    };

    let mut dialog = Dialog::new("sign-out-confirm-dialog", title)
        .open(true)
        .width(480.0)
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
                .color(theme.colors.subtext0)
                .wrap(),
        );
    if is_remote && let Some(tok) = &state.current_device_token {
        dialog = dialog.child(connections::device_token_metadata_row(tok, state, theme));
    }
    dialog.footer(footer).build(&theme.kit, overlays);
}
