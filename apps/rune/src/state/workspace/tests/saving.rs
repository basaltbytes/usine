//! When the tabs are saved, and what comes back from them.

use serde_json::Value;
use usine_rune_core::api::types::{FileChangesScope, FilePatchView};
use usine_rune_core::commands::{ReadError, TaskKey};

use super::*;
use crate::state::PendingConnectionSwitch;

const CARD: &str = "board-card-acme/core#151";

fn tab(page: Value) -> Value {
    json!({"title": "", "visits": [page]})
}

fn memory(selected: usize, tabs: Vec<Value>, closed: Vec<Value>) -> WorkspaceMemory {
    let mut memory = WorkspaceMemory::default();
    let saved = SavedWorkspace::new(SavedPane { selected, tabs }, closed);
    memory.remember("one".to_owned(), saved, chrono::Utc::now());
    memory
}

fn overview(state: &mut AppState) {
    state.route = Route::Overview;
}

fn board_page() -> Value {
    json!({"page": "board", "project": "core"})
}

fn task_page(number: u64) -> Value {
    json!({"page": "task-detail", "project": "core", "repository": "acme/core", "number": number})
}

/// The positions in the only save of `memories`, by tab.
pub(super) fn positions(memories: Vec<WorkspaceMemory>) -> Vec<Value> {
    let [memory] = memories.try_into().expect("one save");
    let tabs = &memory.get("one").expect("the tabs").panes[0].tabs;
    tabs.iter()
        .map(|tab| tab["visits"][0]["scroll"].clone())
        .collect()
}

/// Catches a change that isn't saved until the app quits, a write for every step of a scroll, and
/// a write before the saved tabs are read.
#[test]
fn tabs_are_saved_at_once_and_positions_five_seconds_after_a_scroll() {
    let (mut rt, mut rx) = open("board", 420.0, |_| {});
    connect(&mut rt, "one", WorkspaceMemory::default());
    primary_click(&mut rt, "nav-overview");
    let shell = rt.state.overview.clone().expect("an Overview");
    apply(&mut rt, BackendEvent::OverviewShellLoaded(shell));
    assert!(saves(&mut rx).is_empty(), "before the first full Overview");

    read_overview(&mut rt);
    let first = saves(&mut rx).pop().expect("a save");
    assert_eq!(first.get("one").expect("the tabs").panes[0].tabs.len(), 2);
    press(&mut rt, shortcut('2'));
    assert_eq!(saves(&mut rx).len(), 1);
    press(&mut rt, shortcut('1'));
    assert_eq!(saves(&mut rx).len(), 1);

    wheel_over(&mut rt, "lane-scroll-ready", 40.0);
    rt.frame(4.5);
    assert!(saves(&mut rx).is_empty(), "before the deadline");
    rt.frame(1.0);
    let kept = positions(saves(&mut rx));
    assert!(kept[0]["lane-scroll-ready"][1].as_f64() > Some(20.0));
    rt.frame(20.0);
    assert!(saves(&mut rx).is_empty(), "without another change");
}

/// Catches the only tab of the setup in the place of the tabs that were saved.
#[test]
fn the_setup_saves_nothing() {
    let (mut rt, mut rx) = open("board", 420.0, |_| {});
    start(&mut rt, "one", WorkspaceMemory::default());
    assert_eq!(saves(&mut rx).len(), 1);

    apply(&mut rt, setup::needs_setup());
    assert_eq!(pages(&rt.state), [Route::Setup]);
    rt.state.save_workspace();
    rt.frame(10.0);
    assert!(saves(&mut rx).is_empty());
}

/// Catches tabs that stay away, and aren't saved, when an approval overtakes the first full read of
/// Overview. The runtime starts no other full read.
#[test]
fn an_approval_during_the_first_overview_read_leaves_the_saved_tabs() {
    let memory = memory(1, vec![tab(board_page()), tab(task_page(148))], Vec::new());
    let (mut rt, mut rx) = open("board", 420.0, overview);
    connect(&mut rt, "one", memory);
    let read = rt.state.overview.take().expect("an Overview");
    saves(&mut rx);

    apply(&mut rt, BackendEvent::OverviewLoadedWithoutAttention(read));
    settle(&mut rt);
    let now = pages(&rt.state);
    assert!(
        matches!(
            now[..],
            [Route::Board { .. }, Route::TaskDetail { number: 148, .. }]
        ),
        "{now:?}"
    );
    saves(&mut rx);
    primary_click(&mut rt, "nav-overview");
    assert_eq!(saves(&mut rx).len(), 1);
}

/// Catches a page that the operator opened while the app started, and that the saved tabs replace.
#[test]
fn a_page_opened_before_the_saved_tabs_stays_on_screen_once() {
    let tabs = [json!({"page": "overview"}), board_page(), task_page(148)];
    let memory = memory(2, tabs.map(tab).to_vec(), Vec::new());
    let (mut rt, _rx) = open("board", 420.0, overview);
    connect(&mut rt, "one", memory);
    click(&mut rt, "nav-board-core");
    assert_eq!(pages(&rt.state), [board()]);

    read_overview(&mut rt);
    settle(&mut rt);
    let now = pages(&rt.state);
    assert!(
        matches!(
            now[..],
            [
                Route::Overview,
                Route::TaskDetail { number: 148, .. },
                Route::Board { .. }
            ]
        ),
        "{now:?}"
    );
    assert_eq!(rt.state.route, board());
}

/// Catches an Overview that the operator went back to while the app started, and that the saved
/// selection replaces.
#[test]
fn overview_stays_on_screen_when_the_operator_chose_it_before_the_saved_tabs() {
    let tabs = [json!({"page": "overview"}), board_page(), task_page(148)];
    let memory = memory(2, tabs.map(tab).to_vec(), Vec::new());
    let (mut rt, _rx) = open("board", 420.0, overview);
    connect(&mut rt, "one", memory);
    click(&mut rt, "nav-board-core");
    click(&mut rt, "nav-overview");
    assert_eq!(pages(&rt.state), [Route::Overview]);

    read_overview(&mut rt);
    settle(&mut rt);
    let now = pages(&rt.state);
    assert_eq!((now.len(), &now[2]), (3, &Route::Overview), "{now:?}");
    assert_eq!(rt.state.route, Route::Overview);
}

/// Catches a page with two tabs, and one unreadable tab that costs its neighbours.
#[test]
fn duplicate_and_unreadable_tabs_are_left_out() {
    let misspelled = json!({"page": "tasks", "project": "core", "scrol": {}});
    let other_type = json!({"page": "tasks", "project": "core", "scroll": {"tasks-scroll": 4}});
    let mut unknown_field = tab(json!({"page": "agents"}));
    unknown_field["visit"] = json!(0);
    let filters = json!({"page": "instance-history", "view": {"kind": null, "identifer": "a"}});
    let tabs = vec![
        tab(board_page()),
        tab(misspelled),
        tab(other_type),
        unknown_field,
        tab(filters),
        tab(board_page()),
        tab(json!({"page": "overview", "scroll": {"overview-scroll": [0.0, 4.0]}})),
    ];
    let (mut rt, _rx) = open("board", 420.0, overview);
    start(&mut rt, "one", memory(0, tabs, Vec::new()));
    assert_eq!(pages(&rt.state), [board(), Route::Overview]);
    assert_eq!(rt.state.route, board());
}

/// Catches a position that is lost because the page was still empty when it came back.
#[test]
fn a_position_waits_for_the_data_of_its_page() {
    let mut page = board_page();
    page["scroll"] = json!({"lane-scroll-ready": [0.0, 40.0]});
    let (mut rt, _rx) = open("board", 420.0, |_| {});
    let start_of_lane = top(&rt, CARD);
    let project = rt.state.projects["core"].clone();
    drop(rt);

    let memory = memory(0, vec![tab(page)], Vec::new());
    (rt, _) = open("board", 420.0, overview);
    connect(&mut rt, "one", memory);
    rt.state.projects.clear();
    rt.state.projects_full.clear();
    let empty = FactoryOverview::Ready {
        identities: Vec::new(),
        projects: Vec::new(),
        loops: Vec::new(),
        needs_you: Vec::new(),
        dismissed_needs: Vec::new(),
        web_pages: "all".to_owned(),
    };
    rt.state.overview = Some(empty);
    read_overview(&mut rt);
    settle(&mut rt);
    assert_eq!(rt.state.route, board());
    assert!(rt.presented(CARD).is_none());

    apply(&mut rt, BackendEvent::ProjectLoaded(project));
    assert!((top(&rt, CARD) - (start_of_lane - 40.0)).abs() < 1.0);
}

/// Catches closed tabs that are gone after a restart, in another order, or without a limit.
#[test]
fn the_last_ten_closed_tabs_return_after_a_restart() {
    let (mut rt, mut rx) = open("tabs-many", 860.0, |_| {});
    start(&mut rt, "one", WorkspaceMemory::default());
    let before = pages(&rt.state);
    for _ in 0..12 {
        run(&mut rt, "tab.close:1");
    }
    assert_eq!(rt.state.workspace.closed.len(), 10);
    let memory = saves(&mut rx).pop().expect("a save");

    let (mut rt, _rx) = open("task", 860.0, |state| {
        overview(state);
        state.workspace = Default::default();
    });
    start(&mut rt, "one", memory);
    settle(&mut rt);
    assert_eq!(pages(&rt.state), before[12..]);
    for left in (2..12).rev() {
        press(&mut rt, shifted('t'));
        assert_eq!(pages(&rt.state), before[left..]);
        assert_eq!(rt.state.route, before[left]);
    }
    assert!(!rt.state.workspace.has_closed());
}

const DIFF: &str = "pr-diff-view-188";
const LINE: &str = "df1.n5";

type Loaded = (BackendEvent, BackendEvent);

/// What the server sends for the task on screen, and for the files of a pull request.
fn task_and_files(state: &AppState, pull_number: u64) -> Loaded {
    let task = state.active_task.as_ref().expect("a task");
    let ((_, scope, base, head), files) = task.pr_files.iter().next().expect("files");
    let loaded = BackendEvent::TaskLoaded {
        key: task.key.clone(),
        task: task.task.clone().expect("a loaded task"),
        item: None,
        merge: None,
        etag: None,
    };
    let files = BackendEvent::PullRequestFilesLoaded {
        repository: task.key.repository.clone(),
        pull_number,
        scope: *scope,
        base: base.clone(),
        head: head.clone(),
        result: Ok(files.data.clone().expect("loaded files")),
        stale_head: false,
    };
    (loaded, files)
}

/// Delivers what a page asked for and draws one frame, the first one that shows it.
fn deliver(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|state, tx| state.apply_backend_event(event, tx));
    rt.frame(FRAME);
}

/// Scrolls the diff on screen. Returns where [`LINE`] is then.
fn scroll_diff(rt: &mut Runtime<AppState>) -> f32 {
    let start_of_diff = top(rt, LINE);
    wheel_over(rt, DIFF, 120.0);
    let left = top(rt, LINE);
    assert!(left < start_of_diff - 60.0, "the diff scrolls");
    left
}

fn quit(rt: &mut Runtime<AppState>) {
    rt.update(|state, tx| state.save_workspace_on_screen(tx));
}

/// Catches a diff that starts at its top after a restart, however the tabs were saved. The first
/// save counts, because the app can end before another one.
#[test]
fn a_diff_comes_back_at_its_row_after_a_restart() {
    type Save = fn(&mut Runtime<AppState>);
    let saves_by: [(&str, Save); 7] = [
        ("a quit", quit),
        ("five seconds", |rt| {
            rt.frame(4.5);
            rt.frame(1.0);
        }),
        ("a connection switch", |rt| {
            let id = "two".to_owned();
            let switch = PendingConnectionSwitch::SelectConnection { id };
            rt.update(|state, tx| state.request_connection_switch(switch, tx));
        }),
        ("another tab", |rt| press(rt, shortcut('2'))),
        ("a tab behind", |rt| primary_click(rt, "nav-board-core")),
        ("closing the task", |rt| press(rt, shortcut('w'))),
        ("a quit on Result", |rt| {
            click(rt, "task-tab-result");
            quit(rt);
        }),
    ];
    for (way, save) in saves_by {
        let (mut rt, mut rx) = open("task-files", 540.0, |state| {
            state.open_behind(Route::Overview.into());
        });
        let (task, files) = task_and_files(&rt.state, 188);
        start(&mut rt, "one", WorkspaceMemory::default());
        let left = scroll_diff(&mut rt);
        saves(&mut rx);
        save(&mut rt);
        let closed = rt.state.workspace.has_closed();
        let memory = saves(&mut rx)
            .into_iter()
            .next()
            .unwrap_or_else(|| panic!("no save by {way}"));

        let (mut rt, mut rx) = open("overview", 540.0, |_| {});
        start(&mut rt, "one", memory);
        press(&mut rt, if closed { shifted('t') } else { shortcut('1') });
        apply(&mut rt, task);
        // The row has to outlast a visit to another tab, and a save, before the files load.
        press(&mut rt, shortcut('2'));
        press(&mut rt, shortcut('1'));
        rt.state.save_workspace();
        let again = saves(&mut rx).pop().expect("a save");
        let tab = &again.get("one").expect("the tabs").panes[0].tabs[0];
        assert!(tab["visits"][0]["rows"][DIFF].is_object(), "{way}: {tab}");

        click(&mut rt, "task-tab-files");
        deliver(&mut rt, files);
        let back = top(&rt, LINE);
        assert!((back - left).abs() < 1.0, "{way}: {back} instead of {left}");
    }
}

/// Adds a second pull request, a copy of the first one, to the task on screen.
fn add_pull_request(state: &mut AppState) {
    let task = state.active_task.as_mut().and_then(|t| t.task.as_mut());
    let task = task.expect("a loaded task");
    let first = task.items.iter().find(|item| item.is_pull_request());
    let mut second = first.expect("a pull request").clone();
    second.number = 189;
    second.item_key = "acme/core#189".to_owned();
    second.url = "https://github.com/acme/core/pull/189".to_owned();
    task.items.push(second);
}

/// Catches the diff that **Files** opens with, when it replaces the row of another pull request
/// that has yet to load.
#[test]
fn a_diff_comes_back_at_its_row_after_the_diff_of_another_pull_request() {
    let (mut rt, mut rx) = open("task-files", 600.0, |state| {
        state.open_behind(Route::Overview.into());
        add_pull_request(state);
    });
    let (task, files) = task_and_files(&rt.state, 188);
    let (_, other_files) = task_and_files(&rt.state, 189);
    start(&mut rt, "one", WorkspaceMemory::default());
    let left = scroll_diff(&mut rt);
    saves(&mut rx);
    quit(&mut rt);
    let memory = saves(&mut rx).pop().expect("a save");

    // The same holds without a restart.
    click(&mut rt, "pr-files-switch-189");
    deliver(&mut rt, other_files.clone());
    assert!(rt.presented("pr-diff-view-189").is_some());
    assert!(top(&rt, LINE) > left + 60.0, "189 starts at its top");
    click(&mut rt, "pr-files-switch-188");
    assert!((top(&rt, LINE) - left).abs() < 1.0);

    for visits_overview in [false, true] {
        let (mut rt, _rx) = open("overview", 600.0, |_| {});
        start(&mut rt, "one", memory.clone());
        press(&mut rt, shortcut('1'));
        apply(&mut rt, task.clone());
        click(&mut rt, "task-tab-files");
        deliver(&mut rt, other_files.clone());
        assert!(rt.presented("pr-diff-view-189").is_some());
        if visits_overview {
            press(&mut rt, shortcut('2'));
            press(&mut rt, shortcut('1'));
        }
        click(&mut rt, "pr-files-switch-188");
        deliver(&mut rt, files.clone());
        let back = top(&rt, LINE);
        assert!(
            (back - left).abs() < 1.0,
            "visits Overview: {visits_overview}, {back} instead of {left}"
        );
    }
}

/// The same files, as the changes of the first attempt.
fn of_the_attempt(mut files: BackendEvent) -> BackendEvent {
    if let BackendEvent::PullRequestFilesLoaded {
        scope, base, head, ..
    } = &mut files
    {
        *scope = FileChangesScope::CommitRangeFiles;
        *base = "9c12ab00".to_owned();
        *head = "a91f4c82".to_owned();
    }
    files
}

/// Catches the changes of an attempt that open at the row where the whole pull request was left.
#[test]
fn the_changes_of_an_attempt_open_at_their_top() {
    let (mut rt, _rx) = open("task-files", 540.0, |_| {});
    let start_of_diff = top(&rt, LINE);
    let (_, files) = task_and_files(&rt.state, 188);
    // Without a wait for the files, the diff shows in the frame of the click.
    deliver(&mut rt, of_the_attempt(files));
    scroll_diff(&mut rt);
    click(&mut rt, "task-tab-result");
    wheel_over(&mut rt, "task-detail-scroll", 200.0);
    click(&mut rt, "task-step-push-att-run-142-1");
    assert!((top(&rt, LINE) - start_of_diff).abs() < 1.0);
}

/// The same task and files, with the pull request at another head.
fn at_head((mut task, mut files): Loaded, new_head: &str) -> Loaded {
    if let BackendEvent::TaskLoaded { task, .. } = &mut task {
        let mut items = task.items.iter_mut();
        let pull = items.find_map(|item| item.pull_request.as_mut());
        pull.expect("a pull request").head = new_head.to_owned();
    }
    if let BackendEvent::PullRequestFilesLoaded { head, result, .. } = &mut files {
        *head = new_head.to_owned();
        result.as_mut().expect("loaded files").head = new_head.to_owned();
    }
    (task, files)
}

/// Catches a row that is asked for while the files of a new head still load, and a diff that then
/// starts at its top and is saved there.
#[test]
fn a_diff_comes_back_at_its_row_on_a_new_head() {
    for on_screen_meanwhile in [false, true] {
        let (mut rt, mut rx) = open("task-files", 540.0, |state| {
            state.open_behind(Route::Overview.into());
        });
        let (task, files) = at_head(task_and_files(&rt.state, 188), "ea5274fe");
        start(&mut rt, "one", WorkspaceMemory::default());
        let left = scroll_diff(&mut rt);
        saves(&mut rx);
        quit(&mut rt);
        let row = saved_row(&mut rx);

        if on_screen_meanwhile {
            apply(&mut rt, task);
        } else {
            press(&mut rt, shortcut('2'));
            apply(&mut rt, task);
            press(&mut rt, shortcut('1'));
        }
        assert!(rt.presented(DIFF).is_none(), "the files load");
        saves(&mut rx);
        deliver(&mut rt, files);
        let back = top(&rt, LINE);
        assert!(
            (back - left).abs() < 1.0,
            "on screen meanwhile: {on_screen_meanwhile}, {back} instead of {left}"
        );
        quit(&mut rt);
        assert_eq!(saved_row(&mut rx), row);
    }
}

/// The row of [`DIFF`] in the last save.
fn saved_row(rx: &mut UnboundedReceiver<AppCommand>) -> Value {
    let memory = saves(rx).pop().expect("a save");
    let tab = &memory.get("one").expect("the tabs").panes[0].tabs[0];
    let row = tab["visits"][0]["rows"][DIFF].clone();
    assert!(row.is_object(), "{tab}");
    row
}

/// Catches the row of the whole pull request in the changes of an attempt, and the other way
/// around, when **Compare** switches between them.
#[test]
fn each_comparison_of_a_pull_request_has_its_own_row() {
    let (mut rt, _rx) = open("task-files", 600.0, |_| {});
    let start_of_diff = top(&rt, LINE);
    let (_, files) = task_and_files(&rt.state, 188);
    let left = scroll_diff(&mut rt);

    click(&mut rt, "pr-compare-attempt-att-run-142-1");
    deliver(&mut rt, of_the_attempt(files));
    assert!((top(&rt, LINE) - start_of_diff).abs() < 1.0);
    click(&mut rt, "pr-compare-whole-188");
    assert!((top(&rt, LINE) - left).abs() < 1.0);
    // The files of the attempt are there already.
    click(&mut rt, "pr-compare-attempt-att-run-142-1");
    assert!((top(&rt, LINE) - start_of_diff).abs() < 1.0);
}

const FIRST: &str = "extend(incoming)";
const SECOND: &str = "second_patch()";

/// The task and the files of its pull request at another head, with [`SECOND`] in place of
/// [`FIRST`].
fn second_patch(state: &AppState) -> Loaded {
    let (task, mut files) = at_head(task_and_files(state, 188), "ea5274fe");
    if let BackendEvent::PullRequestFilesLoaded { result, .. } = &mut files
        && let FilePatchView::Text { text, .. } =
            &mut result.as_mut().expect("loaded files").files[0].patch
    {
        *text = text.replace(FIRST, SECOND);
    }
    (task, files)
}

/// Catches a tab of a pull request that stays beside the one of its task, or takes its newer code
/// away, when a later read of the task replied first.
#[test]
fn a_tab_of_a_pull_request_gives_way_to_the_newer_page_of_its_task() {
    let key = |number| TaskKey {
        repository: "acme/core".to_owned(),
        number,
    };
    for (pull_on_screen, task_closed) in [(false, false), (true, false), (true, true)] {
        let (mut rt, mut rx) = open("task-files", 860.0, |_| {});
        let (task, files) = second_patch(&rt.state);
        run(&mut rt, "tab.open:task.open:core/acme/core#188");
        press(&mut rt, shortcut('1'));
        apply(&mut rt, task);
        apply(&mut rt, files);
        if pull_on_screen {
            press(&mut rt, shortcut('2'));
            assert!(!on_screen(&rt, SECOND));
        }
        if task_closed {
            run(&mut rt, "tab.close-others");
        }
        assert_eq!(rt.state.workspace.len(), if task_closed { 1 } else { 2 });

        sent(&mut rx);
        let renamed = BackendEvent::TaskRenamed {
            key: key(188),
            canonical: key(142),
        };
        apply(&mut rt, renamed);
        assert_eq!(rt.state.workspace.len(), 1);
        assert!(
            on_screen(&rt, SECOND) && !on_screen(&rt, FIRST),
            "the pull request on screen: {pull_on_screen}, the task closed: {task_closed}"
        );
        let reads_files = |cmd: &AppCommand| matches!(cmd, AppCommand::LoadPullRequestFiles { .. });
        assert!(!sent(&mut rx).iter().any(reads_files));
    }
}

/// Catches a page that goes on loading under the number of its pull request, and shows neither an
/// error nor a reply for its task.
#[test]
fn a_page_that_still_loads_takes_the_name_of_its_task() {
    let key = |number| TaskKey {
        repository: "acme/core".to_owned(),
        number,
    };
    let (mut rt, _rx) = open("task-files", 860.0, |_| {});
    let (task, _) = task_and_files(&rt.state, 188);
    rt.state.active_task = None;
    run(&mut rt, "task.open:core/acme/core#188");
    let renamed = BackendEvent::TaskRenamed {
        key: key(188),
        canonical: key(142),
    };
    apply(&mut rt, renamed);
    let error = ReadError::Failed("The server is busy".to_owned());
    let failed = BackendEvent::TaskLoadFailed {
        key: key(142),
        error,
    };
    apply(&mut rt, failed);
    assert!(on_screen(&rt, "The server is busy"));
    apply(&mut rt, task);
    assert_eq!(rt.state.workspace.len(), 1);
    let shown = rt.state.active_task.as_ref().expect("a task");
    assert_eq!(shown.task.as_ref().map(|task| task.number), Some(142));
    assert!(matches!(
        rt.state.route,
        Route::TaskDetail { number: 142, .. }
    ));
}

/// Catches the code of the head before, under a pull request that went back to commits whose files
/// are there already.
#[test]
fn a_pull_request_that_returns_to_an_earlier_head_shows_the_code_of_that_head() {
    for on_screen_meanwhile in [false, true] {
        let (mut rt, mut rx) = open("task-files", 860.0, |state| {
            state.open_behind(Route::Overview.into());
        });
        let (first, _) = task_and_files(&rt.state, 188);
        let (second, files) = second_patch(&rt.state);
        assert!(on_screen(&rt, FIRST));
        apply(&mut rt, second);
        apply(&mut rt, files);
        assert!(on_screen(&rt, SECOND) && !on_screen(&rt, FIRST));

        sent(&mut rx);
        if on_screen_meanwhile {
            apply(&mut rt, first);
        } else {
            press(&mut rt, shortcut('2'));
            apply(&mut rt, first);
            press(&mut rt, shortcut('1'));
        }
        assert!(
            on_screen(&rt, FIRST) && !on_screen(&rt, SECOND),
            "on screen meanwhile: {on_screen_meanwhile}"
        );
        let reads_files = |cmd: &AppCommand| matches!(cmd, AppCommand::LoadPullRequestFiles { .. });
        assert!(!sent(&mut rx).iter().any(reads_files));
    }
}

/// Catches a position that is asked for while an error has the place of the task, and that is then
/// lost when the task is back.
#[test]
fn a_task_comes_back_in_place_after_it_was_not_found() {
    for (scene, area, line) in [
        ("task-files", DIFF, LINE),
        ("task", "task-detail-scroll", "task-detail-content"),
    ] {
        // Whether the operator visits Overview before the error, and while it shows.
        for (before, during) in [(false, false), (false, true), (true, true)] {
            let (mut rt, mut rx) = open(scene, 540.0, |state| {
                state.open_behind(Route::Overview.into());
            });
            let shown = rt.state.active_task.as_ref().expect("a task");
            let key = shown.key.clone();
            let task = BackendEvent::TaskLoaded {
                key: key.clone(),
                task: shown.task.clone().expect("a loaded task"),
                item: None,
                merge: None,
                etag: None,
            };
            start(&mut rt, "one", WorkspaceMemory::default());
            let start_of_area = top(&rt, line);
            wheel_over(&mut rt, area, 120.0);
            let left = top(&rt, line);
            assert!(left < start_of_area - 60.0, "{area} scrolls");
            quit(&mut rt);
            let saved = saves(&mut rx).pop().expect("a save");

            if before {
                press(&mut rt, shortcut('2'));
                press(&mut rt, shortcut('1'));
            }
            let error = ReadError::NotFound;
            apply(&mut rt, BackendEvent::TaskLoadFailed { key, error });
            if during {
                press(&mut rt, shortcut('2'));
                press(&mut rt, shortcut('1'));
            }
            assert!(on_screen(&rt, "Task not found"));
            deliver(&mut rt, task);
            let back = top(&rt, line);
            assert!(
                (back - left).abs() < 1.0,
                "{area}, visits {before} {during}, {back} instead of {left}"
            );
            rt.state.save_workspace();
            quit(&mut rt);
            let visit = |memory: &WorkspaceMemory| {
                memory.get("one").expect("the tabs").panes[0].tabs[0]["visits"][0].clone()
            };
            let again = saves(&mut rx).pop().expect("a save");
            assert_eq!(visit(&again), visit(&saved));
        }
    }
}
