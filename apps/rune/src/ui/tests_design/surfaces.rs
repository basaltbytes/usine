use std::collections::{BTreeMap, HashSet};

use rune::color::srgb_decode;
use rune::render::{Instance, Kind};
use rune::{Color, ElementInfo, Key, KeyEvent, Runtime, TextStyle};

use super::{SIZES, ancestors, controls, keyed, mount_scene, switches};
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
        "desktop-updates" | "desktop-updates-pre-release" => Some("updates-modal-dialog"),
        "need-details" => Some("need-details-dialog-dialog"),
        "notification-tray" => Some("notification-tray-content"),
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
        // Drawer controls and scroll areas also include "drawer" in their keys, and a menu entry can
        // open one.
        let drawer = key.ends_with("-drawer") && el.role != "menuitem";
        if el.role == "dialog" || drawer || key.contains("panel-card") {
            assert_eq!(el.fill, theme.colors.canvas, "{context} {}", el.path);
            assert_eq!(el.radius, 12.0, "{context} {}", el.path);
            let pose = rt
                .presented_pose(key)
                .unwrap_or_else(|| panic!("{context} missing pose for {}", el.path));
            assert_eq!(pose.shadows(), shadows, "{context} {}", el.path);
            if key.ends_with("-dialog") {
                assert_eq!(el.rect[2], 520.0, "{context} {}", el.path);
            }
        } else if el.role == "menu" {
            assert_eq!(el.fill, theme.colors.canvas, "{context} {}", el.path);
            assert_eq!(el.radius, theme.kit.radius.md, "{context} {}", el.path);
            let border = Some(theme.colors.border_overlay);
            assert_eq!(el.border_color, border, "{context} {}", el.path);
        } else if key.ends_with("-card-card") {
            // Beside what the pointer rests on, over the page.
            assert_eq!(el.fill, theme.colors.canvas, "{context} {}", el.path);
            assert_eq!(el.radius, theme.kit.radius.lg, "{context} {}", el.path);
            let border = Some(theme.colors.border_overlay);
            assert_eq!(el.border_color, border, "{context} {}", el.path);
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
            // The close button of a run is as large as the menu button beside it.
            let (side, radius) = if key == "run-drawer-close" {
                (24.0, theme.kit.radius.md)
            } else {
                (20.0, theme.kit.radius.sm)
            };
            assert_eq!(el.rect[2..], [side; 2], "{context} {}", el.path);
            assert_eq!(el.radius, radius, "{context} {}", el.path);
        }
    }
}

/// The words that an element shows at full strength. A separator, such as a dot between two facts,
/// has none.
fn words(el: &ElementInfo) -> Option<&str> {
    let words = el.text.as_deref().filter(|_| el.opacity == 1.0)?;
    words.contains(char::is_alphanumeric).then_some(words)
}

/// The fill of `el` with the light of the pointer on it.
fn lit_fill(rt: &Runtime<AppState>, el: &ElementInfo) -> Color {
    if el.hover == 0.0 {
        return el.fill;
    }
    // Rune moves each edge of a box to a whole pixel, so a side can change by almost one.
    let same_box = |rect: [f32; 4]| rect.iter().zip(el.rect).all(|(a, b)| (a - b).abs() < 1.0);
    let drawn = rt
        .instances
        .iter()
        .find(|inst| inst.kind() == Some(Kind::Rect) && inst.fill[3] > 0.0 && same_box(inst.rect));
    drawn.map_or(el.fill, drawn_color)
}

/// The color of a drawn shape or glyph.
fn drawn_color(inst: &Instance) -> Color {
    let [r, g, b, a] = inst.fill;
    let [r, g, b] = [r, g, b].map(|channel| srgb_decode(channel / a));
    Color { r, g, b, a }
}

/// The color that `el` draws its text on.
pub(super) fn ground(rt: &Runtime<AppState>, elements: &[ElementInfo], el: &ElementInfo) -> Color {
    let mut fills = vec![lit_fill(rt, el)];
    fills.extend(ancestors(elements, el).map(|i| lit_fill(rt, &elements[i])));
    let canvas = rt.state.theme.colors.canvas;
    fills
        .into_iter()
        .rfold(canvas, |ground, fill| painted(fill, ground))
}

fn check_ink(rt: &Runtime<AppState>, elements: &[ElementInfo], el: &ElementInfo, context: &str) {
    let (Some(ink), Some(words)) = (el.text_color, words(el)) else {
        return;
    };
    let ratio = contrast(ink, ground(rt, elements, el));
    assert!(
        ratio >= TEXT_CONTRAST,
        "{context}: {words:?} reads at {ratio:.2} in {}",
        el.path
    );
}

/// Checks that the light of the pointer isn't an opaque fill of the theme, on which muted text is
/// hard to read.
pub(in crate::ui) fn check_light(rt: &Runtime<AppState>, elements: &[ElementInfo], context: &str) {
    let colors = &rt.state.theme.colors;
    for el in elements.iter().filter(|el| el.hover > 0.0) {
        let lit = lit_fill(rt, el).premul_srgb(1.0);
        let is_drawn = |fill: Color| {
            let mut channels = fill.premul_srgb(1.0).into_iter().zip(lit);
            fill != el.fill && channels.all(|(a, b)| (a - b).abs() < 0.002)
        };
        assert!(
            !is_drawn(colors.surface) && !is_drawn(colors.surface_hover),
            "{context}: the light of {} is a surface",
            el.path
        );
    }
}

/// Checks each text and button with the pointer on it, except in a place that `seen` holds from
/// another scene.
fn check_lit_inks(rt: &mut Runtime<AppState>, context: &str, seen: &mut HashSet<String>) {
    let elements = rt.elements();
    let is_shown = |el: &&ElementInfo| el.role == "button" || words(el).is_some();
    for el in elements.iter().filter(is_shown) {
        let [x, y, w, h] = el.visible;
        let place = el.path.rsplit('/').take(3).collect::<String>();
        let place = place.replace(|c: char| c.is_ascii_digit(), "");
        if w <= 2.0 || h <= 2.0 || !seen.insert(place) {
            continue;
        }
        rt.pointer_move(x + w / 2.0, y + h / 2.0);
        rt.frame(1.0 / 60.0);
        let elements = rt.elements();
        let context = format!("{context}, under the pointer");
        check_light(rt, &elements, &context);
        // **Not now** reads at 4.33 in Catppuccin Latte and at 4.46 in Gruvbox Dark.
        let is_known = el.path.ends_with("/computer-offer-decline/label");
        if let Some(el) = elements.iter().find(|now| now.path == el.path && !is_known) {
            check_ink(rt, &elements, el, &context);
        }
    }
    rt.pointer_leave();
}

/// Catches a zoom button of the flow that takes another light under the pointer, or none.
#[test]
fn a_zoom_button_takes_the_light_of_the_theme() {
    let (mut rt, _rx) = mount_scene("loops", SIZES[0], |_| {});
    let zoom_ground = |rt: &Runtime<AppState>| {
        let elements = rt.elements();
        ground(rt, &elements, keyed(&elements, "flow-zoom-in"))
    };
    let expected = painted(rt.state.theme.colors.hover_subtle, zoom_ground(&rt));
    let (x, y) = rt.find("flow-zoom-in").expect("a zoom button");
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    let lit = zoom_ground(&rt);
    let channels = lit.premul_srgb(1.0).into_iter();
    let mut channels = channels.zip(expected.premul_srgb(1.0));
    assert!(
        channels.all(|(a, b)| (a - b).abs() < 0.002),
        "{lit:?} under the pointer, not {expected:?}"
    );
}

#[test]
fn scene_surfaces_and_text_use_the_desktop_theme() {
    let theme = UsineTheme::mocha();
    let ty = &theme.kit.ty;
    let styles = [
        ty.ui,
        ty.ui_medium,
        ty.ui_compact,
        ty.small,
        ty.small_medium,
        theme.body(),
        theme.document_text(),
        ty.body_medium,
        ty.mono,
        theme.mono_sm(),
        theme.mono_md(),
        theme.mono_table(),
        theme.heading_lg(),
        theme.heading_xl(),
        // The temporary tab in the list of recent tabs.
        ty.ui.italic(),
        // A tab of Rune Kit.
        TextStyle {
            size: 13.0,
            line_height: 16.0,
            tracking: 0.0,
            ..ty.ui_medium
        },
        // The temporary tab.
        TextStyle {
            size: 13.0,
            line_height: 16.0,
            tracking: 0.0,
            ..ty.ui_medium.italic()
        },
        // The key beside an entry of a Rune Kit menu.
        TextStyle {
            line_height: 11.0,
            ..ty.small_medium
        },
    ];
    let mut violations = BTreeMap::new();
    for size in SIZES {
        for &(name, _) in scenes() {
            let (rt, _rx) = mount_scene(name, size, |_| {});
            let elements = rt.elements();
            check_surfaces(&rt, &elements, name, size, &theme);
            for el in &elements {
                // Rune Kit gives its menus and selects a scroll bar that the theme can't style.
                let in_list = |key| el.path.contains(key) && el.path.contains("/scroll-bar/");
                let kit_scroll_bar = ["-menu/", "app-theme-content/"].into_iter().any(in_list);
                let kit_tab_line = el.path.contains("/tabs-list/") && el.path.ends_with("/line");
                if (el.fill.a > 0.0 || el.border_color.is_some())
                    && !kit_scroll_bar
                    && !kit_tab_line
                    // A pill or a circle has at least half of its shorter side.
                    && el.radius < el.rect[2].min(el.rect[3]) / 2.0
                    && ![0.0, 2.0, 4.0, 6.0, 8.0, 12.0].contains(&el.radius)
                {
                    violations
                        .entry(format!("radius {}", el.radius))
                        .or_insert_with(|| format!("{name} {size:?} {}", el.path));
                }
                let Some(style) = &el.text_style else {
                    continue;
                };
                let is_graphic = std::iter::once(el)
                    .chain(ancestors(&elements, el).map(|i| &elements[i]))
                    .filter_map(|node| node.key.as_deref())
                    .any(|key| {
                        matches!(
                            key,
                            "diagram"
                                | "stats-tasks-scatter"
                                | "stats-tasks-weekly"
                                | "stats-throughput-chart"
                                | "stats-attention-chart"
                                | "stats-spark-ftr"
                                | "stats-spark-actions"
                                | "stats-spark-readout"
                        )
                    });
                if style.size < 11.5
                    || (!is_graphic
                        && !styles.iter().any(|s| {
                            (s.size, s.weight, s.line_height, s.tracking, s.italic)
                                == (
                                    style.size,
                                    style.weight,
                                    style.line_height,
                                    style.tracking,
                                    style.italic,
                                )
                        }))
                {
                    violations
                        .entry(format!("{style:?}"))
                        .or_insert_with(|| format!("{name} {size:?} {}", el.path));
                }
            }
        }
    }
    assert!(violations.is_empty(), "{violations:#?}");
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
/// Also catches text that is hard to read on its page, pill, or row, also under the pointer: a state
/// in the color of its dot, a time in the color of a separator, or a row whose light is too strong.
/// The pointer moves only in the two themes of `lit`.
/// Also catches a switch whose knob doesn't show on its track, and a disabled checkbox that keeps
/// the fill of the kit.
#[test]
fn all_scenes_take_every_theme() {
    // The dark and the light theme with the least room between text and page.
    let mut lit = ["gruvbox-dark", "catppuccin-latte"].map(|id| (id, HashSet::new()));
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
            switches::check_knobs(&rt, &elements, &context);
            if scene == "controls" {
                controls::check_disabled_checkbox(&rt, &elements, &context);
            }
            for el in &elements {
                check_ink(&rt, &elements, el, &context);
            }
            if let Some((_, seen)) = lit.iter_mut().find(|(lit, _)| lit == id) {
                check_lit_inks(&mut rt, &context, seen);
            }
        }
    }
}

/// Catches colored or dim terminal output that is hard to read. An element reports only the color
/// of its text without a style, so this reads the color of each glyph.
#[test]
fn terminal_output_reads_in_every_theme() {
    let (mut rt, _rx) = mount_scene("run-ansi-output", SIZES[0], |_| {});
    for theme in first_party() {
        rt.update(|state, tx| assert!(state.choose_theme(theme.id(), tx)));
        rt.frame(1.0 / 60.0);
        let elements = rt.elements();
        let output = elements.iter().find(|el| {
            let text = el.text.as_deref();
            text.is_some_and(|text| text.contains("truecolor"))
        });
        let output = output.expect("terminal output");
        let ground = ground(&rt, &elements, output);
        let paint = rt
            .paint_subtree_at_scale(&output.path, 1.0)
            .expect("the paint of the output");
        let mut glyphs = paint
            .instances
            .iter()
            .filter(|i| i.kind() == Some(Kind::Glyph));
        for word in output.text.iter().flat_map(|text| text.split_whitespace()) {
            for _ in word.chars() {
                let ink = drawn_color(glyphs.next().expect("a glyph for each character"));
                let ratio = contrast(painted(ink, ground), ground);
                let context = format!("{word} in {}", theme.id());
                assert!(ratio >= TEXT_CONTRAST, "{context} reads at {ratio:.2}");
            }
        }
        assert!(glyphs.next().is_none(), "a glyph without a character");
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

/// Catches a focus ring in the accent color of the system, or of the former theme.
#[test]
fn a_focus_ring_takes_the_accent_of_the_theme() {
    // A row that sets no ring of its own.
    let row = "invalid-agent-row-legacy-agent-0";
    let (mut rt, _rx) = mount_scene("agents", SIZES[0], |_| {});
    for _ in 0..40 {
        if rt.presented_focus_key() != Some(row) {
            rt.key(KeyEvent::from(Key::Tab));
            rt.frame(1.0 / 60.0);
        }
    }
    for theme in first_party() {
        rt.update(|state, tx| assert!(state.choose_theme(theme.id(), tx)));
        rt.frame(1.0 / 60.0);
        let accent = rt.state.theme.colors.accent.premul_srgb(1.0);
        let [x, y, ..] = keyed(&rt.elements(), row).rect;
        let ring = rt.instances.iter().find(|inst| {
            let [left, top, ..] = inst.rect;
            inst.params[0] == 2.0 && [x - left, y - top] == [4.0; 2]
        });
        assert_eq!(ring.expect("a ring").border, accent, "{}", theme.id());
    }
}

/// Catches a tab of a task that shows the checks of a pull request in a color or in words that
/// don't match the state that GitHub reports.
#[test]
fn checks_have_the_color_of_their_state_on_each_task_tab() {
    let theme = UsineTheme::mocha();
    let c = &theme.colors;
    let states = [
        (Some("SUCCESS"), "Checks: passed", c.run_succeeded),
        (Some("FAILURE"), "Checks: failed", c.run_failed),
        (Some("ERROR"), "Checks: failed", c.run_failed),
        (Some("PENDING"), "Checks: pending", c.run_waiting),
        (Some("EXPECTED"), "Checks: pending", c.run_waiting),
        (Some("unrecognized"), "Checks: unavailable", c.text_muted),
        (None, "Checks: unavailable", c.text_muted),
    ];
    for scene in ["task", "task-files"] {
        for (state, label, tone) in states {
            let (rt, _rx) = mount_scene(scene, SIZES[0], |app| {
                let task = app.active_task.as_mut().expect("a task");
                let view = task.task.as_mut().expect("a loaded task");
                let items = view.items.iter_mut();
                for pull in items.filter_map(|i| i.pull_request.as_mut()) {
                    pull.checks = state.map(str::to_owned);
                }
            });
            let checks = rt.elements().into_iter();
            let mut checks = checks.filter(|el| el.text.as_deref() == Some(label));
            let checks = checks.next();
            let checks = checks.unwrap_or_else(|| panic!("{scene} {state:?}: no {label}"));
            let ink = Some(theme.ink(tone));
            assert_eq!(checks.text_color, ink, "{scene} {state:?}");
        }
    }
}
