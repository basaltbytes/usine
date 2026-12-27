//! What a worker is doing: status, slots, running attempts, machines, and preflight results.

use crate::commands::{OpensPage, ids};
use crate::ui::components::read::DetailPrefetch;
use rune::{Cursor, El, Tx, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{
    MachineView, PreflightCheckView, RunningAttemptView, WorkerConfigurationView,
};

use super::helpers::{
    capability_label, check_checked_at, creation_failure_title, run_preflight_button,
};
use super::status::WorkerStatus;
use crate::slots::InspectorSection;
use crate::state::{AppState, RowItem, RunList, day_time_label, elapsed_label};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{
    Callout, Column, DataTable, HasRowMenu, Pill, brand_mark_el, compact_empty_state, data_table,
    empty_state, lit_row, loading_skeleton_row, slot_bars, usine_mark_running_el,
};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::status_pill;

fn machine_state_pill(state: &str, theme: &UsineTheme) -> El {
    let (label, tone) = match state {
        "creating" => ("Creating", theme.colors.run_active),
        "preparing" => ("Preparing image", theme.colors.run_active),
        "ready" => ("Ready", theme.colors.run_succeeded),
        "idle" => ("Idle", theme.colors.warning),
        "deleting" => ("Deleting", theme.colors.text_muted),
        other => (other, theme.colors.text_secondary),
    };
    status_pill(label, tone, theme)
}

fn machines_block(state: &AppState, worker: &WorkerConfigurationView, theme: &UsineTheme) -> El {
    let rows = worker
        .machines
        .iter()
        .enumerate()
        .map(|(idx, machine)| machine_row(state, &worker.name, idx, machine, theme));
    block(
        "Live machines",
        None,
        MACHINES.build(rows, state, theme),
        theme,
    )
}

/// A titled part of the live view.
fn block(title: &str, action: Option<El>, body: El, theme: &UsineTheme) -> El {
    col()
        .w_full()
        .gap(6.0)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    text(title.to_owned())
                        .role("heading")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_muted)
                        .grow(1.0),
                )
                .children(action),
        )
        .child(body)
}

fn creation_pause_alert(worker: &WorkerConfigurationView, theme: &UsineTheme) -> Option<El> {
    let pause = worker.provisioning.as_ref()?;
    let mut alert = Callout::danger()
        .title(creation_failure_title(pause))
        .description(pause.message.clone());
    if pause.blocked {
        alert = alert.trailing(status_pill(
            "Backoff active",
            theme.colors.run_failed,
            theme,
        ));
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
        .color(theme.ink(theme.colors.text_muted)),
    );
    Some(alert.build(&theme.kit).key(format!(
        "worker-prov-alert-{}",
        sanitize_key_segment(&worker.name)
    )))
}

const MACHINES: DataTable<5> = data_table(
    "worker-machines",
    [
        Column::Flex("Machine ID", 160.0),
        Column::Left("State", 120.0),
        Column::Right("Attempts", 72.0),
        Column::Right("Age", 64.0),
        Column::Right("Active run", 140.0),
    ],
)
.nested();

fn machine_row(
    state: &AppState,
    worker: &str,
    idx: usize,
    machine: &MachineView,
    theme: &UsineTheme,
) -> El {
    let safe_worker = sanitize_key_segment(worker);
    let of = machine.run_id.as_ref().map(|run| RowItem::Run {
        id: run.clone(),
        list: RunList::Machines(worker.to_owned()),
    });
    let lit = of.as_ref().is_some_and(|of| state.row_menu_open(of));
    let base = lit_row(lit, theme).key(format!("worker-machine-row-{safe_worker}-{idx}"));
    let base = match of {
        Some(of) => base.row_menu(of),
        None => base,
    };
    let id_el = match machine.id.as_deref() {
        Some(id) if !id.trim().is_empty() => text(id.to_owned())
            .help(id.to_owned())
            .font(theme.mono_sm())
            .color(theme.colors.text)
            .truncate(),
        _ => text("Pending ID")
            .font(theme.body_sm())
            .color(theme.detail_ink),
    };

    let run_cell = if let Some(run_id) = machine.run_id.as_deref() {
        let short: String = run_id.chars().take(8).collect();
        let target_run = run_id.to_owned();
        Pill::new(format!("Run {short}"))
            .tone(theme.colors.accent)
            .pressable()
            .build(theme)
            .key(format!("worker-machine-run-{safe_worker}-{idx}"))
            .role("button")
            .label(format!("Open run {short}"))
            .cursor(Cursor::Pointer)
            .focusable(true)
            .prefetch_run(run_id)
            .opens_page(ids::RUN_OPEN.on(target_run.as_str()))
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.follow_link(ids::RUN_OPEN.on(target_run.as_str()), tx);
            })
    } else if let Some(att_id) = machine.attempt_id.as_deref() {
        let short: String = att_id.chars().take(8).collect();
        text(format!("Attempt {short}"))
            .font(theme.mono_sm())
            .color(theme.colors.text_muted)
    } else {
        text("—")
            .font(theme.body_sm())
            .color(theme.colors.text_faint)
    };

    MACHINES.row(
        base.py(8.0).center_y(),
        [
            row().child(id_el),
            row().child(machine_state_pill(&machine.state, theme)),
            row().justify_end().child(
                text(machine.attempts.to_string())
                    .font(theme.body_sm())
                    .color(theme.colors.text),
            ),
            row().justify_end().child(
                text(elapsed_label(&machine.since))
                    .help(machine.since.clone())
                    .font(theme.body_sm())
                    .color(theme.colors.text_muted),
            ),
            row().justify_end().child(run_cell),
        ],
    )
}

fn preflight_check_pill(check: &PreflightCheckView, theme: &UsineTheme) -> El {
    match check {
        PreflightCheckView::Passed { .. } => {
            status_pill("Passed", theme.colors.run_succeeded, theme)
        }
        PreflightCheckView::Degraded { .. } => status_pill("Degraded", theme.colors.warning, theme),
        PreflightCheckView::Deferred { .. } => status_pill("Deferred", theme.colors.info, theme),
        PreflightCheckView::Failed { capability, .. } => {
            let suffix = capability
                .as_deref()
                .map(capability_label)
                .unwrap_or("check failed");
            status_pill(&format!("Failed: {suffix}"), theme.colors.run_failed, theme)
        }
        PreflightCheckView::Unknown => status_pill("Unknown", theme.colors.text_muted, theme),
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

fn preflight_block(state: &AppState, worker: &WorkerConfigurationView, theme: &UsineTheme) -> El {
    let safe_name = sanitize_key_segment(&worker.name);
    let mut body = col().w_full().gap(12.0);

    if worker.prerequisites.is_some() || !worker.harnesses.is_empty() {
        let table = data_table(
            "worker-preflight",
            [
                Column::Flex("Check", 160.0),
                Column::Left("Result", 160.0),
                Column::Left("Checked", 104.0),
                Column::Flex("Detail", 200.0),
            ],
        )
        .nested();
        let mut rows = Vec::new();
        if let Some(prereq) = worker.prerequisites.as_ref() {
            let checked = check_checked_at(prereq)
                .map(day_time_label)
                .unwrap_or_else(|| "—".to_owned());
            let msg = preflight_check_message(prereq).unwrap_or("—");

            let r = table.row(
                row()
                    .key(format!("worker-check-prereq-{safe_name}"))
                    .py(8.0)
                    .items_start(),
                [
                    row().child(
                        text("Worker prerequisites")
                            .font(theme.body_sm())
                            .color(theme.colors.text),
                    ),
                    row().child(preflight_check_pill(prereq, theme)),
                    row().child(
                        text(checked)
                            .font(theme.mono_sm())
                            .color(theme.colors.text_muted),
                    ),
                    row().child(
                        text(msg.to_owned())
                            .font(theme.body_sm())
                            .color(theme.colors.text_secondary)
                            .wrap()
                            .shrink()
                            .min_w(0.0),
                    ),
                ],
            );
            rows.push(r);
        }

        for hp in &worker.harnesses {
            let harness_pres = state.capabilities.harness(&hp.harness);
            let h_label = harness_pres
                .map(|h| h.label.as_str())
                .filter(|l| !l.trim().is_empty())
                .unwrap_or(hp.harness.as_str());
            let mut subj = row().gap(6.0).center_y().shrink().min_w(0.0);
            if let Some(mark) = harness_pres.and_then(|h| h.mark.as_ref()) {
                subj = subj.child(brand_mark_el(mark, theme).shrink_by(0.0));
            }
            subj = subj.child(
                text(h_label.to_owned())
                    .help(h_label.to_owned())
                    .font(theme.body_sm())
                    .color(theme.colors.text)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            );

            let checked = check_checked_at(&hp.check)
                .map(day_time_label)
                .unwrap_or_else(|| "—".to_owned());
            let msg = preflight_check_message(&hp.check).unwrap_or("—");

            let r = table.row(
                row()
                    .key(format!(
                        "worker-check-harness-{safe_name}-{}",
                        sanitize_key_segment(&hp.harness)
                    ))
                    .py(8.0)
                    .items_start(),
                [
                    subj,
                    row().child(preflight_check_pill(&hp.check, theme)),
                    row().child(
                        text(checked)
                            .font(theme.mono_sm())
                            .color(theme.colors.text_muted),
                    ),
                    row().child(
                        text(msg.to_owned())
                            .font(theme.body_sm())
                            .color(theme.colors.text_secondary)
                            .wrap()
                            .shrink()
                            .min_w(0.0),
                    ),
                ],
            );
            rows.push(r);
        }

        let table = table.build(rows, state, theme);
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
            .border(1.0, tone_border(theme.colors.warning))
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(icon(&icons::ALERT, 14.0).color(theme.colors.warning))
                    .child(
                        text("Preflight findings")
                            .font(theme.kit.ty.ui_medium)
                            .color(theme.ink(theme.colors.warning)),
                    ),
            );
        for (idx, finding) in worker.findings.iter().enumerate() {
            findings_card = findings_card.child(
                text(format!("• {finding}"))
                    .key(format!("worker-finding-{safe_name}-{idx}"))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text)
                    .wrap_anywhere(),
            );
        }
        body = body.child(findings_card);
    }

    block(
        "Last preflight",
        Some(run_preflight_button(state, worker, "detail", theme).items_end()),
        body,
        theme,
    )
}

fn status_line(state: &AppState, worker: &WorkerConfigurationView, theme: &UsineTheme) -> El {
    let status = WorkerStatus::of(state, &worker.name);
    let mut line = row()
        .key("worker-live-status")
        .role("status")
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            el().size(8.0, 8.0)
                .radius(999.0)
                .shrink_by(0.0)
                .fill(status.tone(theme))
                .a11y_hidden(),
        )
        .child(
            text(status.label())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text),
        )
        .child(el().grow(1.0));
    if let Some(slots) = worker.slots.as_ref() {
        line = line
            .children(slot_bars(slots.leased, slots.capacity, theme))
            .child(
                text(format!("{}/{} slots in use", slots.leased, slots.capacity))
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text_muted)
                    .shrink_by(0.0),
            );
    }
    line
}

fn attempts_block(state: &AppState, worker_name: &str, theme: &UsineTheme) -> Option<El> {
    let rows: Vec<El> = state
        .desk
        .running
        .iter()
        .filter(|entry| entry.attempt.worker == worker_name)
        .map(|entry| attempt_row(state, entry, theme))
        .collect();
    if rows.is_empty() {
        return None;
    }
    // The rows' hover fill extends past the column's text, so their marks line up with it.
    let body = col().mx(-8.0).children(rows);
    Some(block("Attempts on this worker", None, body, theme))
}

fn attempt_row(state: &AppState, entry: &RunningAttemptView, theme: &UsineTheme) -> El {
    let run_id = entry.run.id.clone();
    let title = entry.item.as_ref().map_or_else(
        || format!("Run {}", run_id.chars().take(8).collect::<String>()),
        |item| item.title.clone(),
    );
    let elapsed = state.live_clocks.bind_duration(
        format!("worker-attempt-{run_id}"),
        &entry.attempt.started_at,
        0,
        "",
        "",
        None,
        state.deterministic_now_ms,
    );
    let of = RowItem::Run {
        id: run_id.clone(),
        list: RunList::Attempts(entry.attempt.worker.clone()),
    };
    lit_row(state.row_menu_open(&of), theme)
        .key(format!("worker-attempt-{}", sanitize_key_segment(&run_id)))
        .row_menu(of)
        .role("button")
        .label(format!("Open run: {title}"))
        .w_full()
        .h(34.0)
        .px(8.0)
        .gap(10.0)
        .center_y()
        .radius(theme.kit.radius.md)
        .cursor(Cursor::Pointer)
        .focusable(true)
        .hover_fill(theme.colors.hover_subtle)
        .prefetch_run(&run_id)
        .opens_page(ids::RUN_OPEN.on(run_id.as_str()))
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.follow_link(ids::RUN_OPEN.on(run_id.as_str()), tx);
        })
        .child(usine_mark_running_el(12.0, theme))
        .children(entry.item.as_ref().map(|item| {
            text(format!("#{}", item.number))
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .shrink_by(0.0)
        }))
        .child(
            text(title)
                .font(theme.kit.ty.ui)
                .color(theme.colors.text)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .child(
            text(entry.attempt.agent.clone())
                .font(theme.kit.ty.small)
                .color(theme.detail_ink)
                .shrink_by(0.0),
        )
        .child(
            elapsed
                .el()
                .font(theme.tabular_xs())
                .color(theme.colors.text_muted)
                .shrink_by(0.0),
        )
}

/// Whether each harness on the worker is signed in, from the last preflight.
pub(super) fn logins_section(
    state: &AppState,
    worker: &WorkerConfigurationView,
    theme: &UsineTheme,
) -> InspectorSection {
    let rows = worker.harnesses.iter().map(|harness| {
        let label = state
            .capabilities
            .harness(&harness.harness)
            .map(|h| h.label.as_str())
            .filter(|label| !label.trim().is_empty())
            .unwrap_or(&harness.harness);
        let (glyph, tone, status) = match &harness.check {
            PreflightCheckView::Passed { .. } => {
                (&icons::CHECK, theme.colors.run_succeeded, "Signed in")
            }
            PreflightCheckView::Degraded { .. } => {
                (&icons::ALERT, theme.colors.warning, "Degraded")
            }
            PreflightCheckView::Deferred { .. } => (&icons::CLOCK, theme.colors.info, "Deferred"),
            PreflightCheckView::Failed { .. } => (&icons::CLOSE, theme.colors.run_failed, "Failed"),
            PreflightCheckView::Unknown => (&icons::QUESTION, theme.colors.text_muted, "Unknown"),
        };
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(icon(glyph, 16.0).color(tone).a11y_hidden())
            .child(
                text(label.to_owned())
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text)
                    .truncate()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0),
            )
            .child(
                text(status)
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text_muted),
            )
    });
    let body = col().w_full().gap(6.0).children(rows);
    InspectorSection::new(body).title("Harness logins")
}

/// What the worker is doing now: status, slots, attempts, machines, and the last preflight.
pub(super) fn worker_live_view(
    state: &AppState,
    worker_name: &str,
    worker: Option<&WorkerConfigurationView>,
    theme: &UsineTheme,
) -> El {
    let Some(w) = worker else {
        return missing_worker(state, worker_name, theme);
    };
    let mut body = col()
        .key(format!("worker-live-{}", sanitize_key_segment(worker_name)))
        .w_full()
        .gap(18.0)
        .child(status_line(state, w, theme));

    if w.kind == "exe.dev" {
        body = body.child(
            Callout::warning()
                .title("Unsupported legacy worker kind")
                .description("This version of usine does not run exe.dev workers. Edit this worker to change its kind, or delete it.")
                .build(&theme.kit)
                .key("worker-legacy-exedev-notice"),
        );
    }
    body = body
        .children(creation_pause_alert(w, theme))
        .children(attempts_block(state, worker_name, theme));
    if !w.machines.is_empty() {
        body = body.child(machines_block(state, w, theme));
    }
    body.child(preflight_block(state, w, theme))
}

fn missing_worker(state: &AppState, worker_name: &str, theme: &UsineTheme) -> El {
    if state.workers_ui.loading && state.workers_ui.data.is_none() {
        return loading_skeleton_row(4, theme).key("loading-skeleton");
    }
    if state.entity_editor.entity.is_some() {
        return compact_empty_state("No live state", theme);
    }
    empty_state(
        &icons::SERVER,
        "Worker not found",
        &format!("Instance > Workers has no worker \"{worker_name}\"."),
        Some(
            Button::new("See all workers")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Regular)
                .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                    s.follow_link(ids::NAV_WORKERS, tx);
                })
                .build(&theme.kit)
                .opens_page(ids::NAV_WORKERS)
                .key("worker-missing-back"),
        ),
        theme,
    )
}
