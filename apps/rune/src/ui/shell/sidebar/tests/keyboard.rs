use rune::accesskit::Action;
use rune::render::KIND_RECT;

use super::*;

pub(super) fn press(rt: &mut Runtime<AppState>, key: Key) {
    rt.key(KeyEvent::from(key));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

pub(super) fn focused(rt: &Runtime<AppState>) -> Option<String> {
    let focused = rt.elements().into_iter().find(|e| e.focused)?;
    focused.key
}

/// Moves down the sidebar to the row `key`.
pub(super) fn focus(rt: &mut Runtime<AppState>, key: &str) {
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
    focus(&mut rt, "section-header");
    press(&mut rt, Key::Enter);
    assert!(rt.find("nav-run-run-31").is_none());
}

#[test]
fn enter_opens_the_account_menu() {
    let (mut rt, _rx) = mount("sidebar");
    let mut tabs = 0;
    while focused(&rt).as_deref() != Some("sidebar-account") {
        assert!(tabs < 60, "the keyboard never reached the account row");
        press(&mut rt, Key::Tab);
        tabs += 1;
    }
    press(&mut rt, Key::Enter);
    assert!(rt.find("sidebar-account-menu-item-connections").is_some());
}

#[test]
fn the_row_with_the_keyboard_draws_a_ring() {
    let (mut rt, _rx) = mount("sidebar");
    let ringed = |rt: &mut Runtime<AppState>, key: &str| {
        let mut elements = rt.elements().into_iter();
        let row = elements.find(|e| e.key.as_deref() == Some(key));
        let path = row.expect(key).path;
        let paint = rt.paint_subtree_at_scale(&path, 1.0).expect("painted");
        let mut rects = paint.instances.iter();
        rects.any(|i| i.params[1] == KIND_RECT && i.params[0] == 2.0)
    };
    for key in ["nav-tasks-core", "section-header"] {
        focus(&mut rt, "nav-overview");
        assert!(!ringed(&mut rt, key), "{key}");
        focus(&mut rt, key);
        assert!(ringed(&mut rt, key), "{key}");
    }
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
