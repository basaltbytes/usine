//! Page geometry, borders, and semantics across the registered desktop scenes.

use std::collections::BTreeMap;

use rune::motion_gate::{Sampler, check::paint::S_BORDER};
use rune::{ElementInfo, Pixels, Runtime};

use super::tests_layout::mount_scene;
use crate::state::{AppState, scenes};
use crate::theme::UsineTheme;

const SIZES: [(f32, f32); 2] = [(1360.0, 860.0), (960.0, 620.0)];

pub(super) fn keyed<'a>(elements: &'a [ElementInfo], key: &str) -> &'a ElementInfo {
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
            if gate_key(scene).is_some() {
                continue;
            }
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            let elements = rt.elements();
            let context = format!("{scene} {size:?}");
            let main = keyed(&elements, "main-pane");
            let toolbar = keyed(&elements, "toolbar");
            let mut title_top = bottom(toolbar) + 21.0;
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
            let titles: Vec<_> = elements
                .iter()
                .filter(|e| e.key.as_deref() == Some("page-title"))
                .collect();
            let split = matches!(scene, "conversations" | "conversations-read-only");
            assert_eq!(titles.len(), if split { 2 } else { 1 }, "{context}");
            for (idx, title) in titles.iter().enumerate() {
                let x = if idx == 0 {
                    main.rect[0] + 25.0
                } else {
                    let list = keyed(&elements, "conv-list-pane");
                    list.rect[0] + list.rect[2] + 24.0
                };
                assert_eq!(title.rect[0], x, "{context}");
                assert_eq!(title.rect[1], title_top, "{context}");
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
            if !split && scene != "conversations-empty" {
                let available: f32 = if size.0 == 1360.0 { 1067.0 } else { 667.0 };
                let width = match scene {
                    "agent-detail" | "worker-detail" | "instance-settings" | "project-settings" => {
                        available.min(920.0)
                    }
                    _ => available,
                };
                assert_eq!(header.rect[2], width, "{context}");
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
    let last_line = if matches!(scene, "task-loading" | "tasks-empty") {
        title
    } else {
        let subtitle = keyed(elements, "page-subtitle");
        assert_eq!(subtitle.rect[1], bottom(title) + 4.0, "{context}");
        subtitle
    };
    let statuses: Vec<_> = elements
        .iter()
        .filter(|e| e.key.as_deref() == Some("refresh-status"))
        .collect();
    if matches!(
        scene,
        "setup" | "conversations" | "conversations-read-only" | "conversations-empty"
    ) {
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
            assert_eq!(first.rect[1], bottom(header) + 20.0, "{context}");
        }
        "run" => {
            assert_eq!(title.text.as_deref(), Some("implement"));
            assert!(keyed(elements, "run-page-task-link").rect[1] >= bottom(title));
        }
        "tasks" => {
            let card = keyed(elements, "tasks-table");
            assert_eq!(card.rect[0], title.rect[0], "{context}");
            assert_eq!(card.rect[2], header.rect[2], "{context}");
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

pub(super) fn ancestors<'a>(
    elements: &'a [ElementInfo],
    el: &ElementInfo,
) -> impl Iterator<Item = usize> + 'a {
    std::iter::successors(el.parent, |&i| elements[i].parent)
}

fn edges([x, y, w, h]: [f32; 4]) -> [f32; 4] {
    [x, y, x + w, y + h]
}

fn overlaps(parent: &ElementInfo, child: &ElementInfo, side: usize) -> bool {
    let a = edges(parent.rect);
    let b = edges(child.rect);
    let axis = 1 - side % 2;
    (a[side] - b[side]).abs() <= 0.5
        && a[axis + 2].min(b[axis + 2]) - a[axis].max(b[axis]) >= parent.rect[axis + 2] / 2.0
}

#[test]
fn scene_borders_stay_visible_and_use_theme_colors() {
    for size in SIZES {
        for &(name, _) in scenes() {
            let (mut rt, _rx) = mount_scene(name, size, |_| {});
            let elements = rt.elements();
            let context = format!("{name} {size:?}");
            check_colors(&mut rt, &elements, &context);
            let mut covered = BTreeMap::<usize, [Option<&ElementInfo>; 4]>::new();
            for el in &elements {
                if el.key.as_deref() == Some("page-header")
                    && !ancestors(&elements, el).any(|i| elements[i].scroll_axes[1])
                {
                    // The full-width band contains the inset heading and any fixed controls.
                    let band = &elements[el.parent.expect("fixed header band")];
                    assert_eq!(band.inset[3], 20.0, "{context} {}", band.path);
                    assert!(
                        [band, el]
                            .iter()
                            .any(|e| e.border_color.is_some() && drawn_edges(&rt, e)[3]),
                        "{context} missing divider on {}",
                        el.path
                    );
                }
                if el.fill.a <= 0.0 {
                    continue;
                }
                for index in ancestors(&elements, el) {
                    let parent = &elements[index];
                    if parent.key.as_deref() == Some("page-container") {
                        assert!(
                            el.rect[0] != parent.rect[0] && el.rect[1] != parent.rect[1],
                            "{context} {} covers a shell divider",
                            el.path
                        );
                    }
                    if parent.border_color.is_some() && el.fill.a >= 0.1 {
                        check_top_corners(&mut rt, parent, el, &context);
                        for side in 0..4 {
                            if overlaps(parent, el, side) {
                                covered.entry(index).or_default()[side] = Some(el);
                            }
                        }
                    }
                }
            }
            for (index, children) in covered {
                check_edges(&mut rt, &elements[index], children, &context);
            }
        }
    }
}

fn drawn_radius(radius: f32, width: f32, height: f32) -> f32 {
    radius.min(width.min(height) / 2.0)
}

fn check_top_corners(
    rt: &mut Runtime<AppState>,
    parent: &ElementInfo,
    child: &ElementInfo,
    context: &str,
) {
    // Include fills on the edge and just inside the one-point border, allowing half a pixel.
    const NEAR_EDGE: f32 = 1.5;
    let [left, top, right, _] = edges(parent.rect);
    let [x, y, end, _] = edges(child.rect);
    let radius = drawn_radius(parent.radius, parent.rect[2], parent.rect[3]);
    let gaps = [x - left, right - end];
    if radius <= 1.0 || (y - top).abs() > NEAR_EDGE || gaps.iter().all(|gap| gap.abs() > NEAR_EDGE)
    {
        return;
    }

    // ElementInfo exposes only the top-left radius. Isolate the fill to inspect both corners.
    let paint = rt
        .paint_subtree_at_scale(&child.path, 1.0)
        .unwrap_or_else(|error| panic!("{context} {}: {error}", child.path));
    let fill = paint
        .instances
        .iter()
        .find(|i| i.params[1] == rune::render::KIND_RECT && i.fill[3] > 0.0)
        .unwrap_or_else(|| panic!("{context} missing fill for {}", child.path));
    for (corner, gap) in gaps.into_iter().enumerate() {
        if gap.abs() <= NEAR_EDGE {
            assert_eq!(
                drawn_radius(fill.radii[corner], child.rect[2], child.rect[3]),
                drawn_radius(parent.radius, child.rect[2], child.rect[3]),
                "{context} {} top corner {corner} inside {}",
                child.path,
                parent.path
            );
        }
    }
}

// ElementInfo reports a single color even for dividers. At the scene's 1x scale
// Rune stores per-side widths in the rectangle instance in top/right/bottom/left order.
fn drawn_edges(rt: &Runtime<AppState>, el: &ElementInfo) -> [bool; 4] {
    for inst in &rt.instances {
        if inst.params[1] == rune::render::KIND_RECT
            && inst.params[0] > 0.0
            && inst.uv != [0.0; 4]
            && inst
                .rect
                .iter()
                .zip(el.rect)
                .all(|(a, b)| (a - b).abs() <= 0.5)
        {
            let [top, right, bottom, left] = inst.uv;
            return [left, top, right, bottom].map(|w| w > 0.0);
        }
    }
    [true; 4]
}

fn check_edges(
    rt: &mut Runtime<AppState>,
    parent: &ElementInfo,
    children: [Option<&ElementInfo>; 4],
    context: &str,
) {
    let drawn = drawn_edges(rt, parent);
    if !(0..4).any(|i| drawn[i] && children[i].is_some()) {
        return;
    }
    let capture = rt.capture_subtree_pixels(&parent.path);
    let steps = capture
        .as_ref()
        .map(|pixels| edge_steps(pixels, parent.radius));
    for (side, child) in children.iter().enumerate() {
        let Some(child) = child else { continue };
        if !drawn[side] {
            continue;
        }
        let label = format!("{context} {} side {side} under {}", parent.path, child.path);
        match steps {
            Ok(steps) => {
                let reference = (0..4)
                    .filter(|&i| drawn[i] && children[i].is_none())
                    .map(|i| steps[i])
                    .reduce(f32::max);
                assert!(
                    reference.is_some_and(|step| step > 0.0 && steps[side] >= 0.8 * step),
                    "{label} luminance steps {steps:?} drawn {drawn:?}"
                );
            }
            Err(error) => {
                let gap = edges(child.rect)[side] - edges(parent.rect)[side];
                let inset = if side < 2 { gap } else { -gap };
                assert!(inset >= 1.0, "{label} inset {inset} ({error})");
            }
        }
    }
}

// Median contrast between the outermost pixel and its neighbor, away from rounded corners.
fn edge_steps(pixels: &Pixels, radius: f32) -> [f32; 4] {
    let (w, h) = pixels.size();
    assert!(
        w >= 2 && h >= 2,
        "border has no adjacent pixels ({w} × {h})"
    );
    let radius = drawn_radius(radius, w as f32, h as f32);
    let rgba = pixels.rgba();
    let luminance = |x: u32, y: u32| {
        let i = ((y * w + x) * 4) as usize;
        let [r, g, b, a] = [0, 1, 2, 3].map(|offset| f32::from(rgba[i + offset]));
        (0.2126 * r + 0.7152 * g + 0.0722 * b) * a / 255.0
    };
    [0, 1, 2, 3].map(|side| {
        let length = if side % 2 == 0 { h } else { w };
        let margin = (radius.ceil() as u32).min(length.saturating_sub(1) / 2);
        let mut steps: Vec<_> = (margin..length - margin)
            .map(|p| {
                let at = |depth| match side {
                    0 => luminance(depth, p),
                    1 => luminance(p, depth),
                    2 => luminance(w - 1 - depth, p),
                    _ => luminance(p, h - 1 - depth),
                };
                (at(0) - at(1)).abs()
            })
            .collect();
        let mid = steps.len() / 2;
        *steps.select_nth_unstable_by(mid, f32::total_cmp).1
    })
}

fn check_colors(rt: &mut Runtime<AppState>, elements: &[ElementInfo], context: &str) {
    let c = crate::theme::UsineColors::mocha();
    let borders = [
        c.border_subtle,
        c.border_input,
        c.border_strong,
        c.border_overlay,
    ];
    let tones = [
        c.mauve,
        c.run_active,
        c.run_waiting,
        c.needs_you,
        c.run_failed,
        c.run_succeeded,
        c.run_canceled,
        c.warning,
        c.sapphire,
        c.text,
        c.subtext0,
        c.subtext1,
    ];
    let mut sampler = None;
    for el in elements {
        let Some(color) = el.border_color else {
            continue;
        };
        if borders.contains(&color) || tones.iter().any(|tone| tone.alpha(0.34) == color) {
            continue;
        }
        assert!(
            tones.contains(&color),
            "{context} {} unexpected border {color:?}",
            el.path
        );
        // ElementInfo omits widths. The motion sampler records the painted width by path.
        let frame = sampler.get_or_insert_with(|| {
            let mut sample = Sampler::new(rt, 60.0);
            sample.frame(rt, false);
            sample.rec
        });
        let paint = frame
            .tracks
            .iter()
            .find(|t| t.path == el.path)
            .and_then(|t| t.paint_at(0))
            .expect("solid accent paint");
        assert_eq!(
            paint.sizes[S_BORDER], 2.0,
            "{context} {} solid accent",
            el.path
        );
    }
}

#[test]
fn task_from_card_shows_the_issue_heading_before_the_body_arrives() {
    let (rt, _) = mount_scene("task-from-card", SIZES[0], |_| {});
    let elements = rt.elements();
    let header = keyed(&elements, "page-header");
    let snapshot: Vec<_> = elements
        .iter()
        .filter(|e| e.path.starts_with(&header.path))
        .filter_map(|e| e.text.as_deref())
        .collect();
    for label in [
        "#142",
        "Stream SSE delta updates directly into active transcript",
        "Working",
        "Running",
        "runtime",
    ] {
        assert!(
            snapshot.contains(&label),
            "{label} missing from {snapshot:?}"
        );
    }
    assert!(
        elements
            .iter()
            .any(|e| e.text.as_deref() == Some("Issue #142"))
    );
    assert!(
        elements
            .iter()
            .any(|e| e.text.as_deref() == Some("Loading details…"))
    );
}

#[test]
fn table_elapsed_times_keep_their_width_when_digits_change() {
    let style = UsineTheme::mocha().body_sm();
    let width = |label: &str| rune::text::measure(label, &[], style, None).0;
    assert_eq!(width("1m 11s"), width("8m 08s"));
}

#[test]
fn table_headers_and_dividers_fill_their_cards() {
    let colors = UsineTheme::mocha().colors;
    for size in SIZES {
        for &(scene, _) in scenes() {
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            let elements = rt.elements();
            for (header_index, header) in elements.iter().enumerate() {
                let Some(prefix) = header
                    .key
                    .as_deref()
                    .and_then(|k| k.strip_suffix("-table-header"))
                else {
                    continue;
                };
                let context = format!("{scene} {size:?} {}", header.path);
                let key = format!("{prefix}-table");
                let card = ancestors(&elements, header)
                    .map(|i| &elements[i])
                    .find(|e| e.key.as_deref() == Some(&key))
                    .unwrap_or_else(|| panic!("{context} missing card"));
                assert_eq!(header.rect[3], 32.0, "{context}");
                assert_eq!([header.inset[0], header.inset[2]], [12.0; 2], "{context}");
                assert_eq!(header.fill, colors.surface0.alpha(0.32), "{context}");
                assert_eq!(header.border_color, Some(colors.border_subtle), "{context}");
                let inner = card.rect[2] - card.inset[0] - card.inset[2];
                assert!(
                    header.rect[2] >= inner - 2.0,
                    "{context} {:?} inside {:?}",
                    header.rect,
                    card.rect
                );
                let last = elements
                    .iter()
                    .rfind(|e| e.parent == Some(header_index))
                    .unwrap_or_else(|| panic!("{context} missing header cells"));
                let right = edges(header.rect)[2];
                assert!(
                    (edges(last.rect)[2] - (right - header.inset[2])).abs() <= 2.0,
                    "{context} last cell {:?} inside {:?}",
                    last.rect,
                    header.rect
                );
                let row_prefix = format!("{key}-row-");
                let mut rows = elements
                    .iter()
                    .filter_map(|e| {
                        let index = e
                            .key
                            .as_deref()?
                            .strip_prefix(&row_prefix)?
                            .parse::<usize>()
                            .ok()?;
                        e.path.starts_with(&card.path).then_some((index, e))
                    })
                    .peekable();
                assert!(rows.peek().is_some(), "{context} missing rows");
                for (index, row) in rows {
                    assert!(
                        (edges(row.rect)[2] - right).abs() <= 2.0,
                        "{context} row {:?}",
                        row.rect
                    );
                    if index > 0 {
                        assert_eq!(
                            row.border_color,
                            Some(colors.border_subtle),
                            "{context} {}",
                            row.path
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn tasks_scroll_horizontally_inside_the_card_only_in_narrow_windows() {
    let [wide, narrow] = SIZES.map(|size| {
        let (mut rt, _rx) = mount_scene("tasks", size, |_| {});
        let elements = rt.elements();
        let card = keyed(&elements, "tasks-table");
        let viewport = keyed(&elements, "tasks-table-x-scroll");
        let header = keyed(&elements, "tasks-table-header");
        assert!(viewport.scroll_axes[0] && viewport.path.starts_with(&card.path));
        assert_eq!(viewport.rect[2], card.rect[2] - 2.0);
        let columns: BTreeMap<_, _> = elements
            .iter()
            .filter(|e| e.path.starts_with(&header.path))
            .filter_map(|e| Some((e.text.clone()?, e.rect[2])))
            .collect();
        let task_title = &rt.state.projects_full["core"]
            .board
            .lanes
            .iter()
            .flat_map(|lane| lane.items())
            .find(|task| task.number == 142)
            .expect("running task")
            .title;
        let title = elements
            .iter()
            .find(|e| e.text.as_ref() == Some(task_title))
            .expect("task title");
        assert!(title.truncate && title.text_cut, "{size:?} {title:?}");
        assert_eq!(title.help.as_ref(), Some(task_title));
        if size.0 == 1360.0 {
            for (i, area) in elements
                .iter()
                .enumerate()
                .filter(|(_, el)| el.scroll_axes[0])
            {
                for child in elements.iter().filter(|e| e.parent == Some(i)) {
                    assert!(
                        edges(child.rect)[2] <= edges(area.rect)[2],
                        "{} inside {}",
                        child.path,
                        area.path
                    );
                }
            }
        }
        rt.update(|_, tx| tx.scroll_to_instant("tasks-table-x-scroll", 100.0, 0.0));
        rt.frame(1.0 / 60.0);
        let after = rt.elements();
        let x = header.rect[0] - if size.0 == 960.0 { 100.0 } else { 0.0 };
        assert_eq!(keyed(&after, "tasks-table").rect, card.rect);
        assert_eq!(keyed(&after, "tasks-table-header").rect[0], x);
        assert_eq!(keyed(&after, "tasks-table-row-0").rect[0], x);
        columns
    });
    assert_eq!(narrow["Task"], 240.0);
    assert!(wide["Task"] > narrow["Task"]);
    for (name, width) in wide {
        if name != "Task" {
            assert_eq!(narrow[&name], width, "{name}");
        }
    }
}

fn check_surfaces(elements: &[ElementInfo], scene: &str, size: (f32, f32), theme: &UsineTheme) {
    let context = format!("{scene} {size:?}");
    let overlay = match scene {
        "connections" => Some("connections-modal-dialog"),
        "desktop-updates" => Some("updates-modal-dialog"),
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
    let card = |key: &str| key.ends_with("-card") && !key.contains("panel-card");
    for el in elements {
        let key = el.key.as_deref().unwrap_or_default();
        // Drawer controls and scroll areas also include "drawer" in their keys.
        if el.role == "dialog" || key.ends_with("-drawer") || key.contains("panel-card") {
            assert_eq!(el.fill, theme.colors.base, "{context} {}", el.path);
            assert_eq!(el.radius, 12.0, "{context} {}", el.path);
            if key.ends_with("-dialog") {
                assert_eq!(el.rect[2], 520.0, "{context} {}", el.path);
            }
        } else if card(key) {
            let nested =
                ancestors(elements, el).any(|i| elements[i].key.as_deref().is_some_and(card));
            let (fill, radius) = if nested {
                (theme.colors.base, theme.kit.radius.sm)
            } else {
                (theme.colors.mantle, theme.kit.radius.md)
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
        ty.body_medium,
        ty.mono,
        theme.mono_sm(),
        theme.mono_md(),
        theme.mono_table(),
        theme.heading_lg(),
        theme.heading_xl(),
    ];
    let mut violations = BTreeMap::new();
    for size in SIZES {
        for &(name, _) in scenes() {
            let (rt, _rx) = mount_scene(name, size, |_| {});
            let elements = rt.elements();
            check_surfaces(&elements, name, size, &theme);
            for el in &elements {
                if (el.fill.a > 0.0 || el.border_color.is_some())
                    && ![0.0, 2.0, 4.0, 6.0, 8.0, 12.0, 999.0].contains(&el.radius)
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
fn page_tabs_and_view_switches_keep_their_height_and_label_style() {
    let theme = UsineTheme::mocha();
    for size in SIZES {
        for &(name, _) in scenes() {
            let (rt, _rx) = mount_scene(name, size, |_| {});
            let elements = rt.elements();
            let switch = match name {
                "loops" | "loops-list" => Some("loops-view-switch"),
                "run-drawer" => Some("run-drawer-tabs"),
                "history" => Some("history-kind-instance"),
                "overview-stats" => Some("stats-window"),
                "task-files" => Some("diff-mode-switch-188"),
                _ => None,
            };
            if let Some(key) = switch {
                let control = keyed(&elements, key);
                assert_eq!(control.rect[3], 28.0, "{name} {size:?} {key}");
                assert!(
                    matches!(control.role, "radiogroup" | "tablist"),
                    "{name} {key} {}",
                    control.role
                );
                for label in elements
                    .iter()
                    .filter(|el| el.text_style.is_some() && el.path.starts_with(&control.path))
                {
                    assert!(!label.text_cut, "{name} {size:?} {}", label.path);
                }
            }
            for (index, el) in elements.iter().enumerate() {
                let key = el.key.as_deref().unwrap_or_default();
                if key == "segment0" {
                    let control = &elements[el.parent.expect("segment group")];
                    assert_eq!(control.rect[3], 28.0, "{name} {size:?} {}", control.path);
                }
                if !matches!(key, "instance-settings-tabs" | "task-page-tabs")
                    && !key.starts_with("project-settings-tabs-")
                {
                    continue;
                }
                assert_eq!(el.rect[3], 38.0, "{name} {size:?} {}", el.path);
                let mut selected = 0;
                for (idx, tab) in elements
                    .iter()
                    .enumerate()
                    .filter(|(_, t)| t.parent == Some(index) && t.role == "tab")
                {
                    assert_eq!(tab.rect[3], 38.0, "{name} {size:?} {}", tab.path);
                    let label = elements
                        .iter()
                        .find(|t| t.parent == Some(idx) && t.text_style.is_some())
                        .expect("tab label");
                    let style = label.text_style.as_ref().expect("label style");
                    assert!(!label.text_cut, "{name} {size:?} {}", label.path);
                    let expected = if tab.border_color == Some(theme.colors.mauve) {
                        selected += 1;
                        theme.kit.ty.ui_medium
                    } else {
                        theme.kit.ty.ui
                    };
                    assert_eq!(
                        (style.size, style.weight, style.line_height),
                        (expected.size, expected.weight, expected.line_height),
                        "{name} {size:?} {}",
                        label.path
                    );
                }
                assert_eq!(selected, 1, "{name} {size:?} {}", el.path);
            }
        }
    }
}

#[test]
fn unread_dot_follows_the_collapsed_sidebar_toggle() {
    for size in SIZES {
        let (empty, _rx) = mount_scene("setup", size, |s| s.sidebar.toggle());
        let elements = empty.elements();
        keyed(&elements, "sidebar-toggle");
        assert!(
            !elements
                .iter()
                .any(|e| e.key.as_deref() == Some("sidebar-toggle-unread")),
            "{size:?} no unread items"
        );

        let (open, _rx) = mount_scene("overview", size, |_| {});
        assert_eq!(
            keyed(&open.elements(), "sidebar-toggle-unread").opacity,
            0.0
        );

        let (rt, _rx) = mount_scene("overview", size, |s| s.sidebar.toggle());
        let elements = rt.elements();
        let toggle = keyed(&elements, "sidebar-toggle");
        let dot = keyed(&elements, "sidebar-toggle-unread");
        assert_eq!(dot.radius, 999.0);
        assert!(dot.opacity > 0.9);
        let right = toggle.rect[0] + toggle.rect[2];
        assert!(
            (dot.rect[0] - right).abs() <= dot.rect[2],
            "{size:?} {:?} {:?}",
            toggle.rect,
            dot.rect
        );
        assert!((dot.rect[1] - toggle.rect[1]).abs() <= dot.rect[3]);
    }
}
