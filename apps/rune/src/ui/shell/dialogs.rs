//! Shell-level dialogs: unsaved edits, plugin operations, sign-out, quitting, and the wait for the
//! local server to stop.

use rune::{El, Tx, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog};
use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::commands::ids;
use crate::menu_bar::QuitTo;
use crate::state::AppState;
use crate::theme::ThemedOverlay;
use crate::theme::UsineTheme;
use crate::ui::components::{dialog_footer, mono_chip};
use crate::ui::connections;

/// Asks before a run is canceled, for the menu of every row that has a run.
pub(super) fn mount_cancel_run_dialog(
    state: &AppState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(confirm) = &state.cancel_run_confirm else {
        return;
    };
    let run_id = confirm.run_id.clone();
    let run = match &confirm.subject {
        Some(subject) => format!("The run on {subject}"),
        None => "The run".to_owned(),
    };
    let footer = dialog_footer(vec![
        Button::new("Keep running")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| s.cancel_run_confirm = None)
            .build(&theme.kit)
            .key("cancel-run-keep-btn"),
        Button::new("Confirm cancel")
            .variant(ButtonVariant::Danger)
            .control_size(ControlSize::Regular)
            .on_press(move |s: &mut AppState| {
                s.cancel_run_confirm = None;
                s.start_run_action(&run_id, RunActionKind::Cancel, "Canceling…");
            })
            .build(&theme.kit)
            .key("cancel-run-confirm-btn"),
    ]);
    Dialog::new(
        "cancel-run-dialog",
        format!("Cancel {}?", confirm.loop_name),
    )
    .open(true)
    .fit()
    .body_padded(true)
    .on_close(|s: &mut AppState| s.cancel_run_confirm = None)
    .child(
        text(format!("{run} stops, including any attempt in progress."))
            .font(theme.kit.ty.ui)
            .color(theme.colors.text_muted)
            .wrap(),
    )
    .footer(footer)
    .mount(theme, overlays);
}

/// The one dialog about unsaved edits, over every page.
pub(crate) fn mount_leave_guard_dialog(
    state: &AppState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    if state.leave_guard.is_none() {
        return;
    }
    let keep = |s: &mut AppState, tx: &mut Tx| {
        s.keep_editing();
        s.sync_workspace(tx);
        tx.instant();
    };

    let footer = dialog_footer(vec![
        Button::new("Keep editing")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .on_press_tx(keep)
            .build(&theme.kit)
            .key("leave-guard-stay-btn"),
        Button::new("Discard")
            .variant(ButtonVariant::Danger)
            .control_size(ControlSize::Regular)
            .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                s.discard_and_leave();
                s.sync_workspace(tx);
                tx.instant();
            })
            .build(&theme.kit)
            .key("leave-guard-discard-btn"),
    ]);

    Dialog::new("leave-guard-dialog", "Discard unsaved changes?")
        .open(true)
        .fit()
        .body_padded(true)
        .on_close(|s: &mut AppState| s.keep_editing())
        .child(
            text("Unsaved changes will be lost.")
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
    let (title, confirm_label) = if pending.label.trim().is_empty() {
        ("Confirm operation".to_owned(), "Confirm".to_owned())
    } else {
        (format!("{}?", pending.label), pending.label.clone())
    };

    let word = |word: &str| {
        text(word.to_owned())
            .font(theme.kit.ty.ui)
            .color(theme.colors.text_muted)
    };
    let mut prompt_line = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(word("Run operation"))
        .child(mono_chip(&pending.operation, theme));
    let parameters = pending.readable_parameters();
    if !parameters.is_empty() {
        let chips = parameters.iter().map(|value| mono_chip(value, theme));
        prompt_line = prompt_line.child(word("with")).children(chips);
    }
    if let Some(repo) = &pending.repository {
        prompt_line = prompt_line.child(word("on")).child(mono_chip(repo, theme));
    }

    let footer = dialog_footer(vec![
        Button::new("Cancel")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| s.pending_operation_confirm = None)
            .build(&theme.kit)
            .key("operation-confirm-cancel-btn"),
        Button::new(confirm_label)
            .variant(ButtonVariant::Danger)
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

/// Asks before the app quits and interrupts what runs on this computer: a conversation of a remote
/// instance, which ends, or the conversations and runs of its server, which continue later.
pub(super) fn mount_quit_dialog(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let Some(to) = state.quit_question() else {
        return;
    };
    let (question, quit) = match to {
        QuitTo::End => ("Quit usine?", "Quit"),
        QuitTo::Update => ("Restart usine?", "Restart"),
    };
    let runs = state.quitting_interrupts_runs().then(|| match state.desk.running.len() {
        1 => "1 run is in progress on this computer. It continues when you open usine again."
            .to_owned(),
        runs => format!(
            "{runs} runs are in progress on this computer. They continue when you open usine again."
        ),
    });
    let linked = state.linked_conversation_runs();
    let local = state.local_conversation_runs();
    let (title, stay) = if linked || local {
        ("A conversation is running on this computer", "Keep running")
    } else {
        (question, "Cancel")
    };
    let conversations = match (linked, local) {
        (true, true) => Some(
            "Quitting stops the conversation of the remote instance. You can run it again later. The \
             one of the local server continues when you open usine again.",
        ),
        (true, false) => Some("Quitting stops it. You can run it again later."),
        (false, true) => Some("It continues when you open usine again."),
        (false, false) => None,
    };
    let conversations = conversations.map(str::to_owned);
    let body: Vec<String> = conversations.into_iter().chain(runs).collect();
    let footer = dialog_footer(vec![
        Button::new(stay)
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                s.run_command(ids::APP_KEEP_RUNNING, tx);
            })
            .build(&theme.kit)
            // A key press that was meant for another window doesn't quit.
            .autofocus()
            .key("quit-cancel-btn"),
        Button::new(quit)
            .variant(ButtonVariant::Danger)
            .control_size(ControlSize::Regular)
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| s.quit_anyway(to, tx))
            .build(&theme.kit)
            .key("quit-confirm-btn"),
    ]);
    Dialog::new("quit-confirm", title)
        .open(true)
        .fit()
        .body_padded(true)
        .on_close(AppState::stay)
        .child(
            text(body.join("\n\n"))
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
    let body = match state.finishing_runs() {
        _ if skipped => None,
        Some(0) => None,
        Some(1) => Some("Finishing the current step of 1 run.".to_owned()),
        Some(runs) => Some(format!("Finishing the current step of {runs} runs.")),
        None => Some("Finishing the current step of the runs in progress.".to_owned()),
    };
    let mut skip_btn = Button::new(skip_label)
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .disabled(skipped);
    if !skipped {
        skip_btn = skip_btn.on_press(AppState::skip_handover);
    }
    let mut dialog = Dialog::new("server-stop", title).open(true).fit();
    if let Some(body) = body {
        dialog = dialog.body_padded(true).child(
            text(body)
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap(),
        );
    }
    dialog
        .footer(dialog_footer(vec![
            skip_btn.build(&theme.kit).key("server-stop-skip-btn"),
        ]))
        .mount(theme, overlays);
}
