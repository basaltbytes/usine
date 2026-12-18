//! Worker live machines table, preflight checks & findings card, and operational read body.

use rune::{Cursor, El, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{MachineView, PreflightCheckView, WorkerConfigurationView};

use super::helpers::{
    capability_label, check_checked_at, creation_failure_title, run_preflight_button,
};
use super::summary::worker_read_summary_card;
use crate::state::{AppState, Route, day_time_label, elapsed_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{brand_mark_el, empty_state};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{settings_card, status_pill};

fn machine_state_pill(state: &str, theme: &UsineTheme) -> El {
    let (label, tone) = match state {
        "creating" => ("Creating", theme.colors.run_active),
        "preparing" => ("Preparing image", theme.colors.run_active),
        "ready" => ("Ready", theme.colors.run_succeeded),
        "idle" => ("Idle", theme.colors.warning),
        "deleting" => ("Deleting", theme.colors.subtext0),
        other => (other, theme.colors.subtext1),
    };
    status_pill(label, tone, theme)
}

fn machines_card(worker: &WorkerConfigurationView, theme: &UsineTheme) -> El {
    let safe_name = sanitize_key_segment(&worker.name);
    let mut body = col().w_full().gap(12.0);

    if let Some(pause) = worker.provisioning.as_ref() {
        let mut alert = col()
            .key(format!("worker-prov-alert-{safe_name}"))
            .role("alert")
            .w_full()
            .padding(12.0)
            .gap(6.0)
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.run_failed.alpha(0.09))
            .border(1.0, theme.colors.run_failed.alpha(0.38))
            .child(
                row()
                    .w_full()
                    .justify_between()
                    .center_y()
                    .gap(8.0)
                    .child(
                        row()
                            .gap(8.0)
                            .center_y()
                            .child(icon(&icons::ALERT, 14.0).color(theme.colors.run_failed))
                            .child(
                                text(creation_failure_title(pause))
                                    .font(theme.kit.ty.ui_medium)
                                    .color(theme.colors.run_failed),
                            ),
                    )
                    .children(
                        pause
                            .blocked
                            .then(|| status_pill("Backoff active", theme.colors.run_failed, theme)),
                    ),
            );
        if !pause.message.trim().is_empty() {
            alert = alert.child(
                text(pause.message.clone())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text)
                    .wrap(),
            );
        }
        let fail_count = if pause.failures == 1 {
            "Failed once".to_owned()
        } else {
            format!("Failed {} times in a row", pause.failures)
        };
        let retry_prefix = if pause.blocked {
            "Next try"
        } else {
            "Pause ended"
        };
        alert = alert.child(
            text(format!(
                "{fail_count} · {retry_prefix} at {}",
                day_time_label(&pause.retry_at)
            ))
            .font(theme.tabular_xs())
            .color(theme.colors.subtext0),
        );
        body = body.child(alert);
    }

    if worker.machines.is_empty() {
        body = body.child(
            text("No active machines.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );
    } else {
        let mut table_inner = col()
            .w_full()
            .min_w(620.0)
            .child(
                row()
                    .w_full()
                    .px(12.0)
                    .py(8.0)
                    .gap(10.0)
                    .fill(theme.colors.surface0.alpha(0.32))
                    .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                    .child(
                        row().grow(1.2).min_w(130.0).child(
                            text("Machine ID")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().w(120.0).shrink_by(0.0).child(
                            text("State")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().w(72.0).shrink_by(0.0).justify_end().child(
                            text("Attempts")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().w(64.0).shrink_by(0.0).justify_end().child(
                            text("Age")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().grow(1.0).min_w(120.0).justify_end().child(
                            text("Active run")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    ),
            );

        for (idx, machine) in worker.machines.iter().enumerate() {
            table_inner = table_inner.child(machine_row(
                &safe_name,
                idx,
                machine,
                idx + 1 < worker.machines.len(),
                theme,
            ));
        }
        let table = col()
            .key(format!("worker-machines-table-{safe_name}"))
            .w_full()
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.crust.alpha(0.45))
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0)
            .child(col().w_full().scroll_x().child(table_inner));
        body = body.child(table);
    }

    settings_card(
        "Live machines",
        Some("Provisioned machines currently managed by this worker."),
        Some(status_pill(
            &format!("{}", worker.machines.len()),
            theme.colors.subtext0,
            theme,
        )),
        body,
        theme,
    )
}

fn machine_row(
    safe_worker: &str,
    idx: usize,
    machine: &MachineView,
    has_divider: bool,
    theme: &UsineTheme,
) -> El {
    let id_el = match machine.id.as_deref() {
        Some(id) if !id.trim().is_empty() => text(id.to_owned())
            .help(id.to_owned())
            .font(theme.mono_sm())
            .color(theme.colors.text)
            .truncate(),
        _ => text("Pending ID")
            .font(theme.kit.ty.small)
            .color(theme.colors.overlay0),
    };

    let run_cell = if let Some(run_id) = machine.run_id.as_deref() {
        let short: String = run_id.chars().take(8).collect();
        let target_run = run_id.to_owned();
        row()
            .key(format!("worker-machine-run-{safe_worker}-{idx}"))
            .role("button")
            .label(format!("Open run {short}"))
            .h(22.0)
            .px(8.0)
            .center_y()
            .radius(4.0)
            .fill(theme.colors.mauve.alpha(0.14))
            .border(1.0, theme.colors.mauve.alpha(0.32))
            .cursor(Cursor::Pointer)
            .focusable(true)
            .hover_fill(theme.colors.mauve.alpha(0.22))
            .on_press(move |s: &mut AppState| {
                s.open_run_drawer(target_run.clone());
            })
            .child(
                text(format!("Run {short}"))
                    .font(theme.mono_sm())
                    .color(theme.colors.mauve),
            )
    } else if let Some(att_id) = machine.attempt_id.as_deref() {
        let short: String = att_id.chars().take(8).collect();
        text(format!("Attempt {short}"))
            .font(theme.mono_sm())
            .color(theme.colors.subtext0)
    } else {
        text("—")
            .font(theme.kit.ty.small)
            .color(theme.colors.overlay0)
    };

    let mut r = row()
        .key(format!("worker-machine-row-{safe_worker}-{idx}"))
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(10.0)
        .center_y()
        .child(row().grow(1.2).shrink().min_w(130.0).child(id_el))
        .child(
            row()
                .w(120.0)
                .shrink_by(0.0)
                .child(machine_state_pill(&machine.state, theme)),
        )
        .child(
            row().w(72.0).shrink_by(0.0).justify_end().child(
                text(machine.attempts.to_string())
                    .font(theme.tabular_sm())
                    .color(theme.colors.text),
            ),
        )
        .child(
            row().w(64.0).shrink_by(0.0).justify_end().child(
                text(elapsed_label(&machine.since))
                    .help(machine.since.clone())
                    .font(theme.tabular_xs())
                    .color(theme.colors.subtext0),
            ),
        )
        .child(row().grow(1.0).min_w(120.0).justify_end().child(run_cell));

    if has_divider {
        r = r.border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
    }
    r
}

fn preflight_check_pill(check: &PreflightCheckView, theme: &UsineTheme) -> El {
    match check {
        PreflightCheckView::Passed { .. } => {
            status_pill("Passed", theme.colors.run_succeeded, theme)
        }
        PreflightCheckView::Degraded { .. } => {
            status_pill("Degraded", theme.colors.warning, theme)
        }
        PreflightCheckView::Deferred { .. } => {
            status_pill("Deferred", theme.colors.sapphire, theme)
        }
        PreflightCheckView::Failed { capability, .. } => {
            let suffix = capability
                .as_deref()
                .map(capability_label)
                .unwrap_or("check failed");
            status_pill(&format!("Failed: {suffix}"), theme.colors.run_failed, theme)
        }
        PreflightCheckView::Unknown => status_pill("Unknown", theme.colors.subtext0, theme),
    }
}

fn preflight_check_message(check: &PreflightCheckView) -> Option<&str> {
    match check {
        PreflightCheckView::Degraded { message, .. }
        | PreflightCheckView::Deferred { message, .. }
        | PreflightCheckView::Failed { message, .. } => {
            (!message.trim().is_empty()).then_some(message.as_str())
        }
        PreflightCheckView::Passed { .. } | PreflightCheckView::Unknown => None,
    }
}

fn preflight_and_findings_card(
    state: &AppState,
    worker: &WorkerConfigurationView,
    theme: &UsineTheme,
) -> El {
    let safe_name = sanitize_key_segment(&worker.name);
    let mut body = col().w_full().gap(12.0);

    if worker.provisioner.is_some() {
        body = body.child(
            text("Harness checks run on the first machine, then on the next machine created after the configured interval since the last successful check.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        );
    }

    let has_any = worker.prerequisites.is_some() || !worker.harnesses.is_empty();
    if !has_any {
        body = body.child(
            text("No preflight results recorded since the server started.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );
    } else {
        let mut table_inner = col()
            .w_full()
            .min_w(680.0)
            .child(
                row()
                    .w_full()
                    .px(12.0)
                    .py(8.0)
                    .gap(12.0)
                    .fill(theme.colors.surface0.alpha(0.32))
                    .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                    .child(
                        row().w(200.0).shrink_by(0.0).child(
                            text("Check")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().w(160.0).shrink_by(0.0).child(
                            text("Result")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().w(108.0).shrink_by(0.0).child(
                            text("Checked")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    )
                    .child(
                        row().grow(1.0).min_w(140.0).child(
                            text("Detail")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                    ),
            );

        let total_rows =
            usize::from(worker.prerequisites.is_some()) + worker.harnesses.len();
        let mut rendered = 0usize;

        if let Some(prereq) = worker.prerequisites.as_ref() {
            rendered += 1;
            let detail = if worker.provisioner.is_some() {
                "Provider, gateway, and credentials"
            } else if worker.kind == "ssh" {
                "Machine, Git, memory, gateway, credentials, and Docker"
            } else {
                "Machine, Git, memory, gateway, and credentials"
            };
            let checked = check_checked_at(prereq)
                .map(day_time_label)
                .unwrap_or_else(|| "—".to_owned());
            let msg = preflight_check_message(prereq).unwrap_or("—");

            let mut r = row()
                .key(format!("worker-check-prereq-{safe_name}"))
                .w_full()
                .px(12.0)
                .py(9.0)
                .gap(12.0)
                .items_start()
                .child(
                    col()
                        .w(200.0)
                        .shrink_by(0.0)
                        .gap(2.0)
                        .child(
                            text("Worker prerequisites")
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.text),
                        )
                        .child(
                            text(detail)
                                .font(theme.kit.ty.small)
                                .color(theme.colors.overlay0)
                                .wrap(),
                        ),
                )
                .child(
                    row()
                        .w(160.0)
                        .shrink_by(0.0)
                        .child(preflight_check_pill(prereq, theme)),
                )
                .child(
                    row().w(108.0).shrink_by(0.0).child(
                        text(checked)
                            .font(theme.mono_sm())
                            .color(theme.colors.subtext0),
                    ),
                )
                .child(
                    row().grow(1.0).shrink().min_w(140.0).child(
                        text(msg.to_owned())
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext1)
                            .wrap(),
                    ),
                );
            if rendered < total_rows {
                r = r.border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
            }
            table_inner = table_inner.child(r);
        }

        for hp in &worker.harnesses {
            rendered += 1;
            let harness_pres = state.capabilities.harness(&hp.harness);
            let h_label = harness_pres
                .map(|h| h.label.as_str())
                .filter(|l| !l.trim().is_empty())
                .unwrap_or(hp.harness.as_str());
            let mut subj = row().gap(6.0).center_y().shrink().min_w(0.0);
            if let Some(mark) = harness_pres.and_then(|h| h.mark.as_ref()) {
                subj = subj.child(brand_mark_el(mark).shrink_by(0.0));
            }
            subj = subj.child(
                text(h_label.to_owned())
                    .help(h_label.to_owned())
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.text)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            );

            let checked = check_checked_at(&hp.check)
                .map(day_time_label)
                .unwrap_or_else(|| "—".to_owned());
            let msg = preflight_check_message(&hp.check).unwrap_or("—");

            let mut r = row()
                .key(format!(
                    "worker-check-harness-{safe_name}-{}",
                    sanitize_key_segment(&hp.harness)
                ))
                .w_full()
                .px(12.0)
                .py(9.0)
                .gap(12.0)
                .items_start()
                .child(
                    col()
                        .w(200.0)
                        .shrink_by(0.0)
                        .gap(2.0)
                        .child(subj)
                        .child(
                            text("Harness installed and authenticated")
                                .font(theme.kit.ty.small)
                                .color(theme.colors.overlay0),
                        ),
                )
                .child(
                    row()
                        .w(160.0)
                        .shrink_by(0.0)
                        .child(preflight_check_pill(&hp.check, theme)),
                )
                .child(
                    row().w(108.0).shrink_by(0.0).child(
                        text(checked)
                            .font(theme.mono_sm())
                            .color(theme.colors.subtext0),
                    ),
                )
                .child(
                    row().grow(1.0).shrink().min_w(140.0).child(
                        text(msg.to_owned())
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext1)
                            .wrap(),
                    ),
                );
            if rendered < total_rows {
                r = r.border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
            }
            table_inner = table_inner.child(r);
        }

        let table = col()
            .key(format!("worker-preflight-table-{safe_name}"))
            .w_full()
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.crust.alpha(0.45))
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0)
            .child(col().w_full().scroll_x().child(table_inner));

        body = body.child(table);
    }

    if !worker.findings.is_empty() {
        let mut findings_card = col()
            .key(format!("worker-findings-{safe_name}"))
            .w_full()
            .padding(12.0)
            .gap(6.0)
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.warning.alpha(0.09))
            .border(1.0, theme.colors.warning.alpha(0.36))
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(icon(&icons::ALERT, 14.0).color(theme.colors.warning))
                    .child(
                        text("Preflight findings")
                            .font(theme.kit.ty.ui_medium)
                            .color(theme.colors.warning),
                    ),
            );
        for (idx, finding) in worker.findings.iter().enumerate() {
            findings_card = findings_card.child(
                text(format!("• {finding}"))
                    .key(format!("worker-finding-{safe_name}-{idx}"))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text)
                    .wrap(),
            );
        }
        body = body.child(findings_card);
    }

    settings_card(
        "Preflight & findings",
        Some("Runs at startup, on demand, and when a revision changes slots or adds a worker or agent brain."),
        Some(run_preflight_button(state, worker, "detail", theme)),
        body,
        theme,
    )
}

pub(super) fn worker_read_body(
    state: &AppState,
    worker_name: &str,
    worker: Option<&WorkerConfigurationView>,
    theme: &UsineTheme,
) -> El {
    let Some(w) = worker else {
        return empty_state(
            &icons::SERVER,
            "Worker not found",
            &format!("Instance > Workers has no worker \"{worker_name}\"."),
            Some(
                Button::new("See all workers")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Regular)
                    .on_press(|s: &mut AppState| s.request_navigate(Route::Workers))
                    .build(&theme.kit)
                    .key("worker-missing-back"),
            ),
            theme,
        );
    };

    let mut body = col()
        .key(format!(
            "worker-read-body-{}",
            sanitize_key_segment(worker_name)
        ))
        .w_full()
        .gap(16.0)
        .child(worker_read_summary_card(w, theme));

    if w.provisioner.is_some() || !w.machines.is_empty() {
        body = body.child(machines_card(w, theme));
    }

    body = body.child(preflight_and_findings_card(state, w, theme));
    body
}
