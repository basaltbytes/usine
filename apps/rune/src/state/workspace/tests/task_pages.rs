//! A task, and the number of its pull request, in tabs of their own.

use usine_rune_core::api::types::{TaskRunsPageView, TaskView};
use usine_rune_core::commands::{DetailKey, FileComparison, ReadError, TaskKey};
use usine_rune_core::config::ReviewComments;
use usine_rune_core::walkthrough::WalkthroughReviewState;

use super::saving::{FIRST, Loaded, SECOND, second_patch, task_and_files};
use super::*;
use crate::state::{Pending, review::comments::Destination};
use crate::ui::scenes::review::{self, MEMBER};
use crate::ui::scenes::sample_run_summary;

const TASK: &str = "task.open:core/acme/core#142";
const PULL: &str = "task.open:core/acme/core#188";
const LINE: &str = "df1.n5";

fn key(number: u64) -> TaskKey {
    TaskKey {
        repository: "acme/core".to_owned(),
        number,
    }
}

fn failed(page: u64, error: ReadError) -> BackendEvent {
    let key = key(page);
    BackendEvent::TaskLoadFailed { key, error }
}

/// The answer to a read of the page under the number `page`.
fn loaded(page: u64, task: TaskView) -> BackendEvent {
    BackendEvent::TaskLoaded {
        key: key(page),
        task,
        item: None,
        merge: None,
        etag: None,
    }
}

/// The files that the page under the number `page` asked for.
fn files_for(page: u64, mut files: BackendEvent) -> BackendEvent {
    if let BackendEvent::PullRequestFilesLoaded { comparison, .. } = &mut files {
        comparison.task = key(page);
    }
    files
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

/// The number of the page on screen.
fn number(rt: &Runtime<AppState>) -> u64 {
    rt.state.route.task_key().expect("a task").number
}

fn shown_task(state: &AppState) -> TaskView {
    let page = state.active_task.as_ref().expect("a task");
    page.task.clone().expect("a loaded task")
}

fn reads_pull(rx: &mut UnboundedReceiver<AppCommand>) -> bool {
    let mut commands = sent(rx).into_iter();
    commands.any(|command| match command {
        AppCommand::OpenTask { number, .. } => number == 188,
        AppCommand::HoverDetail { key: hovered, .. } => hovered == DetailKey::Task(key(188)),
        _ => false,
    })
}

/// Opens #188 in a tab beside task 142, which doesn't list it yet, as before the pull request
/// linked its issue. Returns the task as it lists the pull request.
fn separate(rt: &mut Runtime<AppState>) -> TaskView {
    let task = shown_task(&rt.state);
    let mut alone = task.clone();
    alone.items.retain(|item| item.number == 142);
    apply(rt, loaded(142, alone));
    run(rt, &format!("tab.open:{PULL}"));
    let mut pull = task.clone();
    pull.number = 188;
    pull.items.retain(|item| item.number == 188);
    apply(rt, loaded(188, pull));
    assert_eq!(numbers(rt), [142, 188]);
    task
}

/// Shows task 142 in both tabs, under its own number and under the one of its pull request.
fn both_show_the_task(rt: &mut Runtime<AppState>) -> TaskView {
    let task = separate(rt);
    for page in [142, 188] {
        apply(rt, loaded(page, task.clone()));
    }
    assert_eq!(numbers(rt), [142, 188]);
    task
}

/// Selects the tab under the number `page`, and takes what that sends.
fn select(rt: &mut Runtime<AppState>, rx: &mut UnboundedReceiver<AppCommand>, page: u64) {
    press(rt, shortcut(if page == 142 { '1' } else { '2' }));
    assert_eq!(number(rt), page);
    sent(rx);
}

/// Catches two pages for one task, and a read when the task on screen has the pull request.
#[test]
fn a_pull_request_opens_the_tab_of_its_task() {
    let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
    sent(&mut rx);
    for open in [PULL, "task.open:core/Acme/Core#188"] {
        rt.state.palette_open = true;
        run(&mut rt, open);
        assert!(!rt.state.palette_open);
        assert_eq!(numbers(&rt), [142]);
        run(&mut rt, &format!("tab.open:{open}"));
        assert_eq!(numbers(&rt), [142]);
    }
    let rings = rt.state.workspace.tabs()[0].rings;
    run(&mut rt, &format!("tab.open-behind:{PULL}"));
    let commands = sent(&mut rx);
    assert!(commands.is_empty(), "{commands:?}");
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

/// Catches a second page for a number that a tab goes by, a page that hides behind the task of
/// another tab, and a tab that names the number instead of the task on it.
#[test]
fn a_number_selects_its_own_tab_or_one_that_shows_its_task() {
    let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
    let task = both_show_the_task(&mut rt);
    for (open, page) in [(TASK, 142), (PULL, 188), (TASK, 142)] {
        run(&mut rt, open);
        assert_eq!((number(&rt), numbers(&rt)), (page, vec![142, 188]));
    }

    run(&mut rt, "tab.close");
    sent(&mut rx);
    run(&mut rt, TASK);
    assert_eq!((number(&rt), numbers(&rt)), (188, vec![188]));
    let title = format!("#142 {}", task.title);
    assert_eq!(rt.state.tab_title(rt.state.workspace.selected()), title);
    let path = breadcrumbs(&rt);
    assert!(
        path.iter().any(|(name, _)| name == "Issue #142"),
        "{path:?}"
    );

    run(&mut rt, "tab.reopen");
    assert_eq!((number(&rt), numbers(&rt)), (142, vec![142, 188]));
}

/// Types a prompt in **Edit and retry** on the page on screen.
fn type_prompt(rt: &mut Runtime<AppState>, prompt: &str) {
    click(rt, "task-tab-result");
    click(rt, "task-step-menu-btn-run-142");
    click(rt, "step-menu-edit-retry-run-142");
    wheel_over(rt, "task-detail-scroll", 400.0);
    click(rt, "task-step-edit-prompt-run-142");
    rt.paste(prompt);
    settle(rt);
}

/// Types a prompt in **Edit and retry**, writes a comment and starts another one, and scrolls the
/// diff `by`. Returns what [`work`] finds then.
fn do_work(rt: &mut Runtime<AppState>, name: &str, by: f32) -> Work {
    type_prompt(rt, &format!("Prompt {name}"));
    // The first turn only ends the scroll that keeps the caret in view.
    wheel_over(rt, "task-detail-scroll", -400.0);
    wheel_over(rt, "task-detail-scroll", -400.0);
    click(rt, "task-tab-files");
    let line = (0, 115, 115);
    let text = format!("Comment {name}");
    review::comment(&mut rt.state, line, Destination::Supervisor, &text);
    settle(rt);
    click(rt, "df0.n117/gutter/plus");
    rt.paste(format!("Draft {name}"));
    settle(rt);
    // Over a line, because the header of the file covers the top of the diff.
    wheel_over(rt, "df0.n116", by);
    let work = work(rt);
    assert!(
        [&work.prompt, &work.comment, &work.draft]
            .iter()
            .all(|text| text.ends_with(name))
    );
    work
}

#[derive(Debug, PartialEq)]
struct Work {
    prompt: String,
    comment: String,
    draft: String,
    /// Where a line of the diff is, in pixels.
    line: i32,
}

/// What the operator did on the page on screen, which shows **Files**.
fn work(rt: &Runtime<AppState>) -> Work {
    let page = rt.state.active_task.as_ref().expect("a task");
    let (_, form) = page.step_editing.as_ref().expect("a prompt");
    let review = rt.state.comments_on_screen().expect("comments");
    let [comment] = &review.comments[..] else {
        panic!("one comment, not {}", review.comments.len());
    };
    Work {
        prompt: form.task_edit.text.clone(),
        comment: comment.text.clone(),
        draft: review.draft.as_ref().expect("a box").input.text.clone(),
        line: top(rt, LINE).round() as i32,
    }
}

fn files_with_a_failed_run(state: &mut AppState) {
    review::files(state);
    let page = state.active_task.as_mut().expect("a task");
    let task = page.task.as_mut().expect("a loaded task");
    task.runs = vec![sample_run_summary("run-142", "core/implement", "Failed")];
}

/// Catches a tab, a prompt, a comment, an open box, or a position that goes when a read of another
/// tab, or of the page itself, shows that the pull request belongs to a task.
#[test]
fn a_page_keeps_its_work_when_its_pull_request_turns_out_to_have_a_task() {
    for pull_on_screen in [true, false] {
        let (mut rt, mut rx) = open("task-files", 640.0, files_with_a_failed_run);
        let (_, files) = task_and_files(&rt.state, 188);
        let task = separate(&mut rt);
        click(&mut rt, "task-tab-files");
        apply(&mut rt, files_for(188, files));
        let of_pull = do_work(&mut rt, "on the pull request", 120.0);

        if !pull_on_screen {
            select(&mut rt, &mut rx, 142);
        }
        apply(&mut rt, loaded(142, task.clone()));
        assert_eq!(numbers(&rt), [142, 188]);
        assert_eq!(number(&rt), if pull_on_screen { 188 } else { 142 });
        select(&mut rt, &mut rx, 142);
        let of_task = do_work(&mut rt, "on the task", 60.0);
        assert_ne!(of_task.line, of_pull.line);

        for page in [188, 142] {
            apply(&mut rt, loaded(page, task.clone()));
        }
        assert_eq!(work(&rt), of_task);
        select(&mut rt, &mut rx, 188);
        assert_eq!(work(&rt), of_pull);
        assert!(on_screen(&rt, &task.title));
    }
}

/// Applies the answers in the order that they have, or in the other one.
fn answer(rt: &mut Runtime<AppState>, mut answers: [BackendEvent; 2], reversed: bool) {
    if reversed {
        answers.reverse();
    }
    for event in answers {
        apply(rt, event);
    }
}

/// Catches a task or an error that lands on the other tab of the same task.
#[test]
fn each_tab_of_a_task_gets_its_own_task_or_error() {
    for (missing, found) in [(142, 188), (188, 142)] {
        for reversed in [false, true] {
            let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
            let mut task = both_show_the_task(&mut rt);
            task.title = "A newer title".to_owned();
            let answers = [failed(missing, ReadError::NotFound), loaded(found, task)];
            answer(&mut rt, answers, reversed);

            select(&mut rt, &mut rx, missing);
            assert!(on_screen(&rt, "Task not found") && !on_screen(&rt, "A newer title"));
            select(&mut rt, &mut rx, found);
            assert!(on_screen(&rt, "A newer title") && !on_screen(&rt, "Task not found"));
        }
    }
}

/// The reads of more runs that the app sent: the number of the page, and the place in the list.
fn run_reads(rx: &mut UnboundedReceiver<AppCommand>) -> Vec<(u64, u64)> {
    let reads = sent(rx).into_iter().filter_map(|command| match command {
        AppCommand::LoadMoreTaskRuns { number, offset, .. } => Some((number, offset)),
        _ => None,
    });
    reads.collect()
}

/// Catches runs, or an error, that end the wait of the other tab of the same task, which asked from
/// the same place in the list.
#[test]
fn each_tab_of_a_task_gets_the_runs_it_asked_for() {
    for (fails, gets) in [(142, 188), (188, 142)] {
        for reversed in [false, true] {
            let (mut rt, mut rx) = open("task", 4000.0, |state| {
                let page = state.active_task.as_mut().expect("a task");
                page.task.as_mut().expect("a loaded task").runs_total = Some(9);
            });
            let task = both_show_the_task(&mut rt);
            let offset = task.runs.len() as u64;
            for page in [142, 188] {
                select(&mut rt, &mut rx, page);
                click(&mut rt, "task-load-more-runs");
                assert_eq!(run_reads(&mut rx), [(page, offset)]);
            }

            let mut older = task.runs[0].clone();
            older.id = "run-older".to_owned();
            let runs = TaskRunsPageView {
                runs: vec![older],
                total: offset + 1,
                next_offset: None,
            };
            let more = |page, result| BackendEvent::TaskRunsPageLoaded {
                key: key(page),
                offset,
                result,
            };
            let busy = Err("The server is busy".to_owned());
            answer(&mut rt, [more(fails, busy), more(gets, Ok(runs))], reversed);

            for page in [142, 188] {
                select(&mut rt, &mut rx, page);
                let error = "Could not load runs: The server is busy";
                assert_eq!(on_screen(&rt, error), page == fails);
                let runs = shown_task(&rt.state).runs;
                assert_eq!(runs.iter().any(|run| run.id == "run-older"), page == gets);
                assert!(!on_screen(&rt, "Loading runs…"));
            }
        }
    }
}

/// Catches a list with a hole, after a read that returned fewer runs than the page had when it
/// asked for more.
#[test]
fn runs_after_the_end_of_a_shorter_list_are_read_from_its_end() {
    let (mut rt, mut rx) = open("task", 860.0, |_| {});
    let task = shown_task(&rt.state);
    let listed = task.runs.len() as u64;
    let page = rt.state.active_task.as_mut().expect("a task");
    assert!(page.ask(Pending::Runs(listed + 2)));
    let mut older = task.runs[0].clone();
    older.id = "run-older".to_owned();
    let more = BackendEvent::TaskRunsPageLoaded {
        key: key(142),
        offset: listed + 2,
        result: Ok(TaskRunsPageView {
            runs: vec![older],
            total: 9,
            next_offset: None,
        }),
    };
    apply(&mut rt, more);
    assert_eq!(shown_task(&rt.state).runs.len() as u64, listed);
    assert_eq!(run_reads(&mut rx), [(142, listed)]);
}

/// The comparison that the app asked for.
fn file_read(rx: &mut UnboundedReceiver<AppCommand>) -> FileComparison {
    let mut commands = sent(rx).into_iter();
    let read = commands.find_map(|command| match command {
        AppCommand::LoadPullRequestFiles { comparison, .. } => Some(comparison),
        _ => None,
    });
    read.expect("a request for the files")
}

/// Catches files, or an error, that go to the other tab of the same task, while the one that asked
/// loads for ever.
#[test]
fn each_tab_of_a_task_gets_the_files_it_asked_for() {
    for (fails, gets) in [(142, 188), (188, 142)] {
        for reversed in [false, true] {
            let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
            let (pushed, files): Loaded = second_patch(&rt.state);
            let BackendEvent::TaskLoaded { task, .. } = pushed else {
                panic!("a loaded task");
            };
            both_show_the_task(&mut rt);
            let asked = [142, 188].map(|page| {
                select(&mut rt, &mut rx, page);
                apply(&mut rt, loaded(page, task.clone()));
                if page == 188 {
                    click(&mut rt, "task-tab-files");
                }
                let read = file_read(&mut rx);
                assert_eq!(read.task, key(page));
                read
            });
            let answers = asked.map(|read| {
                let mut files = files.clone();
                let BackendEvent::PullRequestFilesLoaded {
                    comparison, result, ..
                } = &mut files
                else {
                    panic!("files");
                };
                if read.task == key(fails) {
                    *result = Err("The files are too large".to_owned());
                }
                *comparison = read;
                files
            });
            answer(&mut rt, answers, reversed);

            for page in [142, 188] {
                select(&mut rt, &mut rx, page);
                assert_eq!(on_screen(&rt, "The files are too large"), page == fails);
                assert_eq!(on_screen(&rt, SECOND), page == gets);
                assert!(!on_screen(&rt, FIRST) && !on_screen(&rt, "Loading diff…"));
            }
        }
    }
}

/// Catches a merge that never ends on the page that asked, because the other tab of the same task
/// took the answer.
#[test]
fn the_end_of_a_merge_reaches_the_page_that_asked() {
    let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
    both_show_the_task(&mut rt);
    for page in rt.state.all_tasks() {
        assert!(page.ask(Pending::Merge(188)));
    }
    let refused = BackendEvent::MergePullFinished {
        task: key(142),
        pull_number: 188,
        error: Some("Checks are pending".to_owned()),
    };
    apply(&mut rt, refused);
    for (page, error, merging) in [
        (188, None, Some(188)),
        (142, Some("Checks are pending"), None),
    ] {
        select(&mut rt, &mut rx, page);
        let shown = rt.state.active_task.as_ref().expect("a task");
        assert_eq!(
            (shown.merge_error.as_deref(), shown.merging()),
            (error, merging)
        );
    }
}

/// The comments that the app last asked the disk to keep, and the tabs.
fn quit(
    rt: &mut Runtime<AppState>,
    rx: &mut UnboundedReceiver<AppCommand>,
) -> (WorkspaceMemory, Option<ReviewComments>) {
    let comments = rt.state.diff_comments.saved().expect("comments to save");
    rt.update(|state, tx| state.save_workspace_on_screen(tx));
    (saves(rx).pop().expect("saved tabs"), Some(comments))
}

/// Catches a tab that is left out after a restart because another one shows the same task, and a
/// position or a comment that comes back on the other tab.
#[test]
fn both_tabs_of_a_task_come_back_after_a_restart() {
    let (mut rt, mut rx) = open("task-files", 640.0, files_with_a_failed_run);
    let (_, files) = task_and_files(&rt.state, 188);
    start(&mut rt, "one", WorkspaceMemory::default());
    let task = both_show_the_task(&mut rt);
    click(&mut rt, "task-tab-files");
    apply(&mut rt, files_for(188, files.clone()));
    let of_pull = do_work(&mut rt, "on the pull request", 120.0);
    select(&mut rt, &mut rx, 142);
    let of_task = do_work(&mut rt, "on the task", 60.0);
    let (memory, comments) = quit(&mut rt, &mut rx);

    let (mut rt, mut rx) = open("overview", 640.0, |state| {
        state.identify_author(Some(MEMBER));
    });
    connect_with(&mut rt, "one", memory, comments);
    read_overview(&mut rt);
    settle(&mut rt);
    assert_eq!(numbers(&rt), [142, 188]);
    for (page, before) in [(142, of_task), (188, of_pull)] {
        select(&mut rt, &mut rx, page);
        apply(&mut rt, loaded(page, task.clone()));
        click(&mut rt, "task-tab-files");
        apply(&mut rt, files_for(page, files.clone()));
        assert_eq!(top(&rt, LINE).round() as i32, before.line);
        let review = rt.state.comments_on_screen().expect("comments");
        assert_eq!(review.comments[0].text, before.comment);
        let draft = review.draft.as_ref().expect("a box");
        assert_eq!(draft.input.text, before.draft);
    }
}

/// Catches a retry that closes the form of the other tab of the same task, with the prompt that
/// the operator typed there.
#[test]
fn a_retry_closes_only_the_form_that_sent_it() {
    let (mut rt, mut rx) = open("task-files", 640.0, files_with_a_failed_run);
    both_show_the_task(&mut rt);
    for page in [188, 142] {
        select(&mut rt, &mut rx, page);
        type_prompt(&mut rt, &format!("Prompt on {page}"));
    }
    click(&mut rt, "task-step-edit-submit-run-142");
    let finished = BackendEvent::RunActionFinished {
        run_id: "run-142".to_owned(),
        label: "Retry".to_owned(),
        error: None,
    };
    apply(&mut rt, finished);
    let prompt = |rt: &Runtime<AppState>| {
        let page = rt.state.active_task.as_ref().expect("a task");
        let (_, form) = page.step_editing.as_ref()?;
        Some((form.task_edit.text.clone(), form.submitting))
    };
    assert_eq!(prompt(&rt), None);
    select(&mut rt, &mut rx, 188);
    assert_eq!(prompt(&rt), Some(("Prompt on 188".to_owned(), false)));
}

/// A walkthrough that page 142 has, and that page 188 of the same task waits for on screen.
struct Walkthrough {
    run_id: String,
    name: String,
    value: serde_json::Value,
}

impl Walkthrough {
    fn open() -> (Window, Self) {
        let (mut rt, rx) = open("task-walkthrough", 4000.0, |_| {});
        let page = rt.state.active_task.as_ref().expect("a task");
        let ((run_id, name), cache) = page.outputs_cache.iter().next().expect("an output");
        let walkthrough = Self {
            run_id: run_id.clone(),
            name: name.clone(),
            value: cache.value.clone().expect("a walkthrough"),
        };
        both_show_the_task(&mut rt);
        ((rt, rx), walkthrough)
    }

    fn output_for(&self, page: u64) -> BackendEvent {
        BackendEvent::StepOutputLoaded {
            task: key(page),
            run_id: self.run_id.clone(),
            name: self.name.clone(),
            result: Ok(self.value.clone()),
            pruned: false,
        }
    }

    fn marks(
        &self,
        request_id: u64,
        result: Result<Option<WalkthroughReviewState>, String>,
    ) -> BackendEvent {
        BackendEvent::WalkthroughReviewLoaded {
            request_id,
            run_id: self.run_id.clone(),
            name: self.name.clone(),
            result,
        }
    }

    /// Resets the changes, and loads the page of task 142 up to the read of its marks. Returns the
    /// number of that read.
    fn reset_and_read(
        &self,
        rt: &mut Runtime<AppState>,
        rx: &mut UnboundedReceiver<AppCommand>,
        task: &TaskView,
    ) -> u64 {
        apply(rt, BackendEvent::DetailsReset);
        apply(rt, loaded(142, task.clone()));
        apply(rt, self.output_for(142));
        let reads = mark_reads(&sent(rx));
        assert_eq!(reads.len(), 1);
        reads[0]
    }

    fn saved(&self, error: Option<&str>) -> BackendEvent {
        BackendEvent::WalkthroughReviewSaved {
            run_id: self.run_id.clone(),
            name: self.name.clone(),
            seq: 1,
            error: error.map(str::to_owned),
        }
    }

    /// Marks Architecture beside Overview, and resets the changes while the save is on its way.
    /// Returns the marks on the server after the member unchecks Overview on another device.
    fn save_and_reset(
        &self,
        rt: &mut Runtime<AppState>,
        rx: &mut UnboundedReceiver<AppCommand>,
    ) -> WalkthroughReviewState {
        select(rt, rx, 142);
        toggle(rt, "architecture");
        let mut saves = sent(rx).into_iter().filter_map(|command| match command {
            AppCommand::SaveWalkthroughReview { state, .. } => Some(state),
            _ => None,
        });
        let mut stored = saves.next_back().expect("a save");
        assert_eq!(stored.sections.len(), 2);
        apply(rt, BackendEvent::DetailsReset);
        stored.sections.remove("overview").expect("the mark");
        stored
    }
}

fn toggle(rt: &mut Runtime<AppState>, section: &str) {
    click(rt, &format!("walkthrough-mark-reviewed-{section}"));
}

/// The sections of each save of the marks.
fn saved_marks(commands: Vec<AppCommand>) -> Vec<Vec<String>> {
    let saves = commands.into_iter().filter_map(|command| match command {
        AppCommand::SaveWalkthroughReview { state, .. } => {
            Some(state.sections.into_keys().collect())
        }
        _ => None,
    });
    saves.collect()
}

/// The number of each read of the marks.
fn mark_reads(commands: &[AppCommand]) -> Vec<u64> {
    let reads = commands.iter().filter_map(|command| match command {
        AppCommand::LoadWalkthroughReview { request_id, .. } => Some(*request_id),
        _ => None,
    });
    reads.collect()
}

/// Catches a save that takes back a mark of the other tab of the same task, or brings back one that
/// the operator removed there while this tab was loading.
#[test]
fn both_tabs_of_a_task_share_the_marks_of_its_walkthrough() {
    let ((mut rt, mut rx), walkthrough) = Walkthrough::open();
    let commands = sent(&mut rx);
    let reads_output = |command: &AppCommand| matches!(command, AppCommand::LoadStepOutput { task, .. } if *task == key(188));
    assert!(commands.iter().any(reads_output), "{commands:?}");
    assert!(mark_reads(&commands).is_empty());

    select(&mut rt, &mut rx, 142);
    toggle(&mut rt, "architecture");
    toggle(&mut rt, "overview");
    let saves = saved_marks(sent(&mut rx));
    assert_eq!(
        saves,
        [vec!["architecture", "overview"], vec!["architecture"]]
    );

    apply(&mut rt, walkthrough.output_for(188));
    select(&mut rt, &mut rx, 188);
    assert!(on_screen(&rt, "1 / 3 reviewed"));
    toggle(&mut rt, "files-and-tests");
    let saves = saved_marks(sent(&mut rx));
    assert_eq!(saves, [["architecture", "files-and-tests"]]);
    select(&mut rt, &mut rx, 142);
    assert!(on_screen(&rt, "2 / 3 reviewed"));
}

/// Catches a second read of the marks, whose late answer takes back what the operator marked after
/// the first one.
#[test]
fn both_tabs_of_a_task_wait_for_one_read_of_the_marks() {
    let ((mut rt, mut rx), walkthrough) = Walkthrough::open();
    let output = (walkthrough.run_id.clone(), walkthrough.name.clone());
    let stored = rt.state.walkthrough_marks[&output].state.clone();
    let task = shown_task(&rt.state);
    // Both pages load from the start, as after a restart of the server.
    apply(&mut rt, BackendEvent::DetailsReset);
    let mut commands = Vec::new();
    for page in [142, 188] {
        press(&mut rt, shortcut(if page == 142 { '1' } else { '2' }));
        apply(&mut rt, loaded(page, task.clone()));
        click(&mut rt, "task-tab-walkthrough");
        apply(&mut rt, walkthrough.output_for(page));
        commands.extend(sent(&mut rx));
    }
    let reads = mark_reads(&commands);
    assert_eq!(reads.len(), 1);
    toggle(&mut rt, "architecture");
    assert!(saved_marks(sent(&mut rx)).is_empty());

    apply(&mut rt, walkthrough.marks(reads[0], Ok(stored)));
    toggle(&mut rt, "architecture");
    select(&mut rt, &mut rx, 142);
    assert!(on_screen(&rt, "2 / 3 reviewed"));
    toggle(&mut rt, "files-and-tests");
    let saves = saved_marks(sent(&mut rx));
    assert_eq!(saves, [["architecture", "files-and-tests", "overview"]]);
}

/// Catches the answer to a read from before a reset that ends the read after it, so that the next
/// save writes over what the member changed on another device, or over a mark made since.
#[test]
fn only_the_read_after_a_reset_brings_the_marks() {
    for (late_first, late_fails) in [(true, false), (true, true), (false, false), (false, true)] {
        let ((mut rt, mut rx), walkthrough) = Walkthrough::open();
        let output = (walkthrough.run_id.clone(), walkthrough.name.clone());
        let stored = rt.state.walkthrough_marks[&output].state.clone();
        let mut elsewhere = stored.clone().expect("the marks");
        elsewhere.sections.remove("overview").expect("the mark");
        let task = shown_task(&rt.state);
        select(&mut rt, &mut rx, 142);

        let before = walkthrough.reset_and_read(&mut rt, &mut rx, &task);
        let after = walkthrough.reset_and_read(&mut rt, &mut rx, &task);
        let result = if late_fails {
            Err("The server is busy".to_owned())
        } else {
            Ok(stored)
        };
        let late = walkthrough.marks(before, result);
        let current = walkthrough.marks(after, Ok(Some(elsewhere)));
        if late_first {
            apply(&mut rt, late);
            toggle(&mut rt, "architecture");
            assert!(saved_marks(sent(&mut rx)).is_empty());
            apply(&mut rt, current);
            toggle(&mut rt, "architecture");
        } else {
            apply(&mut rt, current);
            toggle(&mut rt, "architecture");
            apply(&mut rt, late);
        }
        assert!(on_screen(&rt, "1 / 3 reviewed"));
        assert!(rt.presented("walkthrough-nav-persist-failed").is_none());
        toggle(&mut rt, "files-and-tests");
        let saves = saved_marks(sent(&mut rx));
        assert_eq!(
            saves,
            [
                vec!["architecture"],
                vec!["architecture", "files-and-tests"]
            ]
        );
    }
}

/// Catches marks from before a reset that the next save writes over what the member changed on
/// another device, when the save ends before the page loads again.
#[test]
fn marks_are_read_again_when_their_save_ends_before_the_page_loads() {
    let ((mut rt, mut rx), walkthrough) = Walkthrough::open();
    let task = shown_task(&rt.state);
    let elsewhere = walkthrough.save_and_reset(&mut rt, &mut rx);

    apply(&mut rt, walkthrough.saved(None));
    assert!(mark_reads(&sent(&mut rx)).is_empty());
    apply(&mut rt, loaded(142, task));
    apply(&mut rt, walkthrough.output_for(142));
    let reads = mark_reads(&sent(&mut rx));
    assert_eq!(reads.len(), 1);

    apply(&mut rt, walkthrough.marks(reads[0], Ok(Some(elsewhere))));
    toggle(&mut rt, "files-and-tests");
    let saves = saved_marks(sent(&mut rx));
    assert_eq!(saves, [["architecture", "files-and-tests"]]);
}

/// Catches the same when the page loads again before the save ends, a read that overtakes the save,
/// a mark of an earlier version that counts after the read, and a refused save that the operator
/// isn't told about.
#[test]
fn marks_are_read_again_when_their_save_ends_after_the_page_loads() {
    for error in [None, Some("The server is busy")] {
        let ((mut rt, mut rx), walkthrough) = Walkthrough::open();
        let task = shown_task(&rt.state);
        let mut elsewhere = walkthrough.save_and_reset(&mut rt, &mut rx);
        let mut obsolete = elsewhere.sections["architecture"].clone();
        obsolete.hash = "an earlier version".to_owned();
        let sections = &mut elsewhere.sections;
        sections.insert("files-and-tests".to_owned(), obsolete);

        apply(&mut rt, loaded(142, task));
        apply(&mut rt, walkthrough.output_for(142));
        assert!(on_screen(&rt, "2 / 3 reviewed"));
        toggle(&mut rt, "files-and-tests");
        let commands = sent(&mut rx);
        assert!(mark_reads(&commands).is_empty());
        assert!(saved_marks(commands).is_empty());

        apply(&mut rt, walkthrough.saved(error));
        let reads = mark_reads(&sent(&mut rx));
        assert_eq!(reads.len(), 1);
        apply(&mut rt, walkthrough.marks(reads[0], Ok(Some(elsewhere))));
        assert!(on_screen(&rt, "1 / 3 reviewed"));
        let notice = rt.presented("walkthrough-nav-persist-failed");
        assert_eq!(notice.is_some(), error.is_some());
        toggle(&mut rt, "files-and-tests");
        let saves = saved_marks(sent(&mut rx));
        assert_eq!(
            saves,
            [
                vec!["architecture"],
                vec!["architecture", "files-and-tests"]
            ]
        );
    }
}

/// Catches a page that reads its marks again, and shows none meanwhile, when it returns from behind
/// the page of another task.
#[test]
fn marks_stay_while_another_task_is_on_screen() {
    let (mut rt, mut rx) = open("task-walkthrough", 4000.0, |_| {});
    run(&mut rt, "tab.open:task.open:core/acme/core#999");
    press(&mut rt, shortcut('1'));
    assert!(mark_reads(&sent(&mut rx)).is_empty());
    assert!(on_screen(&rt, "1 / 3 reviewed"));
}
