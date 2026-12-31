//! `github.labels` effects on the Flow canvas.

use serde_json::{Value, json};

use super::*;
use crate::api::types::{ConfigurationEntityKey, ConfigurationEntityView};

fn labels_effect(on: &[&str], with: Value) -> Value {
    json!({ "use": "github.labels", "on": on, "with": with })
}

/// Returns a loop without a trigger label, with `fields` over those of a new loop.
fn loop_on(stream: &str, fields: Value) -> FlowLoop {
    let mut value = new_loop_template_on("core", "triage", "developer", stream);
    value["trigger"]["if"] = json!("true");
    let fields = fields.as_object().cloned().unwrap_or_default();
    let object = value.as_object_mut().expect("a loop is an object");
    object.extend(fields);
    read_flow_loop("core/triage", &value).expect("decode loop")
}

/// Returns a `sentry.issue` loop that labels the issue that its run opened.
fn opened_issue_loop(label: &str) -> FlowLoop {
    let with = json!({ "target": "opened_issue", "add": [label] });
    loop_on(
        "sentry.issue",
        json!({
            "repository": { "_tag": "Some", "value": "acme/core" },
            "outcomes": { "real": { "when": "You opened an issue for the defect." } },
            "effects": [labels_effect(&["outcome.real"], with)],
            "body": "Triage {{ item.title }}."
        }),
    )
}

/// Returns the lines that leave `flow` on the canvas, from its top row to its last one.
fn drawn(flow: &FlowLoop) -> Vec<(String, String)> {
    let loops = std::slice::from_ref(flow);
    let layout = layout_flow(&label_row(&[], &[], loops), loops, None);
    let mut edges = layout.edges;
    edges.retain(|edge| edge.kind == EdgeKind::Adds);
    edges.sort_by(|a, b| a.points[0][1].total_cmp(&b.points[0][1]));
    edges
        .into_iter()
        .map(|edge| {
            let moment = edge.moment.expect("a line starts at a moment");
            (moment.id(), edge.label_name)
        })
        .collect()
}

fn pairs(expected: &[(&str, &str)]) -> Vec<(String, String)> {
    let owned = expected.iter();
    owned
        .map(|(moment, label)| ((*moment).to_owned(), (*label).to_owned()))
        .collect()
}

/// Catches a label that an effect sets and no line leads to, and a row out of canvas order.
#[test]
fn an_effect_has_a_line_at_each_moment_with_a_row() {
    let reports = loop_on(
        "github.issue",
        json!({
            "outcomes": { "real": { "when": "You opened an issue for the defect." } },
            "effects": [
                labels_effect(&["blocked"], json!({ "add": ["stuck"] })),
                labels_effect(&["question"], json!({ "add": ["asked"] })),
                labels_effect(
                    &["outcome.real"],
                    json!({ "target": "opened_issue", "add": ["ready"] }),
                ),
                labels_effect(&["outcome.real"], json!({ "add": ["triaged"] })),
                labels_effect(&["start"], json!({ "add": ["working"] })),
            ]
        }),
    );
    assert_eq!(
        drawn(&reports),
        pairs(&[
            ("start", "working"),
            ("outcome:real", "triaged"),
            ("opened-issue:real", "ready"),
            ("question", "asked"),
            ("blocked", "stuck"),
        ])
    );

    let waits_for_ci = loop_on(
        "github.issue",
        json!({
            "ci": {
                "_tag": "Some",
                "value": { "fixLoop": "core/fix-ci", "timeoutSeconds": 1800 }
            },
            "labels": { "_tag": "Some", "value": { "onGreen": { "add": [], "remove": [] } } },
            "effects": [
                labels_effect(
                    &["ci_green"],
                    json!({ "target": "pull_request", "add": ["review"] }),
                ),
                labels_effect(&["ci_green"], json!({ "add": ["green"] })),
            ]
        }),
    );
    assert_eq!(
        drawn(&waits_for_ci),
        pairs(&[("green", "green"), ("green-pr", "review")])
    );
}

/// Catches a line from a moment that has no row, and "Unused" on a label that an effect sets there.
#[test]
fn an_effect_at_a_moment_without_a_row_only_uses_its_label() {
    let closing = ["succeeded", "failed", "canceled", "handed_off", "outcome"];
    for moment in closing {
        let flow = loop_on(
            "github.issue",
            json!({
                "outcomes": { "real": { "when": "The issue describes a defect." } },
                "effects": [labels_effect(&[moment], json!({ "add": ["done"] }))]
            }),
        );
        assert_eq!(drawn(&flow), pairs(&[]), "{moment}");
        assert!(is_on_canvas(&flow), "{moment}");
        assert_eq!(label_note("done", &[flow]), None, "{moment}");
    }
}

/// Catches a loop that leaves the canvas because it only starts on a label or only removes one, and
/// a loop on the canvas for an effect that changes no label.
#[test]
fn the_canvas_has_each_loop_that_starts_on_a_label_or_changes_one() {
    let starts = loop_on(
        "github.issue",
        json!({ "trigger": { "on": "github.issue", "label": ["ready"] } }),
    );
    assert!(is_on_canvas(&starts));
    assert_eq!(drawn(&starts), pairs(&[]));

    let removes = loop_on(
        "github.issue",
        json!({ "effects": [labels_effect(&["start"], json!({ "remove": ["ready"] }))] }),
    );
    assert!(is_on_canvas(&removes));
    assert_eq!(drawn(&removes), pairs(&[]));
    assert_eq!(node_rows(&removes, None)[0].moment.change.remove, ["ready"]);

    let empty = loop_on(
        "github.issue",
        json!({ "effects": [labels_effect(&["start"], json!({ "add": [], "remove": [] }))] }),
    );
    assert!(!is_on_canvas(&empty));

    let other = loop_on(
        "github.issue",
        json!({
            "effects": [{ "use": "tracker.tag", "on": ["start"], "with": { "add": ["ready"] } }]
        }),
    );
    assert!(!is_on_canvas(&other));
    assert_eq!(label_note("ready", &[other]), Some(LabelNote::Unused));
}

/// Catches two lines with one ID when the `labels` block and an effect add the same label, a removal
/// that the row leaves out, and an editor that opens on changes that it doesn't have.
#[test]
fn an_effect_joins_the_row_of_the_labels_block() {
    let mut flow = dogfood_flow_loop("usine/start-dev");
    flow.raw["effects"] = json!([
        labels_effect(
            &["start"],
            json!({ "add": ["Agent-In-Progress", "seen"], "remove": ["triaged"] })
        ),
        labels_effect(&["question"], json!({ "add": ["asked"] })),
    ]);
    let rows = rows(&flow, None);
    assert_eq!(rows[0].moment.change.add, ["agent-in-progress", "seen"]);
    assert_eq!(rows[0].moment.change.remove, ["ready-for-agent", "triaged"]);
    let editable: Vec<_> = rows
        .iter()
        .map(|row| (row.moment.id.as_str(), row.editable))
        .collect();
    assert_eq!(
        editable,
        [
            ("start", true),
            ("green", true),
            ("green-pr", true),
            ("question", false)
        ]
    );
}

/// Catches a label without the issue mark when only a loop on a plugin's stream sets it.
#[test]
fn a_label_on_an_opened_issue_is_on_issues() {
    let flow = opened_issue_loop("ready");
    assert_eq!(label_items("ready", &[flow]), [FlowStream::Issue]);
}

/// Catches a reload that puts the old name of a renamed label back in the effects of a loop on a
/// plugin's stream, and one that leaves unsaved changes on a loop without that label.
#[test]
fn a_reloaded_loop_keeps_the_unsaved_rename_of_its_label() {
    let label = |name: &str| LabelFields {
        extra: Default::default(),
        name: name.to_owned(),
        color: None,
        description: None,
    };
    let mut drafts = FlowDrafts::new("core");
    drafts.edit_label_entry(
        &[label("ready")],
        Some("ready"),
        Some(label("queued")),
        None,
    );
    let mut reload = |id: &str, value: Value| {
        drafts.reload_loop(&ConfigurationEntityView {
            key: ConfigurationEntityKey::new("loop", id),
            value,
            text: String::new(),
            number: 2,
            quarantine: None,
            can: None,
        });
    };
    reload("core/triage", opened_issue_loop("ready").raw);
    // The server accepts a loop without the `labels` key, which an edit of its labels adds.
    let mut other = opened_issue_loop("confirmed").raw;
    other["name"] = json!("core/other");
    other.as_object_mut().expect("a loop").remove("labels");
    reload("core/other", other);

    assert_eq!(
        drafts.loops["core/triage"].value["effects"][0]["with"]["add"],
        json!(["queued"])
    );
    assert!(!drafts.loops.contains_key("core/other"));
}
