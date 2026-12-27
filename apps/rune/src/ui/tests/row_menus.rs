//! A right click on the row of an item, from the pointer to what an entry of the menu does.

mod links;

use rune::{Key, KeyEvent, Mods, Runtime};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    BoardLaneView, BoardTaskView, Can, DeskView, FactoryOverview, ProjectView,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, RunActionKind};
use usine_rune_core::config::Experimental;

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
    ("sidebar", "nav-tasks-core"),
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

/// Catches a row of a running attempt whose menu reads what the member may do from an older read of
/// the project.
#[test]
fn a_row_of_an_attempt_offers_what_the_desk_allows() {
    for (scene, row) in [
        ("worker-detail", "worker-attempt-run-142"),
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

/// The projection of the board that counts the cards of the lane `counted` and leaves them out.
fn counts_lane(mut project: ProjectView, counted: &str) -> ProjectView {
    for lane in &mut project.board.lanes {
        if lane.id() == counted {
            cards(lane).clear();
        }
    }
    project
}

/// `project` after GitHub shows the third task in **Ready**.
fn third_in_ready(mut project: ProjectView) -> ProjectView {
    let lanes = &mut project.board.lanes;
    let from = lanes
        .iter_mut()
        .find(|lane| lane.id() == "changes-requested");
    let mut card = cards(from.expect("lane")).remove(0);
    card.labels = vec!["ready".to_owned()];
    let to = lanes.iter_mut().find(|lane| lane.id() == "ready");
    cards(to.expect("lane")).push(card);
    project
}

/// Catches a task that can't move from **Tasks** because the board left its card out, a lane that
/// takes no cards, a second move before GitHub shows the first, and a task that never moves again.
#[test]
fn a_task_that_the_board_left_out_moves_from_tasks() {
    let (mut rt, mut sent) = mount("tasks", |_| {});
    let full = rt.state.projects_full["core"].clone();
    let board = counts_lane(full.clone(), "changes-requested");
    apply(&mut rt, BackendEvent::ProjectLoaded(board.clone()));
    apply(&mut rt, BackendEvent::ProjectFullLoaded(full.clone()));
    let lanes = |rt: &mut Runtime<AppState>| -> Vec<&'static str> {
        right_click(rt, THIRD);
        if rt.find("move-to").is_none() {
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
    };
    assert_eq!(lanes(&mut rt), ["ready", "working", "reviewing"]);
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
    assert_eq!(to_lane, "ready");

    let finished = BackendEvent::BoardMoveFinished {
        project: "core".to_owned(),
        item_key,
        error: None,
    };
    for event in [
        finished,
        BackendEvent::ProjectLoaded(board),
        BackendEvent::ProjectFullLoaded(full.clone()),
    ] {
        let case = format!("{event:?}").chars().take(24).collect::<String>();
        apply(&mut rt, event);
        assert!(lanes(&mut rt).is_empty(), "{case}");
    }
    let synced = third_in_ready(full);
    apply(&mut rt, BackendEvent::ProjectFullLoaded(synced));
    assert_eq!(
        lanes(&mut rt),
        ["working", "reviewing", "changes-requested"]
    );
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
        let (mut rt, _sent) = mount("sidebar", |state| {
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
