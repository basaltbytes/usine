use std::collections::BTreeSet;

use rune::ElementInfo;
use serde_json::{Value, json};

use super::{SIZES, mount_scene};
use crate::state::scenes;

/// Each switch in the tree under `node`: its name and its states.
fn switches(node: &Value) -> Vec<(String, Vec<Value>)> {
    let mut out = Vec::new();
    if node["role"] == "switch" {
        let name = node["name"].as_str().unwrap_or_default().to_owned();
        out.push((name, node["states"].as_array().cloned().unwrap_or_default()));
    }
    for child in node["children"].as_array().into_iter().flatten() {
        out.extend(switches(child));
    }
    out
}

/// Width, height, and radius of the shapes that a switch draws: its track and its knob.
fn shapes(elements: &[ElementInfo], switch: &ElementInfo) -> Vec<[f32; 3]> {
    let inside = format!("{}/", switch.path);
    elements
        .iter()
        .filter(|e| e.path == switch.path || e.path.starts_with(&inside))
        .filter(|e| e.fill.a > 0.0)
        .map(|e| {
            let [_, _, w, h] = e.rect;
            [w, h, e.radius.min(w.min(h) / 2.0)]
        })
        .collect()
}

/// Catches a second switch: one with another size or shape than on the next screen, one that
/// doesn't tell a screen reader whether it is on, and one that gives its state as its name.
#[test]
fn every_switch_is_the_same_control() {
    let mut violations = BTreeSet::new();
    let mut seen = BTreeSet::new();
    for &(scene, _) in scenes() {
        let (rt, _rx) = mount_scene(scene, SIZES[0], |_| {});
        let elements = rt.elements();
        for switch in elements.iter().filter(|e| e.role == "switch") {
            let shapes = shapes(&elements, switch);
            if shapes != [[36.0, 20.0, 10.0], [16.0, 16.0, 8.0]] {
                violations.insert(format!("{scene} {}: {shapes:?}", switch.path));
            }
        }
        for (name, states) in switches(&rt.accessibility_json()) {
            let has_state = [json!("checked"), json!("unchecked")]
                .iter()
                .any(|state| states.contains(state));
            if !has_state || ["", "On", "Off"].contains(&name.as_str()) {
                violations.insert(format!("{scene} {name:?}: {states:?}"));
            }
            seen.insert(name);
        }
    }
    assert!(violations.is_empty(), "{violations:#?}");
    // One in a dialog, in a page, and in a drawer.
    for name in [
        "Show a badge on usine's icon",
        "Enable supervisor",
        "Wait for CI after the agent pushes",
    ] {
        assert!(seen.contains(name), "{name} is in no scene: {seen:?}");
    }
}
