//! Comprehensive layout-bounds regression suite across all registered debug scenes at standard
//! (`1360x860`) and narrow (`960x620`, `900x620`) viewports, plus long-text stress scenarios
//! (`-next.*` versions, long repo/branch/loop names, long file paths, armed confirmations, and
//! minimum sidebar widths) (`#1769`).

mod smallest_window;

use std::collections::HashMap;
use std::path::PathBuf;

use rune::render::Kind;
use rune::rune_json::Value;
use rune::{Cx, El, ElementInfo, Env, Runtime, ScrollSpec, col, el, text};
use tokio::sync::mpsc;
use usine_rune_core::api::types::{BoardLaneView, ItemEntryView, PermissionScope};
use usine_rune_core::commands::{AppCommand, ServerPhase, TokenView};
use usine_rune_core::updater::{InstallSource, UpdaterStatus};
use usine_rune_core::version_gate::{UpdateChannel, VersionGateState};

use crate::state::{AppState, MenuAnchor, scenes};
use crate::ui::live_clock::poll_live_timers;
use crate::ui::tests_design::keyed;
use crate::ui::{on_key, view};

const VIEWPORTS: &[(f32, f32)] = &[(1360.0, 860.0), (960.0, 620.0), (900.0, 620.0)];

const INTERACTIVE_ROLES: &[&str] = &[
    "button",
    "default-button",
    "tab",
    "switch",
    "check-box",
    "combo-box",
    "editable-combo-box",
    "text-input",
    "multiline-text-input",
    "search-input",
    "password-input",
    "radio-button",
    "slider",
    "spin-button",
    "menu-item",
];

pub(crate) fn mount_scene(
    scene_name: &str,
    size: (f32, f32),
    mutate: impl FnOnce(&mut AppState),
) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-layout-test"), Some(tx));
    let (_, setup_fn) = scenes()
        .iter()
        .find(|(name, _)| *name == scene_name)
        .unwrap_or_else(|| panic!("scene `{scene_name}` should exist"));
    setup_fn(&mut state);
    mutate(&mut state);

    let mut rt = Runtime::new(state, view, size, Env::new(true, 1.0));
    rt.set_paint_keep_strict(true);
    rt.on_key = Some(on_key);
    rt.set_modifier_keys(true);
    rt.poll = Some(poll_live_timers);
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    (rt, rx)
}

/// The node of the element `key` in the accessibility tree under `node`.
pub(crate) fn find_node<'a>(node: &'a Value, key: &str) -> Option<&'a Value> {
    if node["key"] == key {
        return Some(node);
    }
    let mut children = node["children"].as_array()?.iter();
    children.find_map(|child| find_node(child, key))
}

/// The accessibility node of the element `key`.
pub(crate) fn accessibility_node(rt: &Runtime<AppState>, key: &str) -> Value {
    let tree = rt.accessibility_json();
    let node = find_node(&tree, key).unwrap_or_else(|| panic!("missing {key}"));
    node.clone()
}

/// The texts right above the field `key` that start at its left edge, on screen or not.
pub(crate) fn texts_above<'a>(
    elements: &'a [ElementInfo],
    key: &str,
) -> impl Iterator<Item = &'a ElementInfo> {
    let [x, y, ..] = keyed(elements, key).rect;
    elements.iter().filter(move |e| {
        let gap = y - (e.rect[1] + e.rect[3]);
        e.text.is_some() && (0.0..=8.0).contains(&gap) && (e.rect[0] - x).abs() < 1.0
    })
}

/// Checks that the text `label` is on screen right above the field `key`.
pub(crate) fn assert_label_above(rt: &Runtime<AppState>, key: &str, label: &str) {
    let elements = rt.elements();
    let mut texts = texts_above(&elements, key);
    assert!(
        texts.any(|e| {
            e.text.as_deref() == Some(label) && e.visible[2] > 0.0 && e.visible[3] > 0.0
        }),
        "no label {label:?} above {key}"
    );
}

fn collect_unlabeled_interactive(node: &Value, path: &mut Vec<String>, out: &mut Vec<String>) {
    let role = node.get("role").and_then(Value::as_str).unwrap_or("");
    let key = node.get("key").and_then(Value::as_str).unwrap_or("");
    path.push(if key.is_empty() {
        role.to_owned()
    } else {
        format!("{role}#{key}")
    });
    if INTERACTIVE_ROLES.contains(&role) {
        let name = node
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if name.is_empty() {
            out.push(format!("{} (role={role}, key={key:?})", path.join(" > ")));
        }
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for child in children {
            collect_unlabeled_interactive(child, path, out);
        }
    }
    path.pop();
}

fn is_freeform_pan_viewport(el: &ElementInfo) -> bool {
    el.key
        .as_deref()
        // The drawing of a logo can have empty space around it, which its box cuts off.
        .is_some_and(|k| {
            matches!(k, "loops-canvas-viewport" | "mark-crop") || k.starts_with("flow-viewport-")
        })
}

fn has_horizontal_scroll_ancestor(elements: &[ElementInfo], mut idx: usize) -> bool {
    while let Some(parent_idx) = elements[idx].parent {
        let p = &elements[parent_idx];
        if p.scroll_axes[0] || is_freeform_pan_viewport(p) {
            return true;
        }
        idx = parent_idx;
    }
    false
}

fn has_vertical_scroll_ancestor(elements: &[ElementInfo], mut idx: usize) -> bool {
    while let Some(parent_idx) = elements[idx].parent {
        let p = &elements[parent_idx];
        if p.scroll_axes[1] || is_freeform_pan_viewport(p) {
            return true;
        }
        idx = parent_idx;
    }
    false
}

fn owning_dialog_ancestor_x(elements: &[ElementInfo], mut idx: usize) -> Option<&ElementInfo> {
    while let Some(parent_idx) = elements[idx].parent {
        let p = &elements[parent_idx];
        if p.scroll_axes[0] {
            return None;
        }
        if p.role == "dialog" {
            return Some(p);
        }
        idx = parent_idx;
    }
    None
}

fn owning_dialog_ancestor_y(elements: &[ElementInfo], mut idx: usize) -> Option<&ElementInfo> {
    while let Some(parent_idx) = elements[idx].parent {
        let p = &elements[parent_idx];
        if p.scroll_axes[1] {
            return None;
        }
        if p.role == "dialog" {
            return Some(p);
        }
        idx = parent_idx;
    }
    None
}

fn owning_clipped_ancestor_x(elements: &[ElementInfo], mut idx: usize) -> Option<&ElementInfo> {
    while let Some(parent_idx) = elements[idx].parent {
        let p = &elements[parent_idx];
        if p.scroll_axes[0] || is_freeform_pan_viewport(p) {
            return None;
        }
        if p.clips && p.rect[2] > 1.0 && !p.scroll_axes[1] {
            return Some(p);
        }
        idx = parent_idx;
    }
    None
}

fn owning_clipped_ancestor_y(elements: &[ElementInfo], mut idx: usize) -> Option<&ElementInfo> {
    while let Some(parent_idx) = elements[idx].parent {
        let p = &elements[parent_idx];
        if p.scroll_axes[1] || is_freeform_pan_viewport(p) {
            return None;
        }
        if p.clips && p.rect[3] > 1.0 && !p.scroll_axes[0] {
            return Some(p);
        }
        idx = parent_idx;
    }
    None
}

/// From this window width, the document header has room for all of its items.
const ROOMY_WIDTH: f32 = 1360.0;

/// The document header wraps what doesn't fit below its clip, so that it drops out whole.
fn dropped_from_document_header(elements: &[ElementInfo], el: &ElementInfo) -> bool {
    std::iter::successors(el.parent, |&i| elements[i].parent)
        .any(|i| elements[i].key.as_deref() == Some("document-identity"))
}

fn find_dialog_rect(rt: &Runtime<AppState>) -> [f32; 4] {
    rt.elements()
        .into_iter()
        .find(|e| e.role == "dialog" && is_visible_element(e))
        .expect("visible dialog element")
        .rect
}

fn is_visible_element(el: &ElementInfo) -> bool {
    !el.exiting && !el.virtual_extent && el.opacity > 0.01 && el.rect[2] > 0.5 && el.rect[3] > 0.5
}

/// Cards side by side with different heights.
fn uneven_cards(elements: &[ElementInfo]) -> Vec<String> {
    let is_card = |el: &&ElementInfo| {
        let framed = el.border_color.is_some() && el.fill.a > 0.0 && el.radius == 8.0;
        framed && is_visible_element(el) && el.parent.is_some()
    };
    let mut cards = HashMap::<_, &ElementInfo>::new();
    let mut uneven = Vec::new();
    for card in elements.iter().filter(is_card) {
        let [_, top, _, height] = card.rect;
        let first = cards.entry((card.parent, top.round() as i32));
        let first = first.or_insert(card);
        if (first.rect[3] - height).abs() > 0.5 {
            let (path, other) = (&card.path, first.rect[3]);
            uneven.push(format!("uneven cards: {height} beside {other}, {path}"));
        }
    }
    uneven
}

/// Rows of a list whose labels start at different places, because some have no mark.
fn ragged_rows(elements: &[ElementInfo]) -> Vec<String> {
    let mut lists = HashMap::<_, f32>::new();
    let mut ragged = Vec::new();
    for (index, row) in elements.iter().enumerate() {
        if row.role != "listitem" || !is_visible_element(row) {
            continue;
        }
        let inside = |el: &&ElementInfo| el.path.starts_with(&row.path);
        let text = |el: &&ElementInfo| el.text.is_some() && el.text == row.label;
        let after = elements[index + 1..].iter().take_while(inside);
        let content = after.clone().find(|el| el.rect[2] > row.rect[2] / 2.0);
        let (Some(content), Some(label)) = (content, after.clone().find(text)) else {
            continue;
        };
        let left = label.rect[0];
        let list = lists.entry((row.parent, content.rect[0].round() as i32));
        let first = *list.or_insert(left);
        if (first - left).abs() > 0.5 {
            ragged.push(format!("ragged list: {left} after {first}, {}", row.path));
        }
    }
    ragged
}

fn collect_layout_violations(elements: &[ElementInfo], vw: f32, vh: f32) -> Vec<String> {
    let mut violations = uneven_cards(elements);
    violations.extend(ragged_rows(elements));
    let eps = 2.0_f32;

    for (idx, el) in elements.iter().enumerate() {
        if !is_visible_element(el) {
            continue;
        }

        let in_h_scroll = has_horizontal_scroll_ancestor(elements, idx);
        let in_v_scroll = has_vertical_scroll_ancestor(elements, idx);

        // Skip elements scrolled completely outside a scroll viewport on its scrolling axis,
        // without masking elements clipped by fixed non-scrollable containers.
        if (el.visible[2] <= 0.0 && in_h_scroll) || (el.visible[3] <= 0.0 && in_v_scroll) {
            continue;
        }
        if vw < ROOMY_WIDTH && el.visible[3] <= 0.0 && dropped_from_document_header(elements, el) {
            continue;
        }

        let left = el.rect[0];
        let right = el.rect[0] + el.rect[2];
        let top = el.rect[1];
        let bottom = el.rect[1] + el.rect[3];

        // Rune cuts a live text at the edges of its box. Any other text runs on over its neighbors.
        if let Some([text_w, _]) = el.text_size
            && !el.truncate
            && !el.wrap
            && text_w * el.scale > el.rect[2] - el.inset[0] - el.inset[2] + 0.5
        {
            violations.push(format!(
                "box-text overflow: key={:?} text={:?} text_w={text_w} rect={:?} path={}",
                el.key, el.text, el.rect, el.path
            ));
        }

        if !in_h_scroll {
            // A child that is wider than its parent on both sides has a negative margin on purpose.
            if let Some(parent) = el.parent.map(|i| &elements[i]) {
                let (p_left, p_right) = (parent.rect[0], parent.rect[0] + parent.rect[2]);
                if left >= p_left - 0.5 && right > p_right + 0.5 {
                    violations.push(format!(
                        "parent-x overflow: key={:?} role={} rect={:?} > parent key={:?} rect={:?} path={}",
                        el.key, el.role, el.rect, parent.key, parent.rect, el.path
                    ));
                }
            }
            if el.visible[2] <= 0.0 {
                violations.push(format!(
                    "clipped-x without horizontal scroll ancestor: key={:?} role={} rect={:?} visible={:?} text={:?}",
                    el.key, el.role, el.rect, el.visible, el.text
                ));
            }
            if left < -eps || right > vw + eps {
                violations.push(format!(
                    "window-x overflow: key={:?} role={} rect={:?} text={:?} path={}",
                    el.key, el.role, el.rect, el.text, el.path
                ));
            }

            if let Some(dialog) = owning_dialog_ancestor_x(elements, idx) {
                let d_left = dialog.rect[0];
                let d_right = dialog.rect[0] + dialog.rect[2];
                if left < d_left - eps || right > d_right + eps {
                    violations.push(format!(
                        "dialog-x overflow: key={:?} role={} rect={:?} dialog={:?} text={:?}",
                        el.key, el.role, el.rect, dialog.rect, el.text
                    ));
                }
                if let Some(ts) = el.text_size
                    && !el.truncate
                    && !el.wrap
                    && left + ts[0] > d_right + eps
                {
                    violations.push(format!(
                        "dialog-text overflow: key={:?} text={:?} text_w={} left={} d_right={}",
                        el.key, el.text, ts[0], left, d_right
                    ));
                }
            }

            if let Some(clip_parent) = owning_clipped_ancestor_x(elements, idx) {
                let c_right = clip_parent.rect[0] + clip_parent.rect[2];
                if right > c_right + eps {
                    violations.push(format!(
                        "card-clip-x overflow: child key={:?} text={:?} rect={:?} > clip parent key={:?} rect={:?}",
                        el.key, el.text, el.rect, clip_parent.key, clip_parent.rect
                    ));
                }
            }

            if let Some(ts) = el.text_size
                && !el.truncate
                && !el.wrap
                && left + ts[0] > vw + eps
            {
                violations.push(format!(
                    "window-text overflow: key={:?} text={:?} text_w={} left={} vw={}",
                    el.key, el.text, ts[0], left, vw
                ));
            }
        }

        if !in_v_scroll {
            if el.visible[3] <= 0.0 {
                violations.push(format!(
                    "clipped-y without vertical scroll ancestor: key={:?} role={} rect={:?} visible={:?} text={:?}",
                    el.key, el.role, el.rect, el.visible, el.text
                ));
            }
            if top < -eps || bottom > vh + eps {
                violations.push(format!(
                    "window-y overflow: key={:?} role={} rect={:?} vh={} text={:?} path={}",
                    el.key, el.role, el.rect, vh, el.text, el.path
                ));
            }

            if let Some(dialog) = owning_dialog_ancestor_y(elements, idx) {
                let d_top = dialog.rect[1];
                let d_bottom = dialog.rect[1] + dialog.rect[3];
                if top < d_top - eps || bottom > d_bottom + eps {
                    violations.push(format!(
                        "dialog-y overflow: key={:?} role={} rect={:?} dialog={:?} text={:?}",
                        el.key, el.role, el.rect, dialog.rect, el.text
                    ));
                }
            }

            if let Some(clip_parent) = owning_clipped_ancestor_y(elements, idx) {
                let c_top = clip_parent.rect[1];
                let c_bottom = clip_parent.rect[1] + clip_parent.rect[3];
                if top < c_top - eps || bottom > c_bottom + eps {
                    violations.push(format!(
                        "card-clip-y overflow: child key={:?} text={:?} rect={:?} > clip parent key={:?} rect={:?}",
                        el.key, el.text, el.rect, clip_parent.key, clip_parent.rect
                    ));
                }
            }
        }
    }

    // Sibling text overlap check within table headers and data rows (catches crushed-column collisions).
    let mut by_parent: std::collections::HashMap<usize, Vec<&ElementInfo>> =
        std::collections::HashMap::new();
    for el in elements {
        if !is_visible_element(el) || el.visible[2] <= 0.0 || el.visible[3] <= 0.0 {
            continue;
        }
        if let Some(p) = el.parent {
            by_parent.entry(p).or_default().push(el);
        }
    }
    for (parent_idx, kids) in by_parent {
        let parent = &elements[parent_idx];
        // Only check horizontal rows (multiple children placed side-by-side in a row),
        // skipping free-form canvas/diagram/chart containers where coordinates are intentional.
        if parent.key.as_deref().is_some_and(|k| {
            k == "sidebar-pane"
                || k == "fit"
                || k.contains("canvas")
                || k.contains("diagram")
                || k.contains("chart")
                || k.contains("mermaid")
                || k.contains("spark")
                // A tab of Rune Kit draws its close button over the end of its title, which fades.
                || k == "pill" && parent.path.contains("/tabs-list/")
        }) || kids.len() < 2
        {
            continue;
        }
        // Skip rows where siblings share the exact same x (stacked overlays / absolute swap slots).
        for pair in kids.windows(2) {
            let (a, b) = (pair[0], pair[1]);
            if b.key.as_deref().is_some_and(|k| {
                k.contains("grip")
                    || k.contains("scroll-bar")
                    || k == "thumb"
                    || k.starts_with("hover:")
            }) {
                continue;
            }
            // Only compare adjacent siblings laid out horizontally on the same band.
            let same_band =
                (a.rect[1] - b.rect[1]).abs() < 4.0 && (a.rect[3] - b.rect[3]).abs() < 16.0;
            let ordered_lr = b.rect[0] > a.rect[0] + 1.0;
            if same_band && ordered_lr && a.rect[0] + a.rect[2] > b.rect[0] + eps {
                violations.push(format!(
                    "sibling-x overlap under parent {:?}: left={:?} ({:?}) overlaps right={:?} ({:?})",
                    parent.key, a.key, a.rect, b.key, b.rect
                ));
            }
        }
    }

    violations
}

fn assert_layout_invariants(rt: &Runtime<AppState>, vw: f32, vh: f32, context: &str) {
    assert_eq!(
        rt.paint_keep_mismatches(),
        0,
        "[{context}] strict PaintKeep mismatches detected"
    );
    assert!(
        rt.live_only_warnings().is_empty(),
        "[{context}] live_only warnings: {:?}",
        rt.live_only_warnings()
    );

    let a11y = rt.accessibility_json();
    let mut path = Vec::new();
    let mut unlabeled = Vec::new();
    collect_unlabeled_interactive(&a11y, &mut path, &mut unlabeled);
    assert!(
        unlabeled.is_empty(),
        "[{context}] unlabeled interactive controls: {unlabeled:?}"
    );

    let elements = rt.elements();
    let violations = collect_layout_violations(&elements, vw, vh);
    assert!(
        violations.is_empty(),
        "[{context}] layout overflow violation(s) at viewport {vw}x{vh}:\n{}",
        violations.join("\n")
    );
}

/// Checks that nothing in the table row `key` runs into the cell beside it. The scenes don't check
/// this, because a table scrolls sideways.
fn assert_cells_hold_their_content(rt: &Runtime<AppState>, key: &str) {
    let elements = rt.elements();
    let row = elements.iter().position(|e| e.key.as_deref() == Some(key));
    let row = Some(row.unwrap_or_else(|| panic!("missing {key}")));
    for cell in elements.iter().filter(|e| e.parent == row) {
        let [left, _, width, _] = cell.rect;
        let inside = format!("{}/", cell.path);
        for el in elements.iter().filter(|e| e.path.starts_with(&inside)) {
            let [x, _, w, _] = el.rect;
            assert!(
                x >= left - 0.5 && x + w <= left + width + 0.5,
                "{:?} {:?} runs out of its cell {:?} in {key}",
                el.key.as_ref().or(el.text.as_ref()),
                el.rect,
                cell.rect
            );
        }
    }
}

#[test]
fn all_debug_scenes_fit_without_overflow_at_standard_and_narrow_viewports() {
    let list = scenes();

    for &(scene_name, _) in list {
        for &(vw, vh) in VIEWPORTS {
            let (rt, _rx) = mount_scene(scene_name, (vw, vh), |_| {});
            let context = format!("{scene_name}@{vw}x{vh}");
            for el in rt.elements() {
                if let Some(style) = &el.text_style {
                    assert!(
                        style.size >= 11.5,
                        "[{context}] text below 11.5 points: {style:?} in {}",
                        el.path
                    );
                }
            }
            // No pointer opens a menu on a row that is below the edge of the window.
            let menu = rt.state.row_menu.as_ref().map(|menu| &menu.at);
            if matches!(menu, Some(MenuAnchor::Row { at, .. }) if at.y > vh) {
                continue;
            }
            // Nor one on a select there.
            let mut lists = rt.state.entity_editor.value_lists.iter();
            let open = lists.find(|(_, list)| list.is_open());
            let select = open.and_then(|(key, _)| rt.presented(&format!("{key}-trigger")));
            if select.is_some_and(|(rect, ..)| rect[1] > vh) {
                continue;
            }
            assert_layout_invariants(&rt, vw, vh, &context);
        }
    }
}

/// Catches an empty board whose card runs into the right margin of the page, or fills its height.
#[test]
fn the_card_of_an_empty_board_fits_its_contents_and_the_page_margins() {
    let (rt, _rx) = mount_scene("board-empty", (1360.0, 860.0), |_| {});
    let page = rt.presented("board-page").expect("board page").0;
    let card = rt.presented("empty-state").expect("empty state").0;
    assert_eq!(card[0] - page[0], 24.0);
    assert_eq!(page[0] + page[2] - card[0] - card[2], 24.0);
    assert!(card[3] < 200.0, "{card:?}");
}

/// Catches a running clock that loses characters when its text outgrows the width that the clock had
/// at first.
#[test]
fn a_clock_that_grows_keeps_every_character() {
    const STARTED_MS: i64 = 1_796_765_760_000;
    let hours = |hours: i64| Some(STARTED_MS + hours * 3_600_000);
    let (mut rt, _rx) = mount_scene("run", (1360.0, 860.0), |s| {
        s.deterministic_now_ms = hours(2)
    });
    rt.state.deterministic_now_ms = hours(1_500);
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    let mut texts = rt.elements().into_iter().filter_map(|e| e.text);
    assert!(texts.any(|text| text.starts_with("1500h")));
    assert_layout_invariants(&rt, 1360.0, 860.0, "run");
}

#[test]
fn stress_long_next_versions_in_updates_modal_sidebar_and_version_gate() {
    let long_next = "0.10.1-next.1042.gabcdef1234.1.1";

    // 1. Updates modal Downloading + minimum sidebar width (188px).
    for &(vw, vh) in &[(900.0, 620.0), (960.0, 620.0)] {
        let (rt, _rx) = mount_scene("desktop-updates", (vw, vh), |s| {
            s.sidebar.set_width(188.0);
            s.server.member_login = Some("very-long-operator-github-login-name".to_owned());
            s.server.remote_origin =
                Some("usine-staging-eu-central-1.internal.example.com".to_owned());
            s.updater.current_version = long_next.to_owned();
            s.updater.active_channel = UpdateChannel::Next;
            s.updater.install_source = InstallSource::DirectAutoUpdate;
            s.updater.status = UpdaterStatus::Downloading {
                version: long_next.to_owned(),
                downloaded_bytes: 18 * 1024 * 1024,
                total_bytes: 42 * 1024 * 1024,
            };
            s.updates_modal_open = true;
        });
        assert_layout_invariants(
            &rt,
            vw,
            vh,
            &format!("updates-downloading-min-sidebar@{vw}x{vh}"),
        );
        let dialog_rect = find_dialog_rect(&rt);
        let progress_rect = rt
            .presented("updates-download-progress")
            .expect("progress bar")
            .0;
        assert!(
            progress_rect[0] + progress_rect[2] <= dialog_rect[0] + dialog_rect[2] + 1.0,
            "downloading progress bar overflowed updates modal"
        );
        for (sb_key, bounds) in [
            ("sidebar-brand", "sidebar"),
            ("sidebar-account", "sidebar-pane"),
        ] {
            let sb_rect = rt.presented(bounds).expect(bounds).0;
            let r = rt.presented(sb_key).expect(sb_key).0;
            assert!(
                r[0] + r[2] <= sb_rect[0] + sb_rect[2] + 1.5,
                "`{sb_key}` ({r:?}) overflowed min-width sidebar ({sb_rect:?})"
            );
        }
    }

    // 2. Version mismatch Next-on-Stable & Server-older with long -next.* strings.
    for scene in [
        "version-mismatch-channel",
        "version-mismatch-server-older",
        "version-mismatch-next-on-stable",
    ] {
        let (rt, _rx) = mount_scene(scene, (900.0, 620.0), |s| {
            s.version_gate = VersionGateState::Mismatched {
                server: long_next.to_owned(),
                client: "0.10.1-next.1045.g9876543210.1.1".to_owned(),
            };
        });
        assert_layout_invariants(&rt, 900.0, 620.0, &format!("stress-{scene}@900x620"));
    }
}

#[test]
fn stress_narrow_tables_long_names_paths_and_armed_confirmations() {
    // 1. Tasks table at 900x620 must never crush Task title to 0px.
    let (rt, _rx) = mount_scene("tasks", (900.0, 620.0), |s| {
        for proj in s.projects_full.values_mut() {
            for lane in &mut proj.board.lanes {
                let items = match lane {
                    BoardLaneView::WritableBoardLane { items, .. }
                    | BoardLaneView::ReadOnlyBoardLane { items, .. } => items,
                };
                for item in items {
                    item.title = "Implement deterministic end-to-end orchestration across distributed sandboxes with long suffix".to_owned();
                    item.repository =
                        "very-long-org-name/extremely-long-repository-service".to_owned();
                }
            }
        }
    });
    assert_layout_invariants(&rt, 900.0, 620.0, "stress-tasks@900x620");
    let task_head_text = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref() == Some("Task"))
        .expect("Task header text");
    assert!(
        task_head_text.rect[2] >= 180.0,
        "Task column was crushed to {}px at 900x620",
        task_head_text.rect[2]
    );

    // 2. Overview stalled Reason and recent runs Item must not crush at 900x620.
    let (rt, _rx) = mount_scene("overview", (900.0, 620.0), |_| {});
    assert_layout_invariants(&rt, 900.0, 620.0, "stress-overview@900x620");
    if let Some(reason_el) = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref() == Some("Reason"))
    {
        assert!(
            reason_el.rect[2] >= 140.0,
            "Overview Stalled Reason column was crushed to {}px at 900x620",
            reason_el.rect[2]
        );
    }

    // 3. Task detail with long review comment file path at 900x620.
    let (rt, _rx) = mount_scene("task", (900.0, 620.0), |s| {
        if let Some(ts) = s.active_task.as_mut()
            && let Some(item) = ts.item.as_mut()
        {
            item.entries.push(ItemEntryView {
                entry: 99,
                kind: "review_comment".to_owned(),
                author: Some("long-reviewer-login".to_owned()),
                at: Some("2026-12-10T17:45:00Z".to_owned()),
                text: "Check bounds handling on deeply nested path.".to_owned(),
                state: Some("COMMENTED".to_owned()),
                path: Some(
                    "packages/orchestrator/src/internal/reconciliation/supervisors/very_long_nested_module_file_name.ts"
                        .to_owned(),
                ),
                offset: 0,
                length: 45,
            });
        }
    });
    assert_layout_invariants(&rt, 900.0, 620.0, "stress-task-long-path@900x620");

    // 4. Loops list with long loop name, long condition, and dirty header at 900x620.
    let (rt, _rx) = mount_scene("loops-list", (900.0, 620.0), |s| {
        if let Some(cfg) = s.configuration.as_mut()
            && let Some(lp) = cfg.loops.first_mut()
        {
            lp.name = "core/extremely-long-loop-identifier-for-end-to-end-verification".to_owned();
            lp.condition = Some(
                "issue.labels.includes('ready-for-implementation') && !issue.labels.includes('blocked-on-external-review') && pull.checks.allPassing()"
                    .to_owned(),
            );
        }
        s.loops_ui.save_summary = Some("Saved 2 changes to configuration".to_owned());
    });
    assert_layout_invariants(&rt, 900.0, 620.0, "stress-loops-list@900x620");

    // 5. Members armed remove confirmation beside one wide binding chip.
    for &(vw, vh) in VIEWPORTS {
        let (rt, _rx) = mount_scene("members", (vw, vh), |s| {
            s.members_ui.confirm_remove = Some(1002);
            let bindings = &mut s.configuration.as_mut().expect("configuration").bindings;
            let kept = bindings.iter().position(|b| b.member == 1002);
            let mut binding = bindings.remove(kept.expect("binding"));
            binding.role = "maintainer".to_owned();
            binding.scope = PermissionScope::Project {
                project: "platform-services".to_owned(),
            };
            bindings.retain(|b| b.member != 1002);
            bindings.push(binding);
        });
        assert_layout_invariants(&rt, vw, vh, &format!("stress-members-armed@{vw}x{vh}"));
        assert!(rt.find("member-remove-1002-confirm").is_some());
        assert_cells_hold_their_content(&rt, "member-row-1002");
    }

    // 6. Project access armed standing grant revoke, by a member whose login doesn't fit.
    for &(vw, vh) in VIEWPORTS {
        let (rt, _rx) = mount_scene("project-access", (vw, vh), |s| {
            let grant = &mut s.access_ui.grants[0];
            grant.member.login = "release-bot-east".to_owned();
            s.access_ui.confirm_revoke_grant = Some(grant.id.clone());
        });
        let context = format!("stress-project-access-armed@{vw}x{vh}");
        assert_layout_invariants(&rt, vw, vh, &context);
        assert!(rt.find("grant-revoke-grant-core-approve-confirm").is_some());
        for row in ["grant-core-approve", "grant-core-retry"] {
            assert_cells_hold_their_content(&rt, &format!("access-grant-row-{row}"));
        }
        let elements = rt.elements();
        let mut texts = elements.iter();
        let login = texts.find(|e| e.text.as_deref() == Some("release-bot-east"));
        let login = login.expect("login");
        assert!(!login.text_cut || login.help == login.text, "{context}");
    }

    // 7. Remote sign-out confirmation dialog: all 3 buttons fit cleanly inside dialog without clipping or overlap.
    let (rt, _rx) = mount_scene("overview", (900.0, 620.0), |s| {
        s.server.remote_origin = Some("prod.usine.example.com".to_owned());
        s.current_device_token = Some(TokenView {
            id: "tok-1".to_owned(),
            name: "usine desktop on macbook-pro-16-m4-max".to_owned(),
            created_at: 1_796_000_000_000,
            last_used_at: Some(1_796_920_000_000),
            kind: "device".to_owned(),
            scopes: Vec::new(),
            operations: None,
            plugin_operations: Vec::new(),
            unknown_operations: None,
            expires_at: None,
        });
        s.sign_out_confirm_open = true;
    });
    assert_layout_invariants(&rt, 900.0, 620.0, "stress-remote-sign-out-dialog@900x620");
    let dialog_rect = find_dialog_rect(&rt);
    let cancel_r = rt.presented("sign-out-cancel-btn").expect("cancel btn").0;
    let local_r = rt
        .presented("sign-out-local-btn")
        .expect("disconnect btn")
        .0;
    let confirm_r = rt.presented("sign-out-confirm-btn").expect("revoke btn").0;
    for (name, r) in [
        ("cancel", cancel_r),
        ("disconnect", local_r),
        ("revoke", confirm_r),
    ] {
        assert!(
            r[0] >= dialog_rect[0] - 1.0 && r[0] + r[2] <= dialog_rect[0] + dialog_rect[2] + 1.0,
            "sign-out `{name}` button ({r:?}) clipped outside dialog ({dialog_rect:?})"
        );
    }
    // Buttons on the same row must not overlap horizontally.
    if (cancel_r[1] - local_r[1]).abs() < 4.0 {
        assert!(cancel_r[0] + cancel_r[2] <= local_r[0] + 0.5);
    }
    if (local_r[1] - confirm_r[1]).abs() < 4.0 {
        assert!(local_r[0] + local_r[2] <= confirm_r[0] + 0.5);
    }
}

#[test]
fn boot_remote_and_missing_local_server_use_accurate_primary_actions() {
    // 1. Remote boot error uses "Retry connection", never "Retry server".
    let (rt, _rx) = mount_scene("boot-error", (960.0, 620.0), |s| {
        s.server.remote_origin = Some("prod.usine.example.com".to_owned());
        s.server.url = Some("https://prod.usine.example.com".to_owned());
        s.server.error = Some("Connection refused.".to_owned());
    });
    assert_layout_invariants(&rt, 960.0, 620.0, "boot-remote-error@960x620");
    let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    assert!(
        texts.iter().any(|t| t == "Retry connection"),
        "remote boot error must label button Retry connection; got {texts:?}"
    );
    assert!(
        !texts
            .iter()
            .any(|t| t == "Retry server" || t == "Start server"),
        "remote boot screen must never say Retry server or Start server"
    );

    // 2. A remote instance that restarts offers only another connection: the app tries by itself.
    let (rt, _rx) = mount_scene("boot-reconnecting", (960.0, 620.0), |_| {});
    assert_layout_invariants(&rt, 960.0, 620.0, "boot-reconnecting@960x620");
    let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    for expected in [
        "Reconnecting to remote instance",
        "https://usine.example.com",
        "Connections…",
    ] {
        assert!(texts.iter().any(|t| t == expected), "{expected}: {texts:?}");
    }
    assert!(rt.find("boot-retry").is_none(), "{texts:?}");

    // 3. Remote idle uses "Connect".
    let (rt, _rx) = mount_scene("boot-error", (960.0, 620.0), |s| {
        s.server.phase = ServerPhase::Idle;
        s.server.remote_origin = Some("prod.usine.example.com".to_owned());
        s.server.url = Some("https://prod.usine.example.com".to_owned());
        s.server.error = None;
    });
    let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    assert!(
        texts.iter().any(|t| t == "Connect"),
        "remote idle boot screen must label button Connect; got {texts:?}"
    );

    // 4. Missing local @usine/server promotes Connections… ahead of Retry server.
    let (rt, _rx) = mount_scene("boot-error", (960.0, 620.0), |s| {
        s.server.remote_origin = None;
        s.server.error = Some(
            "Unable to locate a local @usine/server installation (v0.10.0). Connect to a remote instance or install @usine/server."
                .to_owned(),
        );
    });
    assert_layout_invariants(&rt, 960.0, 620.0, "boot-missing-server@960x620");
    let conn_rect = rt
        .presented("boot-connections-btn")
        .expect("connections btn")
        .0;
    let retry_rect = rt.presented("boot-retry").expect("retry btn").0;
    assert!(
        conn_rect[0] < retry_rect[0],
        "missing local server must promote Connections… ({conn_rect:?}) ahead of Retry server ({retry_rect:?})"
    );
}

#[test]
fn vertical_containment_catches_button_clipped_below_non_scrollable_dialog() {
    fn clipped_dialog_view(_state: &(), _cx: &mut Cx<()>) -> El {
        col().w_full().h_full().center().child(
            col()
                .key("fixed-dialog")
                .role("dialog")
                .w(400.0)
                .h(100.0)
                .clip_soft(0.0)
                .child(el().w_full().h(120.0).shrink_by(0.0))
                .child(
                    col()
                        .key("clipped-submit-btn")
                        .role("button")
                        .label("Submit")
                        .w(120.0)
                        .h(32.0)
                        .shrink_by(0.0)
                        .child(text("Submit")),
                ),
        )
    }

    fn scrollable_dialog_view(_state: &(), _cx: &mut Cx<()>) -> El {
        col().w_full().h_full().center().child(
            col()
                .key("scrollable-dialog")
                .role("dialog")
                .w(400.0)
                .h(100.0)
                .clip_soft(0.0)
                .child(
                    col()
                        .w_full()
                        .h_full()
                        .scroll(ScrollSpec {
                            stick_bottom: false,
                        })
                        .child(el().w_full().h(120.0).shrink_by(0.0))
                        .child(
                            col()
                                .key("scrolled-submit-btn")
                                .role("button")
                                .label("Submit")
                                .w(120.0)
                                .h(32.0)
                                .shrink_by(0.0)
                                .child(text("Submit")),
                        ),
                ),
        )
    }

    let mut clipped_rt = Runtime::new((), clipped_dialog_view, (900.0, 620.0), Env::new(true, 1.0));
    clipped_rt.frame(0.0);
    let violations = collect_layout_violations(&clipped_rt.elements(), 900.0, 620.0);
    assert!(
        violations.iter().any(|v| {
            v.contains("clipped-submit-btn")
                && (v.contains("dialog-y overflow")
                    || v.contains("clipped-y without vertical scroll ancestor"))
        }),
        "expected vertical clipping violation for button below fixed non-scrollable dialog; got: {violations:?}"
    );

    // Same layout inside a vertically scrollable dialog body must NOT be flagged as clipped.
    let mut scrollable_rt = Runtime::new(
        (),
        scrollable_dialog_view,
        (900.0, 620.0),
        Env::new(true, 1.0),
    );
    scrollable_rt.frame(0.0);
    let scroll_violations = collect_layout_violations(&scrollable_rt.elements(), 900.0, 620.0);
    assert!(
        scroll_violations.is_empty(),
        "legitimately scrollable dialog content must not trigger vertical clipping violations; got: {scroll_violations:?}"
    );
}

/// Catches a path, a hash, or a URL that runs past the edge of an alert.
#[test]
fn long_unbroken_text_stays_inside_alerts() {
    let path = format!("/home/usine/{}.ext4", "c0cc57b9704af56f".repeat(12));
    let banner = |state: &mut AppState| {
        state.push_toast(path.clone(), true);
        state.error_banner = Some(path.clone());
    };
    let (mut rt, _rx) = mount_scene("conversations-turn-failed", (900.0, 620.0), banner);
    for key in ["turn-failed-turn-1", "shell-error-banner", "toast-"] {
        let mut elements = rt.elements().into_iter();
        let alert = elements
            .find(|e| e.key.as_deref().is_some_and(|k| k.starts_with(key)))
            .expect(key);
        let paint = rt.paint_subtree_at_scale(&alert.path, 1.0).expect(key);
        let glyphs = paint
            .instances
            .iter()
            .filter(|i| i.kind() == Some(Kind::Glyph));
        let right = glyphs.map(|i| i.rect[0] + i.rect[2]).fold(0.0, f32::max);
        assert!(right > 0.0, "{key} has no text");
        assert!(right < alert.rect[2], "{key}: {right} of {}", alert.rect[2]);
    }
}

/// Catches a path, a hash, or a URL that runs past the edge of a supervisor's reply.
#[test]
fn long_unbroken_text_stays_inside_a_reply() {
    let path = format!("/home/usine/{}.ext4", "c0cc57b9704af56f".repeat(12));
    let reply = |state: &mut AppState| {
        let conversation = state.active_conversation.as_mut().expect("conversation");
        conversation.messages[1].body =
            serde_json::Value::String(format!("#139 could not mount {path}."));
    };
    let (mut rt, _rx) = mount_scene("conversations", (900.0, 620.0), reply);
    let mut elements = rt.elements().into_iter();
    let message = elements
        .find(|e| e.key.as_deref().is_some_and(|k| k.ends_with("-sup-turn-1")))
        .expect("reply");
    let paint = rt
        .paint_subtree_at_scale(&message.path, 1.0)
        .expect("paint");
    let glyphs = paint
        .instances
        .iter()
        .filter(|i| i.kind() == Some(Kind::Glyph));
    let right = glyphs.map(|i| i.rect[0] + i.rect[2]).fold(0.0, f32::max);
    assert!(right > 0.0, "the reply has no text");
    // A line that breaks inside a word can end exactly at the edge.
    assert!(
        right <= message.rect[2] + 0.5,
        "{right} of {}",
        message.rect[2]
    );
}
