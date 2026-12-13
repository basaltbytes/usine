//! Needs-attention section for Overview and shared need row renderer reused by
//! `NotificationTray`. Mode-aware: hides Worker / Settings links in essential mode and unlocks
//! them in full mode (`web_pages == "all"`).

use rune::{El, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{FailureView, NeedView, OperatorView};
use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::state::{AppState, Route, relative_time};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, section_heading};
use crate::ui::run_parts::{harness_label_for, short_loop_name, short_prefix};
use crate::ui::stall::render_notice_action_button;

/// Returns the operator-facing group heading for a [`NeedView`] tag, matching
/// `apps/web/src/lib/needs-you/strings.ts::needKindLabel`.
pub fn need_kind_label(tag: &str) -> &'static str {
    match tag {
        "GitHubAccessNeed" => "GitHub access",
        "GitHubAccessCheckFailedNeed" => "GitHub access check failed",
        "GitHubTokenNeed" => "GitHub token",
        "WebhookSilenceNeed" => "Webhook endpoint silent",
        "CheckRunsWithheldNeed" => "Check run not posted",
        "UpgradeDrainNeed" => "Upgrade waiting",
        "ProviderCapacityNeed" => "Provider at capacity",
        "PoolLimitNeed" => "Pool rate window",
        "ApprovalNeed" => "Approval needed",
        "CycleBudgetNeed" => "Cycle budget exhausted",
        "WorkerPreflightNeed" => "Worker preflight failed",
        "WorkerQuotaNeed" => "Cloud quota reached",
        "WorkerGatewayNeed" => "Gateway upgrade needed",
        "WorkerPausedNeed" => "Worker paused",
        "UnconfiguredWorkerNeed" => "Unconfigured worker",
        "UnresponsiveWorkerNeed" => "Unresponsive worker",
        "RunFailureNeed" => "Run failed",
        "EffectFailureNeed" => "Effect failed",
        "EffectExpansionFailureNeed" => "Loop effects skipped",
        "BoardProjectionNeed" => "Board item unavailable",
        "PollFailureNeed" => "Poll failed",
        "PreflightFindingNeed" => "Label preflight failed",
        "ScheduleFailureNeed" => "Schedule failed",
        "ConfigFileNeed" => "Configuration file not loaded",
        "UnconfirmedStopNeed" => "Parent task not stopped",
        "SourceFailureNeed" => "Source failed",
        _ => "Needs attention",
    }
}

pub fn attention_section(
    state: &AppState,
    needs: &[NeedView],
    dismissed: &[NeedView],
    theme: &UsineTheme,
) -> El {
    let dismissed_toggle = (!dismissed.is_empty()).then(|| {
        Button::new(if state.dismissed_expanded {
            format!("Hide dismissed ({})", dismissed.len())
        } else {
            format!("Dismissed ({})", dismissed.len())
        })
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .on_press(|s: &mut AppState| s.dismissed_expanded = !s.dismissed_expanded)
        .build(&theme.kit)
        .key("overview-toggle-dismissed")
    });

    let mut section = col()
        .key("section-attention")
        .w_full()
        .gap(10.0)
        .child(section_heading(
            "Needs attention",
            Some(needs.len()),
            dismissed_toggle,
            theme,
        ));

    if needs.is_empty() {
        section = section.child(empty_state(
            &icons::CHECK,
            "All clear",
            "No runs, approvals, or workers need your attention right now.",
            None,
            theme,
        ));
    } else {
        for need in needs {
            section = section.child(render_need_row(need, state, false, theme));
        }
    }

    if state.dismissed_expanded && !dismissed.is_empty() {
        let mut dismissed_col = col()
            .key("dismissed-needs-list")
            .w_full()
            .gap(8.0)
            .pt(4.0);
        for need in dismissed {
            dismissed_col = dismissed_col.child(render_dismissed_card(need, state, theme));
        }
        section = section.child(dismissed_col);
    }

    section
}

/// Renders one active attention item, either as a full Overview card (`compact == false`) or a
/// dense `NotificationTray` list row (`compact == true`).
pub fn render_need_row(
    need: &NeedView,
    state: &AppState,
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let prefix = if compact { "tray-need" } else { "need" };
    let need_id = if need.id().is_empty() {
        need.attention_id()
    } else {
        need.id().to_owned()
    };
    let (title, detail_line) = resolve_need_copy(need, state);
    let meta = need_meta_row(need, theme);
    let actions = build_active_need_actions(need, state, prefix, compact, theme);

    let mut body = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(if compact { 3.0 } else { 4.0 })
        .child(
            text(title)
                .font(if compact {
                    theme.kit.ty.small_medium
                } else {
                    theme.kit.ty.ui_medium
                })
                .color(theme.colors.text)
                .wrap()
                .w_full(),
        );

    if !detail_line.is_empty() {
        body = body.child(
            text(detail_line)
                .font(if compact {
                    theme.kit.ty.small
                } else {
                    theme.kit.ty.ui
                })
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        );
    }
    if let Some(meta_el) = meta {
        body = body.child(meta_el);
    }

    if compact {
        col()
            .key(format!("{prefix}-row-{need_id}"))
            .w_full()
            .px(12.0)
            .py(9.0)
            .gap(8.0)
            .hover(theme.colors.surface0.alpha(0.45))
            .child(body)
            .child(actions)
    } else {
        let accent = need_accent_color(need, theme);
        row()
            .key(format!("need-card-a-{need_id}"))
            .w_full()
            .padding(14.0)
            .gap(12.0)
            .items_start()
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle)
            .child(
                el().w(3.0)
                    .h(36.0)
                    .radius(2.0)
                    .fill(accent)
                    .a11y_hidden(),
            )
            .child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .gap(10.0)
                    .child(body)
                    .child(actions),
            )
    }
}

fn render_dismissed_card(need: &NeedView, state: &AppState, theme: &UsineTheme) -> El {
    let key_id = if need.id().is_empty() {
        need.attention_id()
    } else {
        need.id().to_owned()
    };
    let attention_id = need.attention_id();
    let revision = need.attention_revision();
    let can_undo = need.can_undo_dismiss();
    let (title, detail_line) = resolve_need_copy(need, state);
    let meta = need_meta_row(need, theme);

    let mut actions = row().gap(6.0).center_y().flex_wrap();
    if let Some(run_id) = need.run_id() {
        let rid = run_id.to_owned();
        actions = actions.child(
            Button::new("Open run")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| s.open_run_drawer(rid.clone()))
                .build(&theme.kit)
                .key(format!("need-dismissed-open-run-{key_id}")),
        );
    }
    let mut undo_btn = Button::new("Undo")
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .disabled(!can_undo.allowed);
    if let Some(reason) = can_undo.reason_plain() {
        undo_btn = undo_btn.help(reason);
    }
    if can_undo.allowed {
        undo_btn = undo_btn.on_press({
            let id = attention_id.clone();
            move |s: &mut AppState| {
                s.send(AppCommand::UndoDismissNeed {
                    id: id.clone(),
                    revision: revision.clone(),
                });
            }
        });
    }
    actions = actions.child(
        undo_btn
            .build(&theme.kit)
            .key(format!("need-undo-{key_id}")),
    );

    let mut body = col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(
        text(title)
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text)
            .wrap()
            .w_full(),
    );
    if !detail_line.is_empty() {
        body = body.child(
            text(detail_line)
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        );
    }
    if let Some(meta_el) = meta {
        body = body.child(meta_el);
    }

    row()
        .key(format!("need-card-d-{key_id}"))
        .w_full()
        .padding(14.0)
        .gap(12.0)
        .items_start()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(
            el().w(3.0)
                .h(36.0)
                .radius(2.0)
                .fill(theme.colors.overlay0)
                .a11y_hidden(),
        )
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(10.0)
                .child(body)
                .child(actions),
        )
}

fn need_accent_color(need: &NeedView, theme: &UsineTheme) -> rune::Color {
    if let Some(severity) = need.severity() {
        match severity.as_str() {
            "error" => return theme.colors.run_failed,
            "warning" => return theme.colors.warning,
            "information" | "info" => return theme.colors.sapphire,
            _ => {}
        }
    }
    match need.tag() {
        "RunFailureNeed"
        | "EffectFailureNeed"
        | "EffectExpansionFailureNeed"
        | "PollFailureNeed"
        | "BoardProjectionNeed"
        | "ConfigFileNeed"
        | "SourceFailureNeed" => theme.colors.run_failed,
        "ApprovalNeed" | "CycleBudgetNeed" => theme.colors.needs_you,
        _ => theme.colors.warning,
    }
}

fn resolve_need_copy(need: &NeedView, state: &AppState) -> (String, String) {
    match need.tag() {
        "ApprovalNeed" => {
            let title = if let Some(item) = need.item_link() {
                format!("#{} {}", item.number, item.title)
            } else {
                need.title()
            };
            (title, need.summary())
        }
        "CycleBudgetNeed" => {
            let title = need
                .item_label()
                .map(|lbl| format!("Cycle budget reached on {lbl}"))
                .unwrap_or_else(|| need.title());
            let detail = need.cycle_budget_counts().unwrap_or_else(|| need.summary());
            (title, detail)
        }
        "RunFailureNeed" => {
            let mut parts: Vec<String> = Vec::new();
            if let Some(failure) = need.failure_view() {
                let harness_label = match &failure {
                    FailureView::ConfigurationFailure { harness, .. } => {
                        Some(harness_label_for(state, harness))
                    }
                    _ => None,
                };
                let msg = failure.display_message(harness_label);
                if !msg.trim().is_empty() {
                    parts.push(msg);
                }
            } else {
                let summary = need.summary();
                if !summary.is_empty() {
                    parts.push(summary);
                }
            }
            if let Some((fix_id, fix_state)) = need.fix_run() {
                let progress = match fix_state {
                    "Succeeded" => "finished the work",
                    "HandedOff" => "handed the work to another fix run",
                    "Failed" => "failed too",
                    _ => "continues the work",
                };
                parts.push(format!("fix run {} {progress}", short_prefix(fix_id, 8)));
            }
            if let Some(lbl_err) = need.label_change_failure() {
                parts.push(lbl_err.to_owned());
            }
            let effect_failures = need.run_effect_failures();
            if !effect_failures.is_empty() {
                let existing = parts.join(" ");
                for ef in &effect_failures {
                    let effect = ef.effect.trim();
                    let msg = ef.message.trim();
                    let formatted = if !effect.is_empty() && !msg.is_empty() {
                        format!("{effect}: {msg}")
                    } else if !msg.is_empty() {
                        msg.to_owned()
                    } else if !effect.is_empty() {
                        format!("{effect} failed")
                    } else {
                        continue;
                    };
                    let already_included = !msg.is_empty()
                        && existing.contains(msg)
                        && (effect.is_empty() || existing.contains(effect));
                    if !already_included {
                        parts.push(formatted);
                    }
                }
            }
            (need.title(), parts.join(" · "))
        }
        "UnresponsiveWorkerNeed" => {
            let mut parts = Vec::new();
            if let Some(last) = need.last_answered_at() {
                parts.push(format!("Last answered {}", relative_time(last)));
            }
            let count = need.affected_attempts().len();
            if count > 0 {
                let verb = if count == 1 {
                    "attempt is"
                } else {
                    "attempts are"
                };
                parts.push(format!("{count} {verb} still running"));
            }
            let detail = if parts.is_empty() {
                need.summary()
            } else {
                parts.join(" · ")
            };
            (need.title(), detail)
        }
        _ => (need.title(), need.summary()),
    }
}

fn need_meta_row(need: &NeedView, theme: &UsineTheme) -> Option<El> {
    let repo = need.repository();
    let source = need.source().filter(|s| !s.trim().is_empty());
    let loop_label = if need.tag() == "CycleBudgetNeed" {
        need.blocked_loop().or_else(|| need.loop_name())
    } else {
        need.loop_name()
    };

    if repo.is_none() && loop_label.is_none() && source.is_none() {
        return None;
    }

    let mut meta = row().gap(8.0).center_y().flex_wrap();
    if let Some(src) = source {
        meta = meta.child(
            text(src.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.sapphire),
        );
    }
    if let Some(lp) = loop_label {
        meta = meta.child(
            text(lp.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.mauve),
        );
    }
    if let Some(r) = repo {
        meta = meta.child(text(r).font(theme.mono_sm()).color(theme.colors.subtext0));
    }
    Some(meta)
}

fn build_active_need_actions(
    need: &NeedView,
    state: &AppState,
    prefix: &str,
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

    match tag {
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
                            .on_press(move |s: &mut AppState| {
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

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, col};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{FactoryOverview, NeedView};
    use usine_rune_core::commands::AppCommand;

    use super::{
        attention_section, need_accent_color, need_kind_label, resolve_need_copy,
    };
    use crate::state::AppState;
    use crate::theme::UsineTheme;

    fn collect_text(rt: &Runtime<AppState>) -> Vec<String> {
        let mut out = Vec::new();
        for el in rt.elements() {
            if let Some(t) = el.text {
                out.push(t);
            }
            if let Some(l) = el.label {
                out.push(l);
            }
        }
        out
    }

    #[test]
    fn need_kind_labels_and_accent_colors_match_effect_and_source_needs() {
        assert_eq!(need_kind_label("EffectFailureNeed"), "Effect failed");
        assert_eq!(
            need_kind_label("EffectExpansionFailureNeed"),
            "Loop effects skipped"
        );
        assert_eq!(need_kind_label("SourceFailureNeed"), "Source failed");

        let theme = UsineTheme::mocha();
        let effect_need = NeedView::from_raw(json!({
            "_tag": "EffectFailureNeed",
            "id": "effect-failure:1"
        }));
        let expansion_need = NeedView::from_raw(json!({
            "_tag": "EffectExpansionFailureNeed",
            "id": "effect-expansion:1"
        }));
        assert_eq!(
            need_accent_color(&effect_need, &theme),
            theme.colors.run_failed
        );
        assert_eq!(
            need_accent_color(&expansion_need, &theme),
            theme.colors.run_failed
        );
    }

    #[test]
    fn resolve_need_copy_preserves_run_effect_failures_without_duplicating_notice() {
        let state = AppState::new(PathBuf::from("/tmp/usine-needs-copy-test"), None);

        let with_failure = NeedView::from_raw(json!({
            "_tag": "RunFailureNeed",
            "id": "run-fail:20",
            "repository": "acme/repo",
            "runId": "run-20",
            "loop": "main/ship",
            "failure": { "_tag": "AgentFailure", "message": "Step failed" },
            "effectFailures": [
                {
                    "effect": "fixture.guard",
                    "moment": "start",
                    "outcome": null,
                    "message": "Guard refused start"
                },
                {
                    "effect": "alerts.post",
                    "moment": "tool",
                    "outcome": null,
                    "message": "Channel not found"
                }
            ]
        }));
        let (_, detail) = resolve_need_copy(&with_failure, &state);
        assert!(detail.contains("Step failed"), "got: {detail}");
        assert!(
            detail.contains("fixture.guard: Guard refused start"),
            "inline effect refusal must appear in RunFailureNeed copy; got: {detail}"
        );
        assert!(
            detail.contains("alerts.post: Channel not found"),
            "all effect failures must appear in RunFailureNeed copy; got: {detail}"
        );

        let notice_already_has_it = NeedView::from_raw(json!({
            "_tag": "RunFailureNeed",
            "id": "run-fail:21",
            "repository": "acme/repo",
            "runId": "run-21",
            "loop": "main/ship",
            "notice": {
                "code": "run.failed",
                "severity": "error",
                "title": "Run failed",
                "message": "Step failed. Effect fixture.guard failed: Guard refused start.",
                "actions": []
            },
            "effectFailures": [
                {
                    "effect": "fixture.guard",
                    "moment": "start",
                    "outcome": null,
                    "message": "Guard refused start"
                }
            ]
        }));
        let (_, dedup_detail) = resolve_need_copy(&notice_already_has_it, &state);
        assert_eq!(
            dedup_detail.matches("Guard refused start").count(),
            1,
            "must not duplicate effect failure already in notice; got: {dedup_detail}"
        );
    }

    #[test]
    fn renders_effect_failure_send_again_expansion_failure_and_run_effect_failures() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-needs-render-test"), Some(tx));
        state.overview = Some(FactoryOverview::Ready {
            identities: Vec::new(),
            projects: Vec::new(),
            loops: Vec::new(),
            needs_you: vec![
                NeedView::from_raw(json!({
                    "_tag": "EffectFailureNeed",
                    "id": "effect-failure:17",
                    "runId": "run-17",
                    "repository": "acme/repo",
                    "loop": "main/ship",
                    "applicationId": 17,
                    "state": "failed",
                    "failure": {
                        "effect": "notify.webhook",
                        "moment": "succeeded",
                        "outcome": "shipped",
                        "message": "Webhook returned HTTP 500"
                    },
                    "retryable": true,
                    "notice": {
                        "code": "usine.effect_failed",
                        "severity": "error",
                        "title": "Effect notify.webhook failed",
                        "message": "Webhook returned HTTP 500",
                        "actions": [
                            {
                                "_tag": "Operation",
                                "label": "Send again",
                                "operation": "usine.retry_effect",
                                "parameters": { "runId": "run-17", "applicationId": 17 },
                                "confirm": false,
                                "can": { "allowed": true }
                            }
                        ]
                    },
                    "can": {
                        "dismissNeed": { "allowed": true },
                        "retryEffect": { "allowed": true }
                    }
                })),
                NeedView::from_raw(json!({
                    "_tag": "EffectExpansionFailureNeed",
                    "id": "effect-expansion:att-1:succeeded",
                    "runId": "run-19",
                    "attemptId": "att-1",
                    "repository": "acme/repo",
                    "loop": "main/ship",
                    "moment": "succeeded",
                    "message": "Unknown field item.missing"
                })),
                NeedView::from_raw(json!({
                    "_tag": "RunFailureNeed",
                    "id": "run-fail:20",
                    "repository": "acme/repo",
                    "runId": "run-20",
                    "loop": "main/ship",
                    "failure": { "_tag": "AgentFailure", "message": "Step failed" },
                    "effectFailures": [
                        {
                            "effect": "fixture.guard",
                            "moment": "start",
                            "outcome": null,
                            "message": "Guard refused start"
                        }
                    ]
                })),
            ],
            dismissed_needs: Vec::new(),
            web_pages: "essential".to_owned(),
        });

        fn test_view(s: &AppState, _cx: &mut Cx<AppState>) -> El {
            let needs = s
                .overview
                .as_ref()
                .map(FactoryOverview::needs_you)
                .unwrap_or(&[]);
            col()
                .w(920.0)
                .h(720.0)
                .padding(16.0)
                .child(attention_section(s, needs, &[], &s.theme))
        }

        let mut rt = Runtime::new(state, test_view, (940.0, 740.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let texts = collect_text(&rt);
        assert!(
            texts.iter().any(|t| t == "Effect notify.webhook failed"),
            "expected EffectFailureNeed title; got: {texts:?}"
        );
        assert!(
            texts.iter().any(|t| t == "Send again"),
            "expected Send again operation button; got: {texts:?}"
        );
        assert!(
            texts.iter().any(|t| t == "Loop effects skipped"),
            "expected EffectExpansionFailureNeed title; got: {texts:?}"
        );
        assert!(
            texts.iter().any(|t| t == "Unknown field item.missing"),
            "expected EffectExpansionFailureNeed message; got: {texts:?}"
        );
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Step failed") && t.contains("fixture.guard: Guard refused start")),
            "expected RunFailureNeed detail to include inline effect refusal; got: {texts:?}"
        );

        let send_again_key = "need-notice-action-effect-failure:17-0";
        let (x, y) = rt
            .find(send_again_key)
            .expect("Send again operation button should be mounted");
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);

        let cmd = rx
            .try_recv()
            .expect("clicking Send again must dispatch CallOperation");
        assert!(matches!(
            cmd,
            AppCommand::CallOperation {
                ref operation,
                ref label,
                ref parameters,
                ..
            } if operation == "usine.retry_effect"
                && label == "Send again"
                && parameters.get("runId").and_then(|v| v.as_str()) == Some("run-17")
                && parameters.get("applicationId").and_then(|v| v.as_i64()) == Some(17)
        ));
    }
}
