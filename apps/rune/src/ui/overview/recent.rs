use super::{approval_reason, clickable_task_cell, now};
use crate::commands::{OpensPage, ids};
use crate::state::{AppState, RowItem, RunList, duration_label_web, full_time_label};
use crate::theme::UsineTheme;
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::{
    Column, HasRowMenu, compact_empty_state, data_table, item_mark_el, lit_row, section_heading,
};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::run::parts::{run_verdict_el, short_loop_name};
use chrono::{DateTime, Utc};
use rune::{Align, Cursor, El, Tx, col, row, text};
use usine_rune_core::api::types::{AttemptOutcomeView, RunSummaryView, run_verdict_view};

fn attempts_duration_ms(run: &RunSummaryView, now: DateTime<Utc>) -> Option<u64> {
    if run.attempts.is_empty() {
        return None;
    }
    let mut total: u64 = 0;
    for att in &run.attempts {
        let start = DateTime::parse_from_rfc3339(&att.started_at)
            .ok()?
            .with_timezone(&Utc);
        let end = if att.outcome.is_none() {
            now
        } else {
            DateTime::parse_from_rfc3339(att.ended_at.as_deref()?)
                .ok()?
                .with_timezone(&Utc)
        };
        let delta = end.signed_duration_since(start).num_milliseconds().max(0) as u64;
        total = total.saturating_add(delta);
    }
    Some(total)
}

fn pull_request_number_from_url(url: &str) -> Option<u64> {
    let (_, tail) = url.rsplit_once("/pull/")?;
    let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
    digits.parse::<u64>().ok()
}

pub(super) fn recent_runs_section(state: &AppState, theme: &UsineTheme) -> El {
    let outcomes = &state.desk.last_outcomes;
    let section = col()
        .key("section-recent-runs")
        .w_full()
        .gap(12.0)
        .child(section_heading("Recent runs", None, None, theme));

    if outcomes.is_empty() {
        return section.child(compact_empty_state("No recent runs", theme));
    }

    let lookup = &state.overview_origins.get(state);
    let now = now(state);
    let table = data_table(
        "overview-recent-runs",
        [
            Column::Flex("Item", 200.0),
            Column::Left("Loop", 124.0),
            Column::Left("Outcome", 128.0),
            Column::Right("Duration", 72.0),
            Column::Right("Closed", 84.0),
        ],
    );
    let mut rows = Vec::new();
    for entry in outcomes {
        let run = &entry.run;
        let rid = run.id.clone();
        let ended_outcome = run
            .attempts
            .last()
            .and_then(|att| att.outcome.as_ref())
            .and_then(AttemptOutcomeView::succeeded_outcome);
        let verdict = run_verdict_view(&run.state, ended_outcome);
        let dur_label = attempts_duration_ms(run, now)
            .map(duration_label_web)
            .unwrap_or_else(|| "—".to_owned());

        let origin_num = entry.item.as_ref().map(|it| lookup.resolve(it).number);
        let pr_badge = run.pull_request_url.as_deref().and_then(|url| {
            let num = pull_request_number_from_url(url)?;
            if Some(num) == origin_num {
                return None;
            }
            Some(item_mark_el("pr", "pr-open", num, Some(url), theme))
        });

        let ago_handle = state.live_clocks.bind(
            format!("overview-outcome-ago-{}", run.id),
            &entry.closed_at,
            LiveClockKind::OverviewAgo,
            state.deterministic_now_ms,
        );

        let of = RowItem::Run {
            id: run.id.clone(),
            list: RunList::Recent,
        };
        let r = table.row(
            lit_row(state.row_menu_open(&of), theme)
                .key(format!("outcome-{}", run.id))
                .row_menu(of)
                .py(8.0)
                .center_y()
                .hover(theme.colors.hover_subtle)
                .cursor(Cursor::Pointer)
                .prefetch_run(&rid)
                .opens_page(ids::RUN_OPEN.on(rid.as_str()))
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    s.run_command(ids::RUN_OPEN.on(rid.as_str()), tx);
                }),
            [
                col()
                    .pr(12.0)
                    .gap(4.0)
                    .child(
                        row()
                            .w_full()
                            .gap(8.0)
                            .center_y()
                            .child(clickable_task_cell(
                                lookup,
                                &run.repository,
                                entry.item.as_ref(),
                                Some(run),
                                theme,
                            ))
                            .children(pr_badge),
                    )
                    .children(approval_reason(run.approval_reason.as_deref(), theme)),
                text(short_loop_name(&run.loop_name).to_owned())
                    .font(theme.body_sm())
                    .color(theme.ink(theme.colors.accent))
                    .truncate()
                    .help(run.loop_name.clone()),
                row()
                    .h(20.0)
                    .shrink_by(0.0)
                    .center_y()
                    .child(run_verdict_el(&verdict, theme)),
                row().h(20.0).shrink_by(0.0).justify_end().center_y().child(
                    text(dur_label)
                        .align(Align::End)
                        .font(theme.body_sm())
                        .color(theme.colors.text_muted),
                ),
                row().h(20.0).shrink_by(0.0).justify_end().center_y().child(
                    ago_handle
                        .el()
                        .align(Align::End)
                        .font(theme.body_sm())
                        .color(theme.colors.text_muted)
                        .help(full_time_label(&entry.closed_at)),
                ),
            ],
        );
        rows.push(r);
    }
    section.child(table.build(rows, state, theme))
}
