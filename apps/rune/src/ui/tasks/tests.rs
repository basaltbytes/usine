use std::path::PathBuf;

use rune::{Env, Runtime};
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    AgentBrain, AttemptSummaryView, BoardItemLink, BoardLaneSource, BoardLaneView, BoardTaskView,
    BrainOptionView, CostView, CycleBudgetAskView, ItemRef, RunSummaryView, StallReasonView,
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
            options: vec![BrainOptionView::effort("medium", "Medium")],
        },
        state: usine_rune_core::api::types::RunStateView::from(state),
        ci_wait: None,
        handoff: None,
        upgrade_wait: None,
        reconnection: None,
        provider_retry: None,
        machine_wait: None,
        reconnecting: None,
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
            reattached_line: None,
            out_of_memory: None,
        }],
        approval: None,
        approval_decision: None,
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

fn make_task(repo: &str, num: u64, state: &str, run: Option<RunSummaryView>) -> BoardTaskView {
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
        openings: Vec::new(),
        needs_you: false,
        conflicting: false,
        loops: vec!["core/implement".to_owned()],
        usage: UsageSummary::default(),
        can: None,
    }
}

fn build_tasks_runtime() -> Runtime<AppState> {
    build_scene_runtime("tasks")
}

fn build_scene_runtime(scene: &str) -> Runtime<AppState> {
    let (tx, _rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-tasks-test"), Some(tx));
    let (_, setup_fn) = scenes()
        .iter()
        .find(|(name, _)| *name == scene)
        .expect("the scene should exist");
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
fn loop_behind_another_run_stays_in_flight_with_a_pending_status() {
    let task = make_task("acme/core", 42, "issue-open", None);
    let stalls = [StalledItemView {
        repository: task.repository.clone(),
        loop_name: "core/review".to_owned(),
        item: task.items[0].clone(),
        reason: serde_json::from_value(serde_json::json!({
            "_tag": "BehindRun", "runId": "r1", "loop": "core/implement"
        }))
        .unwrap(),
        action: None,
    }];
    let status = compute_task_status(&task, &[], &stalls);
    assert!(matches!(status, TaskStatus::Stalled { .. }));
    let row = TaskRow {
        task: &task,
        lane_name: "Review",
        last: None,
        status,
    };
    let state = AppState::new(PathBuf::from("/tmp/usine-tasks"), None);
    let display = status_display(&row, &state);
    assert_eq!(display.state_key, "Pending");
    assert!(
        display
            .words
            .ends_with("Waiting for core/implement to finish on this item")
    );
}

/// Catches a failure that waits for the operator and that the row hides behind a paused loop.
#[test]
fn an_idle_task_that_needs_the_operator_says_so() {
    let mut task = make_task("acme/core", 42, "issue-open", None);
    let stalls = [StalledItemView {
        repository: task.repository.clone(),
        loop_name: "core/review".to_owned(),
        item: task.items[0].clone(),
        reason: StallReasonView::LoopPaused,
        action: None,
    }];
    assert!(matches!(
        compute_task_status(&task, &[], &stalls),
        TaskStatus::Idle(_)
    ));
    task.needs_you = true;
    assert!(matches!(
        compute_task_status(&task, &[], &stalls),
        TaskStatus::NeedsAttention
    ));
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
        Some(make_run(
            "r-run",
            "acme/core#2",
            "Running",
            "2026-12-08T10:00:00Z",
        )),
    );
    let approval = make_task(
        "acme/core",
        3,
        "issue-open",
        Some(make_run(
            "r-wait",
            "acme/core#3",
            "Waiting",
            "2026-12-08T11:00:00Z",
        )),
    );
    let ci = make_task(
        "acme/core",
        4,
        "issue-open",
        Some(make_run(
            "r-ci",
            "acme/core#4",
            "AwaitingCi",
            "2026-12-08T12:00:00Z",
        )),
    );
    let queued = make_task(
        "acme/core",
        5,
        "issue-open",
        Some(make_run(
            "r-q",
            "acme/core#5",
            "Queued",
            "2026-12-08T09:00:00Z",
        )),
    );
    let stalled_task = make_task(
        "acme/core",
        6,
        "issue-open",
        Some(make_run(
            "r-st",
            "acme/core#6",
            "Succeeded",
            "2026-12-08T11:30:00Z",
        )),
    );
    let idle_task = make_task(
        "acme/core",
        7,
        "issue-open",
        Some(make_run(
            "r-idle",
            "acme/core#7",
            "Succeeded",
            "2026-12-08T15:00:00Z",
        )),
    );
    let mut needs_task = make_task(
        "acme/core",
        8,
        "issue-open",
        Some(make_run(
            "r-need",
            "acme/core#8",
            "Failed",
            "2026-12-08T14:00:00Z",
        )),
    );
    needs_task.needs_you = true;
    let done_task = make_task(
        "acme/core",
        9,
        "pr-merged",
        Some(make_run(
            "r-done",
            "acme/core#9",
            "Succeeded",
            "2026-12-08T13:00:00Z",
        )),
    );
    let ended_task = make_task(
        "acme/core",
        10,
        "issue-open",
        Some(make_run(
            "r-end",
            "acme/core#10",
            "Succeeded",
            "2026-12-08T08:00:00Z",
        )),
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
        uncarded_runs: None,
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
}

/// Catches a task that hides the run that opened its issue, or the item that the run came from.
#[test]
fn a_task_that_a_run_opened_lists_that_run_and_names_the_item_it_came_from() {
    let rt = build_scene_runtime("tasks-opened-by-run");
    assert!(rt.find("task-row-acme/core#162").is_some());
    let opening = "-triage-opened";
    assert!(rt.elements().iter().any(|el| el.path.contains(opening)
        && el.text.as_deref() == Some("CORE-M Error: write conflict")));
    // The other triage opened no issue, so it adds no task.
    let texts = collect_text(&rt);
    assert!(!texts.iter().any(|text| text.contains("CORE-N")));
}

/// Returns the texts of the totals line on **Tasks** when the project has only `tasks`.
fn rendered_totals(tasks: Vec<BoardTaskView>) -> Vec<String> {
    let mut rt = build_tasks_runtime();
    let project = rt.state.projects_full.get_mut("core").expect("project");
    project.board.lanes.truncate(1);
    let Some(BoardLaneView::WritableBoardLane {
        items, total_items, ..
    }) = project.board.lanes.first_mut()
    else {
        panic!("the first lane should be writable");
    };
    *total_items = Some(tasks.len() as u64);
    *items = tasks;
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.elements()
        .into_iter()
        .filter(|el| el.path.contains("tasks-totals-line"))
        .filter_map(|el| el.text)
        .filter(|text| text != "·")
        .collect()
}

/// Catches totals that count a run once for each issue that it opened, or again beside the task
/// of the run's own item, and totals that count two runs on one item as one.
#[test]
fn totals_count_each_run_once_whichever_tasks_list_it() {
    let usage = UsageSummary {
        duration_millis: 60_000,
        tokens: 1_000,
        cost: Some(CostView {
            usd: 0.75,
            estimate: false,
        }),
        ..UsageSummary::default()
    };
    let run =
        |id: &str, item_key: &str| make_run(id, item_key, "Succeeded", "2026-12-08T10:00:00Z");
    let task = |number: u64, run: &RunSummaryView| BoardTaskView {
        usage: usage.clone(),
        ..make_task("acme/core", number, "issue-open", Some(run.clone()))
    };
    let opened = |number: u64, run: &RunSummaryView| BoardTaskView {
        openings: vec![TaskOpeningView {
            run_id: run.id.clone(),
            item: ItemRef {
                key: run.item_key.clone(),
                ..ItemRef::default()
            },
            usage: usage.clone(),
        }],
        ..task(number, run)
    };
    let one_run = [
        "2 tasks",
        "1 run",
        "1 min elapsed",
        "1.0k tokens",
        "$0.75 estimated",
    ];
    let two_runs = [
        "2 tasks",
        "2 runs",
        "2 min elapsed",
        "2.0k tokens",
        "$1.50 estimated",
    ];

    // One triage of a Sentry issue, which has no task, opened both issues.
    let triage = run("r-triage", "sentry.issue:7");
    let shared = vec![opened(20, &triage), opened(21, &triage)];
    assert_eq!(rendered_totals(shared), one_run);

    // Two triages of the same Sentry issue opened one issue each.
    let again = run("r-triage-again", "sentry.issue:7");
    let distinct = vec![opened(20, &triage), opened(21, &again)];
    assert_eq!(rendered_totals(distinct), two_runs);

    // The plan run on #30 opened #20. The task of #30 lists that run too, and its current item is
    // the pull request #31.
    let plan = run("r-plan", "acme/core#30");
    let issue = task(30, &plan);
    let pull_request = make_task("acme/core", 31, "pr-open", None);
    let linked = BoardTaskView {
        items: [issue.items.clone(), pull_request.items.clone()].concat(),
        run: issue.run.clone(),
        run_count: 1,
        attempt_count: 1,
        usage: usage.clone(),
        ..pull_request
    };
    assert_eq!(rendered_totals(vec![linked, opened(20, &plan)]), one_run);
}

#[test]
fn clearing_the_tasks_filter_restores_hidden_rows() {
    let mut rt = build_tasks_runtime();
    rt.state
        .tasks_filter
        .insert("core".to_owned(), rune::TextEdit::new("no matching task"));
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("task-row-acme/core#142").is_none());
    let clear = |rt: &Runtime<AppState>| {
        let mut elements = rt.elements().into_iter();
        elements.find(|el| el.label.as_deref() == Some("Clear filter"))
    };
    let button = clear(&rt).expect("labelled clear button");
    click_key(&mut rt, &button.path);
    assert!(rt.find("task-row-acme/core#142").is_some());
    assert!(clear(&rt).is_none(), "nothing is left to clear");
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
                Some(make_run(
                    "r-sdk",
                    "acme/sdk#201",
                    "Succeeded",
                    "2026-12-08T19:00:00Z",
                )),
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

    assert!(
        rt.elements()
            .iter()
            .any(|el| el.help.as_deref() == Some("acme/sdk"))
    );

    // Click PoolBreakdown trigger -> mounts popover showing pool name & breakdown.
    click_key(&mut rt, "task-pool-tokens-acme/core#142");
    assert!(rt.find("tasks-pool-breakdown-body").is_some());
    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t == "Primary Pool"));
    assert!(
        rt.elements()
            .iter()
            .any(|el| el.help.as_deref() == Some("Primary Pool"))
    );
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
    let loop_name = rt
        .elements()
        .into_iter()
        .find(|el| el.text.as_deref() == Some("implement"))
        .expect("single loop on the SDK task");
    assert_eq!(loop_name.help.as_deref(), Some("core/implement"));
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
            Some(make_run(
                "r-199",
                "acme/core#199",
                "Succeeded",
                "2026-12-08T18:00:00Z",
            )),
        );
        sparse.attempt_count = 0;
        sparse.usage = UsageSummary::default();
        items.push(sparse);
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    for help in ["core/start", "core/rebase"] {
        assert!(
            rt.elements()
                .iter()
                .any(|el| el.help.as_deref() == Some(help)),
            "Missing {help}"
        );
    }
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
        let mut r1 = make_run("r-fb-1", "acme/core#142", "Failed", "2026-12-08T18:00:00Z");
        r1.loop_name = "core/implement".to_owned();
        let mut r2 = make_run(
            "r-fb-2",
            "acme/core#142",
            "Succeeded",
            "2026-12-08T19:00:00Z",
        );
        r2.loop_name = "core/implement".to_owned();
        let mut r3 = make_run("r-fb-3", "acme/core#142", "Running", "2026-12-08T20:00:00Z");
        r3.loop_name = "core/review".to_owned();
        t.run_context = vec![r1, r2, r3.clone()];
        t.run = Some(r3);
        t.attempt_count = 3;

        let derived = cells::effective_loop_states(t);
        assert_eq!(
            derived,
            vec![("core/implement", "Succeeded"), ("core/review", "Running"),],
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
        mounted_initial
            .iter()
            .any(|k| k == "task-row-acme/core#1000"),
        "top running task must be mounted initially"
    );
    assert!(
        mounted_initial
            .iter()
            .any(|k| k == "task-row-acme/core#1249"),
        "highest-numbered settled task #1249 sorts near top and must be mounted initially"
    );
    assert!(
        !mounted_initial
            .iter()
            .any(|k| k == "task-row-acme/core#1001"),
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
