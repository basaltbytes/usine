use rune::accesskit::Action;

use super::*;

fn press(rt: &mut Runtime<AppState>, key: Key) {
    rt.key(KeyEvent::from(key));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn focused(rt: &Runtime<AppState>) -> Option<String> {
    let focused = rt.elements().into_iter().find(|e| e.focused)?;
    focused.key
}

/// Moves down the sidebar to the row `key`.
fn focus(rt: &mut Runtime<AppState>, key: &str) {
    if focused(rt).is_none() {
        press(rt, Key::Tab);
    }
    press(rt, Key::Home);
    for _ in 0..60 {
        if focused(rt).as_deref() == Some(key) {
            return;
        }
        press(rt, Key::Down);
    }
    panic!("the keyboard never reached {key}");
}

#[test]
fn the_keyboard_opens_a_sidebar_row_and_folds_a_section() {
    let (mut rt, _rx) = mount("sidebar");
    focus(&mut rt, "nav-tasks-core");
    press(&mut rt, Key::Enter);
    assert_eq!(
        rt.state.route,
        Route::Tasks {
            project: "core".to_owned()
        }
    );
    press(&mut rt, Key::Home);
    while focused(&rt).as_deref() != Some("section-header") {
        press(&mut rt, Key::Down);
    }
    press(&mut rt, Key::Enter);
    assert!(rt.find("nav-run-run-31").is_none());
}

#[test]
fn left_and_right_fold_without_opening_a_page() {
    let (mut rt, _rx) = mount("sidebar");
    for (row, child) in [
        ("nav-agents", "nav-agent-coding-agent"),
        ("nav-project-core", "nav-tasks-core"),
        ("section-header", "nav-run-run-31"),
    ] {
        focus(&mut rt, row);
        for (key, open) in [(Key::Right, true), (Key::Left, false), (Key::Right, true)] {
            press(&mut rt, key);
            assert_eq!(rt.find(child).is_some(), open, "{row}");
        }
        assert_eq!(rt.state.route, Route::Overview, "{row}");
    }
}

#[test]
fn assistive_technology_folds_a_group_without_opening_its_page() {
    let (mut rt, _rx) = mount("sidebar");
    assert!(
        !rt.accessibility_action("nav-agents", Action::Collapse, None),
        "collapsing the row would press it, which opens the list page"
    );
    assert!(rt.accessibility_action("nav-fold-agents", Action::Collapse, None));
    refresh(&mut rt);
    assert!(rt.find("nav-agent-coding-agent").is_none());
    assert_eq!(rt.state.route, Route::Overview);
}
