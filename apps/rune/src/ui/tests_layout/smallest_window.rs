//! What stays in reach in the smallest window of the app.

use rune::Runtime;

use super::{is_visible_element, mount_scene};
use crate::state::{AppState, OutlineSelection};

/// Catches a run whose header and message box leave no height for its transcript in the smallest
/// window, where a wide sidebar wraps the header, and a token warning that is cut there.
#[test]
fn a_run_with_a_token_warning_shows_its_transcript_in_the_smallest_window() {
    for sidebar in [262.0, 322.0, 340.0] {
        let (mut rt, _rx) = mount_scene("run-token-read", (960.0, 620.0), |s| {
            s.sidebar.set_width(sidebar);
        });
        let rect = |rt: &Runtime<AppState>, key: &str| rt.presented(key).expect(key).0;
        let transcript = rect(&rt, "run-detail-scroll");
        assert!(transcript[3] >= 150.0, "{transcript:?} beside {sidebar}");
        let [_, top, _, height] = rect(&rt, "session-composer");
        assert!(top + height <= 620.0, "the message box beside {sidebar}");

        wheel(&mut rt, "run-detail-scroll", [0.0, -5_000.0]);
        let warning = rect(&rt, "run-personal-token-warning");
        assert!(
            warning[1] >= transcript[1] && warning[1] + warning[3] <= transcript[1] + transcript[3],
            "the warning {warning:?} is cut in {transcript:?} beside {sidebar}"
        );
    }
}

/// Catches a task or a trigger that opens without the token warning above it.
#[test]
fn the_task_and_the_trigger_of_a_run_start_with_the_token_warning() {
    for (selection, area, document) in [
        (
            OutlineSelection::Task,
            "run-workspace-task-scroll",
            "run-workspace-task-md",
        ),
        (
            OutlineSelection::Event,
            "run-workspace-event-scroll",
            "run-trigger-doc",
        ),
    ] {
        let (rt, _rx) = mount_scene("run-token-read", (960.0, 620.0), |s| {
            s.active_run.as_mut().expect("run").selection = Some(selection);
        });
        let rect = |key: &str| rt.presented(key).expect(key).0;
        let [_, area_top, _, area_height] = rect(area);
        let [_, top, _, height] = rect("run-personal-token-warning");
        assert!(top >= area_top, "{area}");
        assert!(top + height <= area_top + area_height, "{area}");
        assert!(top + height <= rect(document)[1], "{area}");
    }
}

/// Catches a label that the edge of the worker inspector cuts. The window is tall, because the label
/// is far down.
#[test]
fn the_label_of_the_provisioner_timings_fits_in_the_inspector() {
    let (rt, _rx) = mount_scene("worker-detail", (960.0, 3000.0), |_| {});
    let elements = rt.elements();
    let label = elements
        .iter()
        .find(|e| e.text.as_deref() == Some("Provisioner timings (optional, seconds)"))
        .expect("label");
    let [width, height] = label.text_size.expect("text size");
    assert_eq!(label.visible, label.rect);
    assert!(
        width <= label.rect[2] && height <= label.rect[3],
        "{width}x{height} in {:?}",
        label.rect
    );
}

/// Scrolls the area `key` by `by` points, down and to the right.
fn wheel(rt: &mut Runtime<AppState>, key: &str, by: [f32; 2]) {
    let [left, top, ..] = rt.presented(key).expect(key).0;
    // Near the corner, away from the areas inside this one.
    let (x, y) = (left + 8.0, top + 8.0);
    rt.pointer_move(x, y);
    rt.wheel_xy(x, y, -by[0], -by[1]);
    // `settle_all` would take a transcript back to its end.
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
}

/// Returns whether `key` is between the left and right edges of the table area `area`.
fn in_table(rt: &Runtime<AppState>, area: &str, key: &str) -> bool {
    let [left, _, width, _] = rt.presented(area).expect(area).0;
    let elements = rt.elements();
    let button = elements.iter().find(|e| e.key.as_deref() == Some(key));
    let [x, _, w, _] = button.expect(key).rect;
    x >= left && x + w <= left + width
}

/// Catches a table that cuts the buttons of its last column in the smallest window, without a sign
/// that it scrolls.
#[test]
fn table_buttons_are_in_reach_in_the_smallest_window() {
    for (scene, table, button, scrolls) in [
        ("members", "members", "member-remove-1002-arm", false),
        (
            "project-access",
            "access-grants",
            "grant-revoke-grant-core-approve-arm",
            false,
        ),
        (
            "project-settings",
            "project-repositories",
            "project-repo-configure-core-acme_core",
            false,
        ),
        (
            "workers",
            "workers-list",
            "list-preflight-btn-local-worker",
            true,
        ),
    ] {
        let (mut rt, _rx) = mount_scene(scene, (960.0, 620.0), |_| {});
        let area = format!("{table}-table-x-scroll");
        assert_eq!(in_table(&rt, &area, button), !scrolls, "{button}");

        let elements = rt.elements();
        let bar = elements.iter().any(|e| {
            e.path.contains(&format!("{area}-scroll-area/scroll-bar"))
                && e.key.as_deref() == Some("thumb")
                && is_visible_element(e)
        });
        assert_eq!(bar, scrolls, "the scroll bar of {table}");
        if scrolls {
            wheel(&mut rt, &area, [1_000.0, 0.0]);
            assert!(in_table(&rt, &area, button), "{button} after a scroll");
        }
    }
}
