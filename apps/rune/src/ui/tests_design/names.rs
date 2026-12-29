use std::collections::BTreeMap;

use rune::ElementInfo;
use serde_json::{Value, json};

use super::{SIZES, keyed, mount_scene};
use crate::state::{AppState, TokenOperationsEditMode};
use crate::ui::tests_layout::accessibility_node;

/// The name of each text field in the tree under `node`, by the key of the field. `field` is the
/// key of the nearest element around `node`.
fn field_names(node: &Value, field: &str, names: &mut BTreeMap<String, String>) {
    if node["role"] == "text-input" {
        let name = node["name"].as_str().unwrap_or_default();
        names.insert(field.to_owned(), name.to_owned());
    }
    // The kit gives the parts of each field the same keys.
    let is_part = |key: &&str| ["value", "input"].contains(key);
    let key = node["key"].as_str().filter(|key| !is_part(key));
    for child in node["children"].as_array().into_iter().flatten() {
        field_names(child, key.unwrap_or(field), names);
    }
}

/// The text right above the field `key`, which starts at the same edge.
fn label_above<'a>(elements: &'a [ElementInfo], key: &str) -> Option<&'a str> {
    let [x, y, ..] = keyed(elements, key).rect;
    let mut texts = elements.iter().filter(|e| {
        let gap = y - (e.rect[1] + e.rect[3]);
        e.text.is_some() && (0.0..=8.0).contains(&gap) && (e.rect[0] - x).abs() < 1.0
    });
    texts.next()?.text.as_deref()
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
/// "600", or by the label of another field, and not by the label that it shows.
#[test]
fn token_and_worker_fields_have_the_name_that_they_show() {
    // The fields of a new entry stand side by side under the label of the list.
    type Case<'a> = (
        &'a str,
        fn(&mut AppState),
        &'a str,
        &'a [(&'a str, &'a str)],
    );
    let provider = "Provider ID";
    let variable = "Environment variable name";
    let cases: [Case<'_>; 4] = [
        ("tokens", edit_token, "Allowed operations", &[]),
        (
            "worker-detail",
            |_| {},
            "SSH wait (s)",
            &[
                ("worker-prov-apikey-pid-", provider),
                ("worker-prov-apikey-env-", variable),
                ("worker-hetzner-lbl-key-", "Label key"),
                ("worker-hetzner-lbl-val-", "Label value"),
            ],
        ),
        (
            "worker-detail",
            on_boxd,
            "Egress allowlist (optional)",
            &[
                ("worker-prov-apikey-pid-", provider),
                ("worker-prov-apikey-env-", variable),
            ],
        ),
        (
            "worker-detail",
            on_cloudflare,
            "Worker URL",
            &[
                ("worker-cf-prov-pid-", provider),
                ("worker-cf-prov-env-", variable),
            ],
        ),
    ];
    for (scene, change, shown, unlabeled) in cases {
        let (rt, _rx) = mount_scene(scene, SIZES[0], change);
        let mut names = BTreeMap::new();
        field_names(&rt.accessibility_json(), "", &mut names);
        assert!(
            names.values().any(|name| name == shown),
            "{scene}: no field {shown}: {names:?}"
        );
        for (key, _) in unlabeled {
            assert!(
                names.keys().any(|field| field.starts_with(key)),
                "{scene}: no field {key}: {names:?}"
            );
        }
        let elements = rt.elements();
        for (field, name) in &names {
            let entry = unlabeled.iter().find(|(key, _)| field.starts_with(key));
            let label = entry.map(|(_, name)| *name);
            let label = label.or_else(|| label_above(&elements, field));
            assert_eq!(Some(name.as_str()), label, "{scene}: the name of {field}");
        }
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
