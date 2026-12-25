//! One page for a task and the numbers of its pull requests.

use usine_rune_core::api::types::{TaskRunsPageView, TaskView};
use usine_rune_core::commands::{DetailKey, ReadError, TaskKey};

use super::saving::{FIRST, Loaded, SECOND, second_patch, task_and_files};
use super::*;
use crate::state::Pending;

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
        let task = state.active_task.as_mut().expect("a task");
        assert!(task.ask(Pending::Merge(188)));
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
    assert_eq!(task.merging(), None);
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
    let shown = rt.state.active_task.as_mut().expect("a task");
    assert!(shown.ask(Pending::Runs(1)));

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
    assert!(!shown.waits_for_runs());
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

    // The page has the number of the pull request, and a read of the task answers.
    let (mut rt, _rx) = open("task-files", 860.0, |_| {});
    let task = unlinked(&mut rt, |_| {});
    apply(&mut rt, failed(188, ReadError::Failed("Busy".to_owned())));
    run(&mut rt, "tab.close-others");
    apply(&mut rt, loaded(142, task));
    assert_eq!(numbers(&rt), [142]);
    rt.frame(61.0);
    settle(&mut rt);
    assert_eq!(rt.state.refresh.warning(), None);
}

/// Task 142 without its pull request, on screen in the first tab, and pull request 188 as a task of
/// its own in the second tab. Returns the task as it lists the pull request.
fn unlinked(rt: &mut Runtime<AppState>, change: impl Fn(&mut TaskView)) -> TaskView {
    let shown = rt.state.active_task.as_ref().expect("a task");
    let mut task = shown.task.clone().expect("a loaded task");
    change(&mut task);
    let mut alone = task.clone();
    alone.items.retain(|item| item.number == 142);
    apply(rt, loaded(142, alone));
    run(rt, &format!("tab.open:{PULL}"));
    apply(rt, loaded(188, only_pull(&task)));
    assert_eq!(numbers(rt), [142, 188]);
    task
}

fn tagged(mut event: BackendEvent) -> BackendEvent {
    if let BackendEvent::TaskLoaded { etag, .. } = &mut event {
        *etag = Some("\"200\"".to_owned());
    }
    event
}

/// Catches old code that stays on screen after a newer "Task not found", because the read that got
/// it belonged to a tab that has closed.
#[test]
fn the_error_of_a_closed_page_shows_on_its_task() {
    for task_on_screen in [true, false] {
        let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
        let (task, files) = task_and_files(&rt.state, 188);
        apply(&mut rt, BackendEvent::DetailsReset);
        run(&mut rt, &format!("tab.open:{PULL}"));
        if task_on_screen {
            press(&mut rt, shortcut('1'));
        }
        assert_eq!(numbers(&rt), [142, 188]);
        apply(&mut rt, tagged(task));
        apply(&mut rt, files);
        assert_eq!(numbers(&rt), [142]);
        assert!(on_screen(&rt, FIRST));

        apply(&mut rt, failed(188, ReadError::NotFound));
        assert!(on_screen(&rt, "Task not found") && !on_screen(&rt, FIRST));
        run(&mut rt, "nav.overview");
        sent(&mut rx);
        run(&mut rt, "task.open:core/acme/core#142");
        let validators: Vec<_> = sent(&mut rx)
            .into_iter()
            .filter_map(|command| match command {
                AppCommand::OpenTask {
                    number, validator, ..
                } => Some((number, validator.is_some())),
                _ => None,
            })
            .collect();
        assert_eq!(validators, [(142, false)]);
    }
}

/// Catches a page that loads for ever, or that loses its choices, after a prefetch of another
/// number found the task of its pull request.
#[test]
fn a_prefetch_gives_an_open_pull_request_its_task() {
    for (loads, behind) in [(true, false), (false, false), (true, true), (false, true)] {
        let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
        let (task, mut files) = task_and_files(&rt.state, 188);
        let BackendEvent::TaskLoaded { task, .. } = task else {
            panic!("a loaded task");
        };
        rt.state.switch_instance("/tmp/another-instance".into());
        crate::ui::scenes::seed_ready_base(&mut rt.state);
        run(&mut rt, PULL);
        assert_eq!(numbers(&rt), [188]);
        if let BackendEvent::PullRequestFilesLoaded { comparison, .. } = &mut files {
            comparison.task = key(188);
        }
        if !loads {
            apply(&mut rt, loaded(188, only_pull(&task)));
            click(&mut rt, "task-tab-files");
            apply(&mut rt, files.clone());
            click(&mut rt, "diff-file-header-188-0");
        }
        if behind {
            run(&mut rt, "tab.open:nav.overview");
        }
        sent(&mut rx);

        apply(&mut rt, loaded(142, task));
        assert_eq!(numbers(&rt), [142], "loads: {loads}, behind: {behind}");
        assert_eq!(rt.state.all_tasks().count(), 1);
        assert!(!reads_pull(&mut rx));
        if behind {
            press(&mut rt, shortcut('1'));
        }
        let shown = rt.state.active_task.as_ref().expect("a task");
        assert_eq!(shown.key, key(142));
        assert!(!shown.loading && shown.shown_task().is_some());
        if !loads {
            assert!(shown.pr_diff_states[&188].collapsed(0));
            assert!(on_screen(&rt, "transcript_reducer.rs"));
        }
    }
}

/// Catches runs that the button of a closed tab asked for and that never reach its task, whether
/// they arrive or fail.
#[test]
fn more_runs_of_a_closed_page_reach_its_task() {
    for fails in [false, true] {
        let (mut rt, mut rx) = open("task", 4000.0, |_| {});
        let task = unlinked(&mut rt, |task| task.runs_total = Some(9));
        let offset = task.runs.len() as u64;
        sent(&mut rx);
        click(&mut rt, "task-load-more-runs");
        let asked: Vec<_> = sent(&mut rx)
            .into_iter()
            .filter_map(|command| match command {
                AppCommand::LoadMoreTaskRuns { number, offset, .. } => Some((number, offset)),
                _ => None,
            })
            .collect();
        assert_eq!(asked, [(188, offset)]);
        press(&mut rt, shortcut('1'));
        apply(&mut rt, loaded(142, task.clone()));
        assert_eq!(numbers(&rt), [142]);
        assert!(on_screen(&rt, "Loading runs…"));

        let mut older = task.runs[0].clone();
        older.id = "run-older".to_owned();
        let result = if fails {
            Err("The server is busy".to_owned())
        } else {
            Ok(TaskRunsPageView {
                runs: vec![older],
                total: offset + 1,
                next_offset: None,
            })
        };
        let key = key(188);
        let more = BackendEvent::TaskRunsPageLoaded {
            key,
            offset,
            result,
        };
        apply(&mut rt, more);
        let shown = rt.state.active_task.as_ref().expect("a task");
        let runs = &shown.task.as_ref().expect("a loaded task").runs;
        assert_eq!(runs.iter().any(|run| run.id == "run-older"), !fails);
        assert!(!on_screen(&rt, "Loading runs…"));
        assert_eq!(
            on_screen(&rt, "Could not load runs: The server is busy"),
            fails
        );
    }
}

/// Catches a list with a hole, after a tab that had loaded more runs than its task asked for the
/// next ones and closed.
#[test]
fn runs_after_the_end_of_a_shorter_list_are_read_from_its_end() {
    let (mut rt, mut rx) = open("task", 860.0, |_| {});
    let task = unlinked(&mut rt, |task| task.runs_total = Some(9));
    let listed = task.runs.len() as u64;
    let shown = rt.state.active_task.as_mut().expect("a task");
    assert!(shown.ask(Pending::Runs(listed + 2)));
    apply(&mut rt, loaded(142, task.clone()));
    sent(&mut rx);

    let mut older = task.runs[0].clone();
    older.id = "run-older".to_owned();
    let more = BackendEvent::TaskRunsPageLoaded {
        key: key(188),
        offset: listed + 2,
        result: Ok(TaskRunsPageView {
            runs: vec![older],
            total: 9,
            next_offset: None,
        }),
    };
    apply(&mut rt, more);
    let shown = rt.state.active_task.as_ref().expect("a task");
    assert!(shown.waits_for(&Pending::Runs(listed)));
    assert_eq!(
        shown.task.as_ref().map(|task| task.runs.len() as u64),
        Some(listed)
    );
    assert!(sent(&mut rx).iter().any(|command| matches!(
        command,
        AppCommand::LoadMoreTaskRuns { number: 142, offset, .. } if *offset == listed
    )));
}

/// Catches a comparison that loads for ever, because the tab that asked for it closed.
#[test]
fn the_files_that_a_closed_page_asked_for_reach_its_task() {
    for fails in [false, true] {
        let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
        let (second, mut files) = second_patch(&rt.state);
        let BackendEvent::TaskLoaded { task: moved, .. } = second else {
            panic!("a loaded task");
        };
        unlinked(&mut rt, |_| {});
        apply(&mut rt, loaded(188, only_pull(&moved)));
        sent(&mut rx);
        click(&mut rt, "task-tab-files");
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
        assert_eq!(comparison.task, key(188));
        if fails {
            *result = Err("The files are too large".to_owned());
        }

        apply(&mut rt, loaded(142, moved));
        assert_eq!(numbers(&rt), [142]);
        assert!(on_screen(&rt, "Loading diff…"));
        let again = |cmd: &AppCommand| matches!(cmd, AppCommand::LoadPullRequestFiles { .. });
        assert!(!sent(&mut rx).iter().any(again));
        apply(&mut rt, files);
        let shown = if fails {
            "The files are too large"
        } else {
            SECOND
        };
        assert!(on_screen(&rt, shown) && !on_screen(&rt, "Loading diff…"));
    }
}

/// Catches runs that get lost once the task no longer lists the pull request of the closed page,
/// and an error that hides the task after that pull request opened as a page of its own again.
#[test]
fn a_task_answers_for_a_closed_page_until_its_number_opens_again() {
    let (mut rt, _rx) = open("task", 860.0, |_| {});
    let task = unlinked(&mut rt, |_| {});
    let offset = task.runs.len() as u64;
    let shown = rt.state.active_task.as_mut().expect("a task");
    assert!(shown.ask(Pending::Runs(offset)));
    apply(&mut rt, loaded(142, task.clone()));
    let mut alone = task.clone();
    alone.items.retain(|item| item.number == 142);
    apply(&mut rt, loaded(142, alone));
    let refused = BackendEvent::TaskRunsPageLoaded {
        key: key(188),
        offset,
        result: Err("The server is busy".to_owned()),
    };
    apply(&mut rt, refused);
    let shown = rt.state.active_task.as_ref().expect("a task");
    assert_eq!(shown.key, key(142));
    assert_eq!(shown.runs_error.as_deref(), Some("The server is busy"));

    run(&mut rt, &format!("tab.open:{PULL}"));
    assert_eq!(numbers(&rt), [142, 188]);
    run(&mut rt, "tab.close");
    apply(&mut rt, failed(188, ReadError::NotFound));
    assert_eq!(numbers(&rt), [142]);
    assert!(!on_screen(&rt, "Task not found"));
}

/// Catches choices that a page loses to an earlier visit of the task, which has no tab any more.
#[test]
fn an_open_pull_request_keeps_its_choices_over_an_earlier_visit_of_the_task() {
    let (mut rt, _rx) = open("task-files", 860.0, |_| {});
    let (_, mut files) = task_and_files(&rt.state, 188);
    let task = unlinked(&mut rt, |_| {});
    run(&mut rt, "tab.close-others");
    click(&mut rt, "task-tab-files");
    if let BackendEvent::PullRequestFilesLoaded { comparison, .. } = &mut files {
        comparison.task = key(188);
    }
    apply(&mut rt, files);
    click(&mut rt, "diff-file-header-188-0");
    assert_eq!(rt.state.all_tasks().count(), 2);

    apply(&mut rt, loaded(142, task));
    assert_eq!(numbers(&rt), [142]);
    assert_eq!(rt.state.all_tasks().count(), 1);
    let shown = rt.state.active_task.as_ref().expect("a task");
    assert!(shown.pr_diff_states[&188].collapsed(0));
}

/// Catches old code that stays on screen when a prefetch under the number of a pull request found
/// that its task is gone.
#[test]
fn the_error_of_a_prefetch_shows_on_the_task_of_the_pull_request() {
    let (mut rt, _rx) = open("task-files", 860.0, |_| {});
    apply(&mut rt, failed(188, ReadError::NotFound));
    assert!(on_screen(&rt, "Task not found") && !on_screen(&rt, FIRST));
}
