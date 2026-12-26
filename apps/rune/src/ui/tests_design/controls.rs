use std::collections::BTreeSet;

use rune::ElementInfo;

use super::{SIZES, ancestors, drawn_radius, mount_scene};
use crate::state::scenes;

/// The height and the corner radius that a control draws.
type Look = [f32; 2];

/// Each size that the shared control of a role has. The scene `controls` shows them all.
const DECLARED: &[(&str, &str, Look)] = &[
    ("button", "small", [20.0, 6.0]),
    ("button", "regular", [24.0, 8.0]),
    ("icon button", "small", [20.0, 6.0]),
    ("icon button", "regular", [24.0, 8.0]),
    ("icon button", "large", [28.0, 8.0]),
    ("pill", "default", [20.0, 10.0]),
    ("pill", "control", [26.0, 13.0]),
    ("pill", "remove", [16.0, 8.0]),
    ("item mark", "default", [16.0, 4.0]),
    ("checkbox", "default", [16.0, 6.0]),
    ("radio", "segment", [28.0, 8.0]),
    ("radiogroup", "segments", [28.0, 8.0]),
    ("tab", "page", [38.0, 0.0]),
    ("tab", "segment", [28.0, 8.0]),
    ("combobox", "default", [28.0, 8.0]),
    ("textbox", "one line", [28.0, 8.0]),
    ("textbox", "grows from two lines", [56.0, 8.0]),
    ("textbox", "up to three rows", [80.0, 8.0]),
    ("textbox", "four rows", [96.0, 8.0]),
];

/// Buttons that one view draws for a place with its own look, by the start of their name. They have
/// no shared control to match, so each keeps the look given here.
const OF_ONE_VIEW: &[(&str, Look)] = &[
    ("breadcrumb", [24.0, 4.0]),
    // Of a toast.
    ("close", [20.0, 4.0]),
    ("conv-stop-btn", [30.0, 15.0]),
    ("diff-wrap-toggle-", [28.0, 6.0]),
    ("flow-zoom-", [28.0, 6.0]),
    ("label-swatch-", [22.0, 11.0]),
    ("notification-tray-view-all", [24.0, 4.0]),
    // Of a line of a diff.
    ("plus", [16.0, 4.0]),
    ("project-add-repo-", [28.0, 6.0]),
    ("run-drawer-usage-trigger", [20.0, 4.0]),
    ("run-page-usage-trigger", [20.0, 4.0]),
    ("status-", [20.0, 4.0]),
    ("task-result-pr-", [20.0, 4.0]),
    ("task-step-loop-", [24.0, 4.0]),
    ("toolbar-conversations", [30.0, 6.0]),
    ("toolbar-notifications", [28.0, 6.0]),
    ("walkthrough-mark-reviewed-", [28.0, 6.0]),
    ("walkthrough-nav-toggle-", [20.0, 4.0]),
    ("wt-block-", [22.0, 4.0]),
];

struct Difference {
    role: &'static str,
    /// What the name starts with. The names of `choice_pills` have nothing in common.
    name: &'static str,
    look: Look,
    /// The issue that removes the difference.
    issue: u32,
}

const fn difference(role: &'static str, name: &'static str, look: Look, issue: u32) -> Difference {
    Difference {
        role,
        name,
        look,
        issue,
    }
}

/// Controls that a view, or `choice_pills`, draws differently from the shared control of the role.
const KNOWN_DIFFERENCES: &[Difference] = &[
    difference("checkbox", "create-scope-", [26.0, 13.0], 1986),
    difference("checkbox", "project-lane-state-", [26.0, 13.0], 1986),
    difference("checkbox", "create-plugin-op-", [50.0, 6.0], 1986),
    difference("radio", "agent-harness-opt-", [28.0, 4.0], 1986),
    difference("radiogroup", "agent-harness-picker-", [32.0, 6.0], 1986),
    difference("radio", "", [24.0, 4.0], 1986),
    difference("radiogroup", "", [28.0, 6.0], 1986),
];

struct Control<'a> {
    kind: &'static str,
    el: &'a ElementInfo,
    look: Look,
}

/// The key of `el`, or of the nearest element around it that has one.
fn name<'a>(elements: &'a [ElementInfo], el: &'a ElementInfo) -> &'a str {
    let around = ancestors(elements, el).map(|i| &elements[i]);
    let mut keys = std::iter::once(el)
        .chain(around)
        .filter_map(|e| e.key.as_deref());
    keys.next().unwrap_or_default()
}

fn look(el: &ElementInfo) -> Look {
    let [_, _, width, height] = el.rect;
    [height, drawn_radius(el.radius, width, height)]
}

/// The control that `elements[index]` is, or `None` when it has no look to compare.
fn control(elements: &[ElementInfo], index: usize) -> Option<Control<'_>> {
    let el = &elements[index];
    let inside = format!("{}/", el.path);
    let part = |key| {
        let mut parts = elements.iter().filter(|e| e.path.starts_with(&inside));
        parts.find(|e| e.key.as_deref() == Some(key))
    };
    let mut drawn = look(el);
    let kind = match el.role {
        "button" | "default-button" => button_kind(elements, index)?,
        "checkbox" => {
            // The box, without the label beside it.
            drawn = part("control").map_or(drawn, look);
            "checkbox"
        }
        "textbox" => {
            let in_field = ancestors(elements, el).any(|i| elements[i].role == "textbox");
            // A document has no box, because its page is the field. Neither has the search of the
            // command palette.
            if in_field || el.fill.a == 0.0 {
                return None;
            }
            // Past its least height, a field is as tall as its text and the padding.
            if drawn[0] > 96.0 && part("input").is_some_and(|e| e.rect[3] + 16.0 == drawn[0]) {
                drawn[0] = 96.0;
            }
            "textbox"
        }
        role @ ("radio" | "radiogroup" | "tab" | "combobox") => role,
        _ => return None,
    };
    Some(Control {
        kind,
        el,
        look: drawn,
    })
}

/// Tells the shared buttons from each other by their parts, never by their height. `None` for a
/// place to press that isn't a button to look at: a row, a card, a heading that unfolds, or a link.
fn button_kind(elements: &[ElementInfo], index: usize) -> Option<&'static str> {
    let el = &elements[index];
    let has = |key| {
        let mut children = elements.iter().filter(|child| child.parent == Some(index));
        children.any(|child| child.key.as_deref() == Some(key))
    };
    if has("label") {
        return Some("button");
    }
    if has("icon") {
        return Some("icon button");
    }
    if el.radius == 999.0 {
        return Some("pill");
    }
    if el.radius == 0.0 {
        return None;
    }
    let inside = format!("{}/", el.path);
    let texts = elements.iter().filter(|e| e.path.starts_with(&inside));
    let texts: Vec<_> = texts.filter_map(|e| e.text.as_deref()).collect();
    if let [number] = texts[..]
        && number.starts_with('#')
    {
        return Some("item mark");
    }
    let name = name(elements, el);
    if OF_ONE_VIEW.iter().any(|(start, _)| name.starts_with(start)) {
        return Some("button");
    }
    let parent = &elements[el.parent?];
    let fills_parent = el.rect[2] >= parent.rect[2] - parent.inset[0] - parent.inset[2] - 1.0;
    let is_place = texts.len() > 1 || (texts.len() == 1 && fills_parent);
    (!is_place).then_some(if texts.is_empty() {
        "icon button"
    } else {
        "button"
    })
}

/// Catches a control that is taller, shorter, or rounder than the same control on another screen.
/// Doesn't check the height of a row, a card, or a link, although a screen reader calls it a button.
#[test]
fn every_control_has_one_look_for_each_size() {
    let mut violations = BTreeSet::new();
    let mut seen_views = BTreeSet::new();
    let mut seen_differences = BTreeSet::new();
    let mut shown = BTreeSet::new();
    for &(scene, _) in scenes() {
        let (rt, _rx) = mount_scene(scene, SIZES[0], |_| {});
        let elements = rt.elements();
        for index in 0..elements.len() {
            let Some(Control { kind, el, look }) = control(&elements, index) else {
                continue;
            };
            let name = name(&elements, el);
            let square = kind != "icon button" || el.rect[2] == el.rect[3];
            let declared = |size: &&(&str, &str, Look)| size.0 == kind && size.2 == look;
            let size = DECLARED.iter().find(declared).filter(|_| square);
            if let Some((kind, size, _)) = size {
                if scene == "controls" {
                    shown.insert((*kind, *size));
                }
                continue;
            }
            let view = |(prefix, of): &(&str, Look)| name.starts_with(prefix) && *of == look;
            if let Some(view) = OF_ONE_VIEW.iter().position(view) {
                seen_views.insert(view);
                continue;
            }
            let known =
                |d: &Difference| d.role == el.role && name.starts_with(d.name) && d.look == look;
            if let Some(known) = KNOWN_DIFFERENCES.iter().position(known) {
                seen_differences.insert(known);
                continue;
            }
            let ([_, _, width, _], [height, radius]) = (el.rect, look);
            violations.insert(format!(
                "{scene}: {kind} {} is {width} x {height} with radius {radius}",
                el.path
            ));
        }
    }
    assert!(
        violations.is_empty(),
        "no shared control has these looks: {violations:#?}"
    );
    for (index, (key, look)) in OF_ONE_VIEW.iter().enumerate() {
        assert!(
            seen_views.contains(&index),
            "remove {key} {look:?}: no scene has it"
        );
    }
    for (index, d) in KNOWN_DIFFERENCES.iter().enumerate() {
        assert!(
            seen_differences.contains(&index),
            "remove the {} {:?} {:?} of #{}: no scene has it",
            d.role,
            d.name,
            d.look,
            d.issue
        );
    }
    for (kind, size, look) in DECLARED {
        assert!(
            shown.contains(&(*kind, *size)),
            "`controls` has no {size} {kind} {look:?}"
        );
    }
}
