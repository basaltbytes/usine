use super::*;
use crate::state::ConversationPanelView;
use crate::ui::palette::page::{self, PageButton};
use usine_rune_core::api::types::Action;
use usine_rune_core::commands::InterveneKind;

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

    if let Some((run, attempt, target)) = need.background_wait_target() {
        let run_id = run.to_owned();
        let attempt_id = attempt.to_owned();
        actions = actions.child(
            Button::new("Return the answer now")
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
                    Button::new("Open conversation")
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
            if confirming && let Some(run_id) = need.run_id() {
                let rid = run_id.to_owned();
                actions = actions
                    .child(
                        Button::new("Confirm cancel")
                            .icon(&icons::CLOSE)
                            .variant(ButtonVariant::Danger)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                if compact {
                                    s.tray_confirm_cancel = None;
                                } else {
                                    s.overview_confirm_cancel = None;
                                }
                                s.send(AppCommand::RunAction {
                                    run_id: rid.clone(),
                                    action: RunActionKind::Cancel,
                                });
                            })
                            .build(&theme.kit)
                            .key(format!("{prefix}-confirm-cancel-{need_id}")),
                    )
                    .child(
                        Button::new("Keep running")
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
                let can_cancel = page::permitted(&cancel_title, need.can_entry("cancel").as_ref());
                actions = actions
                    .child(
                        Button::new("Approve")
                            .icon(&icons::CHECK)
                            .variant(ButtonVariant::Contrast)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                s.send(AppCommand::RunAction {
                                    run_id: rid_approve.clone(),
                                    action: RunActionKind::Approve,
                                });
                            })
                            .build(&theme.kit)
                            .key(format!("{prefix}-approve-{need_id}")),
                    )
                    .child(
                        Button::new("Open run")
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| s.open_run_drawer(rid_open.clone()))
                            .build(&theme.kit)
                            .key(format!("{prefix}-open-run-{need_id}")),
                    )
                    .child(
                        Button::new("Cancel run")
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
                    Button::new("Reset cycle budget")
                        .icon(&icons::REFRESH)
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.send(AppCommand::ResetCycleBudget {
                                ask_id: ask.clone(),
                            });
                        })
                        .build(&theme.kit)
                        .key(format!("{prefix}-reset-budget-{need_id}")),
                );
            }
        }
        "RunFailureNeed" => {
            if let Some(run_id) = need.run_id() {
                if let Some((attempt_id, outcomes)) = need.outcome_pick() {
                    for (o_idx, outcome) in outcomes.into_iter().enumerate() {
                        let rid = run_id.to_owned();
                        let aid = attempt_id.to_owned();
                        let out_label = outcome.clone();
                        actions = actions.child(
                            Button::new(format!("Pick: {out_label}"))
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
                        Button::new("Apply CI labels")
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
                    Button::new("Open run")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| s.open_run_drawer(rid_open.clone()))
                        .build(&theme.kit)
                        .key(format!("{prefix}-open-run-{need_id}")),
                );

                if let Some((fix_run_id, _)) = need.fix_run() {
                    let fix_rid = fix_run_id.to_owned();
                    actions = actions.child(
                        Button::new("Open fix run")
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
                    Button::new("Open worker")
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
                    Button::new("Open worker")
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
                    Button::new("Settings")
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
                let disabled = running > 0 || busy;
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
                    Button::new("Open run")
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
                    Button::new("Open run")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| s.open_run_drawer(rid.clone()))
                        .build(&theme.kit)
                        .key(format!("{prefix}-open-run-{need_id}")),
                );
            }
        }
    }

    for (a_idx, action) in need.actions().into_iter().enumerate() {
        if page::collecting()
            && let Action::Operation { label, can, .. } = &action
        {
            let command = format!("{label} · {title}");
            if can.allowed {
                let operation = action.clone();
                page::register_tx(command, move |s, tx| {
                    s.trigger_operation_action(operation.clone(), tx)
                });
            } else {
                page::denied(command, can);
            }
        }
        if let Some(btn) = render_notice_action_button(
            action,
            format!("{prefix}-notice-action-{need_id}-{a_idx}"),
            ControlSize::Small,
            theme,
        ) {
            actions = actions.child(btn);
        }
    }

    let mut dismiss_btn = Button::new("Dismiss")
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .disabled(!can_dismiss.allowed);
    if let Some(reason) = can_dismiss.reason_plain() {
        dismiss_btn = dismiss_btn.help(reason);
    }
    if can_dismiss.allowed {
        dismiss_btn = dismiss_btn.on_press({
            let id = attention_id.clone();
            move |s: &mut AppState| {
                s.send(AppCommand::DismissNeed {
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
