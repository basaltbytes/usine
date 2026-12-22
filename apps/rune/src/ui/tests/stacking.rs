//! What lies over what, for the eye and for a press.

use rune::Runtime;

use crate::state::AppState;
use crate::ui::loops::state::{DrawerOverlay, open_new_loop_modal, open_preview_modal};
use crate::ui::tests_layout::mount_scene;

fn frame(rt: &mut Runtime<AppState>) {
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

/// The path of what is drawn on top at a point.
fn top(rt: &Runtime<AppState>, (x, y): (f32, f32)) -> String {
    let picked = rt.elements_at(x, y);
    picked
        .first()
        .map(|p| p.path().to_owned())
        .unwrap_or_default()
}

fn press(rt: &mut Runtime<AppState>, (x, y): (f32, f32)) {
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    frame(rt);
}

/// Catches a dialog of a page that opens under the run drawer or a toast, where a press on what
/// looks like one of them merges a pull request or resumes a loop.
#[test]
fn a_dialog_of_a_page_lies_over_the_run_drawer_and_toasts() {
    type Open = fn(&mut AppState);
    let dialogs: [(&str, Open, &str); 4] = [
        (
            "task",
            |s| {
                let task = s.active_task.as_mut().expect("task");
                task.confirm_merge_pr = Some((188, "head".to_owned()));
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
    ];
    for size in [(1360.0, 860.0), (900.0, 620.0)] {
        for (scene, open, button) in dialogs {
            let (mut rt, mut sent) = mount_scene(scene, size, |s| {
                s.open_run_drawer("run-142".to_owned());
                s.push_toast("The desktop app is disconnected.", true);
                open(s);
            });
            while sent.try_recv().is_ok() {}
            let at = rt.find(button).unwrap_or_else(|| panic!("{button}"));
            let top = top(&rt, at);
            assert!(top.contains(button), "{button} at {size:?}: {top}");

            let close = rt.find("run-drawer-close").expect("drawer");
            press(&mut rt, close);
            assert!(rt.state.run_drawer.is_some(), "{button}");
            assert!(sent.try_recv().is_err(), "{button}");
        }
    }
}
