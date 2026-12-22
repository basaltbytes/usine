use super::*;
use crate::commands::ids;
use crate::commands::page::{self, PageButton};
use crate::state::ConversationPanelView;
use crate::ui::components::read::DetailPrefetch;
use crate::ui::stall::NoticeContext;
use rune::Tx;
use usine_rune_core::api::types::{Action, Can};
use usine_rune_core::commands::InterveneKind;

/// A dedicated button replaces the matching notice operation and honors both permission checks.
/// `command` is the ID and title of the entry, for a button that supplies its command.
pub(super) fn primary_action_button(
    need: &NeedView,
    status: NeedStatus<'_>,
    operations: &mut Vec<Action>,
    command: Option<(&str, &str)>,
    theme: &UsineTheme,
) -> Option<El> {
    let (action, id, name, permission, label, icon) = match need.tag() {
        "ApprovalNeed" => (
            NeedAction::Approve(need.run_id()?.to_owned()),
            ids::NEED_APPROVE,
            "usine.approve",
            need.can_entry("approve"),
            "Approve",
            &icons::CHECK,
        ),
        "CycleBudgetNeed" => (
            NeedAction::Reset(need.ask_id()?.to_owned()),
            ids::NEED_RESET_BUDGET,
            "usine.reset_cycle_budget",
            need.can_entry("resetCycleBudget"),
            "Reset cycle budget",
            &icons::REFRESH,
        ),
        _ => return None,
    };
    let mut page_command = None;
    let mut permission = permission.unwrap_or_else(Can::denied);
    operations.retain(|action| {
        if let Action::Operation {
            operation,
            can,
            label,
            ..
        } = action
            && operation == name
        {
            page_command =
                command.map(|(need, title)| (id.clone().on(need), format!("{label} · {title}")));
            if !can.allowed && (permission.allowed || permission.reason.is_none()) {
                permission = can.clone();
            }
            return false;
        }
        true
    });
    let mut button = Button::new(if status.pending() == Some(&action) {
        action.label()
    } else {
        label
    })
    .icon(icon)
    .variant(ButtonVariant::Contrast)
    .control_size(ControlSize::Small);
    let enabled = !status.busy() && permission.allowed;
    let handler = move |s: &mut AppState| s.start_need_action(action.clone());
    button = if let Some((command, title)) = page_command {
        page::denied(command.clone(), &title, &permission);
        button.page_action(command, title, enabled, handler)
    } else if enabled {
        button.on_press(handler)
    } else {
        button.disabled(true)
    };
    if !permission.allowed
        && let Some(reason) = permission.reason_plain()
    {
        button = button.help(reason);
    }
    Some(button.build(&theme.kit))
}

pub(super) fn open_run_button(button: Button, run_id: &str, busy: bool, theme: &UsineTheme) -> El {
    let button = button
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small);
    if busy {
        return button.disabled(true).build(&theme.kit);
    }
    let id = run_id.to_owned();
    button
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::RUN_OPEN.on(id.as_str()), tx);
        })
        .build(&theme.kit)
        .prefetch_run(run_id)
}

pub(super) fn build_active_need_actions(
    need: &NeedView,
    state: &AppState,
    prefix: &str,
    title: &str,
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let mut actions = row().gap(6.0).center_y().flex_wrap();
    let need_id = if need.id().is_empty() {
        need.attention_id()
    } else {
        need.id().to_owned()
    };
    let attention_id = need.attention_id();
    let revision = need.attention_revision();
    let can_dismiss = need.can_dismiss();
    let tag = need.tag();
    let mut notice_actions = need.actions();
    let status = state.need_status(need);
    let pending = status.pending();
    let busy = status.busy();
    let command = (!busy && page::collecting()).then_some((need_id.as_str(), title));
    let button = |label: &str| Button::new(label.to_owned()).disabled(busy);

    if let Some((run, attempt, target)) = need.background_wait_target() {
        let run_id = run.to_owned();
        let attempt_id = attempt.to_owned();
        actions = actions.child(
            button("Return the answer now")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    s.send(AppCommand::Intervene {
                        run_id: run_id.clone(),
                        attempt_id: attempt_id.clone(),
                        target: Some(target.clone()),
                        action: InterveneKind::ReturnAnswer,
                    });
                })
                .build(&theme.kit)
                .key(format!("{prefix}-return-answer-{need_id}")),
        );
    }

    match tag {
        "PermissionRequestNeed" => {
            if let Some(id) = need.conversation() {
                let conversation = id.to_owned();
                actions = actions.child(
                    button("Open conversation")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.open_conversation_panel(ConversationPanelView::Thread(
                                conversation.clone(),
                            ));
                        })
                        .build(&theme.kit)
                        .key(format!("{prefix}-open-conversation-{need_id}")),
                );
            }
        }
        "ApprovalNeed" => {
            let confirming = if compact {
                state.tray_confirm_cancel.as_deref() == Some(need_id.as_str())
            } else {
                state.overview_confirm_cancel.as_deref() == Some(need_id.as_str())
            };
            if busy || confirming {
                page::busy(ids::NEED_APPROVE.on(&need_id));
                page::busy(ids::NEED_CANCEL.on(&need_id));
            }
            if !busy
                && confirming
                && let Some(run_id) = need.run_id()
            {
                let rid = run_id.to_owned();
                actions = actions
                    .child(
                        button("Confirm cancel")
                            .icon(&icons::CLOSE)
                            .variant(ButtonVariant::Danger)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                if compact {
                                    s.tray_confirm_cancel = None;
                                } else {
                                    s.overview_confirm_cancel = None;
                                }
                                s.start_need_action(NeedAction::Cancel(rid.clone()));
                            })
                            .build(&theme.kit)
                            .key(format!("{prefix}-confirm-cancel-{need_id}")),
                    )
                    .child(
                        button("Keep running")
                            .variant(ButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                if compact {
                                    s.tray_confirm_cancel = None;
                                } else {
                                    s.overview_confirm_cancel = None;
                                }
                            })
                            .build(&theme.kit)
                            .key(format!("{prefix}-keep-running-{need_id}")),
                    );
                return actions;
            }

            if let Some(approve) =
                primary_action_button(need, status, &mut notice_actions, command, theme)
            {
                actions = actions.child(approve.key(format!("{prefix}-approve-{need_id}")));
            }
            if let Some(run_id) = need.run_id() {
                let nid_cancel = need_id.clone();
                let cancel_title = format!("Cancel run · {title}");
                let cancel = ids::NEED_CANCEL.on(&need_id);
                let can_cancel = !busy
                    && page::permitted(
                        cancel.clone(),
                        &cancel_title,
                        need.can_entry("cancel").as_ref(),
                    );
                actions = actions
                    .child(
                        open_run_button(Button::new("Open run"), run_id, busy, theme)
                            .key(format!("{prefix}-open-run-{need_id}")),
                    )
                    .child(
                        button(
                            pending
                                .filter(|action| matches!(action, NeedAction::Cancel(_)))
                                .map_or("Cancel run", NeedAction::label),
                        )
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .page_action(cancel, cancel_title, can_cancel, move |s: &mut AppState| {
                            if compact {
                                s.tray_confirm_cancel = Some(nid_cancel.clone());
                            } else {
                                s.overview_confirm_cancel = Some(nid_cancel.clone());
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("{prefix}-cancel-run-{need_id}")),
                    );
            }
        }
        "CycleBudgetNeed" => {
            if busy {
                page::busy(ids::NEED_RESET_BUDGET.on(&need_id));
            }
            if let Some(reset) =
                primary_action_button(need, status, &mut notice_actions, command, theme)
            {
                actions = actions.child(reset.key(format!("{prefix}-reset-budget-{need_id}")));
            }
        }
        "RunFailureNeed" => {
            if let Some(run_id) = need.run_id() {
                if need.can_entry("retry").is_some_and(|can| can.allowed) {
                    let rid = run_id.to_owned();
                    actions = actions.child(
                        button(
                            pending
                                .filter(|action| {
                                    matches!(
                                        action,
                                        NeedAction::Retry(_) | NeedAction::RetryWithCurrentAgent(_)
                                    )
                                })
                                .map_or("Retry", NeedAction::label),
                        )
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .page_action(
                            ids::NEED_RETRY.on(&need_id),
                            format!("Retry · {title}"),
                            !busy,
                            move |s| s.start_need_action(NeedAction::Retry(rid.clone())),
                        )
                        .build(&theme.kit)
                        .key(format!("{prefix}-retry-{need_id}")),
                    );
                }
                if let Some((attempt_id, outcomes)) = need.outcome_pick() {
                    for (o_idx, outcome) in outcomes.into_iter().enumerate() {
                        let rid = run_id.to_owned();
                        let aid = attempt_id.to_owned();
                        actions = actions.child(
                            Button::new(format!("Pick: {outcome}"))
                                .variant(ButtonVariant::Neutral)
                                .control_size(ControlSize::Small)
                                .page_action(
                                    ids::NEED_PICK_OUTCOME.on(format!("{outcome}/{need_id}")),
                                    format!("Pick: {outcome} · {title}"),
                                    !busy,
                                    move |s| {
                                        s.start_run_action(
                                            &rid,
                                            RunActionKind::PickOutcome {
                                                attempt_id: aid.clone(),
                                                outcome: outcome.clone(),
                                            },
                                            "Picking outcome…",
                                        );
                                    },
                                )
                                .build(&theme.kit)
                                .key(format!("{prefix}-pick-{need_id}-{o_idx}")),
                        );
                    }
                }
                if let Some(ci_attempt) = need.unfinished_ci_attempt_id() {
                    let rid = run_id.to_owned();
                    let aid = ci_attempt.to_owned();
                    actions = actions.child(
                        button("Apply CI labels")
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .page_action(
                                ids::NEED_APPLY_CI_LABELS.on(&need_id),
                                format!("Apply CI labels · {title}"),
                                !busy,
                                move |s| {
                                    s.start_run_action(
                                        &rid,
                                        RunActionKind::ApplyCiLabels {
                                            attempt_id: aid.clone(),
                                        },
                                        "Applying CI labels…",
                                    );
                                },
                            )
                            .build(&theme.kit)
                            .key(format!("{prefix}-ci-{need_id}")),
                    );
                }

                actions = actions.child(
                    open_run_button(Button::new("Open run"), run_id, busy, theme)
                        .key(format!("{prefix}-open-run-{need_id}")),
                );

                if let Some((fix_run_id, _)) = need.fix_run() {
                    actions = actions.child(
                        open_run_button(Button::new("Open fix run"), fix_run_id, busy, theme)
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
                let target_worker = worker.to_owned();
                actions = actions.child(
                    button("Open worker")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                            if compact {
                                s.notification_tray_open = false;
                            }
                            s.follow_link(ids::WORKER_OPEN.on(target_worker.as_str()), tx);
                        })
                        .build(&theme.kit)
                        .key(format!("{prefix}-open-worker-{need_id}")),
                );
            }
        }
        "UnresponsiveWorkerNeed" => {
            if state.shows_view(OperatorView::Configuration)
                && state.is_admin()
                && let Some(worker) = need.worker_name()
            {
                let target_worker = worker.to_owned();
                actions = actions.child(
                    button("Open worker")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                            if compact {
                                s.notification_tray_open = false;
                            }
                            s.follow_link(ids::WORKER_OPEN.on(target_worker.as_str()), tx);
                        })
                        .build(&theme.kit)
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
                actions = actions.child(
                    open_run_button(Button::new(label).help(full_tip), &att.run_id, busy, theme)
                        .key(format!("{prefix}-attempt-{need_id}-{}", att.attempt_id)),
                );
            }
        }
        "UpgradeDrainNeed" => {
            if state.shows_view(OperatorView::Configuration) && state.is_admin() {
                actions = actions.child(
                    button("Settings")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                            if compact {
                                s.notification_tray_open = false;
                            }
                            s.follow_link(ids::NAV_SETTINGS, tx);
                        })
                        .build(&theme.kit)
                        .key(format!("{prefix}-open-settings-{need_id}")),
                );
            }
        }
        "UnconfiguredWorkerNeed" => {
            if state.is_admin()
                && let Some(worker) = need.worker_name()
            {
                let target_worker = worker.to_owned();
                let running = need.running_count().unwrap_or(0);
                let discarding = state.workers_ui.discarding.contains(worker);
                let enabled = running == 0 && !discarding && !busy;
                let mut discard_btn = Button::new(if discarding {
                    "Discarding…"
                } else {
                    "Discard leftovers"
                })
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Small)
                .page_action(
                    ids::NEED_DISCARD_LEFTOVERS.on(&need_id),
                    format!("Discard leftovers · {title}"),
                    enabled,
                    move |s| {
                        s.workers_ui.discard_errors.remove(&target_worker);
                        s.workers_ui.discarding.insert(target_worker.clone());
                        s.send(AppCommand::DiscardWorkerLeftovers {
                            worker: target_worker.clone(),
                        });
                    },
                );
                if running > 0 {
                    discard_btn = discard_btn
                        .help("Wait for running attempts on this worker to finish first");
                }
                actions = actions.child(
                    discard_btn
                        .build(&theme.kit)
                        .key(format!("{prefix}-discard-leftovers-{need_id}")),
                );
            }
        }
        _ => {
            if let Some(run_id) = need.run_id() {
                actions = actions.child(
                    open_run_button(Button::new("Open run"), run_id, busy, theme)
                        .key(format!("{prefix}-open-run-{need_id}")),
                );
            }
        }
    }

    for (a_idx, action) in notice_actions.into_iter().enumerate() {
        if let Some(btn) = render_notice_action_button(
            state,
            action,
            format!("{prefix}-notice-action-{need_id}-{a_idx}"),
            ControlSize::Small,
            if busy {
                NoticeContext::Pending
            } else {
                NoticeContext::Need {
                    id: &need_id,
                    title,
                }
            },
            theme,
        ) {
            actions = actions.child(btn);
        }
    }

    actions = actions.children(reading_actions(need, prefix, &need_id, status, theme));

    let dismiss = ids::NEED_DISMISS.on(&need_id);
    let dismiss_title = format!("Dismiss · {title}");
    page::denied(dismiss.clone(), &dismiss_title, &can_dismiss);
    let dismiss_run = need.run_id().map(str::to_owned);
    let mut dismiss_btn = button(
        pending
            .filter(|action| matches!(action, NeedAction::Dismiss { .. }))
            .map_or("Dismiss", NeedAction::label),
    )
    .variant(ButtonVariant::GhostMuted)
    .control_size(ControlSize::Small)
    .page_action(
        dismiss,
        dismiss_title,
        !busy && can_dismiss.allowed,
        move |s| {
            s.start_need_action(NeedAction::Dismiss {
                id: attention_id.clone(),
                revision: revision.clone(),
                run_id: dismiss_run.clone(),
            });
        },
    );
    if let Some(reason) = can_dismiss.reason_plain() {
        dismiss_btn = dismiss_btn.help(reason);
    }
    actions.child(
        dismiss_btn
            .build(&theme.kit)
            .key(format!("{prefix}-dismiss-{need_id}")),
    )
}
