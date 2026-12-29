//! What each run of the history did.

use super::*;
use usine_rune_core::api::types::TaskRunsPageView;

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

fn answer(rt: &mut Runtime<AppState>, run: &str, result: Result<&str, &str>) {
    let event = BackendEvent::RunTextLoaded {
        task: page_key(142),
        run_id: run.to_owned(),
        part: "result".to_owned(),
        result: result.map(str::to_owned).map_err(str::to_owned),
    };
    apply_event(rt, event);
}

/// The runs whose results the page asked for since the last call.
fn asked(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> Vec<String> {
    drain_commands(rx)
        .into_iter()
        .filter_map(|command| match command {
            AppCommand::LoadRunText { run_id, part, .. } if part == "result" => Some(run_id),
            _ => None,
        })
        .collect()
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
    assert_eq!(asked(&mut rx), ["run-3", "run-1"]);

    answer(&mut rt, "run-3", Ok(LONG));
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
    assert!(asked(&mut rx).is_empty(), "a refresh asked again");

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
    assert_eq!(asked(&mut rx), ["run-0"]);
}

/// Catches a paragraph, or the **Details** button that comes with it, that pushes the runs below
/// it down when it arrives.
#[test]
fn a_result_fills_the_line_that_its_run_kept_for_it() {
    let (mut rt, _rx) = build_task_runtime();
    let runs = [
        ("run-3", "Succeeded"),
        ("run-2", "Succeeded"),
        ("run-1", "Failed"),
    ];
    load_runs(&mut rt, &runs);
    let before = (top(&rt, "task-step-run-2"), top(&rt, "task-step-run-1"));
    answer(&mut rt, "run-3", Ok(LONG));
    answer(&mut rt, "run-2", Ok(ONE_LINE));
    assert!(shows(&rt, ONE_LINE));
    let after = (top(&rt, "task-step-run-2"), top(&rt, "task-step-run-1"));
    assert_eq!(before, after);
}

/// Catches a paragraph of several lines above the view that moves the run that the operator reads.
#[test]
fn a_long_result_above_the_view_leaves_the_runs_in_view_in_place() {
    let (mut rt, _rx) = build_task_runtime();
    let ids: Vec<String> = (0..30).map(|at| format!("run-{at}")).collect();
    let runs: Vec<(&str, &str)> = ids.iter().map(|id| (id.as_str(), "Succeeded")).collect();
    load_runs(&mut rt, &runs);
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
    answer(&mut rt, "run-0", Ok(&"Rewrote the reducer. ".repeat(60)));
    assert!((top(&rt, &read) - before).abs() < 1.0);
}

/// Catches a failed read that leaves the line of the run loading or empty, and a page that waits
/// forever for an answer that the actor dropped with the connection.
#[test]
fn a_result_that_did_not_arrive_can_be_read_again() {
    use usine_rune_core::commands::ServerPhase;
    let (mut rt, mut rx) = build_task_runtime();
    load_runs(&mut rt, &[("run-3", "Succeeded"), ("run-2", "Succeeded")]);
    asked(&mut rx);
    answer(&mut rt, "run-3", Err("The database is locked"));
    assert!(shows(&rt, "Could not load result: The database is locked"));
    click_key(&mut rt, "task-step-details-retry-run-3");
    assert_eq!(asked(&mut rx), ["run-3"]);
    answer(&mut rt, "run-3", Ok(ONE_LINE));

    let mut server = rt.state.server.clone();
    for phase in [ServerPhase::Idle, ServerPhase::Ready] {
        server.phase = phase;
        apply_event(&mut rt, BackendEvent::ServerStatusChanged(server.clone()));
    }
    assert_eq!(asked(&mut rx), ["run-2"]);
}
