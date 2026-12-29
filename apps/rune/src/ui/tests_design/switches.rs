use std::collections::BTreeSet;

use rune::rune_json::Value;
use rune::{ElementInfo, Runtime};

use super::surfaces::ground;
use super::{SIZES, drawn_radius, mount_scene};
use crate::state::{AppState, scenes};
use crate::theme::{MARK_CONTRAST, contrast};

/// What a screen reader gets of each switch in the tree under `node`.
fn read_switches(node: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    if node["role"] == "switch" {
        out.push(node.clone());
    }
    for child in node["children"].as_array().into_iter().flatten() {
        out.extend(read_switches(child));
    }
    out
}

/// The shapes that a switch draws: its track and its knob.
fn shapes<'a>(elements: &'a [ElementInfo], switch: &ElementInfo) -> Vec<&'a ElementInfo> {
    let inside = format!("{}/", switch.path);
    elements
        .iter()
        .filter(|e| e.path == switch.path || e.path.starts_with(&inside))
        .filter(|e| e.fill.a > 0.0)
        .collect()
}

pub(super) fn check_knobs(rt: &Runtime<AppState>, elements: &[ElementInfo], context: &str) {
    for switch in elements.iter().filter(|e| e.role == "switch") {
        let [track, knob] = shapes(elements, switch)[..] else {
            panic!("{context}: {} isn't a track and a knob", switch.path);
        };
        let ratio = contrast(ground(rt, elements, knob), ground(rt, elements, track));
        assert!(
            ratio >= MARK_CONTRAST,
            "{context}: the knob shows at {ratio:.2} in {}",
            switch.path
        );
    }
}

/// Catches a second switch: one with another size or shape than on the next screen, one that a
/// screen reader doesn't find or that doesn't tell it whether it is on, and one that gives its
/// state as its name.
#[test]
fn every_switch_is_the_same_control() {
    let mut violations = BTreeSet::new();
    let mut seen = BTreeSet::new();
    for &(scene, _) in scenes() {
        let (rt, _rx) = mount_scene(scene, SIZES[0], |_| {});
        let elements = rt.elements();
        let drawn: Vec<_> = elements.iter().filter(|e| e.role == "switch").collect();
        for switch in &drawn {
            let shapes = shapes(&elements, switch).into_iter().map(|e| {
                let [_, _, w, h] = e.rect;
                [w, h, drawn_radius(e.radius, w, h)]
            });
            let shapes: Vec<_> = shapes.collect();
            if shapes != [[36.0, 20.0, 10.0], [16.0, 16.0, 8.0]] {
                violations.insert(format!("{scene} {}: {shapes:?}", switch.path));
            }
        }
        // An open dialog makes the page behind it inert, and hides it from a screen reader.
        let exposed = drawn.iter().filter(|e| !e.inert);
        let exposed: Vec<_> = exposed
            .map(|e| (e.key.as_deref(), e.label.as_deref()))
            .collect();
        let read = read_switches(&rt.accessibility_json());
        let found: Vec<_> = read
            .iter()
            .map(|n| (n["key"].as_str(), n["name"].as_str()))
            .collect();
        if exposed != found {
            violations.insert(format!("{scene} shows {exposed:?}, but reads {found:?}"));
        }
        for node in &read {
            let name = node["name"].as_str().unwrap_or_default();
            let states = node["states"].as_array().unwrap_or_default();
            let has_state = states.iter().any(|s| s == "checked" || s == "unchecked");
            if !has_state || ["", "On", "Off"].contains(&name) {
                violations.insert(format!("{scene} {name:?}: {states:?}"));
            }
            seen.insert(name.to_owned());
        }
    }
    assert!(violations.is_empty(), "{violations:#?}");
    // One in a dialog, in a page, in a drawer, and in the updates window.
    for name in [
        "Show a badge on usine's icon",
        "Enable supervisor",
        "Wait for CI after the agent pushes",
        "Get pre-release versions",
    ] {
        assert!(seen.contains(name), "{name} is in no scene: {seen:?}");
    }
}
