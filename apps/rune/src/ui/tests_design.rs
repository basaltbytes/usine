//! Page geometry and semantics across the registered desktop scenes.

use rune::ElementInfo;

use super::tests_layout::mount_scene;
use crate::state::scenes;
use crate::theme::UsineTheme;

const SIZES: [(f32, f32); 2] = [(1360.0, 860.0), (960.0, 620.0)];

fn keyed<'a>(elements: &'a [ElementInfo], key: &str) -> &'a ElementInfo {
    elements
        .iter()
        .find(|e| e.key.as_deref() == Some(key))
        .unwrap_or_else(|| panic!("missing {key}"))
}

fn bottom(el: &ElementInfo) -> f32 {
    el.rect[1] + el.rect[3]
}

fn gate_key(scene: &str) -> Option<&'static str> {
    match scene {
        "boot" | "boot-error" => Some("boot-card"),
        "browser-sign-in" => Some("signed-out-card"),
        "first-launch" => Some("first-launch-card"),
        name if name.starts_with("version-mismatch") => Some("version-gate-screen"),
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
            assert_eq!(card.radius, 12.0, "{scene} {size:?}");
            assert_eq!(card.inset, [24.0; 4], "{scene} {size:?}");
            assert!(
                (y + h / 2.0 - size.1 / 2.0 - 6.0).abs() <= 0.5,
                "{scene} {size:?} card {:?}",
                card.rect
            );
        }
    }
}

#[test]
fn page_titles_actions_and_content_align_at_both_widths() {
    let heading = UsineTheme::mocha().heading_xl();
    for size in SIZES {
        for &(scene, _) in scenes() {
            if gate_key(scene).is_some() {
                continue;
            }
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            let elements = rt.elements();
            let context = format!("{scene} {size:?}");
            let main = keyed(&elements, "main-pane");
            let toolbar = keyed(&elements, "toolbar");
            let titles: Vec<_> = elements
                .iter()
                .filter(|e| e.key.as_deref() == Some("page-title"))
                .collect();
            let split = scene == "conversations";
            assert_eq!(titles.len(), if split { 2 } else { 1 }, "{context}");
            for (idx, title) in titles.iter().enumerate() {
                let x = if idx == 0 {
                    main.rect[0] + 25.0
                } else {
                    let list = keyed(&elements, "conv-list-pane");
                    list.rect[0] + list.rect[2] + 24.0
                };
                assert_eq!(title.rect[0], x, "{context}");
                assert_eq!(title.rect[1], bottom(toolbar) + 21.0, "{context}");
                assert_eq!(title.role, "heading", "{context}");
                let style = title.text_style.as_ref().expect("title typography");
                assert_eq!(
                    (
                        style.size,
                        style.weight,
                        style.line_height,
                        style.tracking,
                        style.italic
                    ),
                    (
                        heading.size,
                        heading.weight,
                        heading.line_height,
                        heading.tracking,
                        heading.italic
                    ),
                    "{context}"
                );
            }
            let header = keyed(&elements, "page-header");
            if !split {
                let available: f32 = if size.0 == 1360.0 { 1067.0 } else { 667.0 };
                assert_eq!(header.rect[2], available, "{context}");
            }
            check_page_content(scene, &elements, header, &context);
            for button in elements.iter().filter(|e| is_page_action(&elements, e)) {
                check_action(button, titles[0], &context);
            }
            if matches!(
                scene,
                "access" | "project-access" | "history" | "project-settings" | "instance-settings"
            ) {
                let tab = elements
                    .iter()
                    .find(|e| e.role == "tab")
                    .expect("first settings tab");
                let label = elements
                    .iter()
                    .find(|e| e.path.starts_with(&tab.path) && e.text.is_some())
                    .expect("tab label");
                assert_eq!(label.rect[0], titles[0].rect[0], "{context}");
                assert!(tab.rect[1] >= bottom(header), "{context}");
            }
        }
    }
}

fn is_page_action(elements: &[ElementInfo], el: &ElementInfo) -> bool {
    if !matches!(el.role, "button" | "default-button") {
        return false;
    }
    let mut parent = el.parent;
    while let Some(index) = parent {
        let ancestor = &elements[index];
        if ancestor.role == "textbox" {
            return false;
        }
        if ancestor.key.as_deref() == Some("page-actions") {
            return true;
        }
        parent = ancestor.parent;
    }
    false
}

fn check_action(button: &ElementInfo, title: &ElementInfo, context: &str) {
    assert_eq!(button.rect[3], 24.0, "{context} {}", button.path);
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
        "wrapped task",
    );
}

fn check_page_content(scene: &str, elements: &[ElementInfo], header: &ElementInfo, context: &str) {
    let title = keyed(elements, "page-title");
    if let Some(subtitle) = elements
        .iter()
        .find(|e| e.key.as_deref() == Some("page-subtitle"))
    {
        assert_eq!(subtitle.rect[1], bottom(title) + 4.0, "{context}");
    }
    match scene {
        "loops-list" => {
            assert_eq!(title.text.as_deref(), Some("Loops"));
            let first = elements
                .iter()
                .find(|e| {
                    e.key
                        .as_deref()
                        .is_some_and(|key| key.starts_with("list-loop-card-"))
                })
                .expect("first loop card");
            assert_eq!(first.rect[0], title.rect[0], "{context}");
            assert_eq!(first.rect[1], bottom(header) + 20.0, "{context}");
        }
        "run" => {
            assert_eq!(title.text.as_deref(), Some("implement"));
            assert!(keyed(elements, "run-page-task-link").rect[1] >= bottom(title));
        }
        "tasks" => {
            let viewport = keyed(elements, "tasks-table-x-scroll");
            assert_eq!(viewport.rect[0], title.rect[0], "{context}");
            assert_eq!(viewport.rect[2], header.rect[2], "{context}");
            if header.rect[2] == 1067.0 {
                assert_eq!(
                    keyed(elements, "tasks-table").rect[2],
                    header.rect[2],
                    "{context}"
                );
            }
        }
        _ => {}
    }
}

#[test]
fn task_tabs_stay_in_place_when_switching_views() {
    for size in SIZES {
        let tabs = |scene| {
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            keyed(&rt.elements(), "task-detail-tabs").rect
        };
        let result = tabs("task");
        assert_eq!(result, tabs("task-files"), "{size:?}");
        assert_eq!(result, tabs("task-walkthrough"), "{size:?}");
    }
}

#[test]
fn conversations_pane_header_dividers_meet() {
    for size in SIZES {
        for unread in [0, 1] {
            let (rt, _rx) = mount_scene("conversations", size, |s| {
                s.conversation_ui.unread = Some(unread);
            });
            let elements = rt.elements();
            let bands: Vec<_> = elements
                .iter()
                .filter(|e| e.key.as_deref() == Some("page-header"))
                .map(|header| &elements[header.parent.expect("pane header band")])
                .collect();
            assert_eq!(bands.len(), 2);
            assert_eq!(
                bands[0].rect[1], bands[1].rect[1],
                "{size:?} unread={unread}"
            );
            assert_eq!(
                bottom(bands[0]),
                bottom(bands[1]),
                "{size:?} unread={unread}"
            );
        }
    }
}

#[test]
fn settings_tabs_stay_in_place_when_switching_tabs() {
    for size in SIZES {
        let first_tab_origin = |scene: &str| {
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            let elements = rt.elements();
            let tab = elements
                .iter()
                .find(|e| e.role == "tab")
                .unwrap_or_else(|| panic!("missing tab in {scene}"));
            (tab.rect[0], tab.rect[1])
        };

        assert_eq!(
            first_tab_origin("project-settings"),
            first_tab_origin("project-access"),
            "project settings tabs shifted at {size:?}"
        );
        assert_eq!(
            first_tab_origin("instance-settings"),
            first_tab_origin("access"),
            "instance settings tabs shifted at {size:?}"
        );
        assert_eq!(
            first_tab_origin("instance-settings"),
            first_tab_origin("history"),
            "instance history tabs shifted at {size:?}"
        );
    }
}

#[test]
fn all_scenes_render_cleanly_in_light_theme() {
    for &(scene, _) in scenes() {
        let (rt, _rx) = mount_scene(scene, (1360.0, 860.0), |s| {
            s.theme = UsineTheme::latte();
        });
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "latte theme PaintKeep mismatch in {scene}"
        );
        assert!(
            !rt.elements().is_empty(),
            "latte theme rendered empty tree for {scene}"
        );
    }
}
