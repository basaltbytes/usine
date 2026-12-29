use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::{SIZES, mount_scene};
use crate::state::{AppState, TokenOperationsEditMode};
use crate::ui::tests_layout::accessibility_node;

/// The names of the text fields in the tree under `node`.
fn field_names(node: &Value, names: &mut BTreeSet<String>) {
    if node["role"] == "text-input" {
        names.insert(node["name"].as_str().unwrap_or_default().to_owned());
    }
    for child in node["children"].as_array().into_iter().flatten() {
        field_names(child, names);
    }
}

fn edit_token(state: &mut AppState) {
    let tokens = &mut state.tokens_ui;
    tokens.editing_id = tokens.tokens.first().map(|token| token.id.clone());
    tokens.edit_operations_mode = TokenOperationsEditMode::Replace;
}

fn on_boxd(state: &mut AppState) {
    state.entity_editor.form_value["provisioner"]["provider"] = json!("boxd");
}

fn on_cloudflare(state: &mut AppState) {
    state.entity_editor.form_value["kind"] = json!("cloudflare");
}

/// Catches a field of a token or a worker that a screen reader calls by its placeholder, such as
/// "600", and not by the label that it shows.
#[test]
fn token_and_worker_fields_have_the_name_that_they_show() {
    // The fields of a new entry stand side by side under the label of the list.
    let entry = ["Provider ID", "Environment variable name"];
    let hetzner = [entry[0], entry[1], "Label key", "Label value"];
    type Case<'a> = (&'a str, fn(&mut AppState), &'a str, &'a [&'a str]);
    let cases: [Case<'_>; 4] = [
        ("tokens", edit_token, "Allowed operations", &[]),
        ("worker-detail", |_| {}, "SSH wait (s)", &hetzner),
        (
            "worker-detail",
            on_boxd,
            "Egress allowlist (optional)",
            &entry,
        ),
        ("worker-detail", on_cloudflare, "Worker URL", &entry),
    ];
    for (scene, change, shown, unlabeled) in cases {
        let (rt, _rx) = mount_scene(scene, SIZES[0], change);
        let mut names = BTreeSet::new();
        field_names(&rt.accessibility_json(), &mut names);
        assert!(
            names.contains(shown),
            "{scene}: no field {shown}: {names:?}"
        );
        let elements = rt.elements();
        names.retain(|name| !elements.iter().any(|e| e.text.as_ref() == Some(name)));
        let unlabeled: BTreeSet<_> = unlabeled.iter().map(|&name| name.to_owned()).collect();
        assert_eq!(names, unlabeled, "{scene}: fields without their label");
    }
}

/// Catches a zoom button of the flow whose name includes its keyboard shortcut.
#[test]
fn the_zoom_buttons_have_a_name() {
    let (rt, _rx) = mount_scene("loops", SIZES[0], |_| {});
    for (key, name) in [
        ("flow-zoom-in", "Zoom in"),
        ("flow-zoom-out", "Zoom out"),
        ("flow-zoom-fit", "Fit the flow in view"),
    ] {
        assert_eq!(accessibility_node(&rt, key)["name"], name);
    }
}
