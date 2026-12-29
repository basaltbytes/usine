use rune::{ElementInfo, Runtime};

use super::{SIZES, keyed, mount_scene};
use crate::state::AppState;

/// The element `key` inside `el`.
fn part<'a>(elements: &'a [ElementInfo], el: &ElementInfo, key: &str) -> Option<&'a ElementInfo> {
    let inside = format!("{}/", el.path);
    let mut parts = elements.iter().filter(|e| e.path.starts_with(&inside));
    parts.find(|e| e.key.as_deref() == Some(key))
}

/// Catches a button that is taller or shorter than the control beside it.
#[test]
fn controls_of_one_group_have_one_height() {
    let same_height = |rt: &Runtime<AppState>, keys: &[&str]| {
        let elements = rt.elements();
        let heights = keys.iter().map(|key| keyed(&elements, key).rect[3]);
        let heights: Vec<_> = heights.collect();
        assert!(
            heights.iter().all(|height| *height == heights[0]),
            "the heights of {keys:?}: {heights:?}"
        );
    };
    let (rt, _rx) = mount_scene("members", SIZES[0], |_| {});
    same_height(&rt, &["members-add-login-input", "members-add-submit"]);

    let review = "setup-problem-0-action-0";
    let (mut rt, _rx) = mount_scene("setup-access-problems", SIZES[0], |_| {});
    same_height(&rt, &[review, "setup-replace"]);
    rt.click("setup-replace");
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    same_height(&rt, &[review, "setup-keep-app", "setup-confirm-replace"]);
}

pub(super) fn check_disabled_checkbox(
    rt: &Runtime<AppState>,
    elements: &[ElementInfo],
    context: &str,
) {
    let checkbox = keyed(elements, "controls-checkbox-disabled");
    let drawn = part(elements, checkbox, "control").expect("the box of a checkbox");
    assert_eq!(
        drawn.fill, rt.state.theme.colors.surface,
        "{context}: the fill of a disabled checkbox"
    );
}
