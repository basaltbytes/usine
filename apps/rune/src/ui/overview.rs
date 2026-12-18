//! Overview screen matching `apps/web/src/features/overview/overview.page.tsx`:
//! Header (`deskCounts` + `lastCheckedLabel`), optional `Statistics` (full mode only), optional
//! `New project` prompt when empty (full mode admin), `Needs attention`, `Running`, `Stalled`
//! (shared `StallAction`), `Recent runs`, and sleek horizontal `WorkersLine` footer.

use std::collections::HashMap;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rune::{Align, Cursor, El, TextStyle, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{
    AttemptOutcomeView, BoardItemLink, DeskView, FactoryOverview, LastOutcomeView, OperatorView,
    PollStatusView, PreflightCheckView, ProjectView, ProvisioningPauseView, RunSummaryView,
    RunningAttemptView, RunningWarning, StalledItemView, WorkerDeskView, run_verdict_view,
};

use crate::state::{
    AppState, Route, clock_label, duration_label_web, full_time_label, relative_time,
};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    empty_state, item_mark_el, page_scroll, panel_card, section_heading, usine_mark_running_el,
};
use crate::ui::live_clock::{LiveClockKind, duration_placeholder};
use crate::ui::overview_needs::attention_section;
use crate::ui::run_parts::{run_verdict_el, run_who_el, short_loop_name, short_prefix};
use crate::ui::stall::{StallActionAppearance, resolve_harness_label, stall_action_button};
use crate::ui::statistics;

/// Formats the Overview header inline summary (`"1 running · 1 stalled · 3 need attention"`),
/// omitting zero segments, or `"All clear"` when quiet.
pub fn desk_counts(desk: &DeskView, needs_count: usize) -> String {
    let mut parts = Vec::new();
    if !desk.running.is_empty() {
        parts.push(format!("{} running", desk.running.len()));
    }
    if !desk.not_moving.is_empty() {
        parts.push(format!("{} stalled", desk.not_moving.len()));
    }
    if needs_count > 0 {
        let verb = if needs_count == 1 {
            "needs attention"
        } else {
            "need attention"
        };
        parts.push(format!("{needs_count} {verb}"));
    }
    if parts.is_empty() {
        "All clear".to_owned()
    } else {
        parts.join(" · ")
    }
}

/// Formats the most recent repository poll age (`"Checked just now"`, `"Checked 12s ago"`,
/// `"Checked 2m ago"`, or `"Not checked yet"`), returning `None` when no repositories exist.
pub fn last_checked_label(polls: &[PollStatusView], now: DateTime<Utc>) -> Option<String> {
    if polls.is_empty() {
        return None;
    }
    let newest = polls
        .iter()
        .filter_map(|p| {
            let iso = p.polled_at.as_deref()?;
            DateTime::parse_from_rfc3339(iso)
                .ok()
                .map(|dt| dt.with_timezone(&Utc))
        })
        .max();

    let Some(latest) = newest else {
        return Some("Not checked yet".to_owned());
    };
    let secs = now.signed_duration_since(latest).num_seconds().max(0);
    if secs < 5 {
        Some("Checked just now".to_owned())
    } else if secs < 60 {
        Some(format!("Checked {secs}s ago"))
    } else if secs < 3_600 {
        Some(format!("Checked {}m ago", secs / 60))
    } else if secs < 86_400 {
        Some(format!("Checked {}h ago", secs / 3_600))
    } else {
        Some(format!("Checked {}d ago", secs / 86_400))
    }
}

fn polls_tooltip(polls: &[PollStatusView]) -> String {
    polls
        .iter()
        .map(|p| {
            let when = p
                .polled_at
                .as_deref()
                .map(full_time_label)
                .unwrap_or_else(|| "not checked yet".to_owned());
            format!("{}: {when}", p.repository)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn latest_poll_iso(polls: &[PollStatusView]) -> Option<&str> {
    polls
        .iter()
        .filter_map(|p| {
            let iso = p.polled_at.as_deref()?;
            DateTime::parse_from_rfc3339(iso)
                .ok()
                .map(|dt| (dt.timestamp_millis(), iso))
        })
        .max_by_key(|(ms, _)| *ms)
        .map(|(_, iso)| iso)
}

/// Renders the essential-mode Overview screen.
pub fn view(state: &AppState, theme: &UsineTheme) -> El {
    let needs = state.overview.as_ref().map(|o| o.needs_you()).unwrap_or(&[]);
    let dismissed = state
        .overview
        .as_ref()
        .map(|o| o.dismissed_needs())
        .unwrap_or(&[]);
    let read_only = state
        .overview
        .as_ref()
        .is_some_and(FactoryOverview::is_needs_setup);
    let now = state
        .deterministic_now_ms
        .and_then(DateTime::from_timestamp_millis)
        .unwrap_or_else(Utc::now);

    let counts = desk_counts(&state.desk, needs.len());
    let checked_tip = polls_tooltip(&state.desk.polls);
    let checked_el = if state.desk.polls.is_empty() {
        None
    } else {
        let label_el = if let Some(iso) = latest_poll_iso(&state.desk.polls) {
            let handle = state.live_clocks.bind(
                "overview-last-checked",
                iso,
                LiveClockKind::CheckedPrefix,
                state.deterministic_now_ms,
            );
            text(LiveClockKind::CheckedPrefix.placeholder())
                .align(Align::End)
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0)
                .live_text(&handle)
        } else {
            text("Not checked yet")
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0)
        };
        Some(
            row()
                .key("overview-last-checked")
                .gap(6.0)
                .center_y()
                .help(checked_tip)
                .child(icon(&icons::REFRESH, 12.0).color(theme.colors.overlay0))
                .child(label_el),
        )
    };

    let header = row()
        .key("overview-header")
        .w_full()
        .center_y()
        .justify_between()
        .gap(12.0)
        .flex_wrap()
        .child(
            row()
                .gap(12.0)
                .center_y()
                .flex_wrap()
                .child(
                    text("Overview")
                        .font(theme.heading_xl())
                        .color(theme.colors.text),
                )
                .child(
                    text(counts)
                        .key("overview-desk-counts")
                        .font(theme.tabular_xs())
                        .color(theme.colors.subtext0),
                ),
        )
        .children(checked_el);

    let ordered_projects = state.ordered_projects();
    let origin_lookup = OriginLookup::build(state, &ordered_projects);

    let mut content = col()
        .key("overview-content")
        .w_full()
        .gap(24.0)
        .child(header);

    if state.shows_statistics() {
        content = content.child(statistics::overview_section(state, theme));
    }

    if ordered_projects.is_empty()
        && !state.in_setup()
        && state.shows_view(OperatorView::Configuration)
        && state.is_admin()
    {
        content = content.child(
            col().key("overview-no-projects").w_full().child(empty_state(
                &icons::BOARD,
                "No projects yet",
                "Create a project to connect a repository and start running loops.",
                Some(
                    Button::new("New project")
                        .icon(&icons::PLUS)
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .on_press(|s: &mut AppState| s.request_navigate(Route::NewProject))
                        .build(&theme.kit)
                        .key("overview-new-project-btn"),
                ),
                theme,
            )),
        );
    }

    content = content
        .child(attention_section(state, needs, dismissed, theme))
        .child(running_section(
            state,
            &origin_lookup,
            &state.desk.running,
            &state.desk.workers,
            now,
            theme,
        ))
        .child(stalled_section(
            state,
            &origin_lookup,
            &state.desk.not_moving,
            read_only,
            theme,
        ))
        .child(recent_runs_section(
            state,
            &origin_lookup,
            &state.desk.last_outcomes,
            now,
            theme,
        ));

    if !state.desk.workers.is_empty() {
        content = content.child(workers_line(&state.desk.workers, theme));
    }

    page_scroll("overview-scroll", content, theme)
}

/// Pre-indexed O(1) lookup table built once per `overview::view` pass so Running, Stalled, and
/// Recent runs rows never linearly scan `identities` or sort `ordered_projects` per row.
struct OriginLookup<'a> {
    by_item_key: HashMap<&'a str, &'a BoardItemLink>,
    project_by_repo: HashMap<&'a str, String>,
    ordered_projects: &'a [&'a ProjectView],
}

impl<'a> OriginLookup<'a> {
    fn build(state: &'a AppState, ordered_projects: &'a [&'a ProjectView]) -> Self {
        let mut by_item_key: HashMap<&'a str, &'a BoardItemLink> = HashMap::new();
        if let Some(overview) = &state.overview {
            let identities = match overview {
                FactoryOverview::Ready { identities, .. }
                | FactoryOverview::NeedsSetup { identities, .. } => identities,
            };
            by_item_key.reserve(identities.len() * 2);
            for identity in identities {
                let Some(origin) = identity
                    .items
                    .iter()
                    .filter(|m| m.kind == "issue")
                    .min_by_key(|m| m.number)
                    .or_else(|| identity.items.iter().min_by_key(|m| m.number))
                else {
                    continue;
                };
                by_item_key.entry(identity.item_key.as_str()).or_insert(origin);
                for member in &identity.items {
                    by_item_key.entry(member.item_key.as_str()).or_insert(origin);
                }
            }
        }

        let mut project_by_repo: HashMap<&'a str, String> =
            HashMap::with_capacity(ordered_projects.len() * 2);
        for project in ordered_projects {
            let pid = project.project_id().into_owned();
            project_by_repo
                .entry(project.repository.as_str())
                .or_insert_with(|| pid.clone());
            for repo in &project.repositories {
                project_by_repo
                    .entry(repo.as_str())
                    .or_insert_with(|| pid.clone());
            }
            for lane in &project.board.lanes {
                for card in lane.items() {
                    let Some(origin) = card.origin_item() else {
                        continue;
                    };
                    by_item_key.entry(card.item_key.as_str()).or_insert(origin);
                    for member in &card.items {
                        by_item_key.entry(member.item_key.as_str()).or_insert(origin);
                    }
                }
            }
        }

        Self {
            by_item_key,
            project_by_repo,
            ordered_projects,
        }
    }

    fn resolve(&self, item: &'a BoardItemLink) -> &'a BoardItemLink {
        self.by_item_key
            .get(item.item_key.as_str())
            .copied()
            .unwrap_or(item)
    }

    fn project_for_repository(&self, repository: &str) -> Option<String> {
        if let Some(pid) = self.project_by_repo.get(repository) {
            return Some(pid.clone());
        }
        self.ordered_projects
            .iter()
            .find(|p| {
                p.repository.eq_ignore_ascii_case(repository)
                    || p.repositories
                        .iter()
                        .any(|r| r.eq_ignore_ascii_case(repository))
            })
            .map(|p| p.project_id().into_owned())
    }
}

fn clickable_task_cell(
    lookup: &OriginLookup<'_>,
    repository: &str,
    item: Option<&BoardItemLink>,
    run_id: &str,
    theme: &UsineTheme,
) -> El {
    let Some(link) = item else {
        return row()
            .h(20.0)
            .center_y()
            .child(
                text(format!("Run {}", short_prefix(run_id, 8)))
                    .font(theme.mono_table())
                    .color(theme.colors.text)
                    .truncate(),
            );
    };
    let origin = lookup.resolve(link);
    let project = lookup
        .project_for_repository(repository)
        .unwrap_or_else(|| repository.to_owned());
    let repo = repository.to_owned();
    let number = origin.number;

    row()
        .h(20.0)
        .gap(6.0)
        .center_y()
        .hover_group()
        .cursor(Cursor::Pointer)
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .on_press(move |s: &mut AppState| {
            s.navigate(Route::TaskDetail {
                project: project.clone(),
                repository: repo.clone(),
                number,
            });
        })
        .child(item_mark_el(
            &origin.kind,
            &origin.state,
            origin.number,
            None,
            theme,
        ))
        .child(
            text(origin.title.clone())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .group_color(theme.colors.mauve)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .help(origin.title.clone()),
        )
}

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

const RUNNING_COL_LOOP: f32 = 136.0;
const RUNNING_COL_ELAPSED: f32 = 72.0;
const RUNNING_COL_ACTIVITY: f32 = 92.0;

const STALLED_COL_ITEM: f32 = 232.0;
const STALLED_COL_LOOP: f32 = 124.0;
const STALLED_COL_ACTION: f32 = 156.0;

const RECENT_COL_LOOP: f32 = 124.0;
const RECENT_COL_OUTCOME: f32 = 128.0;
const RECENT_COL_DURATION: f32 = 72.0;
const RECENT_COL_CLOSED: f32 = 84.0;

fn overview_table_header(key: &str, theme: &UsineTheme) -> El {
    row()
        .key(key)
        .w_full()
        .h(32.0)
        .px(14.0)
        .gap(12.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
}

fn running_section(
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
            .color(theme.colors.subtext0),
        );
    }

    if running.is_empty() {
        return section.child(
            text(nothing_running_copy(workers))
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0),
        );
    }

    let head_style = theme.kit.ty.small_medium;
    let muted = theme.colors.subtext0;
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
    let tabular_row = TextStyle::new(12.0, 400.0).lh(20.0).features("'tnum' 1");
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
            .color(theme.colors.subtext0)
            .help(activity_tip)
            .live_text(&handle)
    } else {
        text("active")
            .align(Align::End)
            .font(tabular_row)
            .color(theme.colors.subtext0)
            .help(activity_tip)
    };

    let mut pills: Vec<El> = Vec::new();
    if run.ci_wait.is_some() {
        pills.push(inline_pill("Waiting for CI", theme.colors.run_waiting, None, theme));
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
                    &format!(
                        "{agent}: {retries} {noun} since {}",
                        clock_label(since)
                    ),
                    theme.colors.warning,
                    Some(message.clone()),
                    theme,
                ));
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
                .child(run_who_el(&entry.attempt.agent, &entry.attempt.brain, state, theme))
                .child(
                    text(entry.attempt.worker.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0),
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
                .color(theme.colors.mauve)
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
        .hover(theme.colors.surface0.alpha(0.65))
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

fn stalled_section(
    state: &AppState,
    lookup: &OriginLookup<'_>,
    stalled: &[StalledItemView],
    read_only: bool,
    theme: &UsineTheme,
) -> El {
    let section = col()
        .key("section-stalled")
        .w_full()
        .gap(10.0)
        .child(section_heading("Stalled", Some(stalled.len()), None, theme));

    if stalled.is_empty() {
        let polled = state.desk.polls.iter().any(|p| p.polled_at.is_some());
        return section.child(
            text(if polled {
                "Nothing stalled"
            } else {
                "Not checked yet"
            })
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0),
        );
    }

    let head_style = theme.kit.ty.small_medium;
    let muted = theme.colors.subtext0;
    let table_head = overview_table_header("overview-stalled-header", theme)
        .child(
            text("Item")
                .w(STALLED_COL_ITEM)
                .shrink_by(0.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            text("Loop")
                .w(STALLED_COL_LOOP)
                .shrink_by(0.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            text("Reason")
                .grow(1.0)
                .shrink()
                .min_w(160.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            row()
                .w(STALLED_COL_ACTION)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Action").font(head_style).color(muted)),
        );

    let reason_style = TextStyle::new(12.0, 400.0).lh(20.0);
    let loop_style = TextStyle::new(12.0, 500.0).lh(20.0);

    let mut table_inner = col().w_full().min_w(740.0).child(table_head);
    for (idx, item) in stalled.iter().enumerate() {
        let harness = item
            .stall_run()
            .and_then(|run| resolve_harness_label(state, &run.agent_brain.harness));
        let sentence = item.stall_sentence(harness);
        let action = stall_action_button(
            state,
            &item.item.item_key,
            item,
            StallActionAppearance::Row,
            read_only,
            theme,
        );

        let origin = lookup.resolve(&item.item);
        let project = lookup
            .project_for_repository(&item.repository)
            .unwrap_or_else(|| item.repository.clone());
        let repo = item.repository.clone();
        let origin_num = origin.number;
        let run_id = item.run_id().map(ToOwned::to_owned);

        let mut r = row()
            .key(format!("stalled-{idx}-{}", item.item.item_key))
            .w_full()
            .px(14.0)
            .py(11.0)
            .gap(12.0)
            .items_start()
            .hover(theme.colors.surface0.alpha(0.65))
            .cursor(Cursor::Pointer)
            .on_press({
                let project = project.clone();
                let repo = repo.clone();
                move |s: &mut AppState| {
                    if let Some(rid) = &run_id {
                        s.open_run_drawer(rid.clone());
                    } else {
                        s.navigate(Route::TaskDetail {
                            project: project.clone(),
                            repository: repo.clone(),
                            number: origin_num,
                        });
                    }
                }
            })
            .child(
                row()
                    .w(STALLED_COL_ITEM)
                    .shrink_by(0.0)
                    .child(clickable_task_cell(
                        lookup,
                        &item.repository,
                        Some(&item.item),
                        "",
                        theme,
                    )),
            )
            .child(
                text(short_loop_name(&item.loop_name).to_owned())
                    .w(STALLED_COL_LOOP)
                    .shrink_by(0.0)
                    .font(loop_style)
                    .color(theme.colors.mauve)
                    .truncate()
                    .help(item.loop_name.clone()),
            )
            .child(
                text(sentence)
                    .font(reason_style)
                    .color(theme.colors.subtext1)
                    .wrap()
                    .grow(1.0)
                    .shrink()
                    .min_w(160.0),
            )
            .child(
                row()
                    .w(STALLED_COL_ACTION)
                    .shrink_by(0.0)
                    .justify_end()
                    .children(action),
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
        .child(col().w_full().scroll_x().child(table_inner));

    section.child(table)
}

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

fn recent_runs_section(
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

    let mut table_inner = col().w_full().min_w(680.0).child(table_head);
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

        let origin_num = entry
            .item
            .as_ref()
            .map(|it| lookup.resolve(it).number);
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
                row()
                    .grow(1.0)
                    .shrink()
                    .min_w(200.0)
                    .pr(12.0)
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
        .child(col().w_full().scroll_x().child(table_inner));

    section.child(table)
}

fn worker_status_color(worker: &WorkerDeskView, theme: &UsineTheme) -> rune::Color {
    if matches!(worker.preflight, Some(PreflightCheckView::Failed { .. }))
        || worker.provisioning.as_ref().is_some_and(|p| p.blocked)
    {
        return theme.colors.run_failed;
    }
    if worker.paused
        || worker.upgrade_wait.is_some()
        || matches!(
            worker.preflight,
            Some(PreflightCheckView::Degraded { .. } | PreflightCheckView::Deferred { .. })
        )
        || worker.provisioning.is_some()
    {
        return theme.colors.run_waiting;
    }
    theme.colors.run_succeeded
}

fn preflight_badge(preflight: Option<&PreflightCheckView>, theme: &UsineTheme) -> El {
    match preflight {
        None => text("No preflight yet")
            .font(theme.kit.ty.small)
            .color(theme.colors.overlay0),
        Some(PreflightCheckView::Passed { checked_at }) => {
            let label = if checked_at.is_empty() {
                "Preflight passed".to_owned()
            } else {
                format!("Preflight passed {}", relative_time(checked_at))
            };
            text(label)
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .help(full_time_label(checked_at))
        }
        Some(PreflightCheckView::Degraded {
            checked_at,
            message,
        }) => {
            let tip = if message.is_empty() {
                full_time_label(checked_at)
            } else {
                message.clone()
            };
            inline_pill("Preflight degraded", theme.colors.warning, Some(tip), theme)
        }
        Some(PreflightCheckView::Deferred {
            checked_at,
            message,
        }) => {
            let tip = if message.is_empty() {
                full_time_label(checked_at)
            } else {
                message.clone()
            };
            inline_pill("Preflight deferred", theme.colors.run_waiting, Some(tip), theme)
        }
        Some(PreflightCheckView::Failed {
            checked_at,
            capability,
            message,
        }) => {
            let tip = match (capability.as_deref(), message.is_empty()) {
                (Some(cap), false) => format!("{cap}: {message}"),
                (Some(cap), true) => format!("Failed capability: {cap}"),
                (None, false) => message.clone(),
                (None, true) => full_time_label(checked_at),
            };
            inline_pill("Preflight failed", theme.colors.run_failed, Some(tip), theme)
        }
        Some(PreflightCheckView::Unknown) => text("Preflight unknown")
            .font(theme.kit.ty.small)
            .color(theme.colors.overlay0),
    }
}

fn provisioning_reason_phrase(reason: &str) -> &str {
    match reason {
        "check" => "preflight failed",
        "capacity" => "no capacity",
        "quota" => "quota reached",
        "refused" => "refused by provider",
        "provider" => "provider error",
        "unreachable" => "unreachable",
        "timeout" => "SSH timeout",
        other => other,
    }
}

fn provisioning_notice(pause: &ProvisioningPauseView, theme: &UsineTheme) -> El {
    let reason = provisioning_reason_phrase(&pause.reason);
    let label = format!("Provisioning paused: {reason}");
    let mut tip_parts = Vec::new();
    if !pause.message.is_empty() {
        tip_parts.push(pause.message.clone());
    }
    if pause.failures > 0 {
        tip_parts.push(format!("{} consecutive failures", pause.failures));
    }
    if !pause.retry_at.is_empty() {
        tip_parts.push(format!("Next try {}", full_time_label(&pause.retry_at)));
    }
    let tip = (!tip_parts.is_empty()).then(|| tip_parts.join(" · "));
    let tone = if pause.blocked {
        theme.colors.run_failed
    } else {
        theme.colors.warning
    };
    inline_pill(&label, tone, tip, theme)
}

/// Sleek horizontal workers footer strip — read-only, strictly omitting links to `/workers` or `/settings`.
fn workers_line(workers: &[WorkerDeskView], theme: &UsineTheme) -> El {
    let mut footer = row()
        .key("overview-workers-line")
        .w_full()
        .pt(14.0)
        .gap(20.0)
        .center_y()
        .flex_wrap()
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .child(
            text("Workers")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text),
        );

    for worker in workers {
        let dot_tone = worker_status_color(worker, theme);
        let slots = if worker.slots.capacity > 0 {
            format!("{}/{}", worker.slots.leased, worker.slots.capacity)
        } else {
            format!("{} running", worker.slots.leased)
        };

        let mut item = row()
            .key(format!("workers-line-{}", worker.name))
            .gap(8.0)
            .center_y()
            .flex_wrap()
            .child(
                el().size(6.5, 6.5)
                    .radius(3.25)
                    .fill(dot_tone)
                    .a11y_hidden(),
            )
            .child(
                text(worker.name.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.text),
            )
            .child(
                text(slots)
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext0),
            );

        if worker.paused {
            item = item.child(inline_pill("Paused", theme.colors.run_waiting, None, theme));
        }
        if let Some(uw) = &worker.upgrade_wait {
            item = item.child(inline_pill(
                &format!("Upgrade → {}", uw.target),
                theme.colors.run_waiting,
                None,
                theme,
            ));
        }
        item = item.child(preflight_badge(worker.preflight.as_ref(), theme));
        if let Some(prov) = &worker.provisioning {
            item = item.child(provisioning_notice(prov, theme));
        }
        footer = footer.child(item);
    }

    footer
}

fn inline_pill(
    label: &str,
    tone: rune::Color,
    tooltip: Option<String>,
    theme: &UsineTheme,
) -> El {
    let mut p = row()
        .h(20.0)
        .px(7.0)
        .center_y()
        .radius(999.0)
        .fill(tone.alpha(0.14))
        .border(1.0, tone.alpha(0.32))
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(tone),
        );
    if let Some(tip) = tooltip {
        p = p.help(tip);
    }
    p
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use chrono::{Duration, Utc};
    use rune::{Env, Runtime};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        DeskView, PollStatusView, PreflightCheckView, ProvisioningPauseView, WorkerDeskView,
        WorkerSlots,
    };
    use usine_rune_core::commands::AppCommand;

    use super::*;
    use crate::state::scenes;
    use crate::ui::{on_key, view as app_view};

    fn build_overview_runtime() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-overview-test"), Some(tx));
        let (_, setup_fn) = scenes()
            .iter()
            .find(|(name, _)| *name == "overview")
            .expect("overview scene should exist");
        setup_fn(&mut state);

        let mut rt = Runtime::new(state, app_view, (1440.0, 900.0), Env::new(true, 1.0));
        rt.on_key = Some(on_key);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        (rt, rx)
    }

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
    fn desk_counts_and_last_checked_label_format_accurately() {
        let empty = DeskView::default();
        assert_eq!(desk_counts(&empty, 0), "All clear");
        assert_eq!(desk_counts(&empty, 1), "1 needs attention");
        assert_eq!(desk_counts(&empty, 2), "2 need attention");

        let now = Utc::now();
        assert_eq!(last_checked_label(&[], now), None);
        assert_eq!(
            last_checked_label(
                &[PollStatusView {
                    repository: "acme/core".to_owned(),
                    polled_at: None,
                }],
                now,
            ),
            Some("Not checked yet".to_owned())
        );
        let twelve_secs_ago = (now - Duration::seconds(12)).to_rfc3339();
        assert_eq!(
            last_checked_label(
                &[PollStatusView {
                    repository: "acme/core".to_owned(),
                    polled_at: Some(twelve_secs_ago),
                }],
                now,
            ),
            Some("Checked 12s ago".to_owned())
        );
    }

    #[test]
    fn overview_renders_stalled_action_workers_line_and_enforces_essential_boundary() {
        let (mut rt, mut rx) = build_overview_runtime();

        // Add typed PreflightCheckView and ProvisioningPauseView to WorkersLine.
        rt.state.desk.workers = vec![
            WorkerDeskView {
                name: "local-worker".to_owned(),
                slots: WorkerSlots {
                    capacity: 4,
                    leased: 1,
                },
                paused: false,
                upgrade_wait: None,
                preflight: Some(PreflightCheckView::Failed {
                    checked_at: "2026-12-08T21:40:00Z".to_owned(),
                    capability: Some("git".to_owned()),
                    message: "git missing on worker".to_owned(),
                }),
                machines: Vec::new(),
                provisioning: Some(ProvisioningPauseView {
                    reason: "quota".to_owned(),
                    message: "Cloud quota reached".to_owned(),
                    failures: 2,
                    failed_at: "2026-12-08T21:41:00Z".to_owned(),
                    retry_at: "2026-12-08T21:50:00Z".to_owned(),
                    blocked: true,
                }),
            },
        ];
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "Overview"));
        assert!(texts.iter().any(|t| t == "Stalled"));
        assert!(!texts.iter().any(|t| t == "Not moving"));
        assert!(rt.find("overview-summary-strip").is_none());
        assert!(rt.find("overview-workers-polls-grid").is_none());
        assert!(rt.find("overview-workers-line").is_some());
        assert!(texts.iter().any(|t| t == "1/4"));
        assert!(texts.iter().any(|t| t == "Preflight failed"));
        assert!(texts.iter().any(|t| t == "Provisioning paused: quota reached"));

        // Strictly essential-mode compliant: no Statistics, Settings, Agents, Members, or Tokens pages.
        assert!(
            !texts
                .iter()
                .any(|t| t.to_ascii_lowercase().contains("statistics")),
            "essential Overview must not render Statistics"
        );
        for forbidden_nav in ["Settings", "Members", "Tokens", "Agents"] {
            assert!(
                !texts.iter().any(|t| t == forbidden_nav),
                "essential Overview must not render `{forbidden_nav}` link"
            );
        }

        // Click shared StallAction (`Reset cycle budget`) in Stalled section -> dispatches command.
        let (x, y) = rt
            .find("row-stall-reset-budget-acme/core#139-core/review-ask-budget-9")
            .expect("Stalled row must mount shared StallAction button");
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);

        let cmd = rx
            .try_recv()
            .expect("clicking Stalled Reset cycle budget must dispatch command");
        assert!(matches!(
            cmd,
            AppCommand::ResetCycleBudget { ref ask_id } if ask_id == "ask-budget-9"
        ));
    }

    #[test]
    fn overview_tables_render_column_headers_for_running_stalled_and_recent_runs() {
        let (rt, _rx) = build_overview_runtime();
        assert!(rt.find("overview-running-header").is_some());
        assert!(rt.find("overview-stalled-header").is_some());
        assert!(rt.find("overview-recent-runs-header").is_some());

        let texts = collect_text(&rt);
        for heading in ["Item", "Loop", "Elapsed", "Last activity", "Reason", "Outcome", "Duration", "Closed"] {
            assert!(
                texts.iter().any(|t| t == heading),
                "expected Overview table header `{heading}` to be rendered"
            );
        }
    }

    #[test]
    fn full_mode_overview_unlocks_statistics_new_project_worker_and_upgrade_needs() {
        let (mut rt, mut rx) = build_overview_runtime();
        let test_needs = vec![
            usine_rune_core::api::types::NeedView {
                raw: serde_json::json!({
                    "_tag": "WorkerQuotaNeed",
                    "id": "n-quota",
                    "worker": "cloud-a",
                    "summary": "Cloud quota reached",
                    "attentionRevision": "rev-1"
                }),
            },
            usine_rune_core::api::types::NeedView {
                raw: serde_json::json!({
                    "_tag": "WorkerGatewayNeed",
                    "id": "n-gw",
                    "worker": "cloud-b",
                    "summary": "Gateway upgrade needed",
                    "attentionRevision": "rev-2"
                }),
            },
            usine_rune_core::api::types::NeedView {
                raw: serde_json::json!({
                    "_tag": "WorkerPausedNeed",
                    "id": "n-paused",
                    "worker": "cloud-c",
                    "summary": "Worker paused",
                    "attentionRevision": "rev-3"
                }),
            },
            usine_rune_core::api::types::NeedView {
                raw: serde_json::json!({
                    "_tag": "WorkerPreflightNeed",
                    "id": "n-pre",
                    "worker": "cloud-d",
                    "summary": "Preflight failed",
                    "attentionRevision": "rev-4"
                }),
            },
            usine_rune_core::api::types::NeedView {
                raw: serde_json::json!({
                    "_tag": "UnresponsiveWorkerNeed",
                    "id": "n-unresp",
                    "worker": "cloud-e",
                    "lastAnsweredAt": "2026-12-08T21:40:00Z",
                    "attempts": [],
                    "attentionRevision": "rev-5"
                }),
            },
            usine_rune_core::api::types::NeedView {
                raw: serde_json::json!({
                    "_tag": "UpgradeDrainNeed",
                    "id": "n-upgrade",
                    "summary": "Draining runs for upgrade",
                    "attentionRevision": "rev-6"
                }),
            },
            usine_rune_core::api::types::NeedView {
                raw: serde_json::json!({
                    "_tag": "UnconfiguredWorkerNeed",
                    "id": "n-unconf",
                    "worker": "old-worker",
                    "running": 0,
                    "attentionRevision": "rev-7"
                }),
            },
        ];

        if let Some(FactoryOverview::Ready { needs_you, .. }) = rt.state.overview.as_mut() {
            *needs_you = test_needs;
        }
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        // Essential mode hides Statistics, Open worker, and Settings buttons.
        assert!(rt.find("section-statistics").is_none());
        for nid in ["n-quota", "n-gw", "n-paused", "n-pre", "n-unresp"] {
            assert!(
                rt.find(&format!("need-open-worker-{nid}")).is_none(),
                "essential mode must not show Open worker on {nid}"
            );
        }
        assert!(rt.find("need-open-settings-n-upgrade").is_none());

        // Flip to full mode (`web_pages = "all"`).
        if let Some(FactoryOverview::Ready { web_pages, .. }) = rt.state.overview.as_mut() {
            *web_pages = "all".to_owned();
        }
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        while rx.try_recv().is_ok() {}

        assert!(
            rt.find("section-statistics").is_some(),
            "full mode Overview must mount Statistics section"
        );
        for nid in ["n-quota", "n-gw", "n-paused", "n-pre", "n-unresp"] {
            assert!(
                rt.find(&format!("need-open-worker-{nid}")).is_some(),
                "full mode must render Open worker button on {nid}"
            );
        }
        assert!(
            rt.find("need-open-settings-n-upgrade").is_some(),
            "full mode must render Settings button on UpgradeDrainNeed"
        );
        assert!(
            rt.find("need-discard-leftovers-n-unconf").is_some(),
            "admin must see Discard leftovers on UnconfiguredWorkerNeed"
        );

        // Clicking Discard leftovers dispatches AppCommand::DiscardWorkerLeftovers.
        let (dx, dy) = rt
            .find("need-discard-leftovers-n-unconf")
            .expect("Discard leftovers button visible");
        rt.pointer_down(dx, dy);
        rt.pointer_up(dx, dy);
        rt.frame(1.0 / 60.0);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::DiscardWorkerLeftovers { ref worker }) if worker == "old-worker"
        ));

        // Clicking Open worker navigates to WorkerDetail.
        rt.click("need-open-worker-n-quota");
        assert_eq!(
            rt.state.route,
            Route::WorkerDetail {
                worker: "cloud-a".to_owned(),
            }
        );

        // Navigate back to Overview and click Settings on UpgradeDrainNeed -> InstanceSettings.
        rt.state.route = Route::Overview;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let (sx, sy) = rt
            .find("need-open-settings-n-upgrade")
            .expect("Settings button visible on UpgradeDrainNeed");
        rt.pointer_move(sx, sy);
        rt.pointer_down(sx, sy);
        rt.pointer_up(sx, sy);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.route, Route::InstanceSettings);

        // Empty projects list in full mode (admin) shows "New project" button routing to Route::NewProject.
        rt.state.route = Route::Overview;
        if let Some(FactoryOverview::Ready { projects, .. }) = rt.state.overview.as_mut() {
            projects.clear();
        }
        rt.state.projects.clear();
        rt.state.projects_full.clear();
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let (nx, ny) = rt
            .find("overview-new-project-btn")
            .expect("empty full-mode admin Overview must render New project button");
        rt.pointer_move(nx, ny);
        rt.pointer_down(nx, ny);
        rt.pointer_up(nx, ny);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.route, Route::NewProject);
    }

    #[test]
    fn overview_heavy_scroll_performance_and_caching_regression() {
        use std::sync::Arc;

        use rune::shape::Op;
        use usine_rune_core::api::types::{
            AgentBrain, AgentModelsView, AgentStatisticsView, AttemptCountView, AttemptSummaryView,
            BoardItemLink, BrainStatisticsView, BrandMark, ConfigurationCapabilitiesView,
            DurationSummaryView, HarnessPresentationView, LoopRunTimeView, LoopShareView,
            LoopStatisticsView, MachineStartsView, MarkDarkVariant, MarkDrawing, MarkFill,
            MarkGradientStop, MarkLinearGradient, MarkPath, ModelOutcomeView,
            NeedsAttentionPeriodView, NeedsAttentionView, OutcomeCountsView, RunStatisticsView,
            RunSummaryView, RunningAttemptView, StatisticsView, StatisticsWindow, TaskCostView,
            TaskDoneView, TaskPeriodView, TaskTimeView, TaskTokensView, ThroughputPeriodView,
            UsageSummaryView, WorkerQueueWaitView, WorkerUtilizationView,
        };

        use crate::ui::components::cached_brand_mark_shape;

        let mark_solid_ring = BrandMark {
            light: MarkDrawing {
                view_box: [0.0, 0.0, 24.0, 24.0],
                paths: vec![
                    MarkPath {
                        d: "M2 2 H22 V22 H2 Z M7 7 H17 V17 H7 Z".to_owned(),
                        fill: MarkFill::Color("#89b4fa".to_owned()),
                        opacity: 1.0,
                        fill_rule: "evenodd".to_owned(),
                    },
                    MarkPath {
                        d: "M9 9 L15 9 L15 15 L9 15 Z".to_owned(),
                        fill: MarkFill::Color("#cba6f7".to_owned()),
                        opacity: 0.9,
                        fill_rule: "nonzero".to_owned(),
                    },
                ],
            },
            dark: MarkDarkVariant::Mode("light".to_owned()),
        };

        let mark_gradient_offset = BrandMark {
            light: MarkDrawing {
                view_box: [4.0, 2.0, 24.0, 24.0],
                paths: vec![
                    MarkPath {
                        d: "M6 4 L26 4 L26 24 L6 24 Z".to_owned(),
                        fill: MarkFill::LinearGradient(MarkLinearGradient {
                            x1: 6.0,
                            y1: 4.0,
                            x2: 26.0,
                            y2: 24.0,
                            stops: vec![
                                MarkGradientStop {
                                    offset: 0.0,
                                    color: "#a6e3a1".to_owned(),
                                },
                                MarkGradientStop {
                                    offset: 1.0,
                                    color: "#74c7ec".to_owned(),
                                },
                            ],
                        }),
                        opacity: 1.0,
                        fill_rule: "nonzero".to_owned(),
                    },
                    MarkPath {
                        d: "M12 8 L20 14 L12 20 Z".to_owned(),
                        fill: MarkFill::Color("#1e1e2e".to_owned()),
                        opacity: 1.0,
                        fill_rule: "nonzero".to_owned(),
                    },
                ],
            },
            dark: MarkDarkVariant::Mode("light-on-tile".to_owned()),
        };

        let mark_star = BrandMark {
            light: MarkDrawing {
                view_box: [0.0, 0.0, 16.0, 16.0],
                paths: vec![MarkPath {
                    d: "M8 1 L9.6 5.6 L14.5 4.5 L11.2 8 L14.5 11.5 L9.6 10.4 L8 15 L6.4 10.4 L1.5 11.5 L4.8 8 L1.5 4.5 L6.4 5.6 Z"
                        .to_owned(),
                    fill: MarkFill::Color("#fab387".to_owned()),
                    opacity: 1.0,
                    fill_rule: "nonzero".to_owned(),
                }],
            },
            dark: MarkDarkVariant::Mode("light".to_owned()),
        };

        // 1. Verify BrandMark pre-triangulated Area cache returns shared Arcs and zero FillCompound ops.
        for mark in [&mark_solid_ring, &mark_gradient_offset, &mark_star] {
            let (drawing, _) = mark.dark_drawing();
            let first = cached_brand_mark_shape(drawing);
            let second = cached_brand_mark_shape(drawing);
            assert!(
                Arc::ptr_eq(&first, &second),
                "BrandMark shape cache must return the same Arc on repeated lookups"
            );
            assert!(!first.ops.is_empty());
            for op in &first.ops {
                assert!(
                    matches!(op, Op::FillArea { .. } | Op::FillAreaGradient { .. }),
                    "BrandMark must emit pre-triangulated FillArea/FillAreaGradient, got {op:?}"
                );
            }
        }

        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-overview-scroll-bench"), Some(tx));
        let (_, setup_fn) = scenes()
            .iter()
            .find(|(name, _)| *name == "overview")
            .expect("overview scene should exist");
        setup_fn(&mut state);

        // Unlock full mode so Statistics + Models + Details render inside Overview.
        if let Some(FactoryOverview::Ready { web_pages, .. }) = state.overview.as_mut() {
            *web_pages = "all".to_owned();
        }
        state.capabilities = ConfigurationCapabilitiesView {
            harnesses: vec![
                "harness-alpha".to_owned(),
                "harness-beta".to_owned(),
                "harness-gamma".to_owned(),
            ],
            harness_details: vec![
                HarnessPresentationView {
                    id: "harness-alpha".to_owned(),
                    label: "Harness Alpha".to_owned(),
                    mark: Some(mark_solid_ring),
                    handoff: None,
                    own_tools: None,
                },
                HarnessPresentationView {
                    id: "harness-beta".to_owned(),
                    label: "Harness Beta".to_owned(),
                    mark: Some(mark_gradient_offset),
                    handoff: None,
                    own_tools: None,
                },
                HarnessPresentationView {
                    id: "harness-gamma".to_owned(),
                    label: "Harness Gamma".to_owned(),
                    mark: Some(mark_star),
                    handoff: None,
                    own_tools: None,
                },
            ],
            supervisor_harnesses: Vec::new(),
            efforts: vec!["low".to_owned(), "medium".to_owned(), "high".to_owned()],
            pools: Vec::new(),
            form_kinds: Vec::new(),
            streams: Vec::new(),
            worker_kinds: Vec::new(),
            keyed_providers: Vec::new(),
        };
        state.capabilities_revision = state.capabilities_revision.wrapping_add(1);

        let now_ms: i64 = DateTime::parse_from_rfc3339("2026-12-10T18:00:00Z")
            .expect("anchor time")
            .timestamp_millis();
        state.deterministic_now_ms = Some(now_ms);

        // 2 running rows: one <60s (20s old -> 1s cadence) and one >=60s (185s old -> 15s cadence).
        let mk_running = |id: &str, num: u64, age_secs: i64, harness: &str, model: &str| {
            let started = DateTime::from_timestamp_millis(now_ms - age_secs * 1_000)
                .expect("started time")
                .to_rfc3339();
            let brain = AgentBrain {
                harness: harness.to_owned(),
                model: model.to_owned(),
                effort: "high".to_owned(),
            };
            RunningAttemptView {
                run: RunSummaryView {
                    id: id.to_owned(),
                    item_key: format!("acme/core#{num}"),
                    loop_name: "core/implement".to_owned(),
                    repository: "acme/core".to_owned(),
                    agent: "developer".to_owned(),
                    agent_brain: brain.clone(),
                    state: usine_rune_core::api::types::RunStateView::from("Running"),
                    ci_wait: None,
                    handoff: None,
                    upgrade_wait: None,
                    provider_retry: None,
                    machine_wait: None,
                    loop_paused: false,
                    opened_at: started.clone(),
                    closed_at: None,
                    attempts: Vec::new(),
                    approval: None,
                    approval_reason: None,
                    run_again: None,
                    pull_request_url: None,
                    failure_unresolved: false,
                    can: usine_rune_core::api::types::RunCan {
                        cancel: usine_rune_core::api::types::Can::allowed(),
                        ..usine_rune_core::api::types::RunCan::default()
                    },
                    pickable_outcomes: None,
                    incomplete_workflow_run_ids: None,
                },
                attempt: AttemptSummaryView {
                    id: format!("att-{id}"),
                    number: 1,
                    worker: "worker-1".to_owned(),
                    worker_access: None,
                    brain,
                    agent: "developer".to_owned(),
                    operator_intervened: false,
                    started_at: started,
                    outcome: None,
                    ended_at: None,
                    salvage: None,
                    start: None,
                    reattached_at: None,
                    out_of_memory: None,
                },
                item: Some(BoardItemLink {
                    item_key: format!("acme/core#{num}"),
                    kind: "issue".to_owned(),
                    number: num,
                    title: format!("Implement feature batch #{num} with long descriptive title for truncation check"),
                    url: format!("https://github.com/acme/core/issues/{num}"),
                    state: "issue-open".to_owned(),
                    labels: Vec::new(),
                    conflicting: false,
                }),
                last_activity_at: Some(
                    DateTime::from_timestamp_millis(now_ms - 12_000)
                        .expect("activity")
                        .to_rfc3339(),
                ),
                warnings: Vec::new(),
            }
        };
        state.desk.running = vec![
            mk_running("run-fast-1", 501, 20, "harness-alpha", "model-one"),
            mk_running("run-long-2", 502, 185, "harness-beta", "model-two"),
        ];

        // 180 completed tasks, 30 periods, 6 loops, 4 agents (9 models).
        let loops = vec![
            "core/plan".to_owned(),
            "core/implement".to_owned(),
            "core/review".to_owned(),
            "core/verify".to_owned(),
            "core/document".to_owned(),
            "core/release".to_owned(),
        ];
        let start_ms = DateTime::parse_from_rfc3339("2026-11-10T00:00:00Z")
            .expect("start time")
            .timestamp_millis();
        let tasks: Vec<TaskDoneView> = (0..180u64)
            .map(|i| {
                let offset_ms = (i as i64) * 4 * 3_600_000;
                let merged_at = DateTime::from_timestamp_millis(start_ms + offset_ms)
                    .expect("merged_at")
                    .to_rfc3339();
                let duration_millis = 90_000 + ((i * 7919) % 14_400_000);
                TaskDoneView {
                    repository: if i % 4 == 0 {
                        "acme/web".to_owned()
                    } else {
                        "acme/core".to_owned()
                    },
                    number: 1000 + i,
                    merged_at,
                    duration_millis,
                }
            })
            .collect();

        let periods: Vec<TaskPeriodView> = (0..30i64)
            .map(|d| {
                let day = DateTime::from_timestamp_millis(start_ms + d * 86_400_000)
                    .expect("day")
                    .format("%Y-%m-%d")
                    .to_string();
                TaskPeriodView {
                    start: day,
                    tasks: 6,
                    median_millis: Some(1_200_000 + (d as u64) * 45_000),
                    first_time_right: if d % 3 == 0 { 4 } else { 5 },
                    operator_actions: (d as u64) % 4 + 1,
                }
            })
            .collect();

        let mk_model = |harness: &str, model: &str, count: u64, ftr: u64| ModelOutcomeView {
            harness: harness.to_owned(),
            model: model.to_owned(),
            tasks: count,
            mixed: 1,
            first_time_right: ftr,
            median_rounds: 1.4,
            median_millis: 1_850_000,
            metered: count,
            median_tokens: Some(64_000),
            cost: Some(TaskCostView {
                tasks: count,
                median_usd: 0.58,
                estimate: true,
            }),
        };

        let agents = vec![
            AgentModelsView {
                agent: "architect".to_owned(),
                tasks: 42,
                opened: 38,
                models: vec![
                    mk_model("harness-alpha", "model-alpha-1", 24, 20),
                    mk_model("harness-beta", "model-beta-1", 18, 13),
                ],
            },
            AgentModelsView {
                agent: "developer".to_owned(),
                tasks: 120,
                opened: 112,
                models: vec![
                    mk_model("harness-alpha", "model-alpha-2", 52, 41),
                    mk_model("harness-beta", "model-beta-2", 40, 29),
                    mk_model("harness-gamma", "model-gamma-1", 28, 22),
                ],
            },
            AgentModelsView {
                agent: "reviewer".to_owned(),
                tasks: 96,
                opened: 0,
                models: vec![
                    mk_model("harness-alpha", "model-alpha-3", 50, 42),
                    mk_model("harness-gamma", "model-gamma-2", 46, 36),
                ],
            },
            AgentModelsView {
                agent: "verifier".to_owned(),
                tasks: 64,
                opened: 0,
                models: vec![
                    mk_model("harness-beta", "model-beta-3", 34, 30),
                    mk_model("harness-gamma", "model-gamma-3", 30, 25),
                ],
            },
        ];

        let stats_view = StatisticsView {
            window: StatisticsWindow::Days30,
            from: "2026-11-10T00:00:00.000Z".to_owned(),
            to: "2026-12-10T18:00:00.000Z".to_owned(),
            bucket: "day".to_owned(),
            loops: loops.clone(),
            tasks,
            median_millis: Some(2_400_000),
            periods,
            first_time_right: 142,
            memory_kills: 2,
            memory_kill_attempts: 2,
            repeated_memory_kill_attempts: 0,
            operator_actions: 48,
            time: Some(TaskTimeView {
                tasks: 180,
                loops: loops
                    .iter()
                    .enumerate()
                    .map(|(i, name)| LoopShareView {
                        loop_name: name.clone(),
                        share: [0.12, 0.34, 0.18, 0.14, 0.08, 0.05][i],
                    })
                    .collect(),
                waiting: 0.09,
                runs: loops
                    .iter()
                    .enumerate()
                    .map(|(i, name)| LoopRunTimeView {
                        loop_name: name.clone(),
                        runs: 30 + (i as u64) * 12,
                        median_millis: 420_000 + (i as u64) * 90_000,
                    })
                    .collect(),
            }),
            tokens: Some(TaskTokensView {
                tasks: 180,
                median_tokens: 78_500,
                loops: loops
                    .iter()
                    .enumerate()
                    .map(|(i, name)| LoopShareView {
                        loop_name: name.clone(),
                        share: [0.15, 0.42, 0.20, 0.12, 0.07, 0.04][i],
                    })
                    .collect(),
                cost: Some(TaskCostView {
                    tasks: 180,
                    median_usd: 0.64,
                    estimate: true,
                }),
            }),
            untimed: None,
            unmetered: 0,
            agents,
        };
        state
            .statistics
            .set_data(StatisticsWindow::Days30, stats_view);

        // Verify ScatterPlotData cache returns shared Arc on repeated calls.
        let cached_view = state
            .statistics
            .data_for(StatisticsWindow::Days30)
            .expect("stats cached");
        let s1 = state.scatter_plot_data(cached_view);
        let s2 = state.scatter_plot_data(cached_view);
        assert!(Arc::ptr_eq(&s1, &s2));
        assert_eq!(s1.points.len(), 180);

        // Prepare RunStatisticsView with 45 machine_starts entries (should cap at 30 + "+15 earlier entries").
        let run_stats = RunStatisticsView {
            window: StatisticsWindow::Days30,
            from: "2026-11-10T00:00:00.000Z".to_owned(),
            to: "2026-12-10T18:00:00.000Z".to_owned(),
            bucket: "day".to_owned(),
            runs: OutcomeCountsView {
                succeeded: 310,
                failed: 22,
                canceled: 8,
            },
            run_time: Some(DurationSummaryView {
                count: 340,
                median_millis: 480_000,
            }),
            attempt_time: Some(DurationSummaryView {
                count: 375,
                median_millis: 410_000,
            }),
            unmeasured_attempts: 0,
            throughput: (0..30i64)
                .map(|d| ThroughputPeriodView {
                    start: DateTime::from_timestamp_millis(start_ms + d * 86_400_000)
                        .expect("day")
                        .format("%Y-%m-%d")
                        .to_string(),
                    succeeded: 10,
                    failed: (d as u64) % 2,
                    canceled: if d % 5 == 0 { 1 } else { 0 },
                })
                .collect(),
            loops: loops
                .iter()
                .map(|name| LoopStatisticsView {
                    loop_name: name.clone(),
                    outcomes: OutcomeCountsView {
                        succeeded: 50,
                        failed: 3,
                        canceled: 1,
                    },
                    time: Some(DurationSummaryView {
                        count: 54,
                        median_millis: 420_000,
                    }),
                    usage: UsageSummaryView::default(),
                })
                .collect(),
            agents: vec![AgentStatisticsView {
                agent: "developer".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 120,
                    failed: 8,
                    canceled: 2,
                },
                time: Some(DurationSummaryView {
                    count: 130,
                    median_millis: 460_000,
                }),
                usage: UsageSummaryView::default(),
            }],
            brains: vec![BrainStatisticsView {
                brain: AgentBrain {
                    harness: "harness-alpha".to_owned(),
                    model: "model-alpha-1".to_owned(),
                    effort: "high".to_owned(),
                },
                outcomes: OutcomeCountsView {
                    succeeded: 120,
                    failed: 8,
                    canceled: 2,
                },
                time: Some(DurationSummaryView {
                    count: 130,
                    median_millis: 420_000,
                }),
                usage: UsageSummaryView::default(),
            }],
            queue_wait: vec![WorkerQueueWaitView {
                worker: "worker-1".to_owned(),
                wait: DurationSummaryView {
                    count: 340,
                    median_millis: 8_000,
                },
            }],
            attempts_per_run: vec![
                AttemptCountView {
                    attempts: 1,
                    runs: 305,
                },
                AttemptCountView {
                    attempts: 2,
                    runs: 35,
                },
            ],
            utilization: vec![WorkerUtilizationView {
                worker: "worker-1".to_owned(),
                slots: 4,
                occupied_millis: 72_000_000,
                share: 0.42,
            }],
            needs_attention: NeedsAttentionView {
                approvals: 14,
                failures: 10,
                periods: (0..30i64)
                    .map(|d| NeedsAttentionPeriodView {
                        start: DateTime::from_timestamp_millis(start_ms + d * 86_400_000)
                            .expect("day")
                            .format("%Y-%m-%d")
                            .to_string(),
                        approvals: (d as u64) % 2,
                        failures: u64::from(d % 3 == 0),
                    })
                    .collect(),
                approval_wait: Some(DurationSummaryView {
                    count: 14,
                    median_millis: 120_000,
                }),
                retry_wait: None,
                resolution_wait: Some(DurationSummaryView {
                    count: 10,
                    median_millis: 240_000,
                }),
                failure_wait: Some(DurationSummaryView {
                    count: 10,
                    median_millis: 180_000,
                }),
            },
            machine_starts: (0..45i64)
                .map(|d| MachineStartsView {
                    worker: "worker-1".to_owned(),
                    provider: "provider-cloud".to_owned(),
                    day: DateTime::from_timestamp_millis(start_ms + d * 86_400_000)
                        .expect("day")
                        .format("%Y-%m-%d")
                        .to_string(),
                    count: (d as u64) % 5 + 1,
                })
                .collect(),
        };
        state
            .statistics
            .set_runs_data(StatisticsWindow::Days30, run_stats);

        // Build at 2× Retina to match macOS hardware.
        let mut rt = Runtime::new(state, app_view, (1440.0, 900.0), Env::new(true, 2.0));
        rt.on_key = Some(on_key);
        rt.set_paint_keep_strict(true);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        // Verify SplitView::flat_main(true) removes top frame inset and centers sidebar toggle at y=24.
        let (main_rect, _) = rt.presented("main-pane").expect("main-pane presented");
        assert!(
            main_rect[1].abs() < 0.5,
            "flat_main(true) should place main-pane flush at y=0, got {main_rect:?}"
        );
        let (_, toggle_y) = rt.find("sidebar-toggle").expect("sidebar-toggle visible");
        assert!(
            (toggle_y - 24.0).abs() < 1.0,
            "sidebar-toggle must center at y=24 inside 48pt toolbar, got {toggle_y}"
        );

        // Running cadence with both 20s and 185s runs -> 1s; removing <60s run relaxes to 15s.
        assert_eq!(
            rt.state.live_clocks.active_cadence(),
            Some(std::time::Duration::from_secs(1))
        );

        let chart_y_before = rt
            .presented("stats-tasks-chart-card")
            .expect("scatter card mounted")
            .0[1];
        let frame0_instances = rt.instances.len();
        let baseline_rebuilds = rt.stats.rebuilds;

        // Run 20 wheel-scroll frames through the Overview scroll viewport.
        let mut scroll_times_ms = Vec::with_capacity(20);
        let mut scroll_instances = Vec::with_capacity(20);
        for _ in 0..20 {
            rt.wheel(760.0, 460.0, -180.0);
            let start = rune::time::now();
            rt.frame(1.0 / 60.0);
            scroll_times_ms.push(start.elapsed().as_secs_f64() * 1_000.0);
            scroll_instances.push(rt.instances.len());
        }

        assert!(rt.panic_report().is_none(), "scroll frames must not panic");
        assert!(
            rt.live_only_warnings().is_empty(),
            "unexpected live-only warnings: {:?}",
            rt.live_only_warnings()
        );
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "PaintKeep must match fresh paint across all 20 scroll frames"
        );
        assert_eq!(
            rt.stats.rebuilds, baseline_rebuilds,
            "wheel scrolling must trigger zero view rebuilds"
        );

        let chart_y_after = rt
            .presented("stats-tasks-chart-card")
            .expect("scatter card remains mounted")
            .0[1];
        assert!(
            chart_y_after < chart_y_before - 100.0,
            "expected Overview scroll to move content upward: before={chart_y_before}, after={chart_y_after}"
        );

        // Measure one unrelated view rebuild hitting rune::memo + Area + ScatterPlotData caches.
        rt.invalidate();
        let rebuild_start = rune::time::now();
        rt.frame(1.0 / 60.0);
        let rebuild_ms = rebuild_start.elapsed().as_secs_f64() * 1_000.0;

        let mean_ms = scroll_times_ms.iter().sum::<f64>() / scroll_times_ms.len() as f64;
        let max_ms = scroll_times_ms.iter().copied().fold(0.0_f64, f64::max);
        let min_ms = scroll_times_ms
            .iter()
            .copied()
            .fold(f64::INFINITY, f64::min);
        let mean_inst =
            scroll_instances.iter().sum::<usize>() as f64 / scroll_instances.len() as f64;
        let max_inst = scroll_instances.iter().copied().max().unwrap_or(0);
        println!(
            "[overview-scroll-bench] tasks=180 periods=30 loops=6 agents=4 models=9 | \
             frame0_instances={frame0_instances} scroll_mean_instances={mean_inst:.1} \
             scroll_max_instances={max_inst} layout_nodes={} | \
             scroll_min_ms={min_ms:.3} scroll_mean_ms={mean_ms:.3} scroll_max_ms={max_ms:.3} \
             memo_rebuild_ms={rebuild_ms:.3}",
            rt.stats.layout_nodes
        );

        // Open Details disclosure and verify machine_starts cap (+15 earlier entries) and chart scroll.
        rt.state.statistics.details_open = true;
        rt.state.desk.running.remove(0); // Leave only the 185s running row -> 15s cadence override.
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        assert_eq!(
            rt.state.live_clocks.active_cadence(),
            Some(std::time::Duration::from_secs(15)),
            "running attempt >=60s must relax Overview elapsed timer cadence to 15s"
        );
        let texts = collect_text(&rt);
        assert!(
            texts.iter().any(|t| t == "+15 earlier entries"),
            "machine_starts past 30 rows must display '+15 earlier entries'"
        );
        assert!(rt.find("stats-throughput-canvas").is_some());
        assert!(rt.find("stats-attention-canvas").is_some());

        for _ in 0..10 {
            rt.wheel(760.0, 460.0, -240.0);
            rt.frame(1.0 / 60.0);
        }
        assert!(rt.panic_report().is_none());
        assert!(rt.live_only_warnings().is_empty());
        assert_eq!(rt.paint_keep_mismatches(), 0);
    }

    #[test]
    fn source_failure_need_dismisses_with_server_attention_and_triggers_notice_and_stall_actions() {
        use serde_json::{Map, json};
        use usine_rune_core::api::types::{
            Action, BoardItemLink, Can, FactoryOverview, NeedView, StallReasonView, StalledItemView,
        };

        let (mut rt, mut rx) = build_overview_runtime();
        while rx.try_recv().is_ok() {}

        let source_need = NeedView::from_raw(json!({
            "_tag": "SourceFailureNeed",
            "id": "legacy-need-id",
            "source": "github",
            "repository": "acme/core",
            "attention": {
                "id": "server-att-source-1",
                "revision": "rev-server-42"
            },
            "projects": ["core"],
            "notice": {
                "code": "source.auth",
                "data": {},
                "severity": "error",
                "title": "GitHub source authentication expired",
                "message": "Re-authenticate the github plugin to resume polling.",
                "actions": [
                    {
                        "_tag": "Operation",
                        "label": "Retry source check",
                        "operation": "github.recheck",
                        "parameters": { "force": true },
                        "repository": "acme/core",
                        "confirm": false,
                        "can": { "allowed": true }
                    }
                ]
            },
            "can": {
                "dismissNeed": { "allowed": true },
                "undoDismissNeed": { "allowed": true }
            }
        }));

        if let Some(FactoryOverview::Ready { needs_you, .. }) = rt.state.overview.as_mut() {
            *needs_you = vec![source_need];
        }
        rt.state.desk.not_moving = vec![StalledItemView {
            repository: "acme/core".to_owned(),
            loop_name: "core/triage".to_owned(),
            item: BoardItemLink {
                item_key: "acme/core#205".to_owned(),
                kind: "issue".to_owned(),
                number: 205,
                title: "Verify stalled operation action button".to_owned(),
                url: "https://github.com/acme/core/issues/205".to_owned(),
                state: "issue-open".to_owned(),
                labels: vec!["triage".to_owned()],
                conflicting: false,
            },
            reason: StallReasonView::AwaitingPoll,
            action: Some(Action::Operation {
                label: "Poll now".to_owned(),
                operation: "github.poll".to_owned(),
                parameters: Map::new(),
                repository: Some("acme/core".to_owned()),
                confirm: true,
                can: Can::allowed(),
            }),
        }];

        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.settle_all();

        let texts = collect_text(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t == "GitHub source authentication expired"),
            "expected SourceFailureNeed notice title; got: {texts:?}"
        );
        assert!(
            texts
                .iter()
                .any(|t| t == "Re-authenticate the github plugin to resume polling.")
        );
        assert!(texts.iter().any(|t| t == "github"));
        assert!(texts.iter().any(|t| t == "Retry source check"));
        assert!(texts.iter().any(|t| t == "Poll now"));

        // Clicking notice action button dispatches AppCommand::CallOperation.
        let (ax, ay) = rt
            .find("need-notice-action-legacy-need-id-0")
            .expect("notice action button");
        rt.pointer_down(ax, ay);
        rt.pointer_up(ax, ay);
        rt.frame(1.0 / 60.0);
        let op_cmd = rx.try_recv().expect("notice CallOperation command");
        assert!(matches!(
            op_cmd,
            AppCommand::CallOperation {
                ref operation,
                ref label,
                ref repository,
                ..
            } if operation == "github.recheck"
                && label == "Retry source check"
                && repository.as_deref() == Some("acme/core")
        ));

        // Clicking Dismiss sends server-computed attention.id and attention.revision.
        let (dx, dy) = rt
            .find("need-dismiss-legacy-need-id")
            .expect("dismiss button");
        rt.pointer_down(dx, dy);
        rt.pointer_up(dx, dy);
        rt.frame(1.0 / 60.0);
        let dismiss_cmd = rx.try_recv().expect("DismissNeed command");
        assert!(matches!(
            dismiss_cmd,
            AppCommand::DismissNeed {
                ref id,
                ref revision,
            } if id == "server-att-source-1" && revision == "rev-server-42"
        ));

        // Clicking stalled item's confirmed Action::Operation opens pending_operation_confirm.
        let (sx, sy) = rt
            .find("row-stall-action-acme/core#205-core/triage")
            .expect("stalled item action button");
        rt.pointer_down(sx, sy);
        rt.pointer_up(sx, sy);
        rt.frame(1.0 / 60.0);
        let pending = rt
            .state
            .pending_operation_confirm
            .as_ref()
            .expect("confirmed stall action must open confirmation dialog");
        assert_eq!(pending.operation, "github.poll");
        assert_eq!(pending.label, "Poll now");
        assert_eq!(pending.repository.as_deref(), Some("acme/core"));
    }
}
