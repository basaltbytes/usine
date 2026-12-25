use rune::{Color, ElementInfo, Runtime};

use super::{SIZES, ancestors, keyed, mount_scene};
use crate::state::{AppState, Route, scenes};
use crate::theme::{TEXT_CONTRAST, UsineTheme, contrast, first_party, painted, raised_shadow};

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

/// The tests of the palettes check the other inks, on the grounds that they are made for.
fn check_inks(elements: &[ElementInfo], context: &str, theme: &UsineTheme) {
    let c = &theme.colors;
    for el in elements {
        let (Some(ink), Some(words)) = (el.text_color, el.text.as_deref()) else {
            continue;
        };
        let mut fills = vec![el.fill];
        fills.extend(ancestors(elements, el).map(|i| elements[i].fill));
        let ground = fills
            .into_iter()
            .rfold(c.canvas, |ground, fill| painted(fill, ground));
        let made_for_muted = || {
            ![c.surface, c.sunken]
                .map(Color::hex)
                .contains(&ground.hex())
        };
        let neutral = [c.text, c.text_secondary, c.text_faint].contains(&ink)
            || (ink == c.text_muted && made_for_muted());
        if neutral || words.trim().is_empty() || el.opacity < 1.0 {
            continue;
        }
        let ratio = contrast(ink, ground);
        assert!(
            ratio >= TEXT_CONTRAST,
            "{context}: {words:?} reads at {ratio:.2} in {}",
            el.path
        );
    }
}

#[test]
fn empty_loading_and_failed_reads_show_distinct_states() {
    for size in SIZES {
        for (scene, owner, key) in [
            ("board-empty", "board-page", "empty-state"),
            ("tasks-empty", "tasks-page-content", "empty-state"),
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
            state.toggle_conversation_panel();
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

/// Catches a surface that keeps the colors of another theme, because they are literals, depend only
/// on light or dark, or are in content that isn't built again when the operator chooses a theme.
/// Also catches a state, count, or link that is hard to read on its pill or page, because its text
/// has the color of a dot or a border instead of the ink of it.
#[test]
fn all_scenes_take_every_theme() {
    for &(scene, _) in scenes() {
        let (mut rt, _rx) = mount_scene(scene, SIZES[0], |_| {});
        let themes = rt.state.themes.iter().map(|theme| theme.id().to_owned());
        // The default theme comes last, after the others.
        for id in themes.collect::<Vec<_>>().iter().rev() {
            rt.update(|state, tx| assert!(state.choose_theme(id, tx)));
            rt.frame(1.0 / 60.0);
            let context = format!("{scene} in {id}");
            assert_eq!(rt.paint_keep_mismatches(), 0, "{context}");
            let elements = rt.elements();
            assert!(!elements.is_empty(), "{context}");
            check_surfaces(&rt, &elements, &context, SIZES[0], &rt.state.theme);
            check_inks(&elements, &context, &rt.state.theme);
        }
    }
}

/// Catches rows that are built once and keep the text of the former theme, dark on dark.
#[test]
fn memoized_rows_follow_a_change_of_theme() {
    let themes = first_party();
    let light = themes.iter().find(|theme| !theme.is_dark());
    let id = light.expect("a light theme").id();
    let log = |rt: &Runtime<AppState>| {
        let rows = rt.elements().into_iter();
        let rows = rows.filter(|e| e.path.contains("/boot-log-rows/"));
        rows.filter_map(|e| e.text_color).collect::<Vec<_>>()
    };
    let (mut rt, _rx) = mount_scene("boot", SIZES[0], |_| {});
    rt.update(|state, tx| assert!(state.choose_theme(id, tx)));
    rt.frame(1.0 / 60.0);
    let (light, _rx) = mount_scene("boot", SIZES[0], |state| {
        state.launch_with_theme(id).expect("theme");
    });
    assert!(!log(&light).is_empty());
    assert_eq!(log(&rt), log(&light));
}
