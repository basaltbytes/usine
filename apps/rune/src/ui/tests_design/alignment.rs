use rune::ElementInfo;

use super::{SIZES, edges, keyed, mount_scene};
use crate::state::scenes;
use crate::theme::UsineTheme;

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

/// Agent and worker pages have a slim header with the file path instead of a page title.
fn is_document(scene: &str) -> bool {
    matches!(
        scene,
        "agent-detail"
            | "agent-detail-unsaved"
            | "agent-detail-effort"
            | "worker-detail"
            | "worker-run-menu"
            | "editor-9"
            | "editor-99"
            | "editor-1000"
    )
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

#[test]
fn page_titles_actions_and_content_align_at_both_widths() {
    let heading = UsineTheme::mocha().heading_xl();
    for size in SIZES {
        for &(scene, _) in scenes() {
            let without_shell = gate_key(scene).is_some() || scene == "app-settings-sign-in";
            if without_shell || is_document(scene) || scene == "controls" {
                continue;
            }
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            let elements = rt.elements();
            let context = format!("{scene} {size:?}");
            let main = keyed(&elements, "main-pane");
            let toolbar = keyed(&elements, "toolbar");
            let mut title_top = bottom(toolbar) + 21.0;
            if let Some(path) = elements
                .iter()
                .find(|e| e.key.as_deref() == Some("breadcrumbs"))
            {
                assert_eq!(path.rect[1], bottom(toolbar) + 1.0, "{context}");
                title_top += path.rect[3];
            }
            if scene == "setup-banner" {
                let banner = keyed(&elements, "setup-banner");
                assert_eq!(banner.rect[1], bottom(toolbar) + 1.0, "{context}");
                title_top += banner.rect[3];
            }
            if scene == "task-refresh-failed" {
                let error = keyed(&elements, "task-refresh-error");
                assert_eq!(error.rect[1], title_top, "{context}");
                title_top = bottom(error) + 20.0;
            }
            // The header of a run has its own paddings and larger buttons, and no time of an update.
            let of_run = elements
                .iter()
                .find(|e| e.key.as_deref() == Some("run-page-header"));
            if of_run.is_some() {
                title_top -= 4.0;
            }
            let titles: Vec<_> = elements
                .iter()
                .filter(|e| e.key.as_deref() == Some("page-title"))
                .collect();
            assert_eq!(titles.len(), 1, "{context}");
            let available: f32 = if size.0 == 1360.0 { 1049.0 } else { 649.0 };
            // A conversation reads in a centered column, and its title scrolls with the messages.
            let conversation = scene.starts_with("conversations");
            let column = if conversation {
                available.min(712.0)
            } else {
                available
            };
            let scrolls_away = matches!(
                scene,
                "conversations"
                    | "conversations-read-only"
                    | "conversations-chip-menu"
                    | "conversations-context-low"
                    | "conversations-context-high"
                    | "conversations-restarted"
                    | "conversations-waiting-computer"
                    | "conversations-turn-waiting"
                    | "conversations-usage-limit"
            );
            for title in &titles {
                let x = main.rect[0] + 25.0 + (available - column) / 2.0;
                assert!((title.rect[0] - x).abs() <= 0.5, "{context}");
                if !scrolls_away {
                    assert_eq!(title.rect[1], title_top, "{context}");
                }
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
            let header = of_run.unwrap_or_else(|| keyed(&elements, "page-header"));
            assert_eq!(header.rect[2], column, "{context}");
            if of_run.is_none() {
                check_page_content(scene, &elements, header, &context);
            }
            let height = if of_run.is_some() { 28.0 } else { 24.0 };
            for button in elements.iter().filter(|e| is_page_action(&elements, e)) {
                check_action(button, titles[0], height, &context);
            }
            if matches!(
                scene,
                "access"
                    | "project-access"
                    | "history"
                    | "project-settings"
                    | "editor-changed-by"
                    | "instance-settings"
            ) {
                let tab = elements
                    .iter()
                    .find(|e| e.role == "tab" && !e.path.contains("/tabs-list/"))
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
        if matches!(
            ancestor.key.as_deref(),
            Some("page-actions" | "run-page-actions")
        ) {
            return true;
        }
        parent = ancestor.parent;
    }
    false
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

fn check_page_content(scene: &str, elements: &[ElementInfo], header: &ElementInfo, context: &str) {
    let title = keyed(elements, "page-title");
    let last_line = if let Some(subtitle) = elements
        .iter()
        .find(|e| e.key.as_deref() == Some("page-subtitle"))
    {
        assert_eq!(subtitle.rect[1], bottom(title) + 4.0, "{context}");
        subtitle
    } else {
        title
    };
    let statuses: Vec<_> = elements
        .iter()
        .filter(|e| e.key.as_deref() == Some("refresh-status"))
        .collect();
    // Nothing on these pages comes from a read of the instance that has a time.
    let without_reads = ["setup-content", "app-settings-content"];
    if elements.iter().any(|e| {
        e.key
            .as_deref()
            .is_some_and(|key| without_reads.contains(&key))
    }) || scene.starts_with("conversations")
    {
        assert!(statuses.is_empty(), "{context}");
    } else {
        assert_eq!(statuses.len(), 1, "{context}");
        let status = statuses[0];
        assert_eq!(status.rect[1], bottom(last_line) + 4.0, "{context}");
        assert!(
            status.rect[1] >= bottom(title)
                && status.rect[0] >= header.rect[0]
                && edges(status.rect)[2] <= edges(header.rect)[2]
                && bottom(status) == bottom(header),
            "{context} status {:?} outside header {:?}",
            status.rect,
            header.rect
        );
    }
    match scene {
        "loops-list" => {
            assert!(
                elements.iter().any(|e| e.path.starts_with(&last_line.path)
                    && e.text.as_deref() == Some("4 loops, 1 paused")),
                "{context}"
            );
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
        }
        "tasks" => {
            let card = keyed(elements, "tasks-table");
            assert_eq!(card.rect[0], title.rect[0], "{context}");
            assert_eq!(card.rect[2], header.rect[2], "{context}");
        }
        _ => {}
    }
}
