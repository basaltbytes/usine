//! One page for a task and the numbers of its pull requests.

use usine_rune_core::api::types::{TaskRunsPageView, TaskView};
use usine_rune_core::commands::{DetailKey, ReadError, TaskKey};

use super::saving::{FIRST, Loaded, SECOND, second_patch, task_and_files};
use super::*;

const PULL: &str = "task.open:core/acme/core#188";

fn key(number: u64) -> TaskKey {
    TaskKey {
        repository: "acme/core".to_owned(),
        number,
    }
}

fn failed(number: u64, error: ReadError) -> BackendEvent {
    let key = key(number);
    BackendEvent::TaskLoadFailed { key, error }
}

fn renamed() -> BackendEvent {
    BackendEvent::TaskRenamed {
        key: key(188),
        canonical: key(142),
    }
}

/// The answer to a read under the number 188, which names the task.
fn read_as_pull((task, files): Loaded) -> Loaded {
    let BackendEvent::TaskLoaded {
        task, item, merge, ..
    } = task
    else {
        panic!("a loaded task");
    };
    let task = BackendEvent::TaskLoaded {
        key: key(188),
        task,
        item,
        merge,
        etag: None,
    };
    (task, files)
}

/// The numbers of the tasks in the tabs.
fn numbers(rt: &Runtime<AppState>) -> Vec<u64> {
    let pages = pages(&rt.state).into_iter();
    pages
        .filter_map(|page| match page {
            Route::TaskDetail { number, .. } => Some(number),
            _ => None,
        })
        .collect()
}

fn reads_pull(rx: &mut UnboundedReceiver<AppCommand>) -> bool {
    let mut commands = sent(rx).into_iter();
    commands.any(|command| match command {
        AppCommand::OpenTask { number, .. } => number == 188,
        AppCommand::HoverDetail { key: hovered, .. } => hovered == DetailKey::Task(key(188)),
        _ => false,
    })
}

/// Task 142 on **Files** with the server not finding it, and a page under the number 188 that
/// still loads in a tab after it.
fn beside_a_missing_task() -> Window {
    let (mut rt, rx) = open("task-files", 860.0, |_| {});
    apply(&mut rt, failed(142, ReadError::NotFound));
    run(&mut rt, &format!("tab.open:{PULL}"));
    assert_eq!(numbers(&rt), [142, 188]);
    (rt, rx)
}

/// Catches two pages and two reads for one task.
#[test]
fn a_pull_request_opens_the_tab_of_its_task() {
    let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
    sent(&mut rx);
    for open in [PULL, "task.open:core/Acme/Core#188"] {
        run(&mut rt, open);
        assert_eq!(numbers(&rt), [142]);
        run(&mut rt, &format!("tab.open:{open}"));
        assert_eq!(numbers(&rt), [142]);
    }
    let rings = rt.state.workspace.tabs()[0].rings;
    run(&mut rt, &format!("tab.open-behind:{PULL}"));
    assert_eq!(rt.state.workspace.tabs()[0].rings, rings + 1);

    run(&mut rt, "tab.open:nav.overview");
    run(&mut rt, &format!("tab.open-behind:{PULL}"));
    assert_eq!(rt.state.route, Route::Overview);
    assert_eq!(rt.state.workspace.tabs()[0].rings, rings + 2);
    rt.state.hover_detail(&DetailKey::Task(key(188)), true);
    run(&mut rt, PULL);
    assert_eq!(rt.state.workspace.selected_position(), 0);
    assert_eq!(rt.state.workspace.len(), 2);
    assert!(on_screen(&rt, FIRST));
    assert!(!reads_pull(&mut rx));
}

/// Catches a closed page under the number of a pull request that comes back beside its task.
#[test]
fn a_closed_pull_request_reopens_the_tab_of_its_task() {
    let (mut rt, mut rx) = beside_a_missing_task();
    let (task, _) = task_and_files_of_142(&mut rt);
    run(&mut rt, "tab.close");
    apply(&mut rt, task);
    run(&mut rt, "nav.overview");
    run(&mut rt, "tab.open:task.open:core/acme/core#142");
    press(&mut rt, shortcut('1'));
    sent(&mut rx);

    run(&mut rt, "tab.reopen");
    assert_eq!(numbers(&rt), [142]);
    assert!(matches!(
        rt.state.route,
        Route::TaskDetail { number: 142, .. }
    ));
    assert!(!reads_pull(&mut rx));
}

/// What the server sends for task 142, while another page can be on screen.
fn task_and_files_of_142(rt: &mut Runtime<AppState>) -> Loaded {
    let shown = rt.state.workspace.selected();
    press(rt, shortcut('1'));
    let loaded = task_and_files(&rt.state, 188);
    rt.update(|state, _| state.select_tab(shown));
    settle(rt);
    loaded
}

/// Catches a page under the number of a pull request that stays beside its task, or that hides it,
/// once the task has loaded.
#[test]
fn a_page_joins_the_tab_of_its_task_when_that_loads() {
    for pull_on_screen in [false, true] {
        let (mut rt, mut rx) = beside_a_missing_task();
        let (task, _) = task_and_files_of_142(&mut rt);
        if !pull_on_screen {
            press(&mut rt, shortcut('1'));
        }
        sent(&mut rx);
        apply(&mut rt, task);
        assert_eq!(numbers(&rt), [142]);
        assert!(on_screen(&rt, FIRST), "on screen: {pull_on_screen}");
        assert!(!reads_pull(&mut rx));
    }
}

/// Catches a tab of a pull request that brings old code back after a newer "Task not found", or
/// that takes the newer code of its task away.
#[test]
fn an_overtaken_answer_leaves_the_newer_page_of_the_task() {
    for pull_on_screen in [false, true] {
        let (mut rt, _rx) = beside_a_missing_task();
        if !pull_on_screen {
            press(&mut rt, shortcut('1'));
        }
        apply(&mut rt, renamed());
        assert_eq!(numbers(&rt), [142]);
        assert!(on_screen(&rt, "Task not found") && !on_screen(&rt, FIRST));
    }

    let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
    let (task, files) = second_patch(&rt.state);
    apply(&mut rt, task);
    apply(&mut rt, files);
    run(&mut rt, "tab.open:nav.overview");
    run(&mut rt, "tab.close-others");
    run(&mut rt, PULL);
    assert_eq!(numbers(&rt), [188]);
    sent(&mut rx);
    apply(&mut rt, renamed());
    assert_eq!(numbers(&rt), [142]);
    assert!(on_screen(&rt, SECOND) && !on_screen(&rt, FIRST));
    let reads_files = |cmd: &AppCommand| matches!(cmd, AppCommand::LoadPullRequestFiles { .. });
    assert!(!sent(&mut rx).iter().any(reads_files));
}

/// Catches a task that loses its page tab and its files, because it came back under the number of
/// its pull request.
#[test]
fn a_task_without_a_tab_comes_back_as_it_was_left() {
    let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
    let (answer, _) = read_as_pull(task_and_files(&rt.state, 188));
    click(&mut rt, "diff-file-header-188-0");
    run(&mut rt, "nav.overview");
    run(&mut rt, PULL);
    assert_eq!(numbers(&rt), [188]);
    sent(&mut rx);
    apply(&mut rt, answer);
    assert_eq!(numbers(&rt), [142]);
    let task = rt.state.active_task.as_ref().expect("a task");
    assert!(task.pr_diff_states[&188].collapsed(0));
    assert_eq!(rt.state.all_tasks().count(), 1);
    let reads_files = |cmd: &AppCommand| matches!(cmd, AppCommand::LoadPullRequestFiles { .. });
    assert!(!sent(&mut rx).iter().any(reads_files));
}

/// Catches a page that goes on loading under the number of its pull request, and shows neither an
/// error nor a reply for its task.
#[test]
fn a_page_that_still_loads_takes_the_name_of_its_task() {
    let (mut rt, _rx) = open("task-files", 860.0, |_| {});
    let (task, _) = task_and_files(&rt.state, 188);
    rt.state.active_task = None;
    run(&mut rt, PULL);
    apply(&mut rt, renamed());
    let error = ReadError::Failed("The server is busy".to_owned());
    apply(&mut rt, failed(142, error));
    assert!(on_screen(&rt, "The server is busy"));
    apply(&mut rt, task);
    assert_eq!(numbers(&rt), [142]);
    let shown = rt.state.active_task.as_ref().expect("a task");
    assert_eq!(shown.task.as_ref().map(|task| task.number), Some(142));
}

/// Catches a comparison that loads for ever, because a page under the number of its pull request
/// took the answer.
#[test]
fn the_files_of_a_comparison_reach_the_page_that_asked() {
    for fails in [false, true] {
        for files_first in [false, true] {
            let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
            let (second, mut files) = second_patch(&rt.state);
            let answer = read_as_pull(second_patch(&rt.state)).0;
            sent(&mut rx);
            apply(&mut rt, second);
            let asked = sent(&mut rx).into_iter().find_map(|command| match command {
                AppCommand::LoadPullRequestFiles { comparison, .. } => Some(comparison),
                _ => None,
            });
            let BackendEvent::PullRequestFilesLoaded {
                comparison, result, ..
            } = &mut files
            else {
                panic!("files");
            };
            *comparison = asked.expect("a request for the files");
            assert_eq!(comparison.task, key(142));
            if fails {
                *result = Err("The files are too large".to_owned());
            }
            apply(&mut rt, failed(142, ReadError::NotFound));
            run(&mut rt, &format!("tab.open:{PULL}"));
            assert_eq!(numbers(&rt), [142, 188]);

            let events = if files_first {
                [files, answer]
            } else {
                [answer, files]
            };
            for event in events {
                apply(&mut rt, event);
            }
            assert_eq!(numbers(&rt), [142]);
            let shown = if fails {
                "The files are too large"
            } else {
                SECOND
            };
            assert!(
                on_screen(&rt, shown) && !on_screen(&rt, FIRST),
                "fails: {fails}, the files first: {files_first}"
            );
        }
    }
}

/// Catches a merge that never ends on the page of its task, because a page under the number of the
/// pull request took the answer.
#[test]
fn the_end_of_a_merge_reaches_the_page_that_asked() {
    let (mut rt, _rx) = open("task-files", 860.0, |state| {
        state.active_task.as_mut().expect("a task").merging_pr = Some(188);
    });
    apply(&mut rt, failed(142, ReadError::NotFound));
    run(&mut rt, PULL);
    let refused = BackendEvent::MergePullFinished {
        repository: "acme/core".to_owned(),
        pull_number: 188,
        error: Some("Checks are pending".to_owned()),
    };
    apply(&mut rt, refused);
    let task = rt.state.all_tasks().find(|task| task.key == key(142));
    let task = task.expect("the task");
    assert_eq!(task.merging_pr, None);
    assert_eq!(task.merge_error.as_deref(), Some("Checks are pending"));
}

/// The task as it was when the pull request 188 had no issue.
fn only_pull(task: &TaskView) -> TaskView {
    let mut pull = task.clone();
    pull.number = 188;
    pull.items.retain(|item| item.number == 188);
    pull
}

fn loaded(under: u64, task: TaskView) -> BackendEvent {
    BackendEvent::TaskLoaded {
        key: key(under),
        task,
        item: None,
        merge: None,
        etag: None,
    }
}

/// Catches a pull request that keeps a page of its own after a later read of its new issue.
#[test]
fn a_pull_request_that_gets_an_issue_joins_the_tab_of_that_issue() {
    let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
    let shown = rt.state.active_task.as_ref().expect("a task");
    let task = shown.task.clone().expect("a loaded task");
    let mut alone = task.clone();
    alone.items.retain(|item| item.number == 142);
    apply(&mut rt, loaded(142, alone));
    run(&mut rt, &format!("tab.open:{PULL}"));
    apply(&mut rt, loaded(188, only_pull(&task)));
    assert_eq!(numbers(&rt), [142, 188]);

    apply(&mut rt, loaded(142, task));
    assert_eq!(numbers(&rt), [142]);
    sent(&mut rx);
    run(&mut rt, PULL);
    assert_eq!(numbers(&rt), [142]);
    assert!(!reads_pull(&mut rx));
}

/// Catches a list of runs that loads for ever, because its task got another number meanwhile.
#[test]
fn more_runs_reach_a_task_that_got_another_number() {
    let (mut rt, _rx) = open("task", 860.0, |_| {});
    let shown = rt.state.active_task.as_ref().expect("a task");
    let task = shown.task.clone().expect("a loaded task");
    let mut older = task.runs[0].clone();
    older.id = "run-older".to_owned();
    run(&mut rt, "nav.overview");
    rt.state.clear_details();
    run(&mut rt, PULL);
    apply(&mut rt, loaded(188, only_pull(&task)));
    rt.state
        .active_task
        .as_mut()
        .expect("a task")
        .loading_more_runs = true;

    apply(&mut rt, loaded(188, task));
    let more = BackendEvent::TaskRunsPageLoaded {
        key: key(188),
        offset: 1,
        result: Ok(TaskRunsPageView {
            runs: vec![older],
            total: 9,
            next_offset: None,
        }),
    };
    apply(&mut rt, more);
    let shown = rt.state.active_task.as_ref().expect("a task");
    assert_eq!(shown.key, key(142));
    assert!(!shown.loading_more_runs);
    let runs = &shown.task.as_ref().expect("a loaded task").runs;
    assert!(runs.iter().any(|run| run.id == "run-older"));
}

/// Catches a warning about a failed read that stays on a task after a later answer under the
/// number of its pull request.
#[test]
fn an_answer_under_another_number_ends_the_warning_of_the_task() {
    let (mut rt, _rx) = open("task-files", 860.0, |_| {});
    let (answer, _) = read_as_pull(task_and_files(&rt.state, 188));
    let error = ReadError::Failed("The server is busy".to_owned());
    apply(&mut rt, failed(142, error));
    apply(&mut rt, answer);
    rt.frame(61.0);
    settle(&mut rt);
    assert_eq!(rt.state.refresh.warning(), None);
}
