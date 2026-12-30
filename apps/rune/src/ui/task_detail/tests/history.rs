//! What each run of the history did.

use super::*;
use usine_rune_core::api::types::TaskRunsPageView;
use usine_rune_core::commands::ServerPhase;

const ONE_LINE: &str = "Merged the two reducers.";
const LONG: &str = "Rewrote the reducer.\n\nThe tests pass.";

/// Opens the task again with `runs`, as an answer of the server does.
fn load_runs(rt: &mut Runtime<AppState>, runs: &[(&str, &str)]) {
    let active = rt.state.active_task.as_mut().expect("page");
    active.run_texts.clear();
    let mut task = active.task.clone().expect("task");
    task.runs = runs
        .iter()
        .map(|(id, state)| sample_run_summary(id, "core/implement", state))
        .collect();
    task.runs_total = Some(9);
    task.run_lanes.clear();
    let event = BackendEvent::TaskLoaded {
        key: page_key(142),
        task,
        item: None,
        merge: None,
        etag: None,
    };
    apply_event(rt, event);
}

/// A read of a result that the page asked for.
struct Asked {
    task: TaskKey,
    run_id: String,
    part: String,
}

/// Answers `read` at the address that it carries.
fn answer(rt: &mut Runtime<AppState>, read: Asked, result: Result<&str, &str>) {
    let event = BackendEvent::RunTextLoaded {
        task: read.task,
        run_id: read.run_id,
        part: read.part,
        result: result.map(str::to_owned).map_err(str::to_owned),
    };
    apply_event(rt, event);
}

/// The reads of `runs`, in that order: all that the page asked for since the last call.
fn asked<const N: usize>(
    rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    runs: [&str; N],
) -> [Asked; N] {
    let reads: Vec<Asked> = drain_commands(rx)
        .into_iter()
        .filter_map(|command| match command {
            AppCommand::LoadRunText { task, run_id, part } => Some(Asked { task, run_id, part }),
            _ => None,
        })
        .collect();
    let ids: Vec<&str> = reads.iter().map(|read| read.run_id.as_str()).collect();
    assert_eq!(ids, runs);
    reads.try_into().ok().expect("as many reads as runs")
}

/// Loses the connection to the server, and finds it again.
pub(super) fn reconnect(rt: &mut Runtime<AppState>) {
    let mut server = rt.state.server.clone();
    for phase in [ServerPhase::Idle, ServerPhase::Ready] {
        server.phase = phase;
        apply_event(rt, BackendEvent::ServerStatusChanged(server.clone()));
    }
}

fn shows(rt: &Runtime<AppState>, words: &str) -> bool {
    collect_text(rt).iter().any(|text| text.contains(words))
}

fn top(rt: &Runtime<AppState>, key: &str) -> f32 {
    let elements = rt.elements();
    let found = elements.iter().find(|e| e.key.as_deref() == Some(key));
    found.unwrap_or_else(|| panic!("missing {key}")).rect[1]
}

/// Catches a history that names its runs but says what they did only after a press on **Details**,
/// and one that reads the results of runs without any, or the same result at each refresh.
#[test]
fn each_succeeded_run_shows_its_first_paragraph_without_a_press() {
    let (mut rt, mut rx) = build_task_runtime();
    let runs = [
        ("run-3", "Succeeded"),
        ("run-2", "Failed"),
        ("run-1", "Succeeded"),
    ];
    load_runs(&mut rt, &runs);
    let [latest, _] = asked(&mut rx, ["run-3", "run-1"]);

    answer(&mut rt, latest, Ok(LONG));
    assert!(shows(&rt, "Rewrote the reducer."));
    assert!(!shows(&rt, "The tests pass."), "the rest waits for Details");
    click_key(&mut rt, "task-step-details-btn-run-3");
    assert!(shows(&rt, "The tests pass."));

    let task = rt.state.active_task.as_ref().unwrap().task.clone().unwrap();
    let refreshed = BackendEvent::TaskLoaded {
        key: page_key(142),
        task,
        item: None,
        merge: None,
        etag: None,
    };
    apply_event(&mut rt, refreshed);
    asked(&mut rx, []);

    let older = BackendEvent::TaskRunsPageLoaded {
        key: page_key(142),
        offset: 3,
        result: Ok(TaskRunsPageView {
            runs: vec![sample_run_summary("run-0", "core/implement", "Succeeded")],
            total: 4,
            next_offset: None,
        }),
    };
    click_key(&mut rt, "task-load-more-runs");
    apply_event(&mut rt, older);
    asked(&mut rx, ["run-0"]);
}

/// Catches a paragraph, the **Details** button that comes with it, or a result with nothing to
/// show, that moves the runs below it when it arrives.
#[test]
fn a_result_fills_the_line_that_its_run_kept_for_it() {
    let (mut rt, mut rx) = build_task_runtime();
    let runs = [
        ("run-5", "Succeeded"),
        ("run-4", "Succeeded"),
        ("run-3", "Succeeded"),
        ("run-2", "Succeeded"),
        ("run-1", "Failed"),
    ];
    load_runs(&mut rt, &runs);
    let tops = |rt: &Runtime<AppState>| runs.map(|(id, _)| top(rt, &format!("task-step-{id}")));
    let before = tops(&rt);
    let reads = asked(&mut rx, ["run-5", "run-4", "run-3", "run-2"]);
    for (read, result) in reads
        .into_iter()
        .zip([LONG, ONE_LINE, "[usine:outcome passed]", ""])
    {
        answer(&mut rt, read, Ok(result));
        assert_eq!(before, tops(&rt), "after the result {result:?}");
    }
    assert!(shows(&rt, ONE_LINE));
}

/// Catches a paragraph of several lines above the view that moves the run that the operator reads.
#[test]
fn a_long_result_above_the_view_leaves_the_runs_in_view_in_place() {
    let (mut rt, mut rx) = build_task_runtime();
    let ids: [String; 30] = std::array::from_fn(|at| format!("run-{at}"));
    let runs: Vec<(&str, &str)> = ids.iter().map(|id| (id.as_str(), "Succeeded")).collect();
    load_runs(&mut rt, &runs);
    let [first, ..] = asked(&mut rx, ids.each_ref().map(String::as_str));
    rt.pointer_move(700.0, 1000.0);
    rt.wheel(700.0, 1000.0, -1400.0);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(
        top(&rt, "task-step-run-0") < 0.0,
        "the first run left the view"
    );
    let read = ids
        .iter()
        .map(|id| format!("task-step-{id}"))
        .find(|key| top(&rt, key) > 400.0)
        .expect("a run in view");
    let before = top(&rt, &read);
    let next = top(&rt, "task-step-run-1") - top(&rt, "task-step-run-0");
    answer(&mut rt, first, Ok(&"Rewrote the reducer. ".repeat(60)));
    let grown = top(&rt, "task-step-run-1") - top(&rt, "task-step-run-0");
    assert!(grown > next + 1.0, "the paragraph takes several lines");
    assert!((top(&rt, &read) - before).abs() < 1.0);
}

/// Catches a failed read that leaves the line of the run loading or empty.
#[test]
fn a_result_that_did_not_arrive_can_be_read_again() {
    let (mut rt, mut rx) = build_task_runtime();
    load_runs(&mut rt, &[("run-3", "Succeeded")]);
    let [read] = asked(&mut rx, ["run-3"]);
    answer(&mut rt, read, Err("The database is locked"));
    assert!(shows(&rt, "Could not load result: The database is locked"));
    click_key(&mut rt, "task-step-details-retry-run-3");
    let [read] = asked(&mut rx, ["run-3"]);
    answer(&mut rt, read, Ok(ONE_LINE));
    assert!(shows(&rt, ONE_LINE));
}

/// A page with the result of run-3, an error for run-2, and no answer yet for run-1.
fn partly_read_history() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (mut rt, mut rx) = build_task_runtime();
    let runs = [
        ("run-3", "Succeeded"),
        ("run-2", "Succeeded"),
        ("run-1", "Succeeded"),
    ];
    load_runs(&mut rt, &runs);
    let [arrived, failed, _outstanding] = asked(&mut rx, ["run-3", "run-2", "run-1"]);
    answer(&mut rt, arrived, Ok(ONE_LINE));
    answer(&mut rt, failed, Err("The database is locked"));
    (rt, rx)
}

/// Catches an open history that waits forever for an answer that the actor dropped with the
/// connection, or keeps an error of it, until the operator changes tabs.
#[test]
fn a_reconnect_reads_the_missing_results_of_the_open_history() {
    let (mut rt, mut rx) = partly_read_history();
    reconnect(&mut rt);
    asked(&mut rx, ["run-2", "run-1"]);
}

/// Catches a reconnect that reads results while another tab is open, and a history that doesn't
/// read the missing ones when the operator comes back to it.
#[test]
fn a_reconnect_on_another_tab_leaves_the_missing_results_until_the_history_opens() {
    let (mut rt, mut rx) = partly_read_history();
    click_key(&mut rt, "task-tab-files");
    reconnect(&mut rt);
    asked(&mut rx, []);
    click_key(&mut rt, "task-tab-result");
    asked(&mut rx, ["run-2", "run-1"]);
}

/// Catches a run that was handed off without a way to its result, and one that reads it again when
/// the operator closes and opens **Details** before it arrives.
#[test]
fn a_run_that_was_handed_off_reads_its_result_once_on_details() {
    let (mut rt, mut rx) = build_task_runtime();
    load_runs(&mut rt, &[("run-3", "HandedOff")]);
    asked(&mut rx, []);
    click_key(&mut rt, "task-step-details-btn-run-3");
    let [read] = asked(&mut rx, ["run-3"]);
    click_key(&mut rt, "task-step-details-btn-run-3");
    click_key(&mut rt, "task-step-details-btn-run-3");
    asked(&mut rx, []);
    answer(&mut rt, read, Ok(LONG));
    assert!(shows(&rt, "Rewrote the reducer."));
    assert!(shows(&rt, "The tests pass."));
}
