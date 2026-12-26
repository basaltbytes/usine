use rune::{Key, KeyEvent, Runtime};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::RunSummaryView;
use usine_rune_core::commands::{AppCommand, BackendEvent, RunActionKind};

use super::mount_scene;
use crate::state::{AppState, Route};
use crate::ui::scenes::sample_run_summary;

fn press(rt: &mut Runtime<AppState>, key: Key) {
    rt.key(KeyEvent::from(key));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    rt.click(key);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn focused(rt: &Runtime<AppState>) -> String {
    let focused = rt.elements().into_iter().find(|e| e.focused);
    focused.and_then(|e| e.key).unwrap_or_default()
}

/// Opens the menu of `button` with the keyboard.
fn open(rt: &mut Runtime<AppState>, button: &'static str) {
    rt.update(|_, tx| tx.focus(button, true));
    rt.frame(1.0 / 60.0);
    assert_eq!(focused(rt), button);
    press(rt, Key::Text(" ".to_owned()));
}

fn close_menus(state: &mut AppState) {
    if let Some(run) = &mut state.active_run {
        run.actions_more_open = false;
    }
    if let Some(task) = &mut state.active_task {
        task.walkthrough.picker_open = false;
    }
}

fn sent_commands(sent: &mut UnboundedReceiver<AppCommand>) -> Vec<AppCommand> {
    std::iter::from_fn(|| sent.try_recv().ok()).collect()
}

fn drawer_run(rt: &Runtime<AppState>) -> Option<&str> {
    rt.state.run_drawer.as_ref().map(|run| run.run_id.as_str())
}

/// Whether the app did what an item is for, given the commands that it sent.
type Done = fn(&Runtime<AppState>, &[AppCommand]) -> bool;

/// A scene, the button of a menu in it, the first two items of that menu, and what the second one
/// does.
const MENUS: [(&str, &str, [&str; 2], Done); 7] = [
    (
        "board",
        "card-menu-btn-acme/core#142",
        ["card-menu-github-acme/core#142", "card-menu-open-run"],
        |rt, _| drawer_run(rt) == Some("run-142"),
    ),
    (
        "task",
        "task-move-to-btn",
        ["task-move-lane-ready", "task-move-lane-working"],
        |_, sent| {
            sent.iter().any(|cmd| {
                matches!(cmd, AppCommand::MoveItemLane { number: 142, to_lane, .. }
                    if to_lane == "working")
            })
        },
    ),
    (
        "task",
        "task-step-menu-btn-run-142",
        ["step-menu-open-run-142", "step-menu-page-run-142"],
        |rt, _| matches!(&rt.state.route, Route::RunDetail { run_id, .. } if run_id == "run-142"),
    ),
    (
        "run-menu",
        "run-page-actions-more",
        ["run-page-more-resolve", "run-page-more-run-again"],
        |_, sent| {
            sent.iter().any(
                |cmd| matches!(cmd, AppCommand::RunAction { run_id, action: RunActionKind::RunAgain { .. } }
                    if run_id == "run-142"),
            )
        },
    ),
    (
        "task-walkthrough-picker",
        "task-walkthrough-picker-btn",
        [
            "walkthrough-pick-att-run-142-1/walkthrough",
            "walkthrough-pick-att-1/walkthrough",
        ],
        |rt, _| {
            let task = rt.state.active_task.as_ref();
            let picked = task.and_then(|task| task.selected_walkthrough.as_deref());
            picked == Some("att-1/walkthrough")
        },
    ),
    (
        "loops-drawer",
        "drawer-actions-btn",
        [
            "drawer-actions-menu-item-edit",
            "drawer-actions-menu-item-delete",
        ],
        |rt, _| rt.find("drawer-delete-confirm-btn").is_some(),
    ),
    (
        "sidebar",
        "sidebar-account",
        [
            "sidebar-account-menu-item-tokens",
            "sidebar-account-menu-item-connections",
        ],
        |rt, _| rt.find("connections-list").is_some(),
    ),
];

/// Catches a menu that opens without taking the keyboard, whose items the arrow keys don't reach,
/// whose items Enter closes without running them, or that Escape doesn't close.
#[test]
fn every_menu_works_with_the_keyboard() {
    for (scene, button, [first, second], done) in MENUS {
        let (mut rt, mut sent) = mount_scene(scene, (1360.0, 1400.0), close_menus);
        open(&mut rt, button);
        assert_eq!(focused(&rt), first, "{button} opens");
        press(&mut rt, Key::Down);
        assert_eq!(focused(&rt), second, "{button} Down");
        press(&mut rt, Key::Up);
        assert_eq!(focused(&rt), first, "{button} Up");
        press(&mut rt, Key::Escape);
        assert!(rt.find(first).is_none(), "{button} Escape");
        assert_eq!(focused(&rt), button, "{button} gives the keyboard back");
        let before = sent_commands(&mut sent);
        assert!(!done(&rt, &before), "{button} Escape runs nothing");

        open(&mut rt, button);
        press(&mut rt, Key::Down);
        press(&mut rt, Key::Enter);
        assert!(rt.find(second).is_none(), "{button} Enter");
        let sent = sent_commands(&mut sent);
        assert!(done(&rt, &sent), "{button} Enter runs {second}: {sent:?}");
    }
}

const HISTORY: &str = "card-menu-run-history";
const OLDER: &str = "card-menu-history-run-run-older";
const OLDEST: &str = "card-menu-history-run-run-oldest";
const RETRY: &str = "card-menu-history-retry";

fn says_loading(rt: &Runtime<AppState>) -> bool {
    let elements = rt.elements();
    let mut texts = elements.iter().filter(|e| !e.exiting);
    texts.any(|e| e.text.as_deref() == Some("Loading runs…"))
}

fn submenu_open(rt: &Runtime<AppState>) -> bool {
    rt.state.board_ui.open_menu_sub.is_some()
}

/// Opens **Run history** of a card, whose runs aren't there yet, with the keyboard.
fn open_history(rt: &mut Runtime<AppState>) {
    open(rt, "card-menu-btn-acme/core#142");
    press(rt, Key::Down);
    press(rt, Key::Down);
    assert_eq!(focused(rt), HISTORY);
    press(rt, Key::Right);
    assert!(says_loading(rt));
}

fn history_loads(sent: &mut UnboundedReceiver<AppCommand>) -> usize {
    let sent = sent_commands(sent).into_iter();
    sent.filter(|cmd| {
        matches!(cmd, AppCommand::LoadTaskRunHistory { repository, number: 142 }
            if repository == "acme/core")
    })
    .count()
}

fn finish_history(rt: &mut Runtime<AppState>, result: Result<Vec<RunSummaryView>, String>) {
    let loaded = BackendEvent::TaskRunHistoryLoaded {
        repository: "acme/core".to_owned(),
        number: 142,
        result,
    };
    rt.update(|state, tx| state.apply_backend_event(loaded, tx));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

/// Delivers the runs that **Run history** waits for.
fn deliver_history(rt: &mut Runtime<AppState>) {
    let runs = [
        ("run-142", "core/implement", "Running"),
        ("run-older", "core/implement", "Succeeded"),
        ("run-oldest", "core/review", "Failed"),
    ];
    let runs = runs.map(|(id, name, state)| sample_run_summary(id, name, state));
    finish_history(rt, Ok(runs.to_vec()));
}

/// Tells **Run history** that its runs didn't load.
fn fail_history(rt: &mut Runtime<AppState>) {
    finish_history(rt, Err("server unavailable".to_owned()));
}

/// Catches **Run history** on a card that the arrow keys don't open or close, that loads the runs
/// again while they load or once they are there, or whose run Enter doesn't open.
#[test]
fn the_keyboard_opens_an_earlier_run_and_loads_the_history_once() {
    let (mut rt, mut sent) = mount_scene("board", (1360.0, 860.0), |_| {});
    open_history(&mut rt);
    assert_eq!(history_loads(&mut sent), 1, "opened");
    press(&mut rt, Key::Escape);
    assert!(rt.find(HISTORY).is_none());
    open_history(&mut rt);
    assert_eq!(
        history_loads(&mut sent),
        0,
        "opened again while the runs load"
    );

    deliver_history(&mut rt);
    assert_eq!(focused(&rt), OLDER);

    for close in [Key::Left, Key::Escape] {
        press(&mut rt, close.clone());
        assert!(rt.find(OLDER).is_none(), "{close:?}");
        assert_eq!(focused(&rt), HISTORY, "{close:?}");
        press(&mut rt, Key::Right);
        assert_eq!(focused(&rt), OLDER, "{close:?}");
    }
    assert_eq!(history_loads(&mut sent), 0, "opened again with the runs");

    press(&mut rt, Key::Down);
    assert_eq!(focused(&rt), OLDEST);
    press(&mut rt, Key::Enter);
    assert!(rt.find(HISTORY).is_none());
    assert_eq!(drawer_run(&rt), Some("run-oldest"));
}

/// Catches **Run history** that Left doesn't close while the runs load, so that they show up beside
/// a menu that still has the keyboard.
#[test]
fn left_closes_a_run_history_that_loads_until_right_opens_it_again() {
    let (mut rt, mut sent) = mount_scene("board", (1360.0, 860.0), |_| {});
    open_history(&mut rt);
    press(&mut rt, Key::Left);
    assert!(!says_loading(&rt));
    assert_eq!(focused(&rt), HISTORY);

    deliver_history(&mut rt);
    assert!(rt.find(OLDER).is_none());
    assert_eq!(focused(&rt), HISTORY);

    press(&mut rt, Key::Right);
    assert_eq!(focused(&rt), OLDER);
    assert_eq!(history_loads(&mut sent), 1);
}

/// Catches a retry in **Run history** that moves the keyboard to another item of the menu, so that
/// the next Enter runs that item instead of opening an earlier run or trying again.
#[test]
fn a_retry_keeps_the_keyboard_in_the_run_history() {
    let (mut rt, mut sent) = mount_scene("board", (1360.0, 860.0), |_| {});
    open_history(&mut rt);
    fail_history(&mut rt);
    assert_eq!(focused(&rt), RETRY);
    assert_eq!(history_loads(&mut sent), 1, "opened");

    press(&mut rt, Key::Enter);
    assert!(says_loading(&rt));
    assert_eq!(focused(&rt), HISTORY);
    fail_history(&mut rt);
    assert_eq!(focused(&rt), RETRY, "failed again");

    press(&mut rt, Key::Enter);
    press(&mut rt, Key::Enter);
    assert!(says_loading(&rt), "Enter while the runs load");
    assert_eq!(history_loads(&mut sent), 2, "retried twice");
    deliver_history(&mut rt);
    assert_eq!(focused(&rt), OLDER);
    press(&mut rt, Key::Down);
    press(&mut rt, Key::Enter);
    assert_eq!(drawer_run(&rt), Some("run-oldest"));
}

/// Catches Left during a retry of **Run history** that leaves the keyboard where Right doesn't open
/// the submenu again, or a late reply that opens it. A click on the retry doesn't move the focus.
#[test]
fn left_closes_a_run_history_that_retries_until_right_opens_it_again() {
    let retries: [fn(&mut Runtime<AppState>); 2] =
        [|rt| press(rt, Key::Enter), |rt| click(rt, RETRY)];
    for retry in retries {
        let (mut rt, mut sent) = mount_scene("board", (1360.0, 860.0), |_| {});
        open_history(&mut rt);
        fail_history(&mut rt);
        retry(&mut rt);
        assert!(says_loading(&rt));
        press(&mut rt, Key::Left);
        assert!(!says_loading(&rt));
        assert_eq!(focused(&rt), HISTORY);

        deliver_history(&mut rt);
        assert!(rt.find(OLDER).is_none());
        assert_eq!(focused(&rt), HISTORY);

        press(&mut rt, Key::Right);
        assert_eq!(focused(&rt), OLDER);
        assert_eq!(history_loads(&mut sent), 2);
        press(&mut rt, Key::Down);
        press(&mut rt, Key::Enter);
        assert_eq!(drawer_run(&rt), Some("run-oldest"));
    }
}

/// Catches Left that closes a submenu opened with a click and leaves the keyboard on another item
/// of the menu, so that Right doesn't open the submenu again.
#[test]
fn left_after_a_click_goes_back_to_the_item_of_the_submenu() {
    for item in [HISTORY, "card-menu-move-to"] {
        let (mut rt, _sent) = mount_scene("board", (1360.0, 860.0), |_| {});
        click(&mut rt, "card-menu-btn-acme/core#142");
        click(&mut rt, item);
        assert!(submenu_open(&rt), "{item} click");
        press(&mut rt, Key::Left);
        assert!(!submenu_open(&rt), "{item} Left");
        assert_eq!(focused(&rt), item);
        press(&mut rt, Key::Right);
        assert!(submenu_open(&rt), "{item} Right");
    }
}

/// Catches **Move to** on a card that the arrow keys don't open, that Escape closes together with
/// its menu, or whose lane Enter doesn't move the card to.
#[test]
fn the_keyboard_moves_a_card_to_a_lane() {
    let (mut rt, mut sent) = mount_scene("board", (1360.0, 860.0), |_| {});
    open(&mut rt, "card-menu-btn-acme/core#142");
    press(&mut rt, Key::Up);
    assert_eq!(focused(&rt), "card-menu-move-to");
    for close in [Key::Left, Key::Escape] {
        press(&mut rt, Key::Right);
        assert_eq!(focused(&rt), "card-menu-move-lane-ready");
        press(&mut rt, close.clone());
        assert!(rt.find("card-menu-move-lane-ready").is_none(), "{close:?}");
        assert_eq!(focused(&rt), "card-menu-move-to", "{close:?}");
    }
    press(&mut rt, Key::Enter);
    press(&mut rt, Key::Down);
    press(&mut rt, Key::Enter);
    assert!(rt.find("card-menu-move-to").is_none());
    assert!(sent_commands(&mut sent).iter().any(|cmd| matches!(
        cmd,
        AppCommand::MoveItemLane { number: 142, to_lane, .. } if to_lane == "reviewing"
    )));
}
