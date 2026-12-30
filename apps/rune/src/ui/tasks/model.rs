use super::{
    AppState, BoardTaskView, DateTime, HashSet, LiveClock, ProjectView, RunSummaryView,
    StallReasonView, StalledItemView, TaskOpeningView, UsageSummary, is_settled_item_state,
    resolve_harness_label, short_loop_name,
};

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
        | StallReasonView::BehindRun { .. }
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
        if let Some(own) = stalled
            .iter()
            .find(|s| s.run_id() == Some(queued.id.as_str()))
        {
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
            run.map(|r| parse_iso_ms(&r.opened_at))
                .unwrap_or(fallback_at),
        ),
        TaskStatus::Idle(_)
        | TaskStatus::NeedsAttention
        | TaskStatus::Done
        | TaskStatus::Ended(_) => (3, fallback_at),
    }
}

#[derive(Clone, Debug)]
pub(super) enum TaskLocation {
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
pub(super) struct TaskRowRef {
    pub(super) row_key: String,
    pub(super) location: TaskLocation,
    pub(super) live_elapsed: Option<LiveClock>,
}

pub(super) fn collect_located_task_rows<'a>(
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

pub(super) fn resolve_task_row<'a>(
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
pub fn collect_task_rows<'a>(state: &'a AppState, project: &'a ProjectView) -> Vec<TaskRow<'a>> {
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

/// Formats the heading summary counts (`"2 in flight · 1 needs attention · 1 done"`).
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
    (!parts.is_empty()).then(|| parts.join(" · "))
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

/// Returns the openings whose run the totals of `rows` already count: another row lists the run's
/// item, or the same run opened the issue of another row.
fn repeated_openings<'a>(rows: &[TaskRow<'a>]) -> Vec<&'a TaskOpeningView> {
    let tasks = || rows.iter().map(|row| row.task);
    let listed: HashSet<&str> = tasks()
        .flat_map(|task| &task.items)
        .map(|item| item.item_key.as_str())
        .collect();
    let mut counted: HashSet<&str> = HashSet::new();
    tasks()
        .flat_map(|task| &task.openings)
        .filter(|opening| {
            listed.contains(opening.item.key.as_str()) || !counted.insert(opening.run_id.as_str())
        })
        .collect()
}

/// Computes aggregate totals across `rows` at `now_ms`. A run that several tasks count, because it
/// opened their issues, is in the totals once.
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

    for opening in repeated_openings(rows) {
        let usage = &opening.usage;
        runs = runs.saturating_sub(1);
        duration_millis = duration_millis.saturating_sub(task_duration_ms(usage, now_ms));
        unmeasured = unmeasured.saturating_sub(usage.unmeasured);
        tokens = tokens.saturating_sub(usage.tokens);
        usd_sum -= usage.cost.as_ref().map_or(0.0, |cost| cost.usd);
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

pub(super) struct StatusDisplay<'a> {
    pub(super) state_key: &'a str,
    pub(super) words: String,
    pub(super) at: Option<&'a str>,
    pub(super) is_running: bool,
    pub(super) is_done: bool,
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
        StallReasonView::BehindRun { .. } | StallReasonView::AwaitingPoll => "Pending",
        StallReasonView::Unknown => "Unknown",
    }
}

pub(super) fn status_display<'a>(row: &TaskRow<'a>, state: &AppState) -> StatusDisplay<'a> {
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
            let state_key = run
                .map(|r| r.state.as_str())
                .unwrap_or(row.task.state.as_str());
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
