//! A right click on the row of an item, from the pointer to what an entry of the menu does.

mod links;

use rune::{Key, KeyEvent, Mods, Runtime};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    BoardLaneView, BoardTaskView, Can, DeskView, FactoryOverview, LastOutcomeView, ProjectView,
    RunSummaryView,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, RunActionKind};
use usine_rune_core::config::{Experimental, OperatorConfig};

use crate::commands::ids;
use crate::state::{AppState, Route};
use crate::ui::scenes::sample_run_summary;
use crate::ui::tests_layout::mount_scene;

type Window = (Runtime<AppState>, UnboundedReceiver<AppCommand>);

/// The third row of **Tasks**.
const THIRD: &str = "tasks-memo-core-acme/core#135";
const THIRD_MENU: &str = "task-menu-acme/core#135-menu";

fn mount(scene: &str, mutate: impl FnOnce(&mut AppState)) -> Window {
    mount_scene(scene, (1360.0, 860.0), mutate)
}

fn settle(rt: &mut Runtime<AppState>) {
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    rt.click(key);
    settle(rt);
}

/// Presses and releases the right button on `key`. Returns where.
fn right_click(rt: &mut Runtime<AppState>, key: &str) -> (f32, f32) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
    rt.pointer_move(x, y);
    rt.secondary_down(x, y);
    rt.secondary_up(x, y);
    settle(rt);
    (x, y)
}

/// The names of the entries of the open menu, from top to bottom.
fn entries(rt: &Runtime<AppState>) -> Vec<String> {
    let elements = rt.elements().into_iter();
    let items = elements.filter(|e| e.role.starts_with("menuitem") && !e.exiting);
    items.filter_map(|e| e.label).collect()
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|state, tx| state.apply_backend_event(event, tx));
    settle(rt);
}

fn cards(lane: &mut BoardLaneView) -> &mut Vec<BoardTaskView> {
    let (BoardLaneView::WritableBoardLane { items, .. }
    | BoardLaneView::ReadOnlyBoardLane { items, .. }) = lane;
    items
}

/// Makes the run of the third task wait for an approval, which the member may give or not.
fn third_waits_for_approval(state: &mut AppState, may_approve: bool) {
    let projects = [&mut state.projects, &mut state.projects_full];
    let projects = projects.into_iter().filter_map(|all| all.get_mut("core"));
    let lanes = projects.flat_map(|project| &mut project.board.lanes);
    let mut third = lanes.flat_map(cards).filter(|card| card.number == 135);
    let mut found = 0;
    for card in &mut third {
        let mut run = sample_run_summary("run-135", "core/implement", "Waiting");
        run.item_key.clone_from(&card.item_key);
        if !may_approve {
            run.can.approve = Can::denied();
        }
        card.run = Some(run);
        found += 1;
    }
    assert_eq!(found, 2, "the task in both reads of the project");
}

/// The desk on screen, in which the member can no longer cancel run 142.
fn desk_without_cancel(state: &AppState) -> DeskView {
    let mut desk = state.desk.clone();
    let mut running = desk.running.iter_mut().map(|entry| &mut entry.run);
    let run = running.find(|run| run.id == "run-142").expect("run-142");
    run.can.cancel = Can::denied();
    desk
}

fn run_actions(sent: &mut UnboundedReceiver<AppCommand>) -> Vec<(String, RunActionKind)> {
    let sent = std::iter::from_fn(|| sent.try_recv().ok());
    let actions = sent.filter_map(|command| match command {
        AppCommand::RunAction { run_id, action } => Some((run_id, action)),
        _ => None,
    });
    actions.collect()
}

/// Catches a right click that opens the page of the task or the menu of another one, a menu away
/// from the pointer, a row that isn't lit under its menu, and one that stays lit after it.
#[test]
fn a_right_click_on_a_task_opens_its_menu_at_the_pointer() {
    let (mut rt, _sent) = mount("tasks", |_| {});
    let route = rt.state.route.clone();
    let fill = |rt: &Runtime<AppState>| {
        let elements = rt.elements().into_iter();
        let mut row = elements.filter(|e| e.key.as_deref() == Some(THIRD));
        row.next().expect("the row").fill
    };
    let plain = fill(&rt);
    let (x, y) = right_click(&mut rt, THIRD);
    assert_eq!(rt.state.route, route);
    assert!(rt.state.run_drawer.is_none());
    let [left, top, ..] = rt.presented(THIRD_MENU).expect("the menu").0;
    assert!(
        (left - x).abs() < 1.0 && (top - y).abs() < 1.0,
        "{left}, {top}"
    );

    rt.pointer_move(5.0, 5.0);
    settle(&mut rt);
    assert_ne!(fill(&rt), plain);
    rt.key(KeyEvent::from(Key::Escape));
    settle(&mut rt);
    assert!(rt.find(THIRD_MENU).is_none());
    rt.pointer_move(6.0, 6.0);
    settle(&mut rt);
    assert_eq!(fill(&rt), plain);
}

/// Catches a menu that acts on another run than that of its task.
#[test]
fn approve_in_the_menu_of_a_task_approves_its_run() {
    let (mut rt, mut sent) = mount("tasks", |state| third_waits_for_approval(state, true));
    right_click(&mut rt, THIRD);
    run_actions(&mut sent);
    click(&mut rt, "approve");
    let sent = run_actions(&mut sent);
    assert!(
        matches!(&sent[..], [(run, RunActionKind::Approve)] if run == "run-135"),
        "{sent:?}"
    );
    assert!(rt.find(THIRD_MENU).is_none());
}

/// Catches a menu that offers an approval which the server refuses, enabled or dimmed.
#[test]
fn a_member_who_may_not_approve_has_no_approve() {
    let (mut rt, _sent) = mount("tasks", |state| third_waits_for_approval(state, false));
    right_click(&mut rt, THIRD);
    let entries = entries(&rt);
    assert!(entries.iter().any(|entry| entry == "Open"), "{entries:?}");
    assert!(
        !entries.iter().any(|entry| entry == "Approve"),
        "{entries:?}"
    );
}

/// A row of each kind with a page of its own: its scene and its key.
const ROWS: [(&str, &str); 11] = [
    ("sidebar-mixed-runs", "nav-tasks-core"),
    ("overview-stats", "nav-agents"),
    ("sidebar", "nav-run-run-142"),
    ("sidebar", "nav-conversation-conv-3"),
    ("tasks", THIRD),
    ("board", "board-card-acme/core#142"),
    ("overview-running-menu", "running-run-142"),
    ("overview-recent-menu", "outcome-run-129"),
    ("worker-detail", "worker-attempt-run-142"),
    ("task-menu-run", "task-step-header-run-142"),
    ("tabs-breadcrumbs", "crumb-agent.open:coding-agent"),
];

/// Catches a row that a right click ignores, one whose menu offers a tab while tabs are off, and
/// one that has no such entry while they are on.
#[test]
fn a_menu_offers_a_new_tab_only_while_tabs_are_on() {
    for (scene, row) in ROWS {
        for on in [false, true] {
            let (mut rt, _sent) = mount(scene, |state| {
                state.row_menu = None;
                state.load_experimental(Experimental::default());
                if on {
                    state.show_tabs();
                }
            });
            assert!(rt.find("open").is_none(), "{scene}: {row}");
            right_click(&mut rt, row);
            assert!(rt.find("open").is_some(), "{scene}: {row}");
            let offered = rt.find("open-in-new-tab").is_some();
            assert_eq!(offered, on, "{scene}: {row}");
        }
    }
}

/// Catches a **Cancel run…** that asks on the Board only, one that doesn't ask, and an answer that
/// cancels another run.
#[test]
fn cancel_run_asks_from_the_menu_of_a_run_on_overview() {
    let (mut rt, mut sent) = mount("overview-running-menu", |state| state.row_menu = None);
    right_click(&mut rt, "running-run-142");
    assert_eq!(entries(&rt).last().map(String::as_str), Some("Cancel run…"));
    click(&mut rt, "cancel-run");
    assert!(rt.find("cancel-run-keep-btn").is_some());
    assert!(run_actions(&mut sent).is_empty());

    click(&mut rt, "cancel-run-confirm-btn");
    assert!(rt.find("cancel-run-keep-btn").is_none());
    let sent = run_actions(&mut sent);
    assert!(
        matches!(&sent[..], [(run, RunActionKind::Cancel)] if run == "run-142"),
        "{sent:?}"
    );

    // The action is on its way, and the run takes no other one.
    right_click(&mut rt, "running-run-142");
    assert!(rt.find("open").is_some());
    assert!(rt.find("cancel-run").is_none());
    rt.key(KeyEvent::from(Key::Escape));
    settle(&mut rt);
    let refused = BackendEvent::RunActionFinished {
        run_id: "run-142".to_owned(),
        label: "Cancel".to_owned(),
        error: Some("Unavailable".to_owned()),
    };
    apply(&mut rt, refused);
    right_click(&mut rt, "running-run-142");
    assert!(rt.find("cancel-run").is_some());
}

/// Catches a cancellation that the member may no longer send, and a question that closes on a read
/// which still allows it.
#[test]
fn the_question_about_a_run_closes_once_the_member_may_not_cancel_it() {
    let (mut rt, mut sent) = mount("overview-running-menu", |state| state.row_menu = None);
    right_click(&mut rt, "running-run-142");
    click(&mut rt, "cancel-run");
    let same = rt.state.desk.clone();
    apply(&mut rt, BackendEvent::DeskLoaded(same));
    assert!(rt.find("cancel-run-confirm-btn").is_some());

    let denied = desk_without_cancel(&rt.state);
    apply(&mut rt, BackendEvent::DeskLoaded(denied));
    let older = rt.state.projects["core"].board.lanes.iter();
    let mut older = older
        .flat_map(|lane| lane.items())
        .filter_map(|c| c.run.as_ref());
    assert!(older.any(|run| run.id == "run-142" && run.can.cancel.allowed));
    assert!(rt.find("cancel-run-confirm-btn").is_none());
    assert!(run_actions(&mut sent).is_empty());
}

/// The run 142 in the read `project`.
fn run_142(project: &mut ProjectView) -> &mut RunSummaryView {
    let cards = project.board.lanes.iter_mut().flat_map(cards);
    let mut runs = cards.filter_map(|card| card.run.as_mut());
    runs.find(|run| run.id == "run-142").expect("run-142")
}

/// The desk on screen after run 142 ended.
fn desk_after_end(state: &AppState) -> DeskView {
    let mut desk = state.desk.clone();
    let entry = desk.running.iter().position(|e| e.run.id == "run-142");
    let entry = desk.running.remove(entry.expect("run-142"));
    let ended = sample_run_summary("run-142", "core/implement", "Succeeded");
    assert!(!ended.can.cancel.allowed);
    desk.last_outcomes.push(LastOutcomeView {
        run: ended,
        item: entry.item,
        closed_at: "2026-12-10T18:00:00Z".to_owned(),
    });
    desk
}

/// Catches a question that an older read keeps open after the run ended, and a menu that asks it
/// again.
#[test]
fn the_question_about_a_run_closes_once_the_run_ended() {
    for (scene, row) in [
        ("overview-running-menu", "running-run-142"),
        ("sidebar", "nav-run-run-142"),
        ("tasks", "tasks-memo-core-acme/core#142"),
    ] {
        let (mut rt, mut sent) = mount(scene, |state| state.row_menu = None);
        right_click(&mut rt, row);
        click(&mut rt, "cancel-run");
        assert!(rt.find("cancel-run-confirm-btn").is_some(), "{scene}");

        let ended = desk_after_end(&rt.state);
        apply(&mut rt, BackendEvent::DeskLoaded(ended));
        let older = rt.state.projects.get_mut("core").expect("project");
        assert!(run_142(older).can.cancel.allowed, "{scene}");
        assert!(rt.find("cancel-run-confirm-btn").is_none(), "{scene}");
        assert!(run_actions(&mut sent).is_empty(), "{scene}");
        if scene == "tasks" {
            right_click(&mut rt, row);
            assert!(rt.find("open").is_some());
            assert!(rt.find("cancel-run").is_none());
        }
    }
}

/// Catches an end of an earlier attempt that hides **Cancel run…** after a retry, until the desk is
/// read again.
#[test]
fn a_run_that_started_again_can_be_canceled_before_the_desk_shows_it() {
    let (mut rt, _sent) = mount("tasks", |_| {});
    let ended = desk_after_end(&rt.state);
    apply(&mut rt, BackendEvent::DeskLoaded(ended));
    let mut full = rt.state.projects_full["core"].clone();
    let run = run_142(&mut full);
    let mut attempt = run.attempts.last().expect("an attempt").clone();
    attempt.number += 1;
    run.attempts.push(attempt);
    apply(&mut rt, BackendEvent::ProjectFullLoaded(full));
    right_click(&mut rt, "tasks-memo-core-acme/core#142");
    click(&mut rt, "cancel-run");
    let same = rt.state.desk.clone();
    apply(&mut rt, BackendEvent::DeskLoaded(same));
    assert!(rt.find("cancel-run-confirm-btn").is_some());
}

/// Catches a question from **Tasks** that follows an older read than that of the page.
#[test]
fn the_question_of_a_task_follows_the_read_of_tasks() {
    let (mut rt, _sent) = mount("tasks", |_| {});
    right_click(&mut rt, "tasks-memo-core-acme/core#142");
    click(&mut rt, "cancel-run");
    let mut full = rt.state.projects_full["core"].clone();
    apply(&mut rt, BackendEvent::ProjectFullLoaded(full.clone()));
    assert!(rt.find("cancel-run-confirm-btn").is_some());

    run_142(&mut full).can.cancel = Can::denied();
    apply(&mut rt, BackendEvent::ProjectFullLoaded(full));
    let older = rt.state.projects.get_mut("core").expect("project");
    assert!(run_142(older).can.cancel.allowed);
    assert!(rt.find("cancel-run-confirm-btn").is_none());
}

/// Catches **Cancel run…** of a task, and its question, that follow the read of **Tasks** after the
/// desk refused to cancel the same attempt, and a refusal that outlives a retry.
#[test]
fn cancel_run_of_a_task_follows_the_desk_until_the_run_starts_again() {
    const ROW: &str = "tasks-memo-core-acme/core#142";
    let (mut rt, mut sent) = mount("tasks", |_| {});
    right_click(&mut rt, ROW);
    click(&mut rt, "cancel-run");
    assert!(rt.find("cancel-run-confirm-btn").is_some());
    let denied = desk_without_cancel(&rt.state);
    apply(&mut rt, BackendEvent::DeskLoaded(denied));
    let mut full = rt.state.projects_full["core"].clone();
    assert!(run_142(&mut full).can.cancel.allowed);
    assert!(rt.find("cancel-run-confirm-btn").is_none());
    assert!(run_actions(&mut sent).is_empty());
    right_click(&mut rt, ROW);
    assert!(rt.find("open").is_some());
    assert!(rt.find("cancel-run").is_none());

    let run = run_142(&mut full);
    let last = run.attempts.last().expect("an attempt");
    let mut next = last.clone();
    next.number += 1;
    next.id = format!("{}-next", last.id);
    run.attempts.push(next);
    apply(&mut rt, BackendEvent::ProjectFullLoaded(full));
    assert!(rt.find("cancel-run").is_some());
}

/// Catches a question that closes because the run left the list, though it can still be canceled: a
/// run that waits between two attempts isn't on the desk.
#[test]
fn the_question_about_a_run_outlives_its_row() {
    let (mut rt, _sent) = mount("overview-running-menu", |state| state.row_menu = None);
    right_click(&mut rt, "running-run-142");
    click(&mut rt, "cancel-run");
    let mut desk = rt.state.desk.clone();
    desk.running.clear();
    apply(&mut rt, BackendEvent::DeskLoaded(desk));
    assert!(rt.find("running-run-142").is_none());
    assert!(rt.find("cancel-run-confirm-btn").is_some());
}

/// Catches a row of a running attempt whose menu reads what the member may do from an older read of
/// the project.
#[test]
fn a_row_of_an_attempt_offers_what_the_desk_allows() {
    for (scene, row) in [
        ("worker-detail", "worker-attempt-run-142"),
        ("worker-detail", "worker-machine-row-eu-hetzner-1-0"),
        ("sidebar", "nav-run-run-142"),
        ("overview-running-menu", "running-run-142"),
    ] {
        let (mut rt, _sent) = mount(scene, |state| state.row_menu = None);
        right_click(&mut rt, row);
        assert!(rt.find("cancel-run").is_some(), "{scene}");
        let denied = desk_without_cancel(&rt.state);
        apply(&mut rt, BackendEvent::DeskLoaded(denied));
        assert!(rt.find("open").is_some(), "{scene}");
        assert!(rt.find("cancel-run").is_none(), "{scene}");
    }
}

/// `project` with the third task in the lane `to`, as [`task_in`] has it.
fn third_in(project: ProjectView, to: &str) -> ProjectView {
    task_in(project, 135, to)
}

/// `project` with the task `number` in the lane `to`, which has a label of the same name. GitHub has
/// that label in uppercase.
fn task_in(mut project: ProjectView, number: u64, to: &str) -> ProjectView {
    let mut task = None;
    for lane in &mut project.board.lanes {
        let cards = cards(lane);
        if let Some(at) = cards.iter().position(|card| card.number == number) {
            task = Some(cards.remove(at));
        }
    }
    let mut task = task.expect("the task");
    task.labels = vec![to.to_uppercase()];
    let mut lanes = project.board.lanes.iter_mut();
    let lane = lanes.find(|lane| lane.id() == to).expect("the lane");
    cards(lane).push(task);
    project
}

/// What the app reads of `project` for its navigation, which has no board.
fn navigation(project: &ProjectView) -> FactoryOverview {
    let mut project = serde_json::to_value(project).expect("a project");
    let fields = project.as_object_mut().expect("an object");
    fields.remove("board");
    fields.remove("labels");
    let read = serde_json::json!({ "_tag": "Ready", "projects": [project] });
    serde_json::from_value(read).expect("the navigation")
}

/// The lanes that **Move to** offers for the third task.
fn lanes_for_third(rt: &mut Runtime<AppState>) -> Vec<&'static str> {
    lanes_for(rt, THIRD)
}

/// The lanes that **Move to** offers for the task of `row`.
fn lanes_for(rt: &mut Runtime<AppState>, row: &str) -> Vec<&'static str> {
    right_click(rt, row);
    assert!(rt.find("open").is_some());
    if rt.find("move-to").is_none() {
        rt.key(KeyEvent::from(Key::Escape));
        settle(rt);
        return Vec::new();
    }
    click(rt, "move-to");
    let lanes = [
        "ready",
        "working",
        "reviewing",
        "changes-requested",
        "closed",
    ];
    let offered = |lane: &&str| rt.find(&format!("move-lane-{lane}")).is_some();
    lanes.into_iter().filter(offered).collect()
}

/// Catches a task that can't move from **Tasks** because the board has no card for it, or an older
/// one, a lane that takes no cards, a second move before a read shows the first, also after another
/// page was open, and a task that never moves again.
#[test]
fn a_task_moves_from_tasks_once_and_again_after_a_read_shows_it() {
    let (rt, _) = mount("tasks", |_| {});
    let full = rt.state.projects_full["core"].clone();
    let shell = BackendEvent::OverviewShellLoaded(navigation(&full));
    let older = BackendEvent::ProjectLoaded(third_in(full.clone(), "working"));
    for (case, first, leaves) in [
        ("no board", vec![shell.clone()], false),
        ("no board, leaves Tasks", vec![shell.clone()], true),
        ("older board", vec![shell.clone(), older.clone()], false),
        ("older board, leaves Tasks", vec![shell, older], true),
    ] {
        let (mut rt, mut sent) = mount("tasks", |state| {
            state.overview = None;
            state.projects.clear();
            state.projects_full.clear();
        });
        for event in first.iter().cloned() {
            apply(&mut rt, event);
        }
        apply(&mut rt, BackendEvent::ProjectFullLoaded(full.clone()));
        let offered = lanes_for_third(&mut rt);
        assert_eq!(offered, ["ready", "working", "reviewing"], "{case}");
        while sent.try_recv().is_ok() {}
        click(&mut rt, "move-lane-ready");
        let mut moves = std::iter::from_fn(|| sent.try_recv().ok());
        let moved = moves.find_map(|command| match command {
            AppCommand::MoveItemLane {
                item_key, to_lane, ..
            } => Some((item_key, to_lane)),
            _ => None,
        });
        let (item_key, to_lane) = moved.expect("a move");
        assert_eq!(to_lane, "ready", "{case}");

        if leaves {
            click(&mut rt, "nav-overview");
            assert_eq!(rt.state.route, Route::Overview);
        }
        let finished = BackendEvent::BoardMoveFinished {
            project: "core".to_owned(),
            item_key,
            error: None,
        };
        apply(&mut rt, finished);
        if leaves {
            click(&mut rt, "nav-tasks-core");
        }
        assert!(lanes_for_third(&mut rt).is_empty(), "{case}");
        // The board catches up with what Tasks showed before the move.
        let same = BackendEvent::ProjectLoaded(full.clone());
        let unchanged = BackendEvent::ProjectFullLoaded(full.clone());
        for event in first.into_iter().chain([same, unchanged]) {
            apply(&mut rt, event);
            assert!(lanes_for_third(&mut rt).is_empty(), "{case}");
        }
        let synced = BackendEvent::ProjectFullLoaded(third_in(full.clone(), "ready"));
        apply(&mut rt, synced);
        let offered = lanes_for_third(&mut rt);
        let others = ["working", "reviewing", "changes-requested"];
        assert_eq!(offered, others, "{case}");
    }
}

/// Catches a task that stays locked after it moved to the lane in which the read of the other page
/// already had it, or when GitHub has the labels of the lanes in another case, and one that unlocks
/// when that read only catches up.
#[test]
fn a_task_that_moved_to_where_the_other_read_had_it_can_move_again() {
    type Read = fn(ProjectView) -> BackendEvent;
    let board: Read = BackendEvent::ProjectLoaded;
    let full: Read = BackendEvent::ProjectFullLoaded;
    for (scene, row, number, from, to, own, other) in [
        (
            "board",
            "board-card-acme/core#142",
            142,
            "working",
            "ready",
            board,
            full,
        ),
        (
            "tasks",
            THIRD,
            135,
            "changes-requested",
            "working",
            full,
            board,
        ),
    ] {
        for catches_up in [false, true] {
            let case = format!("{scene}, catches up: {catches_up}");
            let (mut rt, _sent) = mount(scene, |_| {});
            let project = rt.state.projects["core"].clone();
            let before = task_in(project.clone(), number, from);
            let after = task_in(project, number, to);
            apply(&mut rt, other(after.clone()));
            apply(&mut rt, own(before.clone()));
            assert!(lanes_for(&mut rt, row).contains(&to), "{case}");
            click(&mut rt, &format!("move-lane-{to}"));
            if catches_up {
                apply(&mut rt, other(before.clone()));
            }
            let finished = BackendEvent::BoardMoveFinished {
                project: "core".to_owned(),
                item_key: format!("acme/core#{number}"),
                error: None,
            };
            apply(&mut rt, finished);
            assert!(lanes_for(&mut rt, row).is_empty(), "{case}");
            // Once the other read had the card in its old lane, the new one there is news too.
            let (shows_nothing, shows) = if catches_up {
                (own(before), other(after))
            } else {
                (other(after.clone()), own(after))
            };
            apply(&mut rt, shows_nothing);
            assert!(lanes_for(&mut rt, row).is_empty(), "{case}");
            apply(&mut rt, shows);
            assert!(!lanes_for(&mut rt, row).is_empty(), "{case}");
        }
    }
}

/// Catches a menu of a project that names the task list otherwise than its row in the sidebar.
#[test]
fn the_menu_of_a_project_names_the_task_list_as_the_sidebar_does() {
    let (mut rt, _sent) = mount("sidebar", |state| state.row_menu = None);
    right_click(&mut rt, "nav-project-core");
    let entries = entries(&rt);
    assert!(entries.iter().any(|e| e == "All tasks"), "{entries:?}");
}

/// Catches a menu that stays after the operator's layout takes its row away, with entries that act
/// on what is no longer on screen.
#[test]
fn the_menu_closes_when_the_layout_leaves_out_its_row() {
    for (scene, row) in [
        ("sidebar", "nav-run-run-142"),
        ("sidebar", "nav-task-acme_core-139"),
        ("sidebar", "nav-project-core"),
        ("sidebar-mixed-runs", "nav-tasks-core"),
        ("sidebar-agents-menu", "nav-agents"),
        ("sidebar-agents-menu", "nav-workers"),
        ("overview-running-menu", "running-run-142"),
        ("overview-running-menu", "outcome-run-129"),
    ] {
        let (mut rt, _sent) = mount(scene, |state| state.row_menu = None);
        right_click(&mut rt, row);
        assert!(!entries(&rt).is_empty(), "{row}");
        let config = OperatorConfig {
            layout: serde_json::json!({
                "sidebar": ["overview"],
                "sidebar.bottom": [],
                "overview": ["needs-attention"],
            }),
            ..OperatorConfig::default()
        };
        apply(&mut rt, BackendEvent::OperatorConfigLoaded(Ok(config)));
        assert!(rt.find(row).is_none(), "{row}");
        assert!(rt.state.row_menu.is_none(), "{row}");
        assert_eq!(entries(&rt), [""; 0], "{row}");
    }
}

/// Catches the menu of a run that stays on screen after a key folds the project of its row, and one
/// that comes back when a key unfolds it.
#[test]
fn the_menu_of_a_running_row_closes_when_its_project_folds() {
    let (mut rt, _sent) = mount("sidebar", |_| {});
    right_click(&mut rt, "nav-run-run-142");
    assert!(rt.find("copy-run-id").is_some());
    for (command, listed) in [(ids::SIDEBAR_FOLD, false), (ids::SIDEBAR_UNFOLD, true)] {
        rt.update(|state, tx| {
            state.run_command(command.on("project:core"), tx);
        });
        settle(&mut rt);
        assert_eq!(rt.find("nav-run-run-142").is_some(), listed);
        assert!(rt.find("copy-run-id").is_none());
    }
}

/// Catches a Running row whose **Open** opens the drawer, though a press on the row opens the page of
/// its run, and one that offers that page a second time.
#[test]
fn open_in_the_menu_of_a_running_row_opens_the_page_of_its_run() {
    let (mut rt, _sent) = mount("sidebar", |state| state.row_menu = None);
    right_click(&mut rt, "nav-run-run-142");
    assert!(rt.find("open-run-page").is_none());
    click(&mut rt, "open");
    let shown = match &rt.state.route {
        Route::RunDetail { run_id, .. } => Some(run_id.as_str()),
        _ => None,
    };
    assert_eq!(shown, Some("run-142"));
    assert!(rt.state.run_drawer.is_none());
}

/// Catches a Running row whose card stays beside its menu or opens over it, and one that isn't lit
/// under its menu.
#[test]
fn the_menu_of_a_running_row_takes_the_place_of_its_card() {
    const ROW: &str = "nav-run-run-2016";
    const CARD: &str = "sidebar-run-card-card";
    let (mut rt, _sent) = mount("sidebar-running-runs", |_| {});
    let fill = |rt: &Runtime<AppState>| {
        let mut row = rt.elements().into_iter();
        let row = row.find(|e| e.key.as_deref() == Some(ROW));
        row.expect("the row").fill
    };
    let wait = |rt: &mut Runtime<AppState>| (0..60).for_each(|_| _ = rt.frame(1.0 / 60.0));
    let plain = fill(&rt);
    let (x, y) = rt.find(ROW).expect("the row");
    rt.pointer_move(x, y);
    wait(&mut rt);
    assert!(rt.find(CARD).is_some());

    right_click(&mut rt, ROW);
    wait(&mut rt);
    assert!(rt.find("run-menu-run-2016-menu").is_some());
    assert!(rt.find(CARD).is_none());
    rt.pointer_move(900.0, 700.0);
    wait(&mut rt);
    assert_ne!(fill(&rt), plain);
    rt.key(KeyEvent::from(Key::Escape));
    settle(&mut rt);
    assert!(rt.find("run-menu-run-2016-menu").is_none());
}

/// Catches a menu that stays for a run that is no longer in its list, and one that comes back with
/// the row.
#[test]
fn the_menu_closes_when_its_row_leaves_the_list() {
    let (mut rt, _sent) = mount("overview-running-menu", |_| {});
    assert!(rt.find("run-menu-run-142-menu").is_some());
    let listed = rt.state.desk.clone();
    let mut without = listed.clone();
    without.running.clear();
    for desk in [without, listed] {
        rt.update(|state, tx| state.apply_backend_event(BackendEvent::DeskLoaded(desk), tx));
        settle(&mut rt);
        assert!(rt.find("run-menu-run-142-menu").is_none());
    }
    assert!(rt.find("running-run-142").is_some());
}

/// Catches the menu of a page that stays after its row left the sidebar, also while the board of the
/// project is still on screen.
#[test]
fn the_menu_of_a_sidebar_row_closes_when_the_sidebar_drops_the_row() {
    for route in [
        Route::Overview,
        Route::Board {
            project: "core".to_owned(),
        },
    ] {
        let (mut rt, _sent) = mount("sidebar-mixed-runs", |state| {
            state.show_tabs();
            state.route = route.clone();
        });
        right_click(&mut rt, "nav-tasks-core");
        let mut overview = rt.state.overview.clone().expect("overview");
        apply(&mut rt, BackendEvent::OverviewLoaded(overview.clone()));
        assert!(rt.find("copy-link").is_some(), "{route:?}");
        let (FactoryOverview::Ready { projects, .. }
        | FactoryOverview::NeedsSetup { projects, .. }) = &mut overview;
        projects.retain(|project| project.project_id() != "core");
        apply(&mut rt, BackendEvent::OverviewLoaded(overview));
        assert!(rt.find("nav-tasks-core").is_none(), "{route:?}");
        assert!(rt.state.row_menu.is_none(), "{route:?}");
        assert!(rt.find("copy-link").is_none(), "{route:?}");
    }
}

/// Catches the menu of **Agents** that stays, with **Fold**, for a member who is no longer an admin.
#[test]
fn the_menu_of_a_sidebar_group_closes_when_the_member_loses_the_group() {
    let (mut rt, _sent) = mount("sidebar-agents-menu", |_| {});
    assert!(rt.find("fold").is_some() || rt.find("unfold").is_some());
    let session = serde_json::from_value(serde_json::json!({
        "member": null,
        "permissions": [{ "permission": "view", "scope": { "_tag": "Instance" } }],
    }));
    let session = session.expect("a session");
    apply(&mut rt, BackendEvent::SessionLoaded(session));
    assert!(rt.find("nav-agents").is_none());
    assert!(rt.state.row_menu.is_none());
}

/// Catches an entry of a conversation that the shared menu drops, adds, or moves.
#[test]
fn a_conversation_keeps_its_menu() {
    for (scene, row) in [
        ("sidebar", "nav-conversation-conv-3"),
        ("inbox-hover", "panel-conv-row-conv-3"),
    ] {
        let (mut rt, _sent) = mount(scene, AppState::show_tabs);
        right_click(&mut rt, row);
        let expected = ["Open", "Open in new tab", "Copy link", "Archive"];
        assert_eq!(entries(&rt), expected, "{scene}");
    }
}

/// Catches a focused row whose menu the keyboard doesn't open, and a focus that is lost when the
/// menu closes.
#[test]
fn shift_f10_opens_the_menu_of_the_focused_row_and_escape_returns_to_it() {
    const ROW: &str = "worker-attempt-run-142";
    let (mut rt, _sent) = mount("worker-detail", |_| {});
    rt.update(|_, tx| tx.focus(ROW, true));
    settle(&mut rt);
    let mut open = KeyEvent::from(Key::Function(10));
    open.mods = Mods {
        shift: true,
        ..Mods::default()
    };
    rt.key(open);
    settle(&mut rt);
    assert!(rt.find("run-menu-run-142-menu").is_some());
    rt.key(KeyEvent::from(Key::Escape));
    settle(&mut rt);
    assert!(rt.find("run-menu-run-142-menu").is_none());
    let focused = rt.elements().into_iter().find(|e| e.focused);
    assert_eq!(focused.and_then(|e| e.key).as_deref(), Some(ROW));
}

/// Catches a menu that opens under the dialog that has its link, or that takes the dialog away.
#[test]
fn the_menu_of_a_link_in_a_dialog_opens_over_the_dialog() {
    let (mut rt, _sent) = mount("need-details", |_| {});
    let mut links = rt.elements().into_iter().filter(|e| e.role == "link");
    let link = links.find(|e| e.path.contains("/need-details-message"));
    let [x, y, w, h] = link.expect("a link").rect;
    let (x, y) = (x + w / 2.0, y + h / 2.0);
    rt.pointer_move(x, y);
    rt.secondary_down(x, y);
    rt.secondary_up(x, y);
    settle(&mut rt);
    assert_eq!(entries(&rt), ["Open", "Copy link"]);
    let (x, y) = rt.find("copy-link").expect("the entry");
    let picked = rt.elements_at(x, y);
    let top = picked.first().map(|p| p.path().to_owned());
    assert!(top.is_some_and(|path| path.contains("/copy-link")));
    rt.key(KeyEvent::from(Key::Escape));
    settle(&mut rt);
    assert!(rt.find("copy-link").is_none());
    assert!(rt.find("need-details-message").is_some());
}
