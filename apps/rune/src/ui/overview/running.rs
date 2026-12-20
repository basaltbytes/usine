use super::{OriginLookup, clickable_task_cell, overview_table_header};
use crate::state::{AppState, clock_label, full_time_label};
use crate::theme::UsineTheme;
use crate::ui::components::{compact_pill, panel_card, section_heading, usine_mark_running_el};
use crate::ui::live_clock::{LiveClockKind, duration_placeholder};
use crate::ui::run::parts::{run_who_el, short_loop_name};
use chrono::{DateTime, Utc};
use rune::{Align, Cursor, El, col, row, text};
use std::time::Duration;
use usine_rune_core::api::types::{RunningAttemptView, RunningWarning, WorkerDeskView};

const RUNNING_COL_LOOP: f32 = 136.0;
const RUNNING_COL_ELAPSED: f32 = 72.0;
const RUNNING_COL_ACTIVITY: f32 = 92.0;

pub(super) fn running_section(
    state: &AppState,
    lookup: &OriginLookup<'_>,
    running: &[RunningAttemptView],
    workers: &[WorkerDeskView],
    now: DateTime<Utc>,
    theme: &UsineTheme,
) -> El {
    let mut section = col()
        .key("section-running")
        .w_full()
        .gap(10.0)
        .child(section_heading("Running", Some(running.len()), None, theme));

    if let Some(upgrade) = workers.iter().find_map(|w| w.upgrade_wait.as_ref()) {
        section = section.child(
            text(format!(
                "Waiting for the upgrade restart to {}",
                upgrade.target
            ))
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted),
        );
    }

    if running.is_empty() {
        return section.child(
            text("Nothing running")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted),
        );
    }

    let head_style = theme.kit.ty.small_medium;
    let muted = theme.colors.text_muted;
    let table_head = overview_table_header("overview-running-header", theme)
        .child(
            text("Item")
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            text("Loop")
                .w(RUNNING_COL_LOOP)
                .shrink_by(0.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            row()
                .w(RUNNING_COL_ELAPSED)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Elapsed").font(head_style).color(muted)),
        )
        .child(
            row()
                .w(RUNNING_COL_ACTIVITY)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Last activity").font(head_style).color(muted)),
        );

    let mut table_inner = col().w_full().min_w(600.0).child(table_head);
    for (idx, entry) in running.iter().enumerate() {
        table_inner = table_inner.child(render_running_row(idx, entry, state, lookup, now, theme));
    }
    let table = panel_card(theme)
        .padding(0.0)
        .gap(0.0)
        .clip_soft(0.0)
        .child(col().w_full().scroll_x().child(table_inner));

    section.child(table)
}

fn render_running_row(
    idx: usize,
    entry: &RunningAttemptView,
    state: &AppState,
    lookup: &OriginLookup<'_>,
    now: DateTime<Utc>,
    theme: &UsineTheme,
) -> El {
    let run = &entry.run;
    let rid = run.id.clone();
    let tabular_row = theme.table_cell_tabular();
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
        text(LiveClockKind::OverviewAgo.placeholder())
            .align(Align::End)
            .font(tabular_row)
            .color(theme.colors.text_muted)
            .help(activity_tip)
            .live_text(&handle)
    } else {
        text("active")
            .align(Align::End)
            .font(tabular_row)
            .color(theme.colors.text_muted)
            .help(activity_tip)
    };

    let mut pills: Vec<El> = Vec::new();
    if run.ci_wait.is_some() {
        pills.push(compact_pill(
            "Waiting for CI",
            theme.colors.run_waiting,
            theme,
        ));
    }
    if let Some(pr) = &run.provider_retry {
        pills.push(
            compact_pill("Provider retry", theme.colors.warning, theme).help(pr.message.clone()),
        );
    }
    if let Some(mw) = &run.machine_wait {
        pills.push(
            compact_pill(
                &format!("Waiting for {}", mw.worker),
                theme.colors.warning,
                theme,
            )
            .help(mw.message.clone()),
        );
    }
    if let Some(uw) = &run.upgrade_wait {
        pills.push(compact_pill(
            &format!("Upgrade wait ({})", uw.target),
            theme.colors.run_waiting,
            theme,
        ));
    }
    for warning in &entry.warnings {
        match warning {
            RunningWarning::WorkerSilent {
                worker,
                last_answered_at,
            } => {
                pills.push(compact_pill(
                    &format!("{worker} silent since {}", clock_label(last_answered_at)),
                    theme.colors.warning,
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
                pills.push(
                    compact_pill(
                        &format!("{agent}: {retries} {noun} since {}", clock_label(since)),
                        theme.colors.warning,
                        theme,
                    )
                    .help(message.clone()),
                );
            }
        }
    }

    let mut item_col = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(4.0)
        .child(clickable_task_cell(
            lookup,
            &run.repository,
            entry.item.as_ref(),
            &run.id,
            theme,
        ))
        .child(
            row()
                .w_full()
                .gap(10.0)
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
                        .color(theme.colors.text_faint),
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
        .w(RUNNING_COL_LOOP)
        .h(20.0)
        .shrink_by(0.0)
        .gap(6.0)
        .center_y()
        .child(usine_mark_running_el(12.0, theme))
        .child(
            text(short_loop_name(&run.loop_name).to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.accent)
                .truncate()
                .shrink()
                .min_w(0.0)
                .help(run.loop_name.clone()),
        );

    let elapsed_col = row()
        .w(RUNNING_COL_ELAPSED)
        .h(20.0)
        .shrink_by(0.0)
        .justify_end()
        .center_y()
        .child(
            text(duration_placeholder("", ""))
                .align(Align::End)
                .font(theme.mono_table())
                .color(theme.colors.text)
                .help(format!(
                    "Started {}",
                    full_time_label(&entry.attempt.started_at)
                ))
                .live_text(&elapsed_handle),
        );

    let activity_col = row()
        .w(RUNNING_COL_ACTIVITY)
        .h(20.0)
        .shrink_by(0.0)
        .justify_end()
        .center_y()
        .child(activity_el);

    let mut r = row()
        .key(format!("running-{}", run.id))
        .w_full()
        .px(14.0)
        .py(11.0)
        .gap(12.0)
        .items_start()
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| s.open_run_drawer(rid.clone()))
        .child(item_col)
        .child(loop_col)
        .child(elapsed_col)
        .child(activity_col);

    if idx > 0 {
        r = r.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
    }
    r
}
