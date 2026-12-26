//! What lies over what, for the eye and for a press.

use rune::{ElementInfo, Runtime};

use crate::commands::ids;
use crate::state::{AppState, MergeConfirmation};
use crate::ui::loops::state::{DrawerOverlay, open_new_loop_modal, open_preview_modal};
use crate::ui::tests::run;
use crate::ui::tests_layout::mount_scene;

/// The rectangle of the element `key`, as its left, top, right, and bottom edges.
fn edges(rt: &Runtime<AppState>, is_it: impl Fn(&ElementInfo) -> bool) -> [f32; 4] {
    let found = rt.elements().into_iter().find(is_it).expect("element");
    let [x, y, w, h] = found.rect;
    [x, y, x + w, y + h]
}

/// The path of what is drawn on top at a point.
fn top(rt: &Runtime<AppState>, (x, y): (f32, f32)) -> String {
    let picked = rt.elements_at(x, y);
    picked
        .first()
        .map(|p| p.path().to_owned())
        .unwrap_or_default()
}

/// Catches a dialog that opens under the run drawer or a toast, where a press on what looks like
/// one of them merges a pull request or resumes a loop, and a toast that nobody can read because
/// it lies under the dialog or its scrim.
#[test]
fn a_dialog_lies_over_the_run_drawer_and_beside_readable_toasts() {
    type Open = fn(&mut AppState);
    let dialogs: [(&str, Open, &str); 5] = [
        (
            "task",
            |s| {
                let task = s.active_task.as_mut().expect("task");
                task.confirm_merge_pr = Some(MergeConfirmation {
                    pull_number: 188,
                    title: "Title".to_owned(),
                    head: "head".to_owned(),
                    method: "squash".to_owned(),
                });
            },
            "task-merge-confirm-btn",
        ),
        (
            "loops-list",
            |s| open_new_loop_modal(s),
            "new-loop-submit-btn",
        ),
        (
            "loops-drawer",
            |s| {
                s.loops_ui.drawer_overlay = Some(DrawerOverlay::ConfirmDelete);
            },
            "drawer-delete-confirm-btn",
        ),
        (
            "loops-list",
            |s| {
                let configuration = s.configuration.as_ref().expect("configuration");
                let name = configuration.loops[0].name.clone();
                open_preview_modal(s, &name, true);
            },
            "preview-confirm-resume-btn",
        ),
        ("desktop-updates", |_| {}, "updates-restart-btn"),
    ];
    for size in [(1360.0, 860.0), (900.0, 620.0)] {
        for (scene, open, button) in dialogs {
            let (rt, _sent) = mount_scene(scene, size, |s| {
                run(s, ids::RUN_OPEN.on("run-142"));
                s.push_toast("The desktop app is disconnected.", true);
                open(s);
            });
            let at = rt.find(button).unwrap_or_else(|| panic!("{button}"));
            let pressed = top(&rt, at);
            assert!(pressed.contains(button), "{button} at {size:?}: {pressed}");

            let toast = edges(&rt, |e| e.role == "alert");
            let middle = ((toast[0] + toast[2]) / 2.0, (toast[1] + toast[3]) / 2.0);
            let picked = rt.elements_at(middle.0, middle.1);
            let place = |key: &str| picked.iter().position(|p| p.path().contains(key));
            let toast_at = place("toast-region").expect("toast");
            assert!(place("-scrim") > Some(toast_at), "{button} at {size:?}");
            let panel = edges(&rt, |e| e.role == "dialog" && pressed.starts_with(&e.path));
            let apart = toast[0] >= panel[2] || toast[1] >= panel[3];
            assert!(apart, "{button} at {size:?}: {toast:?} {panel:?}");
        }
    }
}
