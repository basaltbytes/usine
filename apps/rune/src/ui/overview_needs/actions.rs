use super::*;
use crate::commands::ids;
use crate::commands::page::{self, PageButton, Takes};
use crate::state::permission;
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::with_shortcut_help;
use crate::ui::stall::NoticeContext;
use rune::Tx;
use usine_rune_core::api::types::Action;
use usine_rune_core::commands::InterveneKind;

/// A dedicated button replaces the matching notice operation and honors both permission checks.
/// `entry` is the ID and title of the entry, and `held` tells whether it is [held](Takes::Held).
/// `approve` sends the approval of the entry with that ID.
pub(super) fn primary_action_button(
    need: &NeedView,
    status: NeedStatus<'_>,
    operations: &mut Vec<Action>,
    entry: (&str, &str),
    held: bool,
    approve: fn(&mut AppState, &str) -> bool,
    theme: &UsineTheme,
) -> Option<El> {
    let (action, id, name, can, label, icon) = match need.tag() {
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
    let mut command_label = label.to_owned();
    let permission = permission(can, operations, name);
    operations.retain(|action| {
        if let Action::Operation {
            operation, label, ..
        } = action
            && operation == name
        {
            command_label.clone_from(label);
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
    let (need_id, title) = entry;
    let command = id.on(need_id);
    let title = format!("{command_label} · {title}");
    let takes = page::takes(command.clone(), &title, held, Some(&permission));
    let key = need_id.to_owned();
    button = button.page_action(command, title, takes, move |s| {
        match &action {
            NeedAction::Approve(_) => approve(s, &key),
            _ => s.start_need_action(action.clone()),
        };
    });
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

/// Whether an entry asks whether to cancel its run, on Overview or in the notification tray.
pub(crate) fn asks_to_confirm(state: &AppState) -> bool {
    let asked = [&state.overview_confirm_cancel, &state.tray_confirm_cancel];
    let needs = state.overview.as_ref().map_or(&[][..], |o| o.needs_you());
    let mut asked = asked.into_iter().flatten();
    asked.any(|id| needs.iter().any(|need| asks_to_cancel(need, id)))
}

/// Whether Overview or the notification tray asks whether to cancel the run of `need`, or does so
/// once the window shows again. A dismissed entry never asks, because it has no answers to press.
pub(crate) fn asks_to_cancel_run_of(state: &AppState, need: &NeedView) -> bool {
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
    title: &str,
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
    let actions = need_actions(need, state, prefix, title, compact, held, theme);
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
    title: &str,
    compact: bool,
    held: bool,
    theme: &UsineTheme,
) -> El {
    let mut actions = row().gap(6.0).center_y().flex_wrap();
    let need_id = need_key(need);
    let attention_id = need.attention_id();
    let revision = need.attention_revision();
    let can_dismiss = need.can_dismiss();
    let tag = need.tag();
    let mut notice_actions = need.actions();
    let status = state.need_status(need);
    let pending = status.pending();
    let entry = (need_id.as_str(), title);
    let button = |label: &str| Button::new(label.to_owned()).disabled(held);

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
                        review_request: None,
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
                        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                            s.follow_link(ids::SUPERVISOR_OPEN.on(conversation.as_str()), tx);
                        })
                        .build(&theme.kit)
                        .key(format!("{prefix}-open-conversation-{need_id}")),
                );
            }
        }
        "ApprovalNeed" => {
            if let Some(approve) = primary_action_button(
                need,
                status,
                &mut notice_actions,
                entry,
                held,
                AppState::approve_need,
                theme,
            ) {
                actions = actions.child(approve.key(format!("{prefix}-approve-{need_id}")));
            }
            if let Some(run_id) = need.run_id() {
                let nid_cancel = need_id.clone();
                let cancel_title = format!("Cancel run · {title}");
                let cancel = ids::NEED_CANCEL.on(&need_id);
                let takes = page::takes(
                    cancel.clone(),
                    &cancel_title,
                    held,
                    need.can_entry("cancel").as_ref(),
                );
                actions = actions
                    .child(
                        open_run_button(Button::new("Open run"), run_id, held, theme)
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
                        .page_action(cancel, cancel_title, takes, move |s: &mut AppState| {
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
            if let Some(reset) = primary_action_button(
                need,
                status,
                &mut notice_actions,
                entry,
                held,
                AppState::approve_need,
                theme,
            ) {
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
                            Takes::unless(held, true),
                            move |s| {
                                s.start_need_action(NeedAction::Retry(rid.clone()));
                            },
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
                                    Takes::unless(held, true),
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
                                Takes::unless(held, true),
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
                    open_run_button(Button::new("Open run"), run_id, held, theme)
                        .key(format!("{prefix}-open-run-{need_id}")),
                );

                if let Some((fix_run_id, _)) = need.fix_run() {
                    actions = actions.child(
                        open_run_button(Button::new("Open fix run"), fix_run_id, held, theme)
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
                let button =
                    open_run_button(Button::new(label).help(full_tip), &att.run_id, held, theme)
                        .key(format!("{prefix}-attempt-{need_id}-{}", att.attempt_id));
                let chord = state.chord(ids::RUN_OPEN.on(att.run_id.as_str()));
                actions = actions.child(with_shortcut_help(button, chord));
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
                let takes = Takes::unless(held || discarding, running == 0);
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
                    takes,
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
                    open_run_button(Button::new("Open run"), run_id, held, theme)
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
            if held {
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
