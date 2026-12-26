use rune::{Key, KeyEvent, Runtime};
use usine_rune_core::commands::AppCommand;

use super::mount_scene;
use crate::state::AppState;

fn press(rt: &mut Runtime<AppState>, key: Key) {
    rt.key(KeyEvent::from(key));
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

/// A scene, the button of a menu in it, and the first two items of that menu.
const MENUS: [(&str, &str, [&str; 2]); 7] = [
    (
        "board",
        "card-menu-btn-acme/core#142",
        ["card-menu-github-acme/core#142", "card-menu-open-run"],
    ),
    (
        "task",
        "task-move-to-btn",
        ["task-move-lane-ready", "task-move-lane-working"],
    ),
    (
        "task",
        "task-step-menu-btn-run-142",
        ["step-menu-open-run-142", "step-menu-page-run-142"],
    ),
    (
        "run-menu",
        "run-page-actions-more",
        ["run-page-more-resolve", "run-page-more-run-again"],
    ),
    (
        "task-walkthrough-picker",
        "task-walkthrough-picker-btn",
        [
            "walkthrough-pick-att-run-142-1/walkthrough",
            "walkthrough-pick-att-1/walkthrough",
        ],
    ),
    (
        "loops-drawer",
        "drawer-actions-btn",
        [
            "drawer-actions-menu-item-edit",
            "drawer-actions-menu-item-delete",
        ],
    ),
    (
        "sidebar",
        "sidebar-account",
        [
            "sidebar-account-menu-item-tokens",
            "sidebar-account-menu-item-connections",
        ],
    ),
];

/// Catches a menu that opens without taking the keyboard, whose items the arrow keys don't reach,
/// that Enter doesn't pick from, or that Escape doesn't close.
#[test]
fn every_menu_works_with_the_keyboard() {
    for (scene, button, [first, second]) in MENUS {
        let (mut rt, _sent) = mount_scene(scene, (1360.0, 1400.0), close_menus);
        open(&mut rt, button);
        assert_eq!(focused(&rt), first, "{button} opens");
        press(&mut rt, Key::Down);
        assert_eq!(focused(&rt), second, "{button} Down");
        press(&mut rt, Key::Up);
        assert_eq!(focused(&rt), first, "{button} Up");
        press(&mut rt, Key::Escape);
        assert!(rt.find(first).is_none(), "{button} Escape");
        assert_eq!(focused(&rt), button, "{button} gives the keyboard back");

        open(&mut rt, button);
        press(&mut rt, Key::Down);
        press(&mut rt, Key::Enter);
        assert!(rt.find(second).is_none(), "{button} Enter");
    }
}

/// Catches a submenu of a card that the arrow keys don't open, that Escape closes together with
/// its menu, or whose lane Enter doesn't move the card to.
#[test]
fn a_submenu_opens_and_closes_with_the_arrow_keys() {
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
    let mut sent = std::iter::from_fn(|| sent.try_recv().ok());
    assert!(sent.any(|cmd| matches!(
        cmd,
        AppCommand::MoveItemLane { number: 142, to_lane, .. } if to_lane == "reviewing"
    )));
}
