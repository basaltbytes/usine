use std::collections::BTreeSet;

use rune::motion_gate::{Sampler, check::paint::C_OUTLINE};
use rune::{Color, El, ElementInfo, Runtime, TextEdit, col, row, text};
use rune_kit::TextInput;
use serde_json::Value;

use super::{SIZES, ancestors, drawn_radius, keyed, mount_scene};
use crate::state::{AppState, scenes};
use crate::ui::tests_layout::find_node;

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
    ("window tab", "off", [28.0, 6.0]),
    ("window tab", "on", [28.0, 0.0]),
    ("combobox", "default", [28.0, 8.0]),
    ("text field", "default", [28.0, 8.0]),
    ("growing text area", "two lines", GROWS_FROM),
    ("text area", "three rows", [80.0, 8.0]),
    ("text area", "four rows", FOUR_ROWS),
];

const GROWS_FROM: Look = [56.0, 8.0];
const FOUR_ROWS: Look = [96.0, 8.0];

/// The kind of a button in [`OF_ONE_VIEW`].
const ONE_VIEW: &str = "button of one view";

/// Buttons that one view draws for a place with its own look, by [name](is_named). They have no
/// shared control to match, so each keeps the look given here.
const OF_ONE_VIEW: &[(&str, Look)] = &[
    ("breadcrumb-run-task", [24.0, 4.0]),
    ("breadcrumbs-*", [24.0, 4.0]),
    // Of a toast.
    ("close", [20.0, 4.0]),
    ("conv-stop-btn", [30.0, 15.0]),
    ("diff-wrap-toggle-*", [28.0, 6.0]),
    ("flow-zoom-fit", [28.0, 6.0]),
    ("flow-zoom-in", [28.0, 6.0]),
    ("flow-zoom-out", [28.0, 6.0]),
    ("label-swatch-*", [22.0, 11.0]),
    ("notification-tray-view-all", [24.0, 4.0]),
    // Of a line of a diff.
    ("plus", [16.0, 4.0]),
    ("project-add-repo-*", [28.0, 6.0]),
    ("run-drawer-usage-trigger", [20.0, 4.0]),
    ("run-page-usage-trigger", [20.0, 4.0]),
    ("status-connection", [20.0, 4.0]),
    ("status-needs-you", [20.0, 4.0]),
    ("status-running", [20.0, 4.0]),
    ("status-slots", [20.0, 4.0]),
    ("status-usage", [20.0, 4.0]),
    ("task-result-pr-*", [20.0, 4.0]),
    ("task-step-loop-*", [24.0, 4.0]),
    ("toolbar-conversations", [30.0, 6.0]),
    ("toolbar-notifications", [28.0, 6.0]),
    ("walkthrough-mark-reviewed-*", [28.0, 6.0]),
    ("walkthrough-nav-toggle-*", [20.0, 4.0]),
    ("wt-block-*-jump", [22.0, 4.0]),
    ("wt-block-*-viewed", [22.0, 4.0]),
];

/// The kind of a text field in [`WITHOUT_BOX`].
const NO_BOX: &str = "text field without a box";

/// Text fields that draw no box, by [name](is_named): the search of the command palette, and the
/// documents, whose page is the field. Each is as tall as its place or its text.
const WITHOUT_BOX: &[&str] = &[
    "agent-persona-textarea-*",
    "entity-source-textarea-*",
    "palette-search",
];

struct Difference {
    role: &'static str,
    /// The [names](is_named) of the controls, or of the groups that their radios are in.
    names: &'static [&'static str],
    look: Look,
    /// The issue that removes the difference.
    issue: u32,
}

const fn difference(
    role: &'static str,
    names: &'static [&'static str],
    look: Look,
    issue: u32,
) -> Difference {
    Difference {
        role,
        names,
        look,
        issue,
    }
}

/// Each group that `choice_pills` draws in a scene. Don't add one: a new group uses
/// `SegmentedControl`.
const CHOICE_PILLS: &[&str] = &[
    "agent-effort-coding-agent",
    "controls-choices",
    "controls-choices-disabled",
    "entity-view-agent-coding-agent",
    "entity-view-worker-eu-hetzner-1",
    "instance-supervisor-effort",
    "instance-supervisor-harness",
    "instance-upgrade-channel",
    "instance-upgrade-mode",
    "instance-web-pages",
    "stats-breakdown-tab",
    "worker-kind-eu-hetzner-1",
    "worker-ssh-mode-eu-hetzner-1",
];
const HARNESS_PICKER: &[&str] = &["agent-harness-picker-coding-agent"];

/// Controls that a view, or `choice_pills`, draws differently from the shared control of the role.
const KNOWN_DIFFERENCES: &[Difference] = &[
    difference(
        "checkbox",
        &["create-scope-core-*", "project-lane-state-core-*"],
        [26.0, 13.0],
        1986,
    ),
    difference("checkbox", &["create-plugin-op-*"], [50.0, 6.0], 1986),
    difference("radio", HARNESS_PICKER, [28.0, 4.0], 1986),
    difference("radiogroup", HARNESS_PICKER, [32.0, 6.0], 1986),
    difference("radio", CHOICE_PILLS, [24.0, 4.0], 1986),
    difference("radiogroup", CHOICE_PILLS, [28.0, 6.0], 1986),
];

const STATES: &[&str] = &["off", "on", "disabled", "focused"];
const SWITCHES: &str = "`every_switch_is_the_same_control` checks the size";
const DIFFERS: &str = "a known difference";

/// What the scene `controls` must show: the path of keys to a control, its kind and its size in
/// [`DECLARED`], and its states. A `*` in the path stands for each state.
const SAMPLES: &[(&str, &str, &str, &[&str])] = &[
    ("controls-button-small-*", "button", "small", STATES),
    ("controls-button-regular-*", "button", "regular", STATES),
    ("controls-delete-arm", "button", "regular", &["off"]),
    (
        "controls-delete-busy-arm",
        "button",
        "regular",
        &["disabled"],
    ),
    (
        "controls-delete-armed-confirm",
        "button",
        "regular",
        &["off"],
    ),
    ("controls-icon-small-*", "icon button", "small", STATES),
    ("controls-icon-regular-*", "icon button", "regular", STATES),
    ("controls-icon-large-*", "icon button", "large", STATES),
    ("controls-pill-choice-*", "pill", "control", STATES),
    ("controls-pill-external", "pill", "default", &["off"]),
    ("controls-pill-remove", "pill", "remove", &["off"]),
    ("controls-item-mark", "item mark", "default", &["off"]),
    ("controls-switch-*", "switch", SWITCHES, STATES),
    (
        "controls-switch-on-disabled",
        "switch",
        SWITCHES,
        &["disabled"],
    ),
    ("controls-checkbox-*", "checkbox", "default", STATES),
    ("controls-segments", "radiogroup", "segments", &["off"]),
    ("controls-segments/segment0", "radio", "segment", &["off"]),
    ("controls-segments/segment1", "radio", "segment", &["on"]),
    (
        "controls-segments-states/segment0",
        "radio",
        "segment",
        &["focused"],
    ),
    (
        "controls-segments-states/segment2",
        "radio",
        "segment",
        &["disabled"],
    ),
    (
        "controls-segments-tabs/segment0",
        "tab",
        "segment",
        &["off"],
    ),
    ("controls-segments-tabs/segment1", "tab", "segment", &["on"]),
    ("controls-choices-Off", "radio", DIFFERS, &["focused"]),
    ("controls-choices-On", "radio", DIFFERS, &["on"]),
    ("controls-choices-Other", "radio", DIFFERS, &["off"]),
    (
        "controls-choices-disabled-Off",
        "radio",
        DIFFERS,
        &["disabled"],
    ),
    (
        "controls-choices-disabled-On",
        "radio",
        DIFFERS,
        &["disabled"],
    ),
    (
        "controls-choices-disabled-Other",
        "radio",
        DIFFERS,
        &["disabled"],
    ),
    (
        "controls-select-*-trigger",
        "combobox",
        "default",
        &["off", "disabled", "focused"],
    ),
    ("controls-tab-*", "tab", "page", &["off", "on", "focused"]),
    ("controls-window-tabs/t-off", "window tab", "off", &["off"]),
    ("controls-window-tabs/t-on", "window tab", "on", &["on"]),
    (
        "controls-input-*",
        "text field",
        "default",
        &["off", "disabled", "focused", "invalid"],
    ),
    (
        "controls-number-*",
        "text field",
        "default",
        &["off", "disabled", "focused"],
    ),
    ("controls-filter", "text field", "default", &["off"]),
    ("controls-filter-filled", "text field", "default", &["off"]),
    (
        "controls-area-grows",
        "growing text area",
        "two lines",
        &["off"],
    ),
    (
        "controls-area-three-rows",
        "text area",
        "three rows",
        &["disabled"],
    ),
    (
        "controls-area-four-rows",
        "text area",
        "four rows",
        &["focused"],
    ),
];

/// The fields for one line in the scene `controls`, which all have one size: the key, the role and
/// the value for a screen reader, and which of [`FIELD_PARTS`] the field has.
const FIELDS: &[(&str, &str, &str, &[&str])] = &[
    ("controls-input-off", "text-input", "Off", &[]),
    ("controls-input-disabled", "text-input", "Disabled", &[]),
    ("controls-input-focused", "text-input", "Focused", &[]),
    ("controls-input-invalid", "text-input", "On", &[]),
    ("controls-number-off", "spin-button", "5", &["stepper"]),
    ("controls-number-disabled", "spin-button", "5", &["stepper"]),
    ("controls-number-focused", "spin-button", "5", &["stepper"]),
    ("controls-filter", "text-input", "", &["leading"]),
    (
        "controls-filter-filled",
        "text-input",
        "review",
        &["leading", "action"],
    ),
];

/// The icon before the text of a field, the button that clears it, and the buttons that change a
/// number.
const FIELD_PARTS: [&str; 3] = ["leading", "action", "stepper"];

struct Control<'a> {
    kind: &'static str,
    el: &'a ElementInfo,
    /// The key of the control, of the group that a radio is in, or of the nearest element around
    /// a control without a key.
    name: &'a str,
    look: Look,
}

/// An entry of one of the lists, by its index.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Listed {
    Size(usize),
    OfOneView(usize),
    WithoutBox(usize),
    Difference(usize, &'static str),
}

/// Whether `pattern` is `name`. A `*` stands for the part of a name that comes from the data.
fn is_named(pattern: &str, name: &str) -> bool {
    pattern.split_once('*').map_or(pattern == name, |(a, b)| {
        name.len() >= a.len() + b.len() && name.starts_with(a) && name.ends_with(b)
    })
}

fn name<'a>(elements: &'a [ElementInfo], el: &'a ElementInfo) -> &'a str {
    let around = || ancestors(elements, el).map(|i| &elements[i]);
    let group = around().find(|e| el.role == "radio" && e.role == "radiogroup");
    let mut keys = std::iter::once(group.unwrap_or(el))
        .chain(around())
        .filter_map(|e| e.key.as_deref());
    keys.next().unwrap_or_default()
}

fn look(el: &ElementInfo) -> Look {
    let [_, _, width, height] = el.rect;
    [height, drawn_radius(el.radius, width, height)]
}

/// The element `key` inside `el`.
fn part<'a>(elements: &'a [ElementInfo], el: &ElementInfo, key: &str) -> Option<&'a ElementInfo> {
    let inside = format!("{}/", el.path);
    let mut parts = elements.iter().filter(|e| e.path.starts_with(&inside));
    parts.find(|e| e.key.as_deref() == Some(key))
}

/// The control that `elements[index]` is, or `None` when it has no look to compare.
fn control(elements: &[ElementInfo], index: usize) -> Option<Control<'_>> {
    let el = &elements[index];
    let name = name(elements, el);
    let mut drawn = look(el);
    let kind = match el.role {
        "button" | "default-button" => button_kind(elements, index, name)?,
        "checkbox" => {
            // The box, without the label beside it.
            drawn = part(elements, el, "control").map_or(drawn, look);
            "checkbox"
        }
        "textbox" => {
            let in_field = ancestors(elements, el).any(|i| elements[i].role == "textbox");
            if in_field {
                return None;
            }
            let has_box = el.fill.a > 0.0 || el.border_color.is_some();
            let (kind, least) = if has_box {
                field_kind(elements, index)
            } else {
                (NO_BOX, None)
            };
            // Past its least height, an area is as tall as its text and the padding.
            if let Some([least, _]) = least
                && drawn[0] > least
                && part(elements, el, "input").is_some_and(|e| e.rect[3] + 16.0 == drawn[0])
            {
                drawn[0] = least;
            }
            kind
        }
        "tab" if el.path.contains("/tabs-list/") => "window tab",
        role @ ("radio" | "radiogroup" | "tab" | "combobox") => role,
        _ => return None,
    };
    Some(Control {
        kind,
        el,
        name,
        look: drawn,
    })
}

fn has_child(elements: &[ElementInfo], index: usize, is: impl Fn(&str) -> bool) -> bool {
    let mut children = elements.iter().filter(|child| child.parent == Some(index));
    children.any(|child| child.key.as_deref().is_some_and(&is))
}

/// Tells the text fields of the kit from each other by their parts, never by their height, and
/// gives the look from which an area grows with its text.
fn field_kind(elements: &[ElementInfo], index: usize) -> (&'static str, Option<Look>) {
    if has_child(elements, index, |key| key == "value") {
        ("text field", None)
    } else if has_child(elements, index, |key| key.starts_with("scroll")) {
        ("growing text area", Some(GROWS_FROM))
    } else {
        ("text area", Some(FOUR_ROWS))
    }
}

/// Tells the buttons from each other by their parts and their names, never by their height. `None`
/// for a place to press that isn't a button to look at: a row, a card, a heading that unfolds, or a
/// link.
fn button_kind(elements: &[ElementInfo], index: usize, name: &str) -> Option<&'static str> {
    let el = &elements[index];
    if has_child(elements, index, |key| key == "label") {
        return Some("button");
    }
    if has_child(elements, index, |key| key == "icon") {
        return Some("icon button");
    }
    let inside = format!("{}/", el.path);
    let texts = elements.iter().filter(|e| e.path.starts_with(&inside));
    let texts: Vec<_> = texts.filter_map(|e| e.text.as_deref()).collect();
    if let [number] = texts[..]
        && number.starts_with('#')
    {
        return Some("item mark");
    }
    if OF_ONE_VIEW.iter().any(|(view, _)| is_named(view, name)) {
        return Some(ONE_VIEW);
    }
    if el.radius == 999.0 {
        return Some("pill");
    }
    let has_box = el.fill.a > 0.0 || el.border_color.is_some();
    if el.radius == 0.0 && !has_box {
        return None;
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

/// The entry that allows the look of `control`.
fn listed(control: &Control<'_>) -> Option<Listed> {
    let &Control {
        kind,
        el,
        name,
        look,
    } = control;
    if kind == ONE_VIEW {
        let view = |(view, of): &(&str, Look)| is_named(view, name) && *of == look;
        return OF_ONE_VIEW.iter().position(view).map(Listed::OfOneView);
    }
    if kind == NO_BOX {
        let field = |field: &&str| is_named(field, name) && look[1] == 0.0;
        return WITHOUT_BOX.iter().position(field).map(Listed::WithoutBox);
    }
    let square = kind != "icon button" || el.rect[2] == el.rect[3];
    let size = |size: &(&str, &str, Look)| square && size.0 == kind && size.2 == look;
    if let Some(size) = DECLARED.iter().position(size) {
        return Some(Listed::Size(size));
    }
    KNOWN_DIFFERENCES.iter().enumerate().find_map(|(index, d)| {
        let mut names = d
            .names
            .iter()
            .filter(|_| d.role == el.role && d.look == look);
        let name = names.find(|pattern| is_named(pattern, name))?;
        Some(Listed::Difference(index, name))
    })
}

/// Adds the entries that the controls of `rt` use to `seen`, and returns the controls that no entry
/// allows.
fn unlisted(rt: &Runtime<AppState>, seen: &mut BTreeSet<Listed>) -> Vec<String> {
    let elements = rt.elements();
    let controls = (0..elements.len()).filter_map(|index| control(&elements, index));
    let unlisted = controls.filter_map(|control| {
        if let Some(entry) = listed(&control) {
            seen.insert(entry);
            return None;
        }
        let ([_, _, width, _], [height, radius]) = (control.el.rect, control.look);
        Some(format!(
            "{} {} is {width} x {height} with radius {radius}",
            control.kind, control.el.path
        ))
    });
    unlisted.collect()
}

/// Catches a control that is taller, shorter, or rounder than the same control on another screen.
/// Doesn't check the height of a row, a card, or a link, although a screen reader calls it a button.
#[test]
fn every_control_has_one_look_for_each_size() {
    let mut violations = BTreeSet::new();
    let mut seen = BTreeSet::new();
    for &(scene, _) in scenes() {
        let (rt, _rx) = mount_scene(scene, SIZES[0], |_| {});
        let unlisted = unlisted(&rt, &mut seen);
        violations.extend(unlisted.iter().map(|control| format!("{scene}: {control}")));
    }
    assert!(
        violations.is_empty(),
        "no shared control has these looks: {violations:#?}"
    );
    for (index, (view, look)) in OF_ONE_VIEW.iter().enumerate() {
        assert!(
            seen.contains(&Listed::OfOneView(index)),
            "remove {view} {look:?}: no scene has it"
        );
    }
    for (index, field) in WITHOUT_BOX.iter().enumerate() {
        assert!(
            seen.contains(&Listed::WithoutBox(index)),
            "remove {field}: no scene has it without a box"
        );
    }
    for (index, d) in KNOWN_DIFFERENCES.iter().enumerate() {
        for name in d.names {
            assert!(
                seen.contains(&Listed::Difference(index, name)),
                "remove the {} {name} {:?} of #{}: no scene has it",
                d.role,
                d.look,
                d.issue
            );
        }
    }
}

/// Controls that `every_control_has_one_look_for_each_size` must report, and `flow-zoom-out`, which
/// it must not.
fn changed_controls(state: &AppState) -> El {
    let theme = &state.theme;
    let zoom = |key: &str, radius| {
        row()
            .key(key)
            .role("button")
            .size(28.0, 28.0)
            .radius(radius)
            .border(1.0, theme.colors.border_input)
    };
    let field = |text| TextInput::new(&TextEdit::new(text)).width(Some(200.0));
    let choice = row()
        .key("new-other")
        .role("radio")
        .h(24.0)
        .radius(theme.kit.radius.xs)
        .child(text("Other"));
    col()
        .child(field("30").height(56.0).build(&theme.kit).key("tall-input"))
        .child(
            field("Only a border")
                .build(&theme.kit)
                .fill(Color::TRANSPARENT)
                .border(1.0, theme.colors.border_input)
                .h(34.0)
                .key("outlined-input"),
        )
        .child(
            field("No box")
                .build(&theme.kit)
                .fill(Color::TRANSPARENT)
                .border(0.0, Color::TRANSPARENT)
                .key("bare-input"),
        )
        .child(
            row()
                .key("new-options")
                .role("radiogroup")
                .h(28.0)
                .radius(theme.kit.radius.sm)
                .child(choice),
        )
        .child(
            // The name and the look of a group of `choice_pills`, with another role.
            row()
                .key("instance-web-pages")
                .role("checkbox")
                .h(28.0)
                .radius(theme.kit.radius.sm),
        )
        .child(zoom("flow-zoom-in", 0.0))
        .child(zoom("flow-zoom-out", theme.kit.radius.sm))
}

/// Catches a check that finds the kind of a control in its size, or that lets a new control use the
/// entry of another: a field for one line that is as tall as a text area, a field that loses its
/// fill or its box, a group that looks like `choice_pills`, a checkbox with the name and the look of
/// such a group, and one of several like buttons that loses its round corners.
#[test]
fn a_changed_control_matches_no_other_entry() {
    let (rt, _rx) = mount_scene("controls", SIZES[0], |state| {
        state.scene_page = Some(changed_controls);
    });
    let unlisted = unlisted(&rt, &mut BTreeSet::new());
    let keys = unlisted.iter().map(|control| {
        let path = control.split(" is ").next().unwrap_or_default();
        path.rsplit('/').next().unwrap_or_default()
    });
    assert_eq!(
        keys.collect::<Vec<_>>(),
        [
            "tall-input",
            "outlined-input",
            "bare-input",
            "new-options",
            "new-other",
            "instance-web-pages",
            "flow-zoom-in"
        ],
        "{unlisted:#?}"
    );
}

/// The state that a control shows and tells a screen reader. `ring` is whether it has the ring of
/// the keyboard focus.
fn state(node: &Value, ring: bool) -> &'static str {
    let has = |list: &str, any: &[&str]| {
        let mut values = node[list].as_array().into_iter().flatten();
        values.any(|value| any.iter().any(|name| value == name))
    };
    if has("states", &["disabled"]) {
        if has("actions", &["click", "focus"]) {
            "disabled, but it takes a press"
        } else {
            "disabled"
        }
    } else if has("states", &["invalid"]) {
        "invalid"
    } else if ring {
        "focused"
    } else if has("states", &["checked", "selected"]) {
        "on"
    } else {
        "off"
    }
}

/// What the field `key` tells a screen reader and which of [`FIELD_PARTS`] it has, when that isn't
/// what [`FIELDS`] says.
fn changed_field(
    tree: &Value,
    elements: &[ElementInfo],
    &(key, role, value, parts): &(&str, &str, &str, &[&str]),
) -> Option<String> {
    let el = elements.iter().find(|e| e.key.as_deref() == Some(key));
    let (Some(field), Some(el)) = (find_node(tree, key), el) else {
        return Some(format!("{key} is missing"));
    };
    let input = find_node(field, "input").unwrap_or(field);
    let mut shown = FIELD_PARTS.to_vec();
    shown.retain(|key| part(elements, el, key).is_some());
    let clears = find_node(field, "action")
        .is_none_or(|clear| clear["name"] == "Clear filter" && state(clear, false) == "off");
    let is_same = input["role"] == role && input["value"] == value && shown == parts && clears;
    (!is_same).then(|| {
        format!(
            "{key} is a {} of {} with {shown:?}, not a {role} of {value:?} with {parts:?}",
            input["role"], input["value"]
        )
    })
}

/// The colors that show whether a control of `kind` is on: those of the text of a page tab, and the
/// fills of any other control and its parts.
fn colors(elements: &[ElementInfo], el: &ElementInfo, kind: &str) -> Vec<Color> {
    let inside = format!("{}/", el.path);
    let parts = elements.iter();
    let parts = parts.filter(|e| e.path == el.path || e.path.starts_with(&inside));
    let color = |e: &ElementInfo| match kind {
        "tab" => e.text_color,
        _ => Some(e.fill).filter(|fill| fill.a > 0.0),
    };
    parts.filter_map(color).collect()
}

/// Catches a control, a size, or a state that the scene `controls` no longer shows, also when
/// another control in the scene has the same size, and a control that is on but looks off.
#[test]
fn the_scene_controls_shows_each_size_and_state() {
    let (mut rt, _rx) = mount_scene("controls", SIZES[0], |_| {});
    let tree = rt.accessibility_json();
    let elements = rt.elements();
    let mut sampler = Sampler::new(&mut rt, 60.0);
    sampler.frame(&mut rt, false);
    let tracks = sampler.rec.tracks;
    let has_ring = |el: &ElementInfo| {
        let track = tracks.iter().find(|track| track.path == el.path);
        let paint = track.and_then(|track| track.paint_at(0));
        el.focus_visible || paint.is_some_and(|paint| paint.colors[C_OUTLINE].a > 0.0)
    };
    let mut shown = BTreeSet::new();
    let mut violations = Vec::new();
    for &(path, kind, size, states) in SAMPLES {
        for &expected in states {
            let path = path.replace('*', expected);
            let mut keys = path.split('/');
            let first = keys.next().unwrap_or_default();
            let found = elements.iter().find(|e| e.key.as_deref() == Some(first));
            let found = keys.try_fold(found, |el, key| Some(part(&elements, el?, key)));
            let node = path.split('/').try_fold(&tree, find_node);
            let (Some(el), Some(node)) = (found.flatten(), node) else {
                violations.push(format!("{path} is missing"));
                continue;
            };
            // A field tells its state on the text inside its box.
            let node = find_node(node, "input").unwrap_or(node);
            let index = elements.iter().position(|e| e.path == el.path);
            let control = index.and_then(|index| control(&elements, index));
            let entry = control.as_ref().and_then(listed);
            let is_shown = match entry {
                Some(Listed::Size(index)) => {
                    let (of, name, _) = DECLARED[index];
                    shown.insert(index);
                    (of, name) == (kind, size)
                }
                Some(Listed::Difference(..)) => size == DIFFERS && el.role == kind,
                Some(Listed::OfOneView(_) | Listed::WithoutBox(_)) => false,
                None => size == SWITCHES && el.role == kind,
            };
            if !is_shown {
                violations.push(format!("{path} isn't the {kind} ({size}): {:?}", look(el)));
            }
            let inside = format!("{}/", el.path);
            let mut parts = elements.iter().filter(|e| e.path.starts_with(&inside));
            // The scene draws the ring around a control that can't show it by itself.
            let around = el.parent.map(|parent| &elements[parent]);
            let ring = has_ring(el) || around.is_some_and(has_ring) || parts.any(has_ring);
            let state = state(node, ring);
            if state != expected {
                violations.push(format!("{path} is {state}, not {expected}"));
            }
        }
    }
    for &(path, kind, _, states) in SAMPLES {
        if !(states.contains(&"off") && states.contains(&"on")) {
            continue;
        }
        let [off, on] = ["off", "on"].map(|state| {
            let key = path.replace('*', state);
            let el = elements.iter().find(|e| e.key.as_deref() == Some(&key));
            el.map(|el| colors(&elements, el, kind))
        });
        if off == on {
            violations.push(format!("{path} has the same colors off and on: {on:?}"));
        }
    }
    violations.extend(
        FIELDS
            .iter()
            .filter_map(|field| changed_field(&tree, &elements, field)),
    );
    assert!(violations.is_empty(), "{violations:#?}");
    for (index, size) in DECLARED.iter().enumerate() {
        assert!(shown.contains(&index), "`SAMPLES` has no {size:?}");
    }
}

pub(super) fn check_disabled_checkbox(
    rt: &Runtime<AppState>,
    elements: &[ElementInfo],
    context: &str,
) {
    let checkbox = keyed(elements, "controls-checkbox-disabled");
    let drawn = part(elements, checkbox, "control").expect("the box of a checkbox");
    assert_eq!(
        drawn.fill, rt.state.theme.colors.surface,
        "{context}: the fill of a disabled checkbox"
    );
}
