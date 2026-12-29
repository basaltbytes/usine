//! Which tab shows a page, which one follows a closed tab, and what a page is like on its return.

use usine_rune_core::commands::{DetailKey, TaskKey};

use super::*;
use crate::ui::shell::tabs::{PILL, tab_key};

fn task_loaded(number: u64) -> BackendEvent {
    let task = json!({
        "number": number,
        "repository": "acme/core",
        "title": format!("Task {number}"),
        "current": format!("acme/core#{number}"),
        "lane": {"id": "ready", "name": "Ready"}
    });
    BackendEvent::TaskLoaded {
        key: TaskKey {
            repository: "acme/core".to_owned(),
            number,
        },
        task: serde_json::from_value(task).expect("a task"),
        item: None,
        merge: None,
        etag: None,
    }
}

fn run_loaded(id: &str) -> BackendEvent {
    let mut detail = crate::ui::scenes::detail::sample_run_detail();
    detail.run.id = id.to_owned();
    BackendEvent::RunLoaded {
        detail,
        append_tail: false,
        prepend_earlier: false,
        earlier_attempt_id: None,
    }
}

/// Catches a selected tab that moves out of the part of the strip on screen.
#[test]
fn a_tab_stays_in_sight_while_it_moves() {
    let (mut rt, _rx) = open("tabs-many", 860.0, |_| {});
    let tab = format!("t-{}", rt.state.workspace.selected());
    let in_sight = |rt: &Runtime<AppState>| {
        let ([x, _, width, _], _) = rt.presented(&tab).expect("the tab");
        let strip = format!("{}-scroll", crate::ui::shell::tabs::STRIP);
        let ([left, _, room, _], _) = rt.presented(&strip).expect("the strip");
        x >= left - 1.0 && x + width <= left + room + 1.0
    };
    assert!(in_sight(&rt));
    for _ in 0..rt.state.workspace.selected_position() {
        run(&mut rt, "tab.move-left");
        assert!(
            in_sight(&rt),
            "at {}",
            rt.state.workspace.selected_position()
        );
    }
    assert_eq!(rt.state.workspace.selected_position(), 0);
}

/// Catches a closed tab that hands over to its neighbour instead of the tab used before it.
#[test]
fn closing_a_tab_shows_the_one_that_was_used_before_it() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    let before = pages(&rt.state);
    for place in ['4', '1', '5'] {
        press(&mut rt, shortcut(place));
    }
    press(&mut rt, shortcut('w'));
    assert_eq!(rt.state.route, before[0]);
    press(&mut rt, shortcut('w'));
    assert_eq!(rt.state.route, before[3]);
}

/// Catches two tabs of one task, whose repository a link writes in another case.
#[test]
fn a_repository_in_another_case_is_the_same_page() {
    let (mut rt, _rx) = open("overview", 860.0, |_| {});
    run(&mut rt, "tab.open:task.open:core/acme/core#148");
    let before = pages(&rt.state);
    press(&mut rt, shortcut('1'));
    run(&mut rt, "tab.open:task.open:core/ACME/Core#148");
    assert_eq!(pages(&rt.state), before);
    assert_eq!(rt.state.workspace.selected_position(), 1);
}

/// Catches a tab whose task or run is forgotten because more are open than the app keeps without
/// a tab, and details that stay after their tabs.
#[test]
fn open_tabs_keep_their_details_past_the_limits() {
    let (mut rt, mut rx) = open("overview", 860.0, |_| {});
    for number in 1..=10 {
        run(
            &mut rt,
            &format!("tab.open:task.open:core/acme/core#{number}"),
        );
        apply(&mut rt, task_loaded(number));
    }
    for id in 1..=6 {
        run(&mut rt, &format!("tab.open:run.open:core/other-{id}"));
        apply(&mut rt, run_loaded(&format!("other-{id}")));
    }
    let forgotten = |rx: &mut UnboundedReceiver<AppCommand>| {
        let sent = sent(rx).into_iter();
        let keys = sent.filter_map(|cmd| match cmd {
            AppCommand::ForgetDetail(key) => Some(key),
            _ => None,
        });
        keys.collect::<Vec<_>>()
    };
    assert!(forgotten(&mut rx).is_empty());
    press(&mut rt, shortcut('2'));
    assert!(
        rt.state
            .active_task
            .as_ref()
            .is_some_and(|task| !task.loading)
    );
    let first_run = rt.state.workspace.tab_at(11).expect("a tab");
    rt.update(|state, _| state.select_tab(first_run));
    assert!(rt.state.active_run.as_ref().is_some_and(|run| !run.loading));

    press(&mut rt, shortcut('1'));
    run(&mut rt, "tab.close-others");
    let gone = forgotten(&mut rx);
    let tasks = gone.iter().filter(|key| matches!(key, DetailKey::Task(_)));
    assert_eq!((tasks.count(), gone.len()), (2, 4), "{gone:?}");
}

/// Catches a popover that is still open over the page when its tab returns, and a message that is
/// lost with it.
#[test]
fn a_page_returns_with_its_draft_and_without_its_popovers() {
    let (mut rt, _rx) = open("conversations", 860.0, |_| {});
    click(&mut rt, "conv-composer-input");
    rt.paste("Two words");
    settle(&mut rt);
    rt.state.conversation_ui.usage_open = Some("turn-1".to_owned());
    run(&mut rt, "tab.open:nav.board:core");
    assert!(!on_screen(&rt, "Two words"));
    press(&mut rt, shortcut('1'));
    assert!(on_screen(&rt, "Two words"));
    assert!(rt.state.conversation_ui.usage_open.is_none());

    let (mut rt, _rx) = open("run", 860.0, |_| {});
    let run_state = rt.state.active_run.as_mut().expect("a run");
    run_state.usage_open = true;
    run_state.expanded_tools.insert("tool-1".to_owned());
    run(&mut rt, "tab.open:nav.board:core");
    press(&mut rt, shortcut('1'));
    let run_state = rt.state.active_run.as_ref().expect("the run");
    assert!(!run_state.usage_open);
    assert!(run_state.expanded_tools.contains("tool-1"));
}

/// Catches a menu or a confirmation of a task that is still open when its tab returns, and an open
/// description that closes with them.
#[test]
fn a_task_returns_without_its_menus_and_its_confirmation() {
    const STEP: &str = "task-step-menu-btn-run-142";
    const CONFIRM: &str = "Confirm cancel";
    let (mut rt, _rx) = open("task", 860.0, |state| {
        let task = state.active_task.as_mut().expect("a task");
        task.body_expanded = true;
        let runs = &mut task.task.as_mut().expect("the task").runs;
        runs[0] = crate::ui::scenes::sample_run_summary("run-142", "core/implement", "Running");
    });
    let leave_and_return = |rt: &mut Runtime<AppState>| {
        run(rt, "tab.open:nav.board:core");
        press(rt, shortcut('1'));
    };
    for (button, menu) in [
        ("task-move-to-btn", "task-move-to-menu"),
        (STEP, "run-menu-run-142-menu"),
    ] {
        click(&mut rt, button);
        assert!(rt.find(menu).is_some(), "{menu}");
        leave_and_return(&mut rt);
        assert!(rt.find(menu).is_none(), "{menu}");
    }

    click(&mut rt, STEP);
    click(&mut rt, "cancel-run");
    assert!(on_screen(&rt, CONFIRM));
    leave_and_return(&mut rt);
    assert!(!on_screen(&rt, CONFIRM));
    assert!(
        rt.state
            .active_task
            .as_ref()
            .is_some_and(|task| task.body_expanded)
    );
}

/// Catches a menu item that opens the conversation in the place of the page on screen.
#[test]
fn the_menu_of_a_conversation_opens_it_beside_the_page() {
    let (mut rt, _rx) = open("sidebar-conversation-menu", 860.0, |_| {});
    let before = rt.state.route.clone();
    click(&mut rt, "open-in-new-tab");
    assert_eq!(pages(&rt.state), [before.clone(), Route::Conversations]);
    assert_eq!(rt.state.page_conversation(), Some("conv-3"));
    press(&mut rt, shortcut('1'));
    assert_eq!(rt.state.route, before);
}

/// Catches a click for a new tab that changes the filter of the tab which shows the tasks already.
#[test]
fn a_background_click_leaves_the_repository_filter_of_the_open_tasks() {
    const SDK: &str = "tasks-repo-pill-acme/sdk";
    const ROW: &str = "task-row-acme/core#142";
    let (mut rt, _rx) = open("task-multi-repo", 860.0, |_| {});
    run(&mut rt, "tab.open:nav.tasks:core");
    click(&mut rt, "tasks-repo-pill-acme/core");
    press(&mut rt, shortcut('1'));
    primary_click(&mut rt, SDK);
    assert_eq!(rt.state.workspace.tabs()[1].rings, 1);
    press(&mut rt, shortcut('2'));
    assert!(rt.find(ROW).is_some());

    // Without such a tab, the new one shows the repository of the pill.
    press(&mut rt, shortcut('w'));
    primary_click(&mut rt, SDK);
    assert_eq!(rt.state.workspace.len(), 2);
    press(&mut rt, shortcut('2'));
    assert!(rt.find(ROW).is_none());
}

/// The key of the element with the focus, or of the tab that it is in.
fn focused(rt: &Runtime<AppState>) -> Option<String> {
    let mut shown = rt.elements().into_iter().filter(|e| !e.exiting);
    let focused = shown.find(|e| e.focused)?;
    let tab = focused.path.strip_suffix(&format!("/{PILL}"));
    match tab.and_then(|path| path.rsplit('/').next()) {
        Some(tab) => Some(tab.to_owned()),
        None => focused.key,
    }
}

/// Moves the focus to the selected tab with the Tab key.
fn focus_strip(rt: &mut Runtime<AppState>) {
    let tabs = &rt.state.workspace;
    let selected = tab_key(tabs.tab_at(tabs.selected_position()).expect("a tab"));
    for _ in 0..100 {
        if focused(rt).as_ref() == Some(&selected) {
            return;
        }
        press(rt, KeyEvent::from(Key::Tab));
    }
    panic!("the Tab key never gets to {selected}");
}

/// Catches a tab that has the focus and ignores the keys for a press and for its menu.
#[test]
fn a_tab_with_the_focus_opens_its_menu_and_its_page() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    let before = rt.state.workspace.selected_position();
    focus_strip(&mut rt);
    // The arrow selects the tab that it moves to, and the focus has to stay on the strip.
    press(&mut rt, KeyEvent::from(Key::Right));
    assert_eq!(rt.state.workspace.selected_position(), before + 1);
    let second = tab_key(rt.state.workspace.tab_at(before + 1).expect("a tab"));
    assert_eq!(focused(&rt).as_ref(), Some(&second));

    let shift_f10 = KeyEvent {
        key: Key::Function(10),
        mods: Mods {
            shift: true,
            ..Mods::default()
        },
    };
    for menu_key in [KeyEvent::from(Key::ContextMenu), shift_f10] {
        press(&mut rt, menu_key);
        assert_eq!(focused(&rt).as_deref(), Some("close"));
        press(&mut rt, KeyEvent::from(Key::Escape));
        assert!(rt.state.workspace.menu.is_none());
        assert_eq!(focused(&rt).as_ref(), Some(&second));
    }

    // A command that the keys on the strip don't send leaves the focus on the tab before.
    run(&mut rt, "tab.previous");
    assert_eq!(rt.state.workspace.selected_position(), before);
    assert_eq!(focused(&rt).as_ref(), Some(&second));
    press(&mut rt, KeyEvent::from(Key::Enter));
    assert_eq!(rt.state.workspace.selected_position(), before + 1);
}

/// Catches a menu that gives the focus to another tab than its own, or to no control.
#[test]
fn the_menu_of_another_tab_returns_the_focus_to_that_tab() {
    for starts_with_focus in [true, false] {
        for entry in [None, Some("close-others")] {
            let (mut rt, _rx) = open("tabs", 860.0, |_| {});
            let before = rt.state.workspace.selected_position();
            let other = rt.state.workspace.tab_at(before + 1).expect("a tab");
            if starts_with_focus {
                focus_strip(&mut rt);
            }
            secondary_click(&mut rt, &tab_key(other));
            assert_eq!(focused(&rt).as_deref(), Some("close"));
            match entry {
                Some(entry) => click(&mut rt, entry),
                None => press(&mut rt, KeyEvent::from(Key::Escape)),
            }
            assert!(rt.state.workspace.menu.is_none());
            assert_eq!(
                focused(&rt),
                Some(tab_key(other)),
                "{entry:?}, with the focus on the strip before: {starts_with_focus}"
            );
            press(&mut rt, KeyEvent::from(Key::Enter));
            assert_eq!(rt.state.workspace.selected(), other);
        }
    }
}

/// Catches a shortcut that leaves the focus on the tab before, or on a control that takes the place
/// of a field that left with its page.
#[test]
fn a_tab_shortcut_leaves_no_control_with_the_focus() {
    let (mut rt, _rx) = open("tabs", 860.0, |_| {});
    focus_strip(&mut rt);
    press(&mut rt, shortcut('5'));
    assert!(matches!(rt.state.route, Route::Loops { .. }));
    assert_eq!(focused(&rt), None);

    let (mut rt, _rx) = open("conversations", 860.0, |_| {});
    primary_click(&mut rt, "nav-overview");
    click(&mut rt, "conv-composer-input");
    assert!(focused(&rt).is_some());
    press(&mut rt, shortcut('2'));
    assert_eq!(rt.state.route, Route::Overview);
    assert_eq!(focused(&rt), None);
}
