//! The Instance section, which stays at the bottom while the rest of the sidebar scrolls.

use super::*;
use crate::ui::tests_layout::mount_scene;

const SHORT: (f32, f32) = (1360.0, 560.0);

fn rect(rt: &Runtime<AppState>, key: &str) -> [f32; 4] {
    let mut elements = rt.elements().into_iter();
    let found = elements.find(|e| e.key.as_deref() == Some(key));
    found.unwrap_or_else(|| panic!("missing {key}")).rect
}

fn bottom(rect: [f32; 4]) -> f32 {
    rect[1] + rect[3]
}

/// Catches an Instance section that scrolls away with the projects, or that leaves a gap under it
/// when the sidebar has few rows.
#[test]
fn instance_stays_at_the_bottom_of_any_window() {
    for (scene, size) in [
        ("sidebar-six-projects", SHORT),
        ("sidebar-projects-folded", SIZE),
        ("sidebar-instance-folded", SIZE),
    ] {
        let (mut rt, _rx) = mount_scene(scene, size, |_| {});
        let before = y(&rt, "section-instance");
        rt.update(|_, tx| tx.scroll_to_bottom("sidebar-scroll"));
        refresh(&mut rt);
        assert_eq!(y(&rt, "section-instance"), before, "{scene}");
        let account = rect(&rt, "sidebar-account");
        let gap = account[1] - bottom(rect(&rt, "sidebar-bottom"));
        assert!((0.0..=2.0).contains(&gap), "{scene}: {gap}");
    }
}

/// Catches open agents and workers that leave no room for the projects, or that can't be reached.
#[test]
fn a_long_instance_section_takes_half_of_the_height_and_scrolls() {
    let (mut rt, _rx) = mount_scene("sidebar", SHORT, |_| {});
    let (all, pinned) = (rect(&rt, "sidebar-list"), rect(&rt, "sidebar-bottom"));
    assert!(
        (pinned[3] - all[3] / 2.0).abs() < 1.0,
        "{pinned:?} in {all:?}"
    );
    assert!(y(&rt, "nav-instance-settings") > bottom(pinned));
    rt.update(|_, tx| tx.scroll_to_bottom("sidebar-bottom-scroll"));
    refresh(&mut rt);
    assert!(y(&rt, "nav-instance-settings") < bottom(pinned));
}

/// Catches a line above Instance that stays when there is nothing under it, or that doesn't come
/// back.
#[test]
fn a_line_shows_above_instance_while_rows_continue_below() {
    let (mut rt, _rx) = mount_scene("sidebar-six-projects", SHORT, |_| {});
    let has_line = |rt: &mut Runtime<AppState>| {
        refresh(rt);
        let mut elements = rt.elements().into_iter();
        let pinned = elements.find(|e| e.key.as_deref() == Some("sidebar-bottom"));
        pinned.expect("the bottom").border_color.is_some()
    };
    assert!(has_line(&mut rt));
    rt.update(|_, tx| tx.scroll_to_bottom("sidebar-scroll"));
    assert!(!has_line(&mut rt));
    rt.update(|_, tx| tx.scroll_to_y("sidebar-scroll", 0.0));
    assert!(has_line(&mut rt));
}

/// Catches an empty area at the bottom for a member who sees no page of the instance.
#[test]
fn a_member_without_instance_pages_has_nothing_at_the_bottom() {
    let (mut rt, _rx) = mount("sidebar");
    if let Some(FactoryOverview::Ready { web_pages, .. }) = rt.state.overview.as_mut() {
        *web_pages = "essential".to_owned();
    }
    refresh(&mut rt);
    assert!(rt.find("sidebar-bottom").is_none());
    assert!(rt.find("nav-tasks-core").is_some());
}
