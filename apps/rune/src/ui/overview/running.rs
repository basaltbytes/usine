use super::{Origins, approval_reason, clickable_task_cell, inline_pill, now};
use crate::commands::{OpensPage, ids};
use crate::state::{AppState, RowItem, RunList, clock_label, full_time_label};
use crate::theme::UsineTheme;
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::{
    Column, DataTable, HasRowMenu, data_table, lit_row, section_heading, usine_mark_running_el,
};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::run::parts::{reconnection_line, run_who_el, short_loop_name, upgrade_wait_line};
use chrono::{DateTime, Utc};
use rune::{Align, Cursor, El, Tx, col, row, text};
use std::time::Duration;
use usine_rune_core::api::types::{RunningAttemptView, RunningWarning, WorkerDeskView};

fn nothing_running_copy(workers: &[WorkerDeskView]) -> String {
    let total: u64 = workers.iter().map(|w| w.slots.capacity).sum();
    let free: u64 = workers
        .iter()
        .map(|w| w.slots.capacity.saturating_sub(w.slots.leased))
        .sum();
    if total == 0 {
        "Nothing running".to_owned()
    } else {
        let noun = if total == 1 { "slot" } else { "slots" };
        format!("Nothing running, {free} of {total} worker {noun} free")
    }
}

pub(super) fn running_section(state: &AppState, theme: &UsineTheme) -> El {
    let running = &state.desk.running;
    let workers = &state.desk.workers;
    let mut section = col()
        .key("section-running")
        .w_full()
        .gap(12.0)
        .child(section_heading("Running", Some(running.len()), None, theme));

    if let Some(upgrade) = workers.iter().find_map(|w| w.upgrade_wait.as_ref()) {
        section = section.child(
            text(upgrade_wait_line(upgrade))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    }

    if running.is_empty() {
        return section.child(
            text(nothing_running_copy(workers))
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted),
        );
    }

    let lookup = &state.overview_origins.get(state);
    let now = now(state);
    let rows = running
        .iter()
        .map(|entry| render_running_row(entry, state, lookup, now, theme));
    section.child(RUNNING.build(rows, state, theme))
}

const RUNNING: DataTable<4> = data_table(
    "overview-running",
    [
        Column::Flex("Item", 240.0),
        Column::Left("Loop", 136.0),
        Column::Right("Elapsed", 80.0),
        Column::Right("Last activity", 92.0),
    ],
);

fn render_running_row(
    entry: &RunningAttemptView,
    state: &AppState,
    lookup: &Origins,
    now: DateTime<Utc>,
    theme: &UsineTheme,
) -> El {
    let run = &entry.run;
    let rid = run.id.clone();
    let elapsed_cadence = DateTime::parse_from_rfc3339(&entry.attempt.started_at)
        .ok()
        .and_then(|started| {
            let secs = now
                .signed_duration_since(started.with_timezone(&Utc))
                .num_seconds();
            (secs >= 60).then_some(Duration::from_secs(15))
        });
    let elapsed_handle = state.live_clocks.bind_duration(
        format!("overview-running-dur-{}", run.id),
        &entry.attempt.started_at,
        0,
        "",
        "",
        elapsed_cadence,
        state.deterministic_now_ms,
    );
    let activity_tip = entry
        .last_activity_at
        .as_deref()
        .map(|ts| format!("Last activity {}", full_time_label(ts)))
        .unwrap_or_else(|| "Active attempt".to_owned());
    let activity_el = if let Some(ts) = entry.last_activity_at.as_deref() {
        let handle = state.live_clocks.bind(
            format!("overview-running-act-{}", run.id),
            ts,
            LiveClockKind::OverviewAgo,
            state.deterministic_now_ms,
        );
        handle
            .el()
            .align(Align::End)
            .font(theme.body_sm())
            .color(theme.colors.text_muted)
            .help(activity_tip)
    } else {
        text("active")
            .align(Align::End)
            .font(theme.body_sm())
            .color(theme.colors.text_muted)
            .help(activity_tip)
    };

    let mut pills: Vec<El> = Vec::new();
    if let Some(reconnecting) = &run.reconnecting {
        pills.push(inline_pill(
            "Reconnecting",
            theme.colors.warning,
            Some(reconnecting.plain()),
            theme,
        ));
    } else if let Some(line) = reconnection_line(run.reconnection.as_ref(), state) {
        pills.push(inline_pill(line, theme.colors.run_waiting, None, theme));
    }
    if run.ci_wait.is_some() {
        pills.push(inline_pill(
            "Waiting for CI",
            theme.colors.run_waiting,
            None,
            theme,
        ));
    }
    if let Some(pr) = &run.provider_retry {
        pills.push(inline_pill(
            "Provider retry",
            theme.colors.warning,
            Some(pr.message.clone()),
            theme,
        ));
    }
    if let Some(mw) = &run.machine_wait {
        pills.push(inline_pill(
            &format!("Waiting for {}", mw.worker),
            theme.colors.warning,
            Some(mw.message.clone()),
            theme,
        ));
    }
    if let Some(uw) = &run.upgrade_wait {
        pills.push(inline_pill(
            &format!("Upgrade wait ({})", uw.target),
            theme.colors.run_waiting,
            None,
            theme,
        ));
    }
    for warning in &entry.warnings {
        match warning {
            RunningWarning::WorkerSilent {
                worker,
                last_answered_at,
            } => {
                pills.push(inline_pill(
                    &format!("{worker} silent since {}", clock_label(last_answered_at)),
                    theme.colors.warning,
                    None,
                    theme,
                ));
            }
            RunningWarning::ProviderRetrying {
                agent,
                message,
                retries,
                since,
            } => {
                let noun = if *retries == 1 { "retry" } else { "retries" };
                pills.push(inline_pill(
                    &format!("{agent}: {retries} {noun} since {}", clock_label(since)),
                    theme.colors.warning,
                    Some(message.clone()),
                    theme,
                ));
            }
        }
    }

    let mut item_col = col()
        .gap(4.0)
        .child(row().w_full().child(clickable_task_cell(
            lookup,
            &run.repository,
            entry.item.as_ref(),
            Some(run),
            theme,
        )))
        .children(approval_reason(run.approval_reason.as_deref(), theme))
        .child(
            row()
                .w_full()
                .gap(12.0)
                .center_y()
                .flex_wrap()
                .child(run_who_el(
                    &entry.attempt.agent,
                    &entry.attempt.brain,
                    state,
                    theme,
                ))
                .child(
                    text(entry.attempt.worker.clone())
                        .font(theme.mono_sm())
                        .color(theme.detail_ink),
                ),
        );

    if !pills.is_empty() {
        let mut pills_row = row().w_full().gap(6.0).flex_wrap();
        for pill in pills {
            pills_row = pills_row.child(pill);
        }
        item_col = item_col.child(pills_row);
    }

    let loop_col = row()
        .h(20.0)
        .shrink_by(0.0)
        .gap(6.0)
        .center_y()
        .child(usine_mark_running_el(12.0, theme))
        .child(
            text(short_loop_name(&run.loop_name).to_owned())
                .font(theme.body_sm())
                .color(theme.ink(theme.colors.accent))
                .truncate()
                .shrink()
                .min_w(0.0)
                .help(run.loop_name.clone()),
        );

    let elapsed_col = row().h(20.0).shrink_by(0.0).justify_end().center_y().child(
        elapsed_handle
            .el()
            .align(Align::End)
            .font(theme.body_sm())
            .color(theme.colors.text)
            .help(format!(
                "Started {}",
                full_time_label(&entry.attempt.started_at)
            )),
    );

    let activity_col = row()
        .h(20.0)
        .shrink_by(0.0)
        .justify_end()
        .center_y()
        .child(activity_el);

    let of = RowItem::Run {
        id: run.id.clone(),
        list: RunList::Running,
    };
    RUNNING.row(
        lit_row(state.row_menu_open(&of), theme)
            .key(format!("running-{}", run.id))
            .row_menu(of)
            .py(12.0)
            .items_start()
            .hover(theme.colors.hover_subtle)
            .cursor(Cursor::Pointer)
            .prefetch_run(&rid)
            .opens_page(ids::RUN_OPEN.on(rid.as_str()))
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.run_command(ids::RUN_OPEN.on(rid.as_str()), tx);
            }),
        [item_col, loop_col, elapsed_col, activity_col],
    )
}
