//! Tasks list screen matching `apps/web/src/features/tasks/list.page.tsx`:
//! 9-variant priority `TaskStatus`, 4-group sort, `TotalsLine` with `*` lower-bound marks,
//! multi-repository `RepositoryFilter`, 7-column clean table, and `PoolBreakdown` popover.

use std::borrow::Cow;
use std::collections::HashSet;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::rc::Rc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rune::{
    Align, Cursor, El, GrowthSpec, LiveText, ScrollSpec, Span, TextStyle, col, el, icon, memo,
    row, text,
};
use rune_kit::{Placement, Popover, ScrollBar, TextInput};
use usine_rune_core::api::types::{
    BoardItemLink, BoardTaskView, ProjectView, RunSummaryView, StallReasonView, StalledItemView,
    UsageSummary, is_pr_kind, is_settled_item_state,
};

use crate::state::{
    AppState, Route, duration_label_web, format_cost, format_tokens, full_time_label,
    relative_time,
};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    empty_state, item_mark_el, item_state_icon, page_scroll, repository_mark_with_pixels,
    state_dot,
    usine_mark_running_el,
};
use crate::ui::live_clock::duration_placeholder;
use crate::ui::run_parts::{format_commas, short_loop_name, short_prefix};
use crate::ui::stall::resolve_harness_label;

const UNTIMED_NOTE: &str = "Some attempts have no recorded timing; the real figure is higher";
const UNPRICED_NOTE: &str = "Some sessions have no price yet; the real figure is higher";
const POOL_FOOTNOTE: &str = "Tokens are output and uncached input. Dollars reflect prices reported by each harness or estimated API pricing.";

const COL_STATUS: f32 = 172.0;
const COL_RUNS: f32 = 176.0;
const COL_PR: f32 = 88.0;
const COL_ELAPSED: f32 = 86.0;
const COL_TOKENS: f32 = 78.0;
const COL_COST: f32 = 100.0;
const TASKS_TABLE_MIN_W: f32 = 1060.0;

/// The 9-variant priority status of a Task in the Tasks list, matching
/// `apps/web/src/lib/tasks/model.ts`.
#[derive(Clone, Debug)]
pub enum TaskStatus<'a> {
    /// A run has a running attempt.
    Running(&'a RunSummaryView),
    /// A run ended its session and waits for CI checks.
    AwaitingCi(&'a RunSummaryView),
    /// A run is waiting for operator approval.
    AwaitingApproval(&'a RunSummaryView),
    /// A run is pending or queued with no desk stall explaining it yet.
    Queued(&'a RunSummaryView),
    /// A loop matches an item with a stall that keeps work in flight.
    Stalled {
        stall: &'a StalledItemView,
        run: Option<&'a RunSummaryView>,
    },
    /// A loop matches an item with a non-blocking stall (closed unchanged, paused, awaiting poll).
    Idle(&'a StalledItemView),
    /// Nothing is open or stalled, and the task still needs operator attention.
    NeedsAttention,
    /// The current item is merged or closed and no run is open.
    Done,
    /// Nothing is open, stalled, or needs attention; displays the last run's outcome.
    Ended(Option<&'a RunSummaryView>),
}

/// One listed Task row for a Task that usine ran at least once.
#[derive(Clone, Debug)]
pub struct TaskRow<'a> {
    pub lane_name: &'a str,
    pub task: &'a BoardTaskView,
    pub last: Option<&'a RunSummaryView>,
    pub status: TaskStatus<'a>,
}

/// Aggregate totals across all displayed Task rows.
#[derive(Clone, Debug, PartialEq)]
pub struct TaskTotals {
    pub tasks: usize,
    pub runs: u64,
    pub duration_millis: u64,
    pub unmeasured: u64,
    pub tokens: u64,
    pub usd: Option<f64>,
    pub estimate: bool,
    pub unpriced: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HeadingBucket {
    InFlight,
    NeedsAttention,
    Done,
}

/// Returns whether a stall keeps its Task in flight until progress or operator action.
fn keeps_in_flight(stall: &StalledItemView) -> bool {
    match &stall.reason {
        StallReasonView::AwaitingApproval { .. }
        | StallReasonView::WaitingForStop { .. }
        | StallReasonView::QueuedForWorker { .. }
        | StallReasonView::WaitingForUpgrade { .. }
        | StallReasonView::SuppressedForOperator { .. }
        | StallReasonView::ConfigurationHeld { .. }
        | StallReasonView::CycleBudgetUsedUp { .. } => true,
        StallReasonView::RunFailed { run, .. } => {
            run.failure_unresolved || run.can.resolve_failure.allowed
        }
        StallReasonView::ClosedUnchanged { .. }
        | StallReasonView::LoopPaused
        | StallReasonView::AwaitingPoll
        | StallReasonView::Unknown => false,
    }
}

fn task_stalls<'a>(
    stalled: &'a [StalledItemView],
    task: &BoardTaskView,
) -> Vec<&'a StalledItemView> {
    if task.items.is_empty() {
        return stalled
            .iter()
            .filter(|s| s.item.item_key == task.item_key)
            .collect();
    }
    let keys: HashSet<&str> = task.items.iter().map(|m| m.item_key.as_str()).collect();
    stalled
        .iter()
        .filter(|s| keys.contains(s.item.item_key.as_str()))
        .collect()
}

fn newest_in<'a>(runs: &[&'a RunSummaryView], states: &[&str]) -> Option<&'a RunSummaryView> {
    runs.iter()
        .rev()
        .copied()
        .find(|r| states.contains(&r.state.as_str()))
}

/// Computes a Task's priority `TaskStatus` matching `apps/web/src/lib/tasks/model.ts`.
pub fn compute_task_status<'a>(
    task: &'a BoardTaskView,
    runs: &[&'a RunSummaryView],
    stalled: &'a [StalledItemView],
) -> TaskStatus<'a> {
    let last = runs.last().copied();
    if let Some(run) = newest_in(runs, &["Running"]) {
        return TaskStatus::Running(run);
    }
    if let Some(run) = newest_in(runs, &["AwaitingCi"]) {
        return TaskStatus::AwaitingCi(run);
    }
    if let Some(run) = newest_in(runs, &["Waiting"]) {
        return TaskStatus::AwaitingApproval(run);
    }
    if let Some(queued) = newest_in(runs, &["Pending", "Queued"]) {
        if let Some(own) = stalled.iter().find(|s| s.run_id() == Some(queued.id.as_str())) {
            return TaskStatus::Stalled {
                stall: own,
                run: Some(queued),
            };
        }
        return TaskStatus::Queued(queued);
    }
    if is_settled_item_state(&task.state) {
        return TaskStatus::Done;
    }
    let stalls = task_stalls(stalled, task);
    if let Some(&open) = stalls.iter().find(|s| keeps_in_flight(s)) {
        return TaskStatus::Stalled {
            stall: open,
            run: open.stall_run().or(last),
        };
    }
    if let Some(&idle) = stalls.first() {
        return TaskStatus::Idle(idle);
    }
    if task.needs_you {
        return TaskStatus::NeedsAttention;
    }
    TaskStatus::Ended(last)
}

fn parse_iso_ms(iso: &str) -> i64 {
    DateTime::parse_from_rfc3339(iso)
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0)
}

/// Computes the 4-group sort key `(group, timestamp_ms)` for a `TaskRow`.
///
/// Group 0: Running (opened_at desc)
/// Group 1: AwaitingApproval (opened_at desc)
/// Group 2: AwaitingCi / Queued / Stalled (opened_at desc)
/// Group 3: Idle / NeedsAttention / Done / Ended (last activity_at desc)
pub fn row_place(row: &TaskRow<'_>) -> (u8, i64) {
    let fallback_at = row.last.map(|r| parse_iso_ms(r.activity_at())).unwrap_or(0);
    match &row.status {
        TaskStatus::Running(run) => (0, parse_iso_ms(&run.opened_at)),
        TaskStatus::AwaitingApproval(run) => (1, parse_iso_ms(&run.opened_at)),
        TaskStatus::AwaitingCi(run) | TaskStatus::Queued(run) => (2, parse_iso_ms(&run.opened_at)),
        TaskStatus::Stalled { run, .. } => (
            2,
            run.map(|r| parse_iso_ms(&r.opened_at)).unwrap_or(fallback_at),
        ),
        TaskStatus::Idle(_)
        | TaskStatus::NeedsAttention
        | TaskStatus::Done
        | TaskStatus::Ended(_) => (3, fallback_at),
    }
}

#[derive(Clone, Debug)]
enum TaskLocation {
    Lane {
        lane_idx: usize,
        item_idx: usize,
    },
    Folded {
        lane_idx: usize,
        lane_id: String,
        item_idx: usize,
    },
}

#[derive(Clone, Debug)]
struct TaskRowRef {
    row_key: String,
    location: TaskLocation,
    live_elapsed: Option<LiveText>,
}

fn collect_located_task_rows<'a>(
    state: &'a AppState,
    project: &'a ProjectView,
) -> Vec<(TaskRow<'a>, TaskLocation)> {
    let pid = project.project_id().into_owned();
    let mut seen: HashSet<&str> = HashSet::new();
    let mut rows: Vec<(TaskRow<'a>, TaskLocation)> = Vec::new();

    for (lane_idx, lane) in project.board.lanes.iter().enumerate() {
        let mut push_task = |task: &'a BoardTaskView, location: TaskLocation| {
            if !seen.insert(task.item_key.as_str()) {
                return;
            }
            let runs = task.board_task_runs();
            if task.run_count == 0 && runs.is_empty() {
                return;
            }
            let last = runs.last().copied();
            let status = compute_task_status(task, &runs, &state.desk.not_moving);
            rows.push((
                TaskRow {
                    lane_name: lane.name(),
                    task,
                    last,
                    status,
                },
                location,
            ));
        };

        for (item_idx, task) in lane.items().iter().enumerate() {
            push_task(task, TaskLocation::Lane { lane_idx, item_idx });
        }
        if let Some(folded) = state.folded_lanes.get(&(pid.clone(), lane.id().to_owned())) {
            for (item_idx, task) in folded.items.iter().enumerate() {
                push_task(
                    task,
                    TaskLocation::Folded {
                        lane_idx,
                        lane_id: lane.id().to_owned(),
                        item_idx,
                    },
                );
            }
        }
    }

    rows.sort_by(|(a, _), (b, _)| {
        let (ga, at_a) = row_place(a);
        let (gb, at_b) = row_place(b);
        ga.cmp(&gb)
            .then_with(|| at_b.cmp(&at_a))
            .then_with(|| b.task.number.cmp(&a.task.number))
    });
    rows
}

fn resolve_task_row<'a>(
    state: &'a AppState,
    project_id: &str,
    loc: &TaskLocation,
) -> Option<TaskRow<'a>> {
    let project = state.project_tasks_by_id(project_id)?;
    let lane_idx = match loc {
        TaskLocation::Lane { lane_idx, .. } | TaskLocation::Folded { lane_idx, .. } => *lane_idx,
    };
    let lane = project.board.lanes.get(lane_idx)?;
    let task = match loc {
        TaskLocation::Lane { item_idx, .. } => lane.items().get(*item_idx)?,
        TaskLocation::Folded {
            lane_id, item_idx, ..
        } => state
            .folded_lanes
            .get(&(project.project_id().into_owned(), lane_id.clone()))?
            .items
            .get(*item_idx)?,
    };
    let runs = task.board_task_runs();
    let last = runs.last().copied();
    let status = compute_task_status(task, &runs, &state.desk.not_moving);
    Some(TaskRow {
        lane_name: lane.name(),
        task,
        last,
        status,
    })
}

/// Collects unique tasks across board lanes and loaded folded lanes that usine ran at least once,
/// ordered by `row_place` (ties broken by higher item number).
pub fn collect_task_rows<'a>(
    state: &'a AppState,
    project: &'a ProjectView,
) -> Vec<TaskRow<'a>> {
    collect_located_task_rows(state, project)
        .into_iter()
        .map(|(row, _)| row)
        .collect()
}

fn heading_bucket(row: &TaskRow<'_>) -> Option<HeadingBucket> {
    match row.status {
        TaskStatus::Running(_)
        | TaskStatus::AwaitingApproval(_)
        | TaskStatus::AwaitingCi(_)
        | TaskStatus::Queued(_)
        | TaskStatus::Stalled { .. } => Some(HeadingBucket::InFlight),
        TaskStatus::Idle(_) => row.task.needs_you.then_some(HeadingBucket::NeedsAttention),
        TaskStatus::NeedsAttention => Some(HeadingBucket::NeedsAttention),
        TaskStatus::Done => Some(HeadingBucket::Done),
        TaskStatus::Ended(_) => None,
    }
}

/// Formats the heading summary counts (`"2 in flight, 1 needs attention, 1 done"`).
pub fn task_counts(rows: &[TaskRow<'_>]) -> Option<String> {
    let mut in_flight = 0usize;
    let mut needs = 0usize;
    let mut done = 0usize;
    for r in rows {
        match heading_bucket(r) {
            Some(HeadingBucket::InFlight) => in_flight += 1,
            Some(HeadingBucket::NeedsAttention) => needs += 1,
            Some(HeadingBucket::Done) => done += 1,
            None => {}
        }
    }
    let mut parts = Vec::new();
    if in_flight > 0 {
        parts.push(format!("{in_flight} in flight"));
    }
    if needs > 0 {
        parts.push(format!("{needs} needs attention"));
    }
    if done > 0 {
        parts.push(format!("{done} done"));
    }
    (!parts.is_empty()).then(|| parts.join(", "))
}

/// Returns total attempt duration in milliseconds at `now_ms`, adding live elapsed time for any
/// active `running_since` entries.
pub fn task_duration_ms(usage: &UsageSummary, now_ms: i64) -> u64 {
    let live: u64 = usage
        .running_since
        .iter()
        .filter_map(|since| DateTime::parse_from_rfc3339(since).ok())
        .map(|dt| now_ms.saturating_sub(dt.timestamp_millis()).max(0) as u64)
        .sum();
    usage.duration_millis.saturating_add(live)
}

/// Computes aggregate totals across `rows` at `now_ms`.
pub fn compute_totals(rows: &[TaskRow<'_>], now_ms: i64) -> TaskTotals {
    let mut runs = 0u64;
    let mut duration_millis = 0u64;
    let mut unmeasured = 0u64;
    let mut tokens = 0u64;
    let mut usd_sum = 0.0_f64;
    let mut has_cost = false;
    let mut estimate = false;
    let mut unpriced = false;

    for r in rows {
        let t = r.task;
        let run_cnt = t.run_count.max(t.board_task_runs().len() as u64);
        runs = runs.saturating_add(run_cnt);
        duration_millis = duration_millis.saturating_add(task_duration_ms(&t.usage, now_ms));
        unmeasured = unmeasured.saturating_add(t.usage.unmeasured);
        tokens = tokens.saturating_add(t.usage.tokens);
        if t.usage.cost_unpriced() {
            unpriced = true;
        }
        if let Some(c) = &t.usage.cost {
            has_cost = true;
            usd_sum += c.usd;
            if c.estimate {
                estimate = true;
            }
        }
    }

    TaskTotals {
        tasks: rows.len(),
        runs,
        duration_millis,
        unmeasured,
        tokens,
        usd: has_cost.then_some(usd_sum),
        estimate,
        unpriced,
    }
}

struct StatusDisplay<'a> {
    state_key: &'a str,
    words: String,
    at: Option<&'a str>,
    is_running: bool,
    is_done: bool,
}

fn stall_tone(stall: &StalledItemView) -> &str {
    match &stall.reason {
        StallReasonView::AwaitingApproval { .. } | StallReasonView::WaitingForUpgrade { .. } => {
            "Waiting"
        }
        StallReasonView::SuppressedForOperator { .. }
        | StallReasonView::ConfigurationHeld { .. }
        | StallReasonView::CycleBudgetUsedUp { .. } => "needs-you",
        StallReasonView::RunFailed { .. } => "Failed",
        StallReasonView::ClosedUnchanged { run }
        | StallReasonView::WaitingForStop { run, .. }
        | StallReasonView::QueuedForWorker { run, .. } => run.state.as_str(),
        StallReasonView::LoopPaused => "paused",
        StallReasonView::AwaitingPoll => "Pending",
        StallReasonView::Unknown => "Unknown",
    }
}

fn status_display<'a>(row: &TaskRow<'a>, state: &AppState) -> StatusDisplay<'a> {
    let at = row.last.map(RunSummaryView::activity_at);
    let format_stall = |stall: &'a StalledItemView| -> StatusDisplay<'a> {
        let harness = stall
            .stall_run()
            .and_then(|run| resolve_harness_label(state, &run.agent_brain.harness));
        let sentence = stall.stall_sentence(harness);
        let same_loop = row
            .last
            .is_some_and(|last| last.loop_name == stall.loop_name);
        let names_loop = matches!(stall.reason, StallReasonView::LoopPaused);
        let words = if !same_loop && !names_loop {
            format!("{} {sentence}", short_loop_name(&stall.loop_name))
        } else {
            sentence
        };
        StatusDisplay {
            state_key: stall_tone(stall),
            words,
            at: None,
            is_running: false,
            is_done: false,
        }
    };

    match &row.status {
        TaskStatus::Running(run) => StatusDisplay {
            state_key: "Running",
            words: format!("Running {}", short_loop_name(&run.loop_name)),
            at,
            is_running: true,
            is_done: false,
        },
        TaskStatus::AwaitingCi(_) => StatusDisplay {
            state_key: "AwaitingCi",
            words: "Waiting for CI".to_owned(),
            at,
            is_running: false,
            is_done: false,
        },
        TaskStatus::AwaitingApproval(_) => StatusDisplay {
            state_key: "Waiting",
            words: "Waiting for approval".to_owned(),
            at,
            is_running: false,
            is_done: false,
        },
        TaskStatus::Queued(run) => StatusDisplay {
            state_key: run.state.as_str(),
            words: run.state.label_text(),
            at,
            is_running: false,
            is_done: false,
        },
        TaskStatus::Stalled { stall, .. } | TaskStatus::Idle(stall) => format_stall(stall),
        TaskStatus::NeedsAttention => StatusDisplay {
            state_key: "needs-you",
            words: "Needs attention".to_owned(),
            at,
            is_running: false,
            is_done: false,
        },
        TaskStatus::Done => StatusDisplay {
            state_key: row.task.state.as_str(),
            words: "Done".to_owned(),
            at,
            is_running: false,
            is_done: true,
        },
        TaskStatus::Ended(run) => {
            let state_key = run.map(|r| r.state.as_str()).unwrap_or(row.task.state.as_str());
            let words = if state_key == "HandedOff" {
                "Handed off".to_owned()
            } else {
                state_key.to_owned()
            };
            StatusDisplay {
                state_key,
                words,
                at,
                is_running: false,
                is_done: false,
            }
        }
    }
}

/// Renders the project's Tasks list page.
pub fn view(
    state: &AppState,
    project_id: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let Some(project) = state.project_tasks_by_id(project_id) else {
        return page_scroll(
            "tasks-loading-scroll",
            empty_state(
                &icons::TASKS,
                "Loading tasks…",
                "Fetching full project task history.",
                None,
                theme,
            ),
            theme,
        );
    };

    let pid = project.project_id().into_owned();
    let show_repository = project.repositories.len() > 1;
    let selected_repo = state
        .tasks_repository_filter
        .get(&pid)
        .map(String::as_str)
        .filter(|r| !r.is_empty());

    let all_rows = collect_located_task_rows(state, project);
    let repo_rows: Vec<(TaskRow<'_>, TaskLocation)> = match selected_repo {
        Some(repo) => all_rows
            .into_iter()
            .filter(|(r, _)| r.task.repository.eq_ignore_ascii_case(repo))
            .collect(),
        None => all_rows,
    };

    let query = state.tasks_filter.text.trim().to_ascii_lowercase();
    let filtered_located: Vec<(TaskRow<'_>, TaskLocation)> = if query.is_empty() {
        repo_rows
    } else {
        repo_rows
            .into_iter()
            .filter(|(r, _)| {
                let status = status_display(r, state);
                let num = format!("#{}", r.task.number);
                let origin_num = r
                    .task
                    .origin_item()
                    .map(|m| format!("#{}", m.number))
                    .unwrap_or_default();
                r.task.title.to_ascii_lowercase().contains(&query)
                    || num.contains(&query)
                    || origin_num.contains(&query)
                    || r.task.repository.to_ascii_lowercase().contains(&query)
                    || r.lane_name.to_ascii_lowercase().contains(&query)
                    || status.words.to_ascii_lowercase().contains(&query)
                    || r.task
                        .labels
                        .iter()
                        .any(|l| l.to_ascii_lowercase().contains(&query))
            })
            .collect()
    };
    let (filtered, filtered_locs): (Vec<TaskRow<'_>>, Vec<TaskLocation>) =
        filtered_located.into_iter().unzip();

    let now_ms = state
        .deterministic_now_ms
        .unwrap_or_else(|| Utc::now().timestamp_millis());
    let totals = compute_totals(&filtered, now_ms);
    let heading_counts = task_counts(&filtered);

    let mut title_group = row()
        .gap(10.0)
        .center_y()
        .flex_wrap()
        .child(
            text("Tasks")
                .font(theme.heading_xl())
                .color(theme.colors.text),
        );
    if let Some(counts_str) = heading_counts {
        title_group = title_group.child(
            text(counts_str)
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0),
        );
    }

    let header = row()
        .key("tasks-header")
        .w_full()
        .center_y()
        .justify_between()
        .gap(12.0)
        .flex_wrap()
        .child(title_group)
        .child(
            TextInput::new(&state.tasks_filter)
                .placeholder("Filter by title, #number, repo, or status…")
                .leading_icon(&icons::SEARCH)
                .clear_button()
                .width(Some(300.0))
                .on_edit(|s: &mut AppState| &mut s.tasks_filter)
                .on_action(|s: &mut AppState, _| {
                    s.tasks_filter = rune::TextEdit::default();
                })
                .build(&theme.kit)
                .key("tasks-filter-input"),
        );

    if filtered.is_empty() {
        let mut content = col().key("tasks-page-content").w_full().gap(14.0).child(header);
        if show_repository {
            content = content.child(repository_filter_strip(
                state,
                &pid,
                &project.repositories,
                selected_repo,
                theme,
            ));
        }
        let empty = if query.is_empty() {
            empty_state(
                &icons::TASKS,
                "No runs yet",
                "Tasks appear here once a loop opens a run on an issue or pull request.",
                None,
                theme,
            )
        } else {
            empty_state(
                &icons::TASKS,
                "No matching tasks",
                "Try clearing or broadening your search filter.",
                None,
                theme,
            )
        };
        return page_scroll("tasks-scroll", content.child(empty), theme);
    }

    // Mount any active pool-breakdown popover during `view()` because virtualized row builders run
    // later during layout and cannot push into the top-level overlay stack.
    if let Some(pop_id) = state.tasks_pool_popover.as_deref() {
        if let Some(item_key) = pop_id.strip_prefix("tokens:") {
            if let Some(row_item) = filtered.iter().find(|r| r.task.item_key == item_key)
                && !row_item.task.usage.pools.is_empty()
            {
                mount_pool_popover(
                    &format!("task-pool-popover-tokens-{item_key}"),
                    &format!("task-pool-tokens-{item_key}"),
                    &row_item.task.usage,
                    None,
                    theme,
                    overlays,
                );
            }
        } else if let Some(item_key) = pop_id.strip_prefix("cost:")
            && let Some(row_item) = filtered.iter().find(|r| r.task.item_key == item_key)
            && row_item.task.usage.cost.is_some()
            && !row_item.task.usage.pools.is_empty()
        {
            let unpriced = row_item.task.usage.cost_unpriced();
            mount_pool_popover(
                &format!("task-pool-popover-cost-{item_key}"),
                &format!("task-pool-cost-{item_key}"),
                &row_item.task.usage,
                unpriced.then_some(UNPRICED_NOTE),
                theme,
                overlays,
            );
        }
    }

    // Pre-bind active task elapsed clocks before `live_clocks.end_frame()` so memoized or lazy
    // virtual rows never lose their `LiveText` handles across commits.
    let mut list_hasher = DefaultHasher::new();
    pid.hash(&mut list_hasher);
    selected_repo.hash(&mut list_hasher);
    query.hash(&mut list_hasher);
    show_repository.hash(&mut list_hasher);
    filtered.len().hash(&mut list_hasher);

    let mut row_refs = Vec::with_capacity(filtered.len());
    for (task_row, location) in filtered.iter().zip(filtered_locs) {
        let t = task_row.task;
        t.item_key.hash(&mut list_hasher);
        let live_elapsed = t.usage.running_since.first().map(|first_since| {
            let extra_concurrent_ms: u64 = t
                .usage
                .running_since
                .iter()
                .skip(1)
                .filter_map(|since| DateTime::parse_from_rfc3339(since).ok())
                .map(|dt| now_ms.saturating_sub(dt.timestamp_millis()).max(0) as u64)
                .sum();
            let suffix = if t.usage.unmeasured > 0 { "*" } else { "" };
            state.live_clocks.bind_duration(
                format!("tasks-elapsed-{}", t.item_key),
                first_since,
                t.usage.duration_millis.saturating_add(extra_concurrent_ms),
                "",
                suffix,
                Some(Duration::from_secs(30)),
                state.deterministic_now_ms,
            )
        });
        row_refs.push(TaskRowRef {
            row_key: format!("task-row-{}", t.item_key),
            location,
            live_elapsed,
        });
    }
    let list_version = list_hasher.finish();
    let row_refs = Rc::new(row_refs);

    let mut top_section = col()
        .key("tasks-page-content")
        .w_full()
        .shrink_by(0.0)
        .px(24.0)
        .pt(20.0)
        .pb(12.0)
        .gap(14.0)
        .child(header);

    if show_repository {
        top_section = top_section.child(repository_filter_strip(
            state,
            &pid,
            &project.repositories,
            selected_repo,
            theme,
        ));
    }

    top_section = top_section.child(totals_line(&totals, theme));

    let sticky_header = col()
        .key("tasks-table-header-wrap")
        .w_full()
        .shrink_by(0.0)
        .px(24.0)
        .child(table_header(theme));

    let row_count = row_refs.len();
    let rows_for_key = Rc::clone(&row_refs);
    let rows_for_build = Rc::clone(&row_refs);
    let pid_for_build = pid.clone();

    let table_body = col()
        .key("tasks-table")
        .w_full()
        .px(24.0)
        .pb(20.0)
        .growth(GrowthSpec::default())
        .instant_changes()
        .virtual_overscan(1.5, 1.0)
        .virtual_rows_version(list_version)
        .virtual_rows(
            row_count,
            52.0,
            move |_: &AppState, i| {
                rows_for_key
                    .get(i)
                    .map(|r| Cow::Owned(r.row_key.clone()))
                    .unwrap_or_else(|| Cow::Owned(format!("task-row-missing-{i}")))
            },
            move |s: &AppState, i| {
                let Some(row_ref) = rows_for_build.get(i) else {
                    return el().w_full().h(52.0);
                };
                let Some(task_row) = resolve_task_row(s, &pid_for_build, &row_ref.location) else {
                    return el().w_full().h(52.0);
                };
                let row_now_ms = s
                    .deterministic_now_ms
                    .unwrap_or_else(|| Utc::now().timestamp_millis());
                let has_top_border = i > 0;
                let row_rev = task_row_memo_version(
                    has_top_border,
                    &task_row,
                    &pid_for_build,
                    show_repository,
                    row_ref.live_elapsed.is_some(),
                    row_now_ms,
                    s,
                );
                let memo_id = format!("tasks-memo-{pid_for_build}-{}", task_row.task.item_key);
                memo(memo_id, row_rev, || {
                    render_task_row(
                        has_top_border,
                        &task_row,
                        &pid_for_build,
                        show_repository,
                        row_now_ms,
                        row_ref.live_elapsed.as_ref(),
                        s,
                        &s.theme,
                    )
                })
            },
        );

    let scroll = col()
        .key("tasks-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(table_body)
        .scroll_bar(&theme.kit);

    let table_x_scroll = col()
        .key("tasks-table-x-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll_x()
        .child(
            col()
                .w_full()
                .min_w(TASKS_TABLE_MIN_W)
                .h_full()
                .min_h(0.0)
                .child(sticky_header)
                .child(scroll),
        );

    col()
        .key("tasks-page")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(top_section)
        .child(table_x_scroll)
}

fn repository_filter_strip(
    state: &AppState,
    project_id: &str,
    repositories: &[String],
    selected: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let mut strip = row()
        .key("tasks-repo-filter")
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap();

    let all_active = selected.is_none();
    let pid_all = project_id.to_owned();
    strip = strip.child(repo_filter_pill(
        state,
        "tasks-repo-pill-all",
        "All",
        None,
        all_active,
        theme,
        move |s: &mut AppState| {
            s.tasks_repository_filter.remove(&pid_all);
            s.tasks_pool_popover = None;
        },
    ));

    for repo in repositories {
        let active = selected.is_some_and(|sel| sel.eq_ignore_ascii_case(repo));
        let pid_repo = project_id.to_owned();
        let repo_val = repo.clone();
        strip = strip.child(repo_filter_pill(
            state,
            &format!("tasks-repo-pill-{repo}"),
            repo,
            Some(repo.as_str()),
            active,
            theme,
            move |s: &mut AppState| {
                s.tasks_repository_filter
                    .insert(pid_repo.clone(), repo_val.clone());
                s.tasks_pool_popover = None;
            },
        ));
    }

    strip
}

#[allow(clippy::too_many_arguments)]
fn repo_filter_pill(
    state: &AppState,
    key: &str,
    label: &str,
    repo_mark: Option<&str>,
    active: bool,
    theme: &UsineTheme,
    on_press: impl Fn(&mut AppState) + 'static,
) -> El {
    let mut pill = row()
        .key(key)
        .h(26.0)
        .px(10.0)
        .gap(6.0)
        .center_y()
        .radius(999.0)
        .fill(if active {
            theme.colors.mauve.alpha(0.16)
        } else {
            theme.colors.mantle
        })
        .border(
            1.0,
            if active {
                theme.colors.mauve.alpha(0.45)
            } else {
                theme.colors.border_subtle
            },
        )
        .hover(if active {
            theme.colors.mauve.alpha(0.22)
        } else {
            theme.colors.surface0
        })
        .cursor(Cursor::Pointer)
        .on_press(on_press);

    if let Some(repo) = repo_mark {
        pill = pill.child(repository_mark_with_pixels(
            repo,
            14.0,
            state.owner_avatar_pixels(repo),
            theme,
        ));
    }

    pill.child(
        text(label.to_owned())
            .font(if active {
                theme.kit.ty.small_medium
            } else {
                theme.kit.ty.small
            })
            .color(if active {
                theme.colors.mauve
            } else {
                theme.colors.subtext1
            }),
    )
}

fn totals_line(totals: &TaskTotals, theme: &UsineTheme) -> El {
    let task_word = if totals.tasks == 1 { "task" } else { "tasks" };
    let run_word = if totals.runs == 1 { "run" } else { "runs" };
    let elapsed_fig = duration_label_web(totals.duration_millis);
    let tokens_fig = if totals.tokens == 0 {
        "0".to_owned()
    } else {
        format_tokens(totals.tokens)
    };

    let mut line = row()
        .key("tasks-totals-line")
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            text(format!("{} {task_word}", totals.tasks))
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0),
        )
        .child(sep_dot(theme))
        .child(
            text(format!("{} {run_word}", totals.runs))
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0),
        )
        .child(sep_dot(theme));

    let elapsed_el = if totals.unmeasured > 0 {
        text(format!("{elapsed_fig}* elapsed"))
            .key("tasks-totals-elapsed-lower")
            .font(theme.tabular_xs())
            .color(theme.colors.subtext0)
            .help(UNTIMED_NOTE)
    } else {
        text(format!("{elapsed_fig} elapsed"))
            .font(theme.tabular_xs())
            .color(theme.colors.subtext0)
    };
    line = line
        .child(elapsed_el)
        .child(sep_dot(theme))
        .child(
            text(format!("{tokens_fig} tokens"))
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0),
        );

    if let Some(usd) = totals.usd {
        let cost_fig = format_cost(usd, totals.estimate);
        let cost_el = if totals.unpriced {
            text(format!("{cost_fig}* estimated"))
                .key("tasks-totals-cost-lower")
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0)
                .help(UNPRICED_NOTE)
        } else {
            text(format!("{cost_fig} estimated"))
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0)
        };
        line = line.child(sep_dot(theme)).child(cost_el);
    }

    line
}

fn sep_dot(theme: &UsineTheme) -> El {
    text("·")
        .font(theme.kit.ty.small)
        .color(theme.colors.overlay0)
        .a11y_hidden()
}

fn table_header(theme: &UsineTheme) -> El {
    let head_style = theme.kit.ty.small_medium;
    let muted = theme.colors.subtext0;
    row()
        .key("tasks-table-header")
        .w_full()
        .h(36.0)
        .px(8.0)
        .gap(12.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            text("Task")
                .grow(1.0)
                .shrink()
                .min_w(200.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            text("Status")
                .w(COL_STATUS)
                .shrink_by(0.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            text("Runs")
                .w(COL_RUNS)
                .shrink_by(0.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            row()
                .w(COL_PR)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Pull request").font(head_style).color(muted)),
        )
        .child(
            row()
                .w(COL_ELAPSED)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Elapsed time").font(head_style).color(muted)),
        )
        .child(
            row()
                .w(COL_TOKENS)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Tokens").font(head_style).color(muted)),
        )
        .child(
            row()
                .w(COL_COST)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Estimated cost").font(head_style).color(muted)),
        )
}

#[allow(clippy::too_many_arguments)]
fn task_row_memo_version(
    has_top_border: bool,
    task_row: &TaskRow<'_>,
    project_id: &str,
    show_repository: bool,
    has_live_elapsed: bool,
    now_ms: i64,
    state: &AppState,
) -> u64 {
    let t = task_row.task;
    let disp = status_display(task_row, state);
    let mut hasher = DefaultHasher::new();
    has_top_border.hash(&mut hasher);
    project_id.hash(&mut hasher);
    show_repository.hash(&mut hasher);
    has_live_elapsed.hash(&mut hasher);
    state.capabilities_revision.hash(&mut hasher);

    t.item_key.hash(&mut hasher);
    t.kind.hash(&mut hasher);
    t.state.hash(&mut hasher);
    t.number.hash(&mut hasher);
    t.title.hash(&mut hasher);
    t.repository.hash(&mut hasher);
    t.needs_you.hash(&mut hasher);
    t.run_count.hash(&mut hasher);
    t.attempt_count.hash(&mut hasher);
    if let Some(origin) = t.origin_item() {
        origin.kind.hash(&mut hasher);
        origin.state.hash(&mut hasher);
        origin.number.hash(&mut hasher);
    }
    if show_repository {
        state.owner_avatar_pixels(&t.repository).is_some().hash(&mut hasher);
    }

    disp.state_key.hash(&mut hasher);
    disp.words.hash(&mut hasher);
    disp.is_running.hash(&mut hasher);
    disp.is_done.hash(&mut hasher);
    disp.at.hash(&mut hasher);
    if let Some(at) = disp.at {
        relative_time(at).hash(&mut hasher);
    }

    let displayed_id = match &task_row.status {
        TaskStatus::Running(r)
        | TaskStatus::AwaitingCi(r)
        | TaskStatus::AwaitingApproval(r)
        | TaskStatus::Queued(r) => Some(r.id.as_str()),
        TaskStatus::Stalled { run, .. } | TaskStatus::Ended(run) => {
            run.or(task_row.last).map(|r| r.id.as_str())
        }
        _ => task_row.last.map(|r| r.id.as_str()),
    };
    if let Some(disp_id) = displayed_id
        && let Some(source) = t.board_task_runs().into_iter().rev().find(|r| {
            r.handoff
                .as_ref()
                .is_some_and(|h| h.fix_run_id == disp_id || r.id == disp_id)
        })
        && let Some(handoff) = &source.handoff
    {
        handoff.fix_run_id.hash(&mut hasher);
        handoff.fix_loop.hash(&mut hasher);
        handoff.reason.hash(&mut hasher);
    }

    for (loop_name, loop_state) in effective_loop_states(t) {
        loop_name.hash(&mut hasher);
        loop_state.hash(&mut hasher);
    }
    for m in &t.items {
        if is_pr_kind(&m.kind) {
            m.kind.hash(&mut hasher);
            m.state.hash(&mut hasher);
            m.number.hash(&mut hasher);
            m.url.hash(&mut hasher);
        }
    }
    if let Some(pr) = &t.pull_request {
        pr.number.hash(&mut hasher);
        pr.state.hash(&mut hasher);
        pr.url.hash(&mut hasher);
    }

    t.usage.unmeasured.hash(&mut hasher);
    if !has_live_elapsed {
        duration_label_web(task_duration_ms(&t.usage, now_ms)).hash(&mut hasher);
    }
    t.usage.tokens.hash(&mut hasher);
    t.usage.pools.len().hash(&mut hasher);
    t.usage.cost_unpriced().hash(&mut hasher);
    if let Some(c) = &t.usage.cost {
        c.usd.to_bits().hash(&mut hasher);
        c.estimate.hash(&mut hasher);
    }
    let tokens_pop = format!("tokens:{}", t.item_key);
    let cost_pop = format!("cost:{}", t.item_key);
    (state.tasks_pool_popover.as_deref() == Some(tokens_pop.as_str())).hash(&mut hasher);
    (state.tasks_pool_popover.as_deref() == Some(cost_pop.as_str())).hash(&mut hasher);
    hasher.finish()
}

#[allow(clippy::too_many_arguments)]
fn render_task_row(
    has_top_border: bool,
    task_row: &TaskRow<'_>,
    project_id: &str,
    show_repository: bool,
    now_ms: i64,
    live_elapsed: Option<&LiveText>,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let t = task_row.task;
    let origin = t.origin_item();
    let origin_kind = origin.map(|m| m.kind.as_str()).unwrap_or(t.kind.as_str());
    let origin_state = origin.map(|m| m.state.as_str()).unwrap_or(t.state.as_str());
    let origin_number = origin.map(|m| m.number).unwrap_or(t.number);

    // Column 1: Task (inline origin mark + single-line truncated title; subtle repo sub-line only when multi-repo)
    let title_line = row()
        .w_full()
        .h(20.0)
        .gap(6.0)
        .center_y()
        .child(item_mark_el(
            origin_kind,
            origin_state,
            origin_number,
            None,
            theme,
        ))
        .child(
            text(t.title.clone())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .help(t.title.clone()),
        );

    let mut task_col = col()
        .grow(1.0)
        .shrink()
        .min_w(200.0)
        .gap(4.0)
        .child(title_line);

    if show_repository {
        task_col = task_col.child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(repository_mark_with_pixels(
                    &t.repository,
                    14.0,
                    state.owner_avatar_pixels(&t.repository),
                    theme,
                ))
                .child(
                    text(t.repository.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .truncate()
                        .shrink()
                        .min_w(0.0),
                ),
        );
    }

    // Column 2: Status
    let status_col = status_cell(task_row, state, theme);

    // Column 3: Runs
    let runs_col = runs_cell(t, theme);

    // Column 4: Pull request marks
    let pr_col = pull_request_marks_cell(t, origin_number, theme);

    // Column 5: Elapsed time
    let elapsed_col = elapsed_cell(t, now_ms, live_elapsed, theme);

    // Column 6: Tokens (clickable -> PoolBreakdown popover)
    let tokens_col = tokens_cell(t, state, theme);

    // Column 7: Estimated cost (clickable -> PoolBreakdown popover)
    let cost_col = cost_cell(t, state, theme);

    let proj = project_id.to_owned();
    let repo = t.repository.clone();

    let mut tr = row()
        .w_full()
        .px(8.0)
        .py(12.0)
        .gap(12.0)
        .items_start()
        .hover(theme.colors.surface0.alpha(0.45))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            s.navigate(Route::TaskDetail {
                project: proj.clone(),
                repository: repo.clone(),
                number: origin_number,
            });
        })
        .child(task_col)
        .child(status_col)
        .child(runs_col)
        .child(pr_col)
        .child(elapsed_col)
        .child(tokens_col)
        .child(cost_col);

    if has_top_border {
        tr = tr.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
    }
    tr
}

fn status_cell(task_row: &TaskRow<'_>, state: &AppState, theme: &UsineTheme) -> El {
    let disp = status_display(task_row, state);
    let (glyph, glyph_top_pad) = if disp.is_running {
        (usine_mark_running_el(12.0, theme), 4.0)
    } else if disp.is_done {
        (
            icon(
                item_state_icon(&task_row.task.kind, &task_row.task.state),
                14.0,
            )
            .color(theme.colors.item_state_tone(&task_row.task.state))
            .a11y_hidden(),
            3.0,
        )
    } else {
        (state_dot(disp.state_key, theme), 4.0)
    };

    let status_font = TextStyle::new(12.0, 500.0).lh(20.0).features("'tnum' 1");
    let status_text = if let Some(at) = disp.at {
        let ago = relative_time(at);
        let sep = " · ";
        let full = format!("{}{sep}{ago}", disp.words);
        let dot_start = disp.words.len();
        let ago_start = dot_start + sep.len();
        let glue_start = disp
            .words
            .rfind(' ')
            .map(|i| i + 1)
            .filter(|&start| disp.words.len() - start <= 18)
            .unwrap_or(dot_start + 1);
        text(full)
            .font(status_font)
            .color(theme.colors.text)
            .spans([
                Span::new(dot_start, ago_start)
                    .weight(400.0)
                    .color(theme.colors.subtext0),
                Span::new(ago_start, ago_start + ago.len())
                    .weight(400.0)
                    .mono()
                    .color(theme.colors.subtext0),
            ])
            .no_wrap_range(glue_start..(ago_start + ago.len()))
            .wrap()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .help(full_time_label(at))
    } else {
        text(disp.words)
            .font(status_font)
            .color(theme.colors.text)
            .wrap()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
    };

    let mut stack = col()
        .w(COL_STATUS)
        .shrink_by(0.0)
        .gap(2.0)
        .child(
            row()
                .w_full()
                .gap(6.0)
                .items_start()
                .child(row().pt(glyph_top_pad).shrink_by(0.0).child(glyph))
                .child(status_text),
        );

    // Optional CI handoff note if a run in the task handed off to the displayed run.
    let displayed_id = match &task_row.status {
        TaskStatus::Running(r)
        | TaskStatus::AwaitingCi(r)
        | TaskStatus::AwaitingApproval(r)
        | TaskStatus::Queued(r) => Some(r.id.as_str()),
        TaskStatus::Stalled { run, .. } | TaskStatus::Ended(run) => {
            run.or(task_row.last).map(|r| r.id.as_str())
        }
        _ => task_row.last.map(|r| r.id.as_str()),
    };
    if let Some(disp_id) = displayed_id
        && let Some(source) = task_row
            .task
            .board_task_runs()
            .into_iter()
            .rev()
            .find(|r| {
                r.handoff
                    .as_ref()
                    .is_some_and(|h| h.fix_run_id == disp_id || r.id == disp_id)
            })
        && let Some(handoff) = &source.handoff
    {
        let fix_id = handoff.fix_run_id.clone();
        let label = format!(
            "CI handoff → {} {}",
            short_loop_name(&handoff.fix_loop),
            short_prefix(&handoff.fix_run_id, 7)
        );
        stack = stack.child(
            row()
                .pl(18.0)
                .child(
                    row()
                        .radius(3.0)
                        .hover(theme.colors.surface0)
                        .cursor(Cursor::Pointer)
                        .help(handoff.reason.clone())
                        .on_press(move |s: &mut AppState| s.open_run_drawer(fix_id.clone()))
                        .child(
                            text(label)
                                .font(theme.kit.ty.small)
                                .color(theme.colors.mauve)
                                .truncate(),
                        ),
                ),
        );
    }

    stack
}

fn compact_loop_dot(state: &str, theme: &UsineTheme) -> El {
    if state.eq_ignore_ascii_case("running") {
        return usine_mark_running_el(12.0, theme);
    }
    el().size(6.0, 6.0)
        .radius(999.0)
        .shrink_by(0.0)
        .fill(theme.colors.state_tone(state))
        .a11y_hidden()
}

/// Returns effective `(loop_name, state)` entries for a task's `Runs` column, falling back to
/// deduplicated latest states derived from `task.board_task_runs()` when `task.loop_states` is
/// empty so `Runs` never renders blank while `run_count > 0`.
pub(crate) fn effective_loop_states(task: &BoardTaskView) -> Vec<(&str, &str)> {
    if !task.loop_states.is_empty() {
        return task
            .loop_states
            .iter()
            .map(|entry| (entry.loop_name.as_str(), entry.state.as_str()))
            .collect();
    }
    let mut derived: Vec<(&str, &str)> = Vec::new();
    for run in task.board_task_runs() {
        if let Some(existing) = derived
            .iter_mut()
            .find(|(name, _)| *name == run.loop_name.as_str())
        {
            existing.1 = run.state.as_str();
        } else {
            derived.push((run.loop_name.as_str(), run.state.as_str()));
        }
    }
    derived
}

fn runs_cell(task: &BoardTaskView, theme: &UsineTheme) -> El {
    let run_count = task.run_count.max(task.board_task_runs().len() as u64);
    let loop_font = TextStyle::new(12.0, 400.0).lh(20.0);
    let entries = effective_loop_states(task);

    let loops_el = if !entries.is_empty() {
        let tip = entries
            .iter()
            .map(|(loop_name, state)| format!("{loop_name} ({state})"))
            .collect::<Vec<_>>()
            .join(" · ");
        let mut loops_row = row()
            .gap(6.0)
            .center_y()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .help(tip);

        if entries.len() == 1 {
            let (loop_name, state) = entries[0];
            loops_row = loops_row.child(
                row()
                    .gap(4.0)
                    .center_y()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .child(compact_loop_dot(state, theme))
                    .child(
                        text(short_loop_name(loop_name).to_owned())
                            .font(loop_font)
                            .color(theme.colors.subtext1)
                            .truncate()
                            .shrink()
                            .min_w(0.0),
                    ),
            );
        } else {
            let (first_name, first_state) = entries[0];
            let (second_name, second_state) = entries[1];
            // Cap the first loop at 74px so the second loop stays readable alongside `+N` and run_count.
            loops_row = loops_row
                .child(
                    row()
                        .gap(4.0)
                        .center_y()
                        .shrink_by(0.0)
                        .max_w(74.0)
                        .child(compact_loop_dot(first_state, theme))
                        .child(
                            text(short_loop_name(first_name).to_owned())
                                .font(loop_font)
                                .color(theme.colors.subtext1)
                                .truncate()
                                .shrink()
                                .min_w(0.0),
                        ),
                )
                .child(
                    text("·")
                        .font(loop_font)
                        .color(theme.colors.overlay0)
                        .shrink_by(0.0)
                        .a11y_hidden(),
                )
                .child(
                    row()
                        .gap(4.0)
                        .center_y()
                        .shrink()
                        .min_w(0.0)
                        .child(compact_loop_dot(second_state, theme))
                        .child(
                            text(short_loop_name(second_name).to_owned())
                                .font(loop_font)
                                .color(theme.colors.subtext1)
                                .truncate()
                                .shrink()
                                .min_w(0.0),
                        ),
                );
            if entries.len() > 2 {
                loops_row = loops_row.child(
                    text(format!("+{}", entries.len() - 2))
                        .font(theme.mono_table())
                        .color(theme.colors.overlay0)
                        .shrink_by(0.0),
                );
            }
        }
        loops_row
    } else {
        el().grow(1.0).shrink().min_w(0.0)
    };

    row()
        .w(COL_RUNS)
        .h(20.0)
        .pr(8.0)
        .gap(8.0)
        .shrink_by(0.0)
        .center_y()
        .child(loops_el)
        .child(
            text(run_count.to_string())
                .align(Align::End)
                .font(theme.mono_table())
                .color(theme.colors.subtext0)
                .shrink_by(0.0),
        )
}

fn pull_request_marks_cell(task: &BoardTaskView, origin_number: u64, theme: &UsineTheme) -> El {
    let mut prs: Vec<&BoardItemLink> = task
        .items
        .iter()
        .filter(|m| is_pr_kind(&m.kind) && m.number != origin_number)
        .collect();
    prs.sort_by_key(|m| m.number);

    let mut cell = row()
        .w(COL_PR)
        .min_h(20.0)
        .shrink_by(0.0)
        .justify_end()
        .gap(6.0)
        .flex_wrap()
        .center_y();
    if !prs.is_empty() {
        for pr in prs {
            cell = cell.child(item_mark_el(
                &pr.kind,
                &pr.state,
                pr.number,
                Some(&pr.url),
                theme,
            ));
        }
        return cell;
    }

    if let Some(pr) = &task.pull_request
        && pr.number != origin_number
    {
        return cell.child(item_mark_el("pr", &pr.state, pr.number, Some(&pr.url), theme));
    }

    cell
}

fn elapsed_cell(
    task: &BoardTaskView,
    now_ms: i64,
    live_elapsed: Option<&LiveText>,
    theme: &UsineTheme,
) -> El {
    let total_ms = task_duration_ms(&task.usage, now_ms);
    if task.attempt_count == 0 && total_ms == 0 {
        return row().w(COL_ELAPSED).h(20.0).shrink_by(0.0);
    }
    let untimed = task.usage.unmeasured > 0;
    let tip = if untimed {
        UNTIMED_NOTE
    } else {
        "Total attempt time"
    };
    if let Some(handle) = live_elapsed {
        let suffix = if untimed { "*" } else { "" };
        return row()
            .w(COL_ELAPSED)
            .shrink_by(0.0)
            .justify_end()
            .child(
                text(duration_placeholder("", suffix))
                    .align(Align::End)
                    .font(theme.mono_table())
                    .color(theme.colors.text)
                    .help(tip)
                    .live_text(handle),
            );
    }
    let formatted = duration_label_web(total_ms);
    let label = if untimed {
        format!("{formatted}*")
    } else {
        formatted
    };
    row()
        .w(COL_ELAPSED)
        .shrink_by(0.0)
        .justify_end()
        .child(
            text(label)
                .align(Align::End)
                .font(theme.mono_table())
                .color(theme.colors.text)
                .help(tip),
        )
}

fn breakdown_trigger_text(
    trigger_key: String,
    display: String,
    tip: String,
    open: bool,
    pop_id: String,
    theme: &UsineTheme,
) -> El {
    let mut underline = el()
        .pin(Some(0.0), None, Some(0.0), Some(1.0))
        .h(1.0)
        .fill(theme.colors.mauve)
        .a11y_hidden();
    if !open {
        underline = underline.group_opacity(0.0, 1.0);
    }

    el().key(trigger_key)
        .hover_group()
        .cursor(Cursor::Pointer)
        .help(tip.clone())
        .label(tip)
        .on_press(move |s: &mut AppState| {
            if s.tasks_pool_popover.as_deref() == Some(pop_id.as_str()) {
                s.tasks_pool_popover = None;
            } else {
                s.tasks_pool_popover = Some(pop_id.clone());
            }
        })
        .child(
            text(display)
                .align(Align::End)
                .font(theme.mono_table())
                .color(if open {
                    theme.colors.mauve
                } else {
                    theme.colors.text
                })
                .group_color(theme.colors.mauve),
        )
        .child(underline)
}

fn tokens_cell(task: &BoardTaskView, state: &AppState, theme: &UsineTheme) -> El {
    if task.usage.tokens == 0 && task.usage.pools.is_empty() {
        return row().w(COL_TOKENS).h(20.0).shrink_by(0.0);
    }
    let formatted = format_tokens(task.usage.tokens);
    if task.usage.pools.is_empty() {
        return row()
            .w(COL_TOKENS)
            .shrink_by(0.0)
            .justify_end()
            .child(
                text(formatted)
                    .align(Align::End)
                    .font(theme.mono_table())
                    .color(theme.colors.text),
            );
    }

    let pop_id = format!("tokens:{}", task.item_key);
    let trigger_key = format!("task-pool-tokens-{}", task.item_key);
    let open = state.tasks_pool_popover.as_deref() == Some(pop_id.as_str());
    let tip = format!(
        "Tokens: {}. Show per pool",
        format_commas(task.usage.tokens)
    );

    row()
        .w(COL_TOKENS)
        .shrink_by(0.0)
        .justify_end()
        .child(breakdown_trigger_text(
            trigger_key,
            formatted,
            tip,
            open,
            pop_id,
            theme,
        ))
}

fn cost_cell(task: &BoardTaskView, state: &AppState, theme: &UsineTheme) -> El {
    let Some(cost) = &task.usage.cost else {
        return row().w(COL_COST).h(20.0).shrink_by(0.0);
    };

    let unpriced = task.usage.cost_unpriced();
    let formatted = format_cost(cost.usd, cost.estimate);
    let display = if unpriced {
        format!("{formatted}*")
    } else {
        formatted.clone()
    };

    if task.usage.pools.is_empty() {
        let mut t = text(display)
            .align(Align::End)
            .font(theme.mono_table())
            .color(theme.colors.text);
        if unpriced {
            t = t.help(UNPRICED_NOTE);
        }
        return row()
            .w(COL_COST)
            .shrink_by(0.0)
            .justify_end()
            .child(t);
    }

    let pop_id = format!("cost:{}", task.item_key);
    let trigger_key = format!("task-pool-cost-{}", task.item_key);
    let open = state.tasks_pool_popover.as_deref() == Some(pop_id.as_str());
    let tip = if unpriced {
        format!("Estimated cost: at least {formatted}. Show per pool")
    } else {
        format!("Estimated cost: {formatted}. Show per pool")
    };

    row()
        .w(COL_COST)
        .shrink_by(0.0)
        .justify_end()
        .child(breakdown_trigger_text(
            trigger_key,
            display,
            tip,
            open,
            pop_id,
            theme,
        ))
}

fn mount_pool_popover(
    popover_key: &str,
    anchor_key: &str,
    usage: &UsageSummary,
    note: Option<&str>,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let mut body = col().key("tasks-pool-breakdown-body").w_full().gap(8.0);
    if let Some(reason) = note {
        body = body.child(
            text(format!("{reason}."))
                .font(theme.kit.ty.small)
                .color(theme.colors.warning)
                .wrap()
                .w_full(),
        );
    }
    body = body.child(
        text("Tokens per pool")
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text),
    );
    for pool in &usage.pools {
        let cost_text = match &pool.cost {
            Some(c) => {
                let mut s = format_cost(c.usd, c.estimate);
                if pool.unpriced {
                    s.push('*');
                }
                s
            }
            None if pool.unpriced => "unpriced".to_owned(),
            None => String::new(),
        };
        body = body.child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(
                    text(pool.label.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text)
                        .truncate()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                )
                .child(
                    row()
                        .w(88.0)
                        .shrink_by(0.0)
                        .justify_end()
                        .child(
                            text(format_commas(pool.tokens))
                                .align(Align::End)
                                .font(theme.mono_sm())
                                .color(theme.colors.text),
                        ),
                )
                .child(
                    row()
                        .w(96.0)
                        .shrink_by(0.0)
                        .justify_end()
                        .child(
                            text(cost_text)
                                .align(Align::End)
                                .font(theme.mono_sm())
                                .color(theme.colors.subtext0),
                        ),
                ),
        );
    }
    body = body.child(
        el().w_full()
            .h(1.0)
            .fill(theme.colors.border_subtle)
            .a11y_hidden(),
    );
    body = body.child(
        text(POOL_FOOTNOTE)
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
            .wrap()
            .w_full(),
    );

    Popover::new(popover_key.to_owned())
        .anchor_key(anchor_key.to_owned())
        .placement(Placement::BottomEnd)
        .gutter(6.0)
        .width(380.0)
        .open(true)
        .on_close(|s: &mut AppState| s.tasks_pool_popover = None)
        .child(body)
        .build_overlay(&theme.kit, overlays);
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Env, Runtime};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        AgentBrain, AttemptSummaryView, BoardItemLink, BoardLaneSource, BoardLaneView,
        BoardTaskView, CostView, CycleBudgetAskView, RunSummaryView, StallReasonView,
        StalledItemView, TaskPoolUsageView, UsageSummary,
    };

    use super::*;
    use crate::state::scenes;
    use crate::ui::{on_key, view as app_view};

    fn make_run(id: &str, item_key: &str, state: &str, opened_at: &str) -> RunSummaryView {
        RunSummaryView {
            id: id.to_owned(),
            item_key: item_key.to_owned(),
            loop_name: "core/implement".to_owned(),
            repository: "acme/core".to_owned(),
            agent: "coding-agent".to_owned(),
            agent_brain: AgentBrain {
                harness: "h1".to_owned(),
                model: "m1".to_owned(),
                effort: "medium".to_owned(),
            },
            state: usine_rune_core::api::types::RunStateView::from(state),
            ci_wait: None,
            handoff: None,
            upgrade_wait: None,
            provider_retry: None,
            machine_wait: None,
            loop_paused: false,
            opened_at: opened_at.to_owned(),
            closed_at: (state != "Running" && state != "Waiting" && state != "Queued")
                .then(|| opened_at.to_owned()),
            attempts: vec![AttemptSummaryView {
                id: format!("att-{id}"),
                number: 1,
                worker: "local".to_owned(),
                worker_access: None,
                brain: AgentBrain::default(),
                agent: "coding-agent".to_owned(),
                operator_intervened: false,
                started_at: opened_at.to_owned(),
                outcome: None,
                ended_at: Some(opened_at.to_owned()),
                salvage: None,
                start: None,
                reattached_at: None,
                out_of_memory: None,
            }],
            approval: None,
            approval_reason: None,
            run_again: None,
            pull_request_url: None,
            failure_unresolved: state == "Failed",
            can: usine_rune_core::api::types::RunCan {
                approve: if state == "Waiting" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                retry: if state == "Failed" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                edit_and_retry: if state == "Failed" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                resolve_failure: if state == "Failed" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                cancel: if state == "Running" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                run_again: if state == "Succeeded" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                ..usine_rune_core::api::types::RunCan::default()
            },
            pickable_outcomes: None,
            incomplete_workflow_run_ids: None,
        }
    }

    fn make_task(
        repo: &str,
        num: u64,
        state: &str,
        run: Option<RunSummaryView>,
    ) -> BoardTaskView {
        let key = format!("{repo}#{num}");
        let has_run = run.is_some();
        BoardTaskView {
            item_key: key.clone(),
            kind: "issue".to_owned(),
            number: num,
            title: format!("Task #{num}"),
            url: format!("https://github.com/{repo}/issues/{num}"),
            state: state.to_owned(),
            repository: repo.to_owned(),
            labels: Vec::new(),
            items: vec![BoardItemLink {
                item_key: key,
                kind: "issue".to_owned(),
                number: num,
                title: format!("Task #{num}"),
                url: format!("https://github.com/{repo}/issues/{num}"),
                state: state.to_owned(),
                labels: Vec::new(),
                conflicting: false,
            }],
            pull_request: None,
            run_count: u64::from(has_run),
            attempt_count: u64::from(has_run),
            run_context: Vec::new(),
            loop_states: Vec::new(),
            run,
            needs_you: false,
            conflicting: false,
            loops: vec!["core/implement".to_owned()],
            usage: UsageSummary::default(),
            can: None,
        }
    }

    fn build_tasks_runtime() -> Runtime<AppState> {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tasks-test"), Some(tx));
        let (_, setup_fn) = scenes()
            .iter()
            .find(|(name, _)| *name == "tasks")
            .expect("tasks scene should exist");
        setup_fn(&mut state);

        let mut rt = Runtime::new(state, app_view, (1440.0, 900.0), Env::new(true, 1.0));
        rt.on_key = Some(on_key);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt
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

    fn click_key(rt: &mut Runtime<AppState>, key: &str) {
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let (x, y) = rt
            .find(key)
            .unwrap_or_else(|| panic!("expected key `{key}` to be mounted"));
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    }

    #[test]
    fn filters_out_zero_run_tasks_and_orders_nine_statuses_into_four_groups() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/tasks-sort"), Some(tx));

        let no_runs = make_task("acme/core", 1, "issue-open", None);
        let running = make_task(
            "acme/core",
            2,
            "issue-open",
            Some(make_run("r-run", "acme/core#2", "Running", "2026-12-08T10:00:00Z")),
        );
        let approval = make_task(
            "acme/core",
            3,
            "issue-open",
            Some(make_run("r-wait", "acme/core#3", "Waiting", "2026-12-08T11:00:00Z")),
        );
        let ci = make_task(
            "acme/core",
            4,
            "issue-open",
            Some(make_run("r-ci", "acme/core#4", "AwaitingCi", "2026-12-08T12:00:00Z")),
        );
        let queued = make_task(
            "acme/core",
            5,
            "issue-open",
            Some(make_run("r-q", "acme/core#5", "Queued", "2026-12-08T09:00:00Z")),
        );
        let stalled_task = make_task(
            "acme/core",
            6,
            "issue-open",
            Some(make_run("r-st", "acme/core#6", "Succeeded", "2026-12-08T11:30:00Z")),
        );
        let idle_task = make_task(
            "acme/core",
            7,
            "issue-open",
            Some(make_run("r-idle", "acme/core#7", "Succeeded", "2026-12-08T15:00:00Z")),
        );
        let mut needs_task = make_task(
            "acme/core",
            8,
            "issue-open",
            Some(make_run("r-need", "acme/core#8", "Failed", "2026-12-08T14:00:00Z")),
        );
        needs_task.needs_you = true;
        let done_task = make_task(
            "acme/core",
            9,
            "pr-merged",
            Some(make_run("r-done", "acme/core#9", "Succeeded", "2026-12-08T13:00:00Z")),
        );
        let ended_task = make_task(
            "acme/core",
            10,
            "issue-open",
            Some(make_run("r-end", "acme/core#10", "Succeeded", "2026-12-08T08:00:00Z")),
        );

        state.desk.not_moving = vec![
            StalledItemView {
                repository: "acme/core".to_owned(),
                loop_name: "core/implement".to_owned(),
                item: stalled_task.items[0].clone(),
                reason: StallReasonView::CycleBudgetUsedUp {
                    ask: CycleBudgetAskView {
                        id: "ask-6".to_owned(),
                        limit: 3,
                        ..CycleBudgetAskView::default()
                    },
                },
                action: None,
            },
            StalledItemView {
                repository: "acme/core".to_owned(),
                loop_name: "core/implement".to_owned(),
                item: idle_task.items[0].clone(),
                reason: StallReasonView::LoopPaused,
                action: None,
            },
        ];

        let project = ProjectView {
            id: Some("core".to_owned()),
            name: Some("Core".to_owned()),
            repositories: vec!["acme/core".to_owned()],
            repository: "acme/core".to_owned(),
            status: "active".to_owned(),
            runs: None,
            board: usine_rune_core::api::types::BoardView {
                lanes: vec![BoardLaneView::WritableBoardLane {
                    id: "all".to_owned(),
                    name: "All".to_owned(),
                    sources: vec![BoardLaneSource::Label {
                        label: "all".to_owned(),
                    }],
                    origin: "authored".to_owned(),
                    labels: vec!["all".to_owned()],
                    items: vec![
                        no_runs,
                        ended_task,
                        done_task,
                        needs_task,
                        idle_task,
                        queued,
                        stalled_task,
                        ci,
                        approval,
                        running,
                    ],
                    total_items: None,
                }],
                carded_item_keys: None,
                failures: Vec::new(),
            },
            labels: None,
            preflight_findings: Vec::new(),
            can: None,
        };

        let rows = collect_task_rows(&state, &project);
        let numbers: Vec<u64> = rows.iter().map(|r| r.task.number).collect();
        // #1 excluded (0 runs); Group 0: #2; Group 1: #3; Group 2: #4 (12:00), #6 (11:30), #5 (09:00);
        // Group 3: #7 (15:00), #8 (14:00), #9 (13:00), #10 (08:00).
        assert_eq!(numbers, vec![2, 3, 4, 6, 5, 7, 8, 9, 10]);
        assert!(matches!(rows[0].status, TaskStatus::Running(_)));
        assert!(matches!(rows[1].status, TaskStatus::AwaitingApproval(_)));
        assert!(matches!(rows[2].status, TaskStatus::AwaitingCi(_)));
        assert!(matches!(rows[3].status, TaskStatus::Stalled { .. }));
        assert!(matches!(rows[4].status, TaskStatus::Queued(_)));
        assert!(matches!(rows[5].status, TaskStatus::Idle(_)));
        assert!(matches!(rows[6].status, TaskStatus::NeedsAttention));
        assert!(matches!(rows[7].status, TaskStatus::Done));
        assert!(matches!(rows[8].status, TaskStatus::Ended(_)));
        assert_eq!(
            task_counts(&rows).as_deref(),
            Some("5 in flight, 1 needs attention, 1 done")
        );
    }

    #[test]
    fn tasks_view_hides_zero_run_cards_renders_lower_bounds_repo_filter_and_pool_popover() {
        let mut rt = build_tasks_runtime();

        // Tasks #148 and #151 in `scene_tasks` have 0 runs and must not appear.
        assert!(rt.find("task-row-acme/core#148").is_none());
        assert!(rt.find("task-row-acme/core#151").is_none());
        assert!(rt.find("task-row-acme/core#142").is_some());

        // Add multi-repo task, unmeasured timing, and unpriced pool usage to test TotalsLine `*`,
        // RepositoryFilter, and PoolBreakdown popover.
        if let Some(proj) = rt.state.projects_full.get_mut("core") {
            proj.repositories = vec!["acme/core".to_owned(), "acme/sdk".to_owned()];
            if let Some(BoardLaneView::WritableBoardLane { items, .. }) =
                proj.board.lanes.iter_mut().find(|l| l.id() == "working")
            {
                if let Some(t) = items.iter_mut().find(|t| t.item_key == "acme/core#142") {
                    t.usage.unmeasured = 1;
                    t.usage.pools = vec![TaskPoolUsageView {
                        pool: "pool-a".to_owned(),
                        label: "Primary Pool".to_owned(),
                        tokens: 42_800,
                        cost: Some(CostView {
                            usd: 0.38,
                            estimate: true,
                        }),
                        unpriced: true,
                    }];
                }
                let mut sdk_task = make_task(
                    "acme/sdk",
                    201,
                    "issue-open",
                    Some(make_run("r-sdk", "acme/sdk#201", "Succeeded", "2026-12-08T19:00:00Z")),
                );
                sdk_task.usage.tokens = 5_000;
                sdk_task.usage.duration_millis = 45_000;
                items.push(sdk_task);
            }
        }
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        // TotalsLine shows `*` lower-bound marks for both unmeasured timing and unpriced cost.
        assert!(rt.find("tasks-totals-elapsed-lower").is_some());
        assert!(rt.find("tasks-totals-cost-lower").is_some());
        assert!(rt.find("tasks-repo-filter").is_some());
        assert!(rt.find("task-row-acme/sdk#201").is_some());

        // Click PoolBreakdown trigger -> mounts popover showing pool name & breakdown.
        click_key(&mut rt, "task-pool-tokens-acme/core#142");
        assert!(rt.find("tasks-pool-breakdown-body").is_some());
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "Primary Pool"));
        assert!(texts.iter().any(|t| t == "42,800"));

        // Dismiss popover before clicking the RepositoryFilter pill.
        rt.state.tasks_pool_popover = None;
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("tasks-pool-breakdown-body").is_none());

        // Filter to `acme/sdk` via RepositoryFilter -> hides `acme/core` rows.
        click_key(&mut rt, "tasks-repo-pill-acme/sdk");
        assert!(rt.find("task-row-acme/sdk#201").is_some());
        assert!(rt.find("task-row-acme/core#142").is_none());
    }

    #[test]
    fn tasks_table_renders_empty_optional_cells_multi_loop_overflow_and_aligned_triggers() {
        let mut rt = build_tasks_runtime();
        if let Some(proj) = rt.state.projects_full.get_mut("core")
            && let Some(BoardLaneView::WritableBoardLane { items, .. }) =
                proj.board.lanes.iter_mut().find(|l| l.id() == "working")
        {
            if let Some(t) = items.iter_mut().find(|t| t.item_key == "acme/core#142") {
                t.attempt_count = 5;
                t.loop_states = vec![
                    usine_rune_core::api::types::LoopStateEntry {
                        loop_name: "core/start".to_owned(),
                        state: usine_rune_core::api::types::RunStateView::from("Succeeded"),
                    },
                    usine_rune_core::api::types::LoopStateEntry {
                        loop_name: "core/rebase".to_owned(),
                        state: usine_rune_core::api::types::RunStateView::from("Running"),
                    },
                    usine_rune_core::api::types::LoopStateEntry {
                        loop_name: "core/review".to_owned(),
                        state: usine_rune_core::api::types::RunStateView::from("Succeeded"),
                    },
                ];
            }
            let mut sparse = make_task(
                "acme/core",
                199,
                "issue-open",
                Some(make_run("r-199", "acme/core#199", "Succeeded", "2026-12-08T18:00:00Z")),
            );
            sparse.attempt_count = 0;
            sparse.usage = UsageSummary::default();
            items.push(sparse);
        }
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        let texts = collect_text(&rt);
        assert!(
            texts.iter().any(|t| t == "start"),
            "first loop in multi-loop cell must stay readable; got: {texts:?}"
        );
        assert!(
            texts.iter().any(|t| t == "+1"),
            "more than 2 loops must render +N overflow badge"
        );
        assert!(
            !texts.iter().any(|t| t.contains("attempts")),
            "Runs cell must omit noisy attempts sub-line"
        );
        assert!(
            !texts.iter().any(|t| t == "—"),
            "Tasks table must leave absent PR/elapsed/cost cells empty instead of rendering em-dashes"
        );
        assert!(rt.find("task-pool-tokens-acme/core#142").is_some());
        assert!(rt.find("task-pool-cost-acme/core#142").is_some());
    }

    #[test]
    fn runs_cell_falls_back_to_board_task_runs_when_loop_states_empty_and_balances_multi_loop() {
        let mut rt = build_tasks_runtime();
        if let Some(proj) = rt.state.projects_full.get_mut("core")
            && let Some(BoardLaneView::WritableBoardLane { items, .. }) =
                proj.board.lanes.iter_mut().find(|l| l.id() == "working")
            && let Some(t) = items.iter_mut().find(|t| t.item_key == "acme/core#142")
        {
            t.loop_states.clear();
            let mut r1 = make_run(
                "r-fb-1",
                "acme/core#142",
                "Failed",
                "2026-12-08T18:00:00Z",
            );
            r1.loop_name = "core/implement".to_owned();
            let mut r2 = make_run(
                "r-fb-2",
                "acme/core#142",
                "Succeeded",
                "2026-12-08T19:00:00Z",
            );
            r2.loop_name = "core/implement".to_owned();
            let mut r3 = make_run(
                "r-fb-3",
                "acme/core#142",
                "Running",
                "2026-12-08T20:00:00Z",
            );
            r3.loop_name = "core/review".to_owned();
            t.run_context = vec![r1, r2, r3.clone()];
            t.run = Some(r3);
            t.attempt_count = 3;

            let derived = effective_loop_states(t);
            assert_eq!(
                derived,
                vec![
                    ("core/implement", "Succeeded"),
                    ("core/review", "Running"),
                ],
                "fallback must deduplicate per loop and preserve the latest run state"
            );
        }
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        let texts = collect_text(&rt);
        assert!(
            texts.iter().any(|t| t == "implement"),
            "Runs cell fallback must display first derived loop short name; got: {texts:?}"
        );
        assert!(
            texts.iter().any(|t| t == "review"),
            "Runs cell fallback must display second derived loop short name; got: {texts:?}"
        );
    }

    #[test]
    fn board_project_refresh_never_wipes_cached_full_tasks_or_flashes_folded_subset() {
        let mut rt = build_tasks_runtime();
        let full_project = rt
            .state
            .projects_full
            .get("core")
            .cloned()
            .expect("scene core full project");

        // Build a lightweight `X-Usine-View: board` projection where the closed/Done lane is
        // folded (`items: []`, `total_items: Some(174)`).
        let mut board_project = full_project.clone();
        for lane in &mut board_project.board.lanes {
            if let BoardLaneView::ReadOnlyBoardLane {
                items, total_items, ..
            } = lane
            {
                items.clear();
                *total_items = Some(174);
            }
        }
        assert!(board_project.has_unloaded_folded_lanes());
        assert!(!full_project.has_unloaded_folded_lanes());

        // 1. Before any `ProjectFullLoaded` arrives, a folded board projection must NOT flash a
        //    truncated 4-task list — Tasks shows the loading state until full data arrives.
        let mut tx = rune::Tx::default();
        rt.state.projects.clear();
        rt.state.projects_full.clear();
        rt.state.apply_backend_event(
            usine_rune_core::commands::BackendEvent::ProjectLoaded(board_project.clone()),
            &mut tx,
        );
        assert!(rt.state.project_tasks_by_id("core").is_none());
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        let loading_texts = collect_text(&rt);
        assert!(
            loading_texts.iter().any(|t| t.contains("Loading tasks")),
            "folded board view before full fetch must render loading state; got: {loading_texts:?}"
        );

        // 2. Once `ProjectFullLoaded` arrives, Tasks renders all items including Done (#129).
        rt.state.apply_backend_event(
            usine_rune_core::commands::BackendEvent::ProjectFullLoaded(full_project),
            &mut tx,
        );
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        let full_texts = collect_text(&rt);
        assert!(
            full_texts.iter().any(|t| t == "#129"),
            "full project load must render settled Done task #129; got: {full_texts:?}"
        );

        // 3. Navigating to TaskDetail triggers SSE `ProjectLoaded` (board-only view with folded
        //    empty Done lane). Coming back to Tasks must STILL render #129 immediately with zero
        //    regression to the truncated board subset.
        rt.state.apply_backend_event(
            usine_rune_core::commands::BackendEvent::ProjectLoaded(board_project),
            &mut tx,
        );
        assert!(
            rt.state
                .projects
                .get("core")
                .is_some_and(ProjectView::has_unloaded_folded_lanes),
            "Board cache still tracks the latest board projection"
        );
        assert!(
            rt.state
                .project_tasks_by_id("core")
                .is_some_and(|p| !p.has_unloaded_folded_lanes()),
            "Tasks cache must retain the full projection across board refreshes"
        );
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        let after_board_sse_texts = collect_text(&rt);
        assert!(
            after_board_sse_texts.iter().any(|t| t == "#129"),
            "returning to Tasks after board SSE refresh must still show #129 immediately; got: {after_board_sse_texts:?}"
        );
    }

    #[test]
    fn tasks_table_virtualizes_250_rows_keeps_sticky_header_and_zero_paint_keep_mismatches() {
        let mut rt = build_tasks_runtime();
        if let Some(proj) = rt.state.projects_full.get_mut("core")
            && let Some(BoardLaneView::WritableBoardLane { items, .. }) =
                proj.board.lanes.iter_mut().find(|l| l.id() == "working")
        {
            items.clear();
            let mut running = make_task(
                "acme/core",
                1000,
                "issue-open",
                Some(make_run(
                    "r-live-1000",
                    "acme/core#1000",
                    "Running",
                    "2026-12-08T21:29:00Z",
                )),
            );
            running.usage.running_since = vec!["2026-12-08T21:29:00Z".to_owned()];
            items.push(running);
            for idx in 1..250u64 {
                let mut task = make_task(
                    "acme/core",
                    1000 + idx,
                    "pr-merged",
                    Some(make_run(
                        &format!("r-{idx}"),
                        &format!("acme/core#{}", 1000 + idx),
                        "Succeeded",
                        "2026-12-08T20:00:00Z",
                    )),
                );
                task.usage.tokens = 1_200 + idx;
                task.usage.duration_millis = 30_000 + idx * 1_000;
                items.push(task);
            }
        }
        // Clear any other lanes so the table has exactly 250 tasks.
        if let Some(proj) = rt.state.projects_full.get_mut("core") {
            for lane in &mut proj.board.lanes {
                if lane.id() != "working" {
                    match lane {
                        BoardLaneView::WritableBoardLane { items, .. }
                        | BoardLaneView::ReadOnlyBoardLane { items, .. } => items.clear(),
                    }
                }
            }
        }
        rt.set_paint_keep_strict(true);
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let mounted_initial: Vec<String> = rt
            .elements()
            .into_iter()
            .filter_map(|e| e.key)
            .filter(|k| k.starts_with("task-row-"))
            .collect();
        assert!(
            !mounted_initial.is_empty() && mounted_initial.len() < 100,
            "250-row Tasks table must lazily mount far fewer than 250 rows, got {}",
            mounted_initial.len()
        );
        assert!(
            mounted_initial.iter().any(|k| k == "task-row-acme/core#1000"),
            "top running task must be mounted initially"
        );
        assert!(
            mounted_initial.iter().any(|k| k == "task-row-acme/core#1249"),
            "highest-numbered settled task #1249 sorts near top and must be mounted initially"
        );
        assert!(
            !mounted_initial.iter().any(|k| k == "task-row-acme/core#1001"),
            "lowest-numbered settled task #1001 sorts to bottom (index 249) and must stay unmounted initially"
        );

        // Live clock on the running task stays registered in LiveClockStore across commits.
        assert!(
            rt.state
                .live_clocks
                .current_text("tasks-elapsed-acme/core#1000")
                .is_some(),
            "running task's LiveText clock must remain registered across view commits"
        );

        let header_rect_before = rt
            .presented("tasks-table-header")
            .expect("sticky table header rect")
            .0;
        let first_row_rect = rt
            .presented("task-row-acme/core#1000")
            .expect("first task row rect")
            .0;
        assert!(
            (header_rect_before[0] - first_row_rect[0]).abs() < 0.5
                && (header_rect_before[2] - first_row_rect[2]).abs() < 0.5,
            "sticky table header ({header_rect_before:?}) and rows ({first_row_rect:?}) must align identically"
        );

        // Scroll down through the virtualized table body.
        let (sx, sy) = rt
            .find("tasks-scroll")
            .expect("tasks-scroll viewport should exist");
        for _ in 0..24 {
            rt.wheel(sx, sy, -260.0);
            rt.frame(1.0 / 60.0);
        }
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let header_rect_after = rt
            .presented("tasks-table-header")
            .expect("sticky table header rect after scroll")
            .0;
        assert!(
            (header_rect_before[1] - header_rect_after[1]).abs() < 0.5,
            "sticky table header must stay fixed while scrolling ({} vs {})",
            header_rect_before[1],
            header_rect_after[1]
        );

        let mounted_after: Vec<String> = rt
            .elements()
            .into_iter()
            .filter_map(|e| e.key)
            .filter(|k| k.starts_with("task-row-"))
            .collect();
        assert!(
            !mounted_after.is_empty() && mounted_after.len() < 120,
            "scrolled 250-row Tasks table must keep bounded mounted rows, got {}",
            mounted_after.len()
        );
        assert!(
            !mounted_after.iter().any(|k| k == "task-row-acme/core#1000"),
            "row #1000 should unmount after scrolling far down"
        );
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "250-row virtualized Tasks table must have 0 PaintKeep mismatches across scrolling"
        );
    }
}
