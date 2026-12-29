use super::*;
use crate::commands::page::{self, PageButton};
use crate::commands::{CommandCall, OpensPage, ids};
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::with_shortcut_help;
use crate::ui::stall::{NoticeContext, render_notice_action_button};
use rune::Tx;
use usine_rune_core::api::types::Can;

/// The buttons of an entry's notice, in the server's order. The key of each ends with its index.
pub(super) fn notice_buttons(
    need: &NeedView,
    state: &AppState,
    key: &str,
    context: NoticeContext<'_>,
    theme: &UsineTheme,
) -> impl Iterator<Item = El> {
    let variant = if need.tag() == "ApprovalNeed" {
        ButtonVariant::Contrast
    } else {
        ButtonVariant::Outline
    };
    let actions = need.actions().into_iter().enumerate();
    actions.filter_map(move |(idx, action)| {
        let key = format!("{key}-{idx}");
        render_notice_action_button(state, action, key, context, variant, theme)
    })
}

pub(super) fn open_run_button(
    button: Button,
    run_id: &str,
    busy: bool,
    compact: bool,
    theme: &UsineTheme,
) -> El {
    if busy {
        return button
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .disabled(true)
            .build(&theme.kit);
    }
    open_page_button(button, ids::RUN_OPEN.on(run_id), compact, theme).prefetch_run(run_id)
}

/// A button that opens a page. In the tray, which is `compact`, it closes the tray too, unless the
/// page opens in a normal tab.
fn open_page_button(
    button: Button,
    page: impl Into<CommandCall>,
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let page = page.into();
    button
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .on_press_tx({
            let page = page.clone();
            move |s: &mut AppState, tx: &mut Tx| {
                if !compact {
                    s.follow_link(page.clone(), tx);
                    return;
                }
                if !s.asks_for_tab(tx) {
                    s.notification_tray_open = false;
                }
                s.follow_link_beside(page.clone(), tx);
            }
        })
        .build(&theme.kit)
        .opens_page(page)
}

/// Whether an entry asks whether to cancel its run, on Overview or in the notification tray.
pub(crate) fn asks_to_confirm(state: &AppState) -> bool {
    let asked = [&state.overview_confirm_cancel, &state.tray_confirm_cancel];
    let needs = state.overview.as_ref().map_or(&[][..], |o| o.needs_you());
    let mut asked = asked.into_iter().flatten();
    asked.any(|id| needs.iter().any(|need| asks_to_cancel(need, id)))
}

/// Whether Overview, the notification tray, or the dialog of **Cancel run…** asks whether to cancel
/// the run of `need`, or does so once the window shows again. A dismissed entry never asks, because
/// it has no answers to press.
pub(crate) fn asks_to_cancel_run_of(state: &AppState, need: &NeedView) -> bool {
    let dialog = state.cancel_run_confirm.as_ref();
    if dialog.is_some_and(|confirm| need.run_id() == Some(confirm.run_id.as_str())) {
        return true;
    }
    let asked = [&state.overview_confirm_cancel, &state.tray_confirm_cancel];
    let mut asked = asked.into_iter().flatten();
    asked.any(|id| asks_to_cancel(need, id)) && state.active_need(&need_key(need)).is_some()
}

fn asks_to_cancel(need: &NeedView, asked: &str) -> bool {
    need.tag() == "ApprovalNeed" && need_key(need) == asked
}

/// The actions of an entry, or the two answers while it asks whether to cancel its run.
pub(super) fn build_active_need_actions(
    need: &NeedView,
    state: &AppState,
    prefix: &str,
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let need_id = need_key(need);
    let asked = if compact {
        &state.tray_confirm_cancel
    } else {
        &state.overview_confirm_cancel
    };
    let asks = asked.as_deref().is_some_and(|id| asks_to_cancel(need, id));
    let busy = state.need_status(need).busy();
    let held = busy || asks_to_cancel_run_of(state, need);
    // Built while it asks too, to supply the commands that wait for the answer.
    let actions = need_actions(need, state, prefix, compact, held, theme);
    match need.run_id() {
        Some(run_id) if asks && !busy => {
            confirm_cancel_actions(run_id, &need_id, prefix, compact, theme)
        }
        _ => actions,
    }
}

fn confirm_cancel_actions(
    run_id: &str,
    need_id: &str,
    prefix: &str,
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let answered = move |s: &mut AppState| {
        if compact {
            s.tray_confirm_cancel = None;
        } else {
            s.overview_confirm_cancel = None;
        }
    };
    let rid = run_id.to_owned();
    row()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            Button::new("Confirm cancel")
                .icon(&icons::CLOSE)
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    answered(s);
                    s.start_need_action(NeedAction::Cancel(rid.clone()));
                })
                .build(&theme.kit)
                .key(format!("{prefix}-confirm-cancel-{need_id}")),
        )
        .child(
            Button::new("Keep running")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(answered)
                .build(&theme.kit)
                .key(format!("{prefix}-keep-running-{need_id}")),
        )
}

fn need_actions(
    need: &NeedView,
    state: &AppState,
    prefix: &str,
    compact: bool,
    held: bool,
    theme: &UsineTheme,
) -> El {
    let mut actions = row().gap(6.0).center_y().flex_wrap();
    let need_id = need_key(need);
    let subject = command_subject(need);
    let attention_id = need.attention_id();
    let revision = need.attention_revision();
    let can_dismiss = need.can_dismiss();
    let status = state.need_status(need);
    let pending = status.pending();
    let button = |label: &str| Button::new(label.to_owned()).disabled(held);

    if let Some((run, attempt, target)) = need.background_wait_target() {
        let answer = NeedAction::ReturnAnswer {
            run_id: run.to_owned(),
            attempt_id: attempt.to_owned(),
            target,
        };
        let label = pending
            .filter(|action| **action == answer)
            .map_or("Return the answer now", NeedAction::label);
        actions = actions.child(
            button(label)
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    s.start_need_action(answer.clone());
                })
                .build(&theme.kit)
                .key(format!("{prefix}-return-answer-{need_id}")),
        );
    }

    actions = actions.children(notice_buttons(
        need,
        state,
        &format!("{prefix}-notice-action-{need_id}"),
        NoticeContext::Need {
            id: &need_id,
            subject: &subject,
            held,
        },
        theme,
    ));

    match need.tag() {
        "PermissionRequestNeed" => {
            if let Some(id) = need.conversation() {
                let conversation = id.to_owned();
                actions = actions.child(
                    button("Open conversation")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                            s.follow_link(ids::SUPERVISOR_OPEN.on(conversation.as_str()), tx);
                        })
                        .build(&theme.kit)
                        .key(format!("{prefix}-open-conversation-{need_id}")),
                );
            }
        }
        "ApprovalNeed" => {
            if let Some(run_id) = need.run_id() {
                let nid_cancel = need_id.clone();
                let cancel_title = format!("Cancel run · {subject}");
                let cancel = ids::NEED_CANCEL.on(&need_id);
                let can_cancel = need.can_entry("cancel");
                let takes = page::takes(cancel.clone(), &cancel_title, held, can_cancel.as_ref());
                let mut cancel_btn = button(
                    pending
                        .filter(|action| matches!(action, NeedAction::Cancel(_)))
                        .map_or("Cancel run", NeedAction::label),
                )
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .page_action(
                    cancel,
                    cancel_title,
                    takes,
                    move |s: &mut AppState| {
                        if compact {
                            s.tray_confirm_cancel = Some(nid_cancel.clone());
                        } else {
                            s.overview_confirm_cancel = Some(nid_cancel.clone());
                        }
                    },
                );
                if let Some(reason) = can_cancel.as_ref().and_then(Can::reason_plain) {
                    cancel_btn = cancel_btn.help(reason);
                }
                actions = actions
                    .child(
                        open_run_button(Button::new("Open run"), run_id, held, compact, theme)
                            .key(format!("{prefix}-open-run-{need_id}")),
                    )
                    .child(
                        cancel_btn
                            .build(&theme.kit)
                            .key(format!("{prefix}-cancel-run-{need_id}")),
                    );
            }
        }
        "RunFailureNeed" => {
            if let Some(run_id) = need.run_id() {
                actions = actions.child(
                    open_run_button(Button::new("Open run"), run_id, held, compact, theme)
                        .key(format!("{prefix}-open-run-{need_id}")),
                );

                if let Some((fix_run_id, _)) = need.fix_run() {
                    actions = actions.child(
                        open_run_button(
                            Button::new("Open fix run"),
                            fix_run_id,
                            held,
                            compact,
                            theme,
                        )
                        .key(format!("{prefix}-open-fix-run-{need_id}")),
                    );
                }
            }
        }
        "WorkerQuotaNeed" | "WorkerGatewayNeed" | "WorkerPausedNeed" | "WorkerPreflightNeed" => {
            if state.shows_view(OperatorView::Configuration)
                && state.is_admin()
                && let Some(worker) = need.worker_name()
            {
                actions = actions.child(
                    open_page_button(
                        button("Open worker"),
                        ids::WORKER_OPEN.on(worker),
                        compact,
                        theme,
                    )
                    .key(format!("{prefix}-open-worker-{need_id}")),
                );
            }
        }
        "UnresponsiveWorkerNeed" => {
            if state.shows_view(OperatorView::Configuration)
                && state.is_admin()
                && let Some(worker) = need.worker_name()
            {
                actions = actions.child(
                    open_page_button(
                        button("Open worker"),
                        ids::WORKER_OPEN.on(worker),
                        compact,
                        theme,
                    )
                    .key(format!("{prefix}-open-worker-{need_id}")),
                );
            }
            for att in need.affected_attempts() {
                let full_tip = format!(
                    "{} · {} · attempt {}",
                    att.repository, att.loop_name, att.attempt_number
                );
                let label = format!(
                    "{} · attempt {}",
                    short_loop_name(&att.loop_name),
                    att.attempt_number
                );
                let button = open_run_button(
                    Button::new(label).help(full_tip),
                    &att.run_id,
                    held,
                    compact,
                    theme,
                )
                .key(format!("{prefix}-attempt-{need_id}-{}", att.attempt_id));
                let chord = state.chord(ids::RUN_OPEN.on(att.run_id.as_str()));
                actions = actions.child(with_shortcut_help(button, chord));
            }
        }
        "UpgradeDrainNeed" => {
            if state.shows_view(OperatorView::Configuration) && state.is_admin() {
                actions = actions.child(
                    open_page_button(button("Settings"), ids::NAV_SETTINGS, compact, theme)
                        .key(format!("{prefix}-open-settings-{need_id}")),
                );
            }
        }
        _ => {
            if let Some(run_id) = need.run_id() {
                actions = actions.child(
                    open_run_button(Button::new("Open run"), run_id, held, compact, theme)
                        .key(format!("{prefix}-open-run-{need_id}")),
                );
            }
        }
    }

    actions = actions.child(details_button(need, prefix, &need_id, status, theme));

    let dismiss = ids::NEED_DISMISS.on(&need_id);
    let dismiss_title = format!("Dismiss · {subject}");
    let takes = page::takes(dismiss.clone(), &dismiss_title, held, Some(&can_dismiss));
    // `takes` still lists a permission refusal in the command palette.
    if !can_dismiss.allowed {
        return actions;
    }
    let dismiss_run = need.run_id().map(str::to_owned);
    let dismiss_btn = button(
        pending
            .filter(|action| matches!(action, NeedAction::Dismiss { .. }))
            .map_or("Dismiss", NeedAction::label),
    )
    .variant(ButtonVariant::GhostMuted)
    .control_size(ControlSize::Small)
    .page_action(dismiss, dismiss_title, takes, move |s| {
        s.start_need_action(NeedAction::Dismiss {
            id: attention_id.clone(),
            revision: revision.clone(),
            run_id: dismiss_run.clone(),
        });
    });
    actions.child(
        dismiss_btn
            .build(&theme.kit)
            .key(format!("{prefix}-dismiss-{need_id}")),
    )
}
