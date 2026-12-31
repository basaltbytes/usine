use rune::ElementInfo;

use super::{SIZES, keyed, mount_scene};
use crate::state::scenes;
use crate::theme::UsineTheme;

fn gate_key(scene: &str) -> Option<&'static str> {
    match scene {
        "boot" | "boot-error" | "boot-reconnecting" => Some("boot-card"),
        "browser-sign-in" => Some("signed-out-card"),
        "first-launch" => Some("first-launch-card"),
        name if name.starts_with("version-mismatch") || name.starts_with("version-gate") => {
            Some("version-gate-screen")
        }
        _ => None,
    }
}

#[test]
fn gate_cards_share_the_same_width_and_vertical_center() {
    for size in SIZES {
        for &(scene, _) in scenes() {
            let Some(key) = gate_key(scene) else { continue };
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            let elements = rt.elements();
            let card = keyed(&elements, key);
            let [_, y, w, h] = card.rect;
            assert_eq!(w, 520.0, "{scene} {size:?}");
            assert_eq!(
                card.radius,
                UsineTheme::mocha().kit.radius.md,
                "{scene} {size:?}"
            );
            assert_eq!(card.inset, [24.0; 4], "{scene} {size:?}");
            assert!(
                (y + h / 2.0 - size.1 / 2.0 - 6.0).abs() <= 0.5,
                "{scene} {size:?} card {:?}",
                card.rect
            );
        }
    }
}

fn check_action(button: &ElementInfo, title: &ElementInfo, height: f32, context: &str) {
    assert_eq!(button.rect[3], height, "{context} {}", button.path);
    let center = button.rect[1] + button.rect[3] / 2.0;
    let first_line = title.rect[1] + title.text_style.as_ref().expect("heading").line_height / 2.0;
    assert!(
        (center - first_line).abs() <= 1.0,
        "{context} {} {center} vs {first_line}",
        button.path
    );
}

#[test]
fn task_actions_align_with_the_first_line_of_a_wrapped_title() {
    let (rt, _rx) = mount_scene("task", (960.0, 620.0), |s| {
        let task = s
            .active_task
            .as_mut()
            .and_then(|a| a.task.as_mut())
            .expect("loaded task");
        task.title
            .push_str(" and preserve the scroll position when the user reads earlier messages");
    });
    let elements = rt.elements();
    let title = keyed(&elements, "page-title");
    assert!(title.rect[3] > UsineTheme::mocha().heading_xl().line_height);
    check_action(
        keyed(&elements, "task-merge-btn-188"),
        title,
        24.0,
        "wrapped task",
    );
}
