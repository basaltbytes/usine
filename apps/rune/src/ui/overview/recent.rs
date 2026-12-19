use super::{OriginLookup, approval_reason, clickable_task_cell, overview_table_header};
use crate::state::{AppState, duration_label_web, full_time_label};
use crate::theme::UsineTheme;
use crate::ui::components::{item_mark_el, panel_card, section_heading};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::run::parts::{run_verdict_el, short_loop_name};
use chrono::{DateTime, Utc};
use rune::{Align, Cursor, El, TextStyle, col, row, text};
use usine_rune_core::api::types::{
    AttemptOutcomeView, LastOutcomeView, RunSummaryView, run_verdict_view,
};

const RECENT_COL_LOOP: f32 = 124.0;
const RECENT_COL_OUTCOME: f32 = 128.0;
const RECENT_COL_DURATION: f32 = 72.0;
const RECENT_COL_CLOSED: f32 = 84.0;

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

pub(super) fn recent_runs_section(
    state: &AppState,
    lookup: &OriginLookup<'_>,
    outcomes: &[LastOutcomeView],
    now: DateTime<Utc>,
    theme: &UsineTheme,
) -> El {
    let section = col()
        .key("section-recent-runs")
        .w_full()
        .gap(10.0)
        .child(section_heading("Recent runs", None, None, theme));

    if outcomes.is_empty() {
        return section.child(
            text("No recent runs")
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0),
        );
    }

    let head_style = theme.kit.ty.small_medium;
    let muted = theme.colors.subtext0;
    let table_head = overview_table_header("overview-recent-runs-header", theme)
        .child(
            text("Item")
                .grow(1.0)
                .shrink()
                .min_w(200.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            text("Loop")
                .w(RECENT_COL_LOOP)
                .shrink_by(0.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            text("Outcome")
                .w(RECENT_COL_OUTCOME)
                .shrink_by(0.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            row()
                .w(RECENT_COL_DURATION)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Duration").font(head_style).color(muted)),
        )
        .child(
            row()
                .w(RECENT_COL_CLOSED)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Closed").font(head_style).color(muted)),
        );

    let loop_style = TextStyle::new(12.0, 500.0).lh(20.0);
    let closed_style = TextStyle::new(12.0, 400.0).lh(20.0).features("'tnum' 1");

    let mut table_inner = col().grow(1.0).w(0.0).min_w(680.0).child(table_head);
    for (idx, entry) in outcomes.iter().enumerate() {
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

        let mut r = row()
            .key(format!("outcome-{}", run.id))
            .w_full()
            .px(14.0)
            .py(10.0)
            .gap(12.0)
            .center_y()
            .hover(theme.colors.surface0.alpha(0.65))
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut AppState| s.open_run_drawer(rid.clone()))
            .child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(200.0)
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
                                &run.id,
                                theme,
                            ))
                            .children(pr_badge),
                    )
                    .children(approval_reason(run.approval_reason.as_deref(), theme)),
            )
            .child(
                text(short_loop_name(&run.loop_name).to_owned())
                    .w(RECENT_COL_LOOP)
                    .shrink_by(0.0)
                    .font(loop_style)
                    .color(theme.colors.mauve)
                    .truncate()
                    .help(run.loop_name.clone()),
            )
            .child(
                row()
                    .w(RECENT_COL_OUTCOME)
                    .h(20.0)
                    .shrink_by(0.0)
                    .center_y()
                    .child(run_verdict_el(&verdict, theme)),
            )
            .child(
                row()
                    .w(RECENT_COL_DURATION)
                    .h(20.0)
                    .shrink_by(0.0)
                    .justify_end()
                    .center_y()
                    .child(
                        text(dur_label)
                            .align(Align::End)
                            .font(theme.mono_table())
                            .color(theme.colors.subtext0),
                    ),
            )
            .child(
                row()
                    .w(RECENT_COL_CLOSED)
                    .h(20.0)
                    .shrink_by(0.0)
                    .justify_end()
                    .center_y()
                    .child(
                        text(LiveClockKind::OverviewAgo.placeholder())
                            .align(Align::End)
                            .font(closed_style)
                            .color(theme.colors.subtext0)
                            .help(full_time_label(&entry.closed_at))
                            .live_text(&ago_handle),
                    ),
            );

        if idx > 0 {
            r = r.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
        }
        table_inner = table_inner.child(r);
    }

    let table = panel_card(theme)
        .padding(0.0)
        .gap(0.0)
        .clip_soft(0.0)
        .child(row().w_full().scroll_x().child(table_inner));

    section.child(table)
}
