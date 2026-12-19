use super::*;
use crate::state::ConversationPanelView;
use crate::ui::palette::page::{self, PageButton};
use crate::ui::stall::NoticeContext;
use usine_rune_core::api::types::{Action, Can};
use usine_rune_core::commands::InterveneKind;

/// A dedicated button replaces the matching notice operation and honors both permission checks.
fn operation_button(
    button: Button,
    permission: Option<Can>,
    operations: &mut Vec<Action>,
    name: &str,
    page_title: Option<&str>,
    handler: impl Fn(&mut AppState) + 'static,
) -> Button {
    let mut command = None;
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
            command = page_title.map(|title| format!("{label} · {title}"));
            if !can.allowed && (permission.allowed || permission.reason.is_none()) {
                permission = can.clone();
            }
            return false;
        }
        true
    });
    let button = if let Some(reason) = permission.reason_plain() {
        button.help(reason)
    } else {
        button
    };
    if let Some(title) = command {
        page::denied(&title, &permission);
        button.page_action(title, permission.allowed, handler)
    } else if permission.allowed {
        button.on_press(handler)
    } else {
        button.disabled(true)
    }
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
    let pending = state.pending_need(need);
    let busy = pending.is_some();
    let page_title = (!busy && page::collecting()).then_some(title);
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

            if let Some(run_id) = need.run_id() {
                let rid_approve = run_id.to_owned();
                let rid_open = run_id.to_owned();
                let nid_cancel = need_id.clone();
                let cancel_title = format!("Cancel run · {title}");
                let can_cancel =
                    !busy && page::permitted(&cancel_title, need.can_entry("cancel").as_ref());
                actions = actions
                    .child(
                        operation_button(
                            button(
                                pending
                                    .filter(|action| matches!(action, NeedAction::Approve(_)))
                                    .map_or("Approve", NeedAction::label),
                            ),
                            need.can_entry("approve"),
                            &mut notice_actions,
                            "usine.approve",
                            page_title,
                            move |s: &mut AppState| {
                                s.start_need_action(NeedAction::Approve(rid_approve.clone()));
                            },
                        )
                        .icon(&icons::CHECK)
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .build(&theme.kit)
                        .key(format!("{prefix}-approve-{need_id}")),
                    )
                    .child(
                        button("Open run")
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| s.open_run_drawer(rid_open.clone()))
                            .build(&theme.kit)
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
                        .page_action(cancel_title, can_cancel, move |s: &mut AppState| {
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
            if let Some(ask_id) = need.ask_id() {
                let ask = ask_id.to_owned();
                actions = actions.child(
                    operation_button(
                        button(
                            pending
                                .filter(|action| matches!(action, NeedAction::Reset(_)))
                                .map_or("Reset cycle budget", NeedAction::label),
                        ),
                        need.can_entry("resetCycleBudget"),
                        &mut notice_actions,
                        "usine.reset_cycle_budget",
                        page_title,
                        move |s: &mut AppState| {
                            s.start_need_action(NeedAction::Reset(ask.clone()));
                        },
                    )
                    .icon(&icons::REFRESH)
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .build(&theme.kit)
                    .key(format!("{prefix}-reset-budget-{need_id}")),
                );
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
                        .on_press(move |s: &mut AppState| {
                            s.start_need_action(NeedAction::Retry(rid.clone()))
                        })
                        .build(&theme.kit)
                        .key(format!("{prefix}-retry-{need_id}")),
                    );
                }
                if let Some((attempt_id, outcomes)) = need.outcome_pick() {
                    for (o_idx, outcome) in outcomes.into_iter().enumerate() {
                        let rid = run_id.to_owned();
                        let aid = attempt_id.to_owned();
                        let out_label = outcome.clone();
                        actions = actions.child(
                            Button::new(format!("Pick: {out_label}"))
                                .disabled(busy)
                                .variant(ButtonVariant::Neutral)
                                .control_size(ControlSize::Small)
                                .on_press(move |s: &mut AppState| {
                                    s.send(AppCommand::RunAction {
                                        run_id: rid.clone(),
                                        action: RunActionKind::PickOutcome {
                                            attempt_id: aid.clone(),
                                            outcome: outcome.clone(),
                                        },
                                    });
                                })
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
                            .on_press(move |s: &mut AppState| {
                                s.send(AppCommand::RunAction {
                                    run_id: rid.clone(),
                                    action: RunActionKind::ApplyCiLabels {
                                        attempt_id: aid.clone(),
                                    },
                                });
                            })
                            .build(&theme.kit)
                            .key(format!("{prefix}-ci-{need_id}")),
                    );
                }

                let rid_open = run_id.to_owned();
                actions = actions.child(
                    button("Open run")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| s.open_run_drawer(rid_open.clone()))
                        .build(&theme.kit)
                        .key(format!("{prefix}-open-run-{need_id}")),
                );

                if let Some((fix_run_id, _)) = need.fix_run() {
                    let fix_rid = fix_run_id.to_owned();
                    actions = actions.child(
                        button("Open fix run")
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| s.open_run_drawer(fix_rid.clone()))
                            .build(&theme.kit)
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
                        .on_press(move |s: &mut AppState| {
                            if compact {
                                s.notification_tray_open = false;
                            }
                            s.request_navigate(Route::WorkerDetail {
                                worker: target_worker.clone(),
                            });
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
                        .on_press(move |s: &mut AppState| {
                            if compact {
                                s.notification_tray_open = false;
                            }
                            s.request_navigate(Route::WorkerDetail {
                                worker: target_worker.clone(),
                            });
                        })
                        .build(&theme.kit)
                        .key(format!("{prefix}-open-worker-{need_id}")),
                );
            }
            for att in need.affected_attempts() {
                let rid = att.run_id.clone();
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
                    Button::new(label)
                        .disabled(busy)
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .help(full_tip)
                        .on_press(move |s: &mut AppState| s.open_run_drawer(rid.clone()))
                        .build(&theme.kit)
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
                        .on_press(move |s: &mut AppState| {
                            if compact {
                                s.notification_tray_open = false;
                            }
                            s.request_navigate(Route::InstanceSettings);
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
                let busy = state.workers_ui.discarding.contains(worker);
                let disabled = running > 0 || busy || pending.is_some();
                let mut discard_btn = Button::new(if busy {
                    "Discarding…"
                } else {
                    "Discard leftovers"
                })
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Small)
                .disabled(disabled);
                if running > 0 {
                    discard_btn = discard_btn
                        .help("Wait for running attempts on this worker to finish first");
                }
                if !disabled {
                    discard_btn = discard_btn.on_press(move |s: &mut AppState| {
                        s.workers_ui.discard_errors.remove(&target_worker);
                        s.workers_ui.discarding.insert(target_worker.clone());
                        s.send(AppCommand::DiscardWorkerLeftovers {
                            worker: target_worker.clone(),
                        });
                    });
                }
                actions = actions.child(
                    discard_btn
                        .build(&theme.kit)
                        .key(format!("{prefix}-discard-leftovers-{need_id}")),
                );
            }
        }
        "UnconfirmedStopNeed" => {
            if let Some(run_id) = need.run_id() {
                let rid = run_id.to_owned();
                actions = actions.child(
                    button("Open run")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| s.open_run_drawer(rid.clone()))
                        .build(&theme.kit)
                        .key(format!("{prefix}-open-run-{need_id}")),
                );
            }
        }
        _ => {
            if let Some(run_id) = need.run_id() {
                let rid = run_id.to_owned();
                actions = actions.child(
                    button("Open run")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| s.open_run_drawer(rid.clone()))
                        .build(&theme.kit)
                        .key(format!("{prefix}-open-run-{need_id}")),
                );
            }
        }
    }

    for (a_idx, action) in notice_actions.into_iter().enumerate() {
        if let Some(btn) = render_notice_action_button(
            action,
            format!("{prefix}-notice-action-{need_id}-{a_idx}"),
            ControlSize::Small,
            if busy {
                NoticeContext::Pending
            } else {
                NoticeContext::Need(title)
            },
            theme,
        ) {
            actions = actions.child(btn);
        }
    }

    let mut dismiss_btn = button(
        pending
            .filter(|action| matches!(action, NeedAction::Dismiss { .. }))
            .map_or("Dismiss", NeedAction::label),
    )
    .variant(ButtonVariant::GhostMuted)
    .control_size(ControlSize::Small)
    .disabled(busy || !can_dismiss.allowed);
    if let Some(reason) = can_dismiss.reason_plain() {
        dismiss_btn = dismiss_btn.help(reason);
    }
    if can_dismiss.allowed {
        dismiss_btn = dismiss_btn.on_press({
            let id = attention_id.clone();
            move |s: &mut AppState| {
                s.start_need_action(NeedAction::Dismiss {
                    id: id.clone(),
                    revision: revision.clone(),
                });
            }
        });
    }
    actions.child(
        dismiss_btn
            .build(&theme.kit)
            .key(format!("{prefix}-dismiss-{need_id}")),
    )
}
