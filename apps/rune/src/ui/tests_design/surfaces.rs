use rune::{ElementInfo, Runtime};

use super::{SIZES, ancestors, keyed, mount_scene};
use crate::state::{AppState, ConversationPanelView, Route, scenes};
use crate::theme::{UsineTheme, raised_shadow};

pub(super) fn check_surfaces(
    rt: &Runtime<AppState>,
    elements: &[ElementInfo],
    scene: &str,
    size: (f32, f32),
    theme: &UsineTheme,
) {
    let context = format!("{scene} {size:?}");
    let overlay = match scene {
        "connections" => Some("connections-modal-dialog"),
        "desktop-updates" => Some("updates-modal-dialog"),
        "need-details" => Some("need-details-dialog-dialog"),
        "notification-tray" => Some("notification-tray-content"),
        "loops-menu" => Some("drawer-actions-popover-content"),
        "loops-label-edit" => Some("flow-label-editor-content"),
        "loops-drawer" => Some("flow-loop-drawer"),
        "run-drawer" | "run-drawer-loading" => Some("run-drawer"),
        "task-palette" => Some("command-palette-panel"),
        _ => None,
    };
    if let Some(key) = overlay {
        assert_eq!(keyed(elements, key).role, "dialog", "{context} {key}");
    }
    let mut shadows = raised_shadow(theme.colors.shadow, theme.kit.dark);
    shadows.reverse();
    let card = |key: &str| key.ends_with("-card") && !key.contains("panel-card");
    for el in elements {
        let key = el.key.as_deref().unwrap_or_default();
        // Drawer controls and scroll areas also include "drawer" in their keys.
        if el.role == "dialog" || key.ends_with("-drawer") || key.contains("panel-card") {
            assert_eq!(el.fill, theme.colors.canvas, "{context} {}", el.path);
            assert_eq!(el.radius, 12.0, "{context} {}", el.path);
            let pose = rt
                .presented_pose(key)
                .unwrap_or_else(|| panic!("{context} missing pose for {}", el.path));
            assert_eq!(pose.shadows(), shadows, "{context} {}", el.path);
            if key.ends_with("-dialog") {
                assert_eq!(el.rect[2], 520.0, "{context} {}", el.path);
            }
        } else if card(key) {
            let nested =
                ancestors(elements, el).any(|i| elements[i].key.as_deref().is_some_and(card));
            let (fill, radius) = if nested {
                (theme.colors.canvas, theme.kit.radius.sm)
            } else {
                (theme.colors.panel, theme.kit.radius.md)
            };
            assert_eq!(el.fill, fill, "{context} {}", el.path);
            assert_eq!(el.radius, radius, "{context} {}", el.path);
            assert_eq!(
                el.border_color,
                Some(theme.colors.border_subtle),
                "{context} {}",
                el.path
            );
        }
        if matches!(
            key,
            "run-drawer-close" | "drawer-close-btn" | "conv-panel-close"
        ) || (key == "close" && ancestors(elements, el).any(|i| elements[i].role == "dialog"))
        {
            assert_eq!(el.rect[2..], [20.0; 2], "{context} {}", el.path);
            assert_eq!(el.radius, theme.kit.radius.sm, "{context} {}", el.path);
        }
    }
}

#[test]
fn empty_loading_and_failed_reads_show_distinct_states() {
    for size in SIZES {
        for (scene, owner, key) in [
            ("board-empty", "board-page", "empty-state"),
            ("tasks-empty", "tasks-page-content", "empty-state"),
            ("conversations-empty", "conv-list-pane", "empty-state"),
            ("task-loading", "task-detail-scroll", "loading-skeleton"),
            ("run-drawer-loading", "run-drawer", "loading-skeleton"),
        ] {
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            let elements = rt.elements();
            let container = keyed(&elements, owner);
            assert!(
                elements.iter().any(|e| e.key.as_deref() == Some(key)
                    && e.path.starts_with(&container.path)
                    && e.rect[2] > 0.0
                    && e.rect[3] > 0.0),
                "{scene} {size:?} missing {key}"
            );
        }
        let (rt, _rx) = mount_scene("task-failed", size, |_| {});
        let elements = rt.elements();
        let error = keyed(&elements, "task-load-error-panel");
        let danger = UsineTheme::mocha().colors.run_failed;
        assert_eq!(error.role, "alert");
        assert_eq!(error.fill, danger.alpha(0.13));
        assert_eq!(error.border_color, Some(danger.alpha(0.34)));
        keyed(&elements, "task-load-retry-btn");
    }
}

#[test]
fn conversation_panel_uses_the_floating_surface() {
    for size in SIZES {
        let (rt, _rx) = mount_scene("conversations", size, |state| {
            state.route = Route::Overview;
            state.open_conversation_panel(ConversationPanelView::Inbox);
        });
        let elements = rt.elements();
        assert_eq!(keyed(&elements, "conv-panel").role, "dialog");
        check_surfaces(
            &rt,
            &elements,
            "conversation panel",
            size,
            &UsineTheme::mocha(),
        );
    }
}

#[test]
fn all_scenes_render_cleanly_in_light_theme() {
    for &(scene, _) in scenes() {
        let (rt, _rx) = mount_scene(scene, SIZES[0], |s| {
            s.theme = UsineTheme::latte();
        });
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "latte theme PaintKeep mismatch in {scene}"
        );
        let elements = rt.elements();
        assert!(
            !elements.is_empty(),
            "latte theme rendered empty tree for {scene}"
        );
        check_surfaces(&rt, &elements, scene, SIZES[0], &rt.state.theme);
    }
}
