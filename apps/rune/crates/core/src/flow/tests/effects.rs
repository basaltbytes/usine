//! `github.labels` effects on the Flow canvas.

use serde_json::{Value, json};

use super::*;
use crate::api::types::{ConfigurationEntityKey, ConfigurationEntityView};

fn labels_effect(on: &[&str], with: Value) -> Value {
    json!({ "use": "github.labels", "on": on, "with": with })
}

fn loop_with_effects(stream: &str, effects: Vec<Value>) -> FlowLoop {
    let mut value = new_loop_template_on("core", "triage", "developer", stream);
    value["effects"] = Value::Array(effects);
    read_flow_loop("core/triage", &value).expect("decode loop")
}

fn drawn(flow: &FlowLoop) -> Vec<(String, String)> {
    lines(std::slice::from_ref(flow))
        .into_iter()
        .map(|line| (line.moment_id, line.label))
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
    let flow = loop_with_effects(
        "github.issue",
        vec![
            labels_effect(&["blocked"], json!({ "add": ["stuck"] })),
            labels_effect(&["question"], json!({ "add": ["asked"] })),
            labels_effect(
                &["ci_green"],
                json!({ "target": "pull_request", "add": ["review"] }),
            ),
            labels_effect(&["ci_green"], json!({ "add": ["green"] })),
            labels_effect(
                &["outcome.real"],
                json!({ "target": "opened_issue", "add": ["ready"] }),
            ),
            labels_effect(&["outcome.real"], json!({ "add": ["triaged"] })),
            labels_effect(&["start"], json!({ "add": ["working"] })),
        ],
    );
    assert_eq!(
        drawn(&flow),
        pairs(&[
            ("start", "working"),
            ("outcome:real", "triaged"),
            ("opened-issue:real", "ready"),
            ("green", "green"),
            ("green-pr", "review"),
            ("question", "asked"),
            ("blocked", "stuck"),
        ])
    );
}

/// Catches a line from a moment that has no row, and "Unused" on a label that an effect sets there.
#[test]
fn an_effect_at_a_moment_without_a_row_only_uses_its_label() {
    let flow = loop_with_effects(
        "github.issue",
        vec![labels_effect(
            &["succeeded", "outcome"],
            json!({ "add": ["done"] }),
        )],
    );
    assert_eq!(drawn(&flow), pairs(&[]));
    assert!(is_on_canvas(&flow));
    assert_eq!(label_note("done", &[flow]), None);
}

/// Catches two lines with one ID when the `labels` block and an effect add the same label, and an
/// editor that opens on changes that it doesn't have.
#[test]
fn an_effect_joins_the_row_of_the_labels_block() {
    let mut flow = dogfood_flow_loop("usine/start-dev");
    flow.raw["effects"] = json!([
        labels_effect(&["start"], json!({ "add": ["Agent-In-Progress", "seen"] })),
        labels_effect(&["question"], json!({ "add": ["asked"] })),
    ]);
    let rows = rows(&flow, None);
    assert_eq!(rows[0].moment.change.add, ["agent-in-progress", "seen"]);
    assert_eq!(rows[0].moment.change.remove, ["ready-for-agent"]);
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
    let flow = loop_with_effects(
        "sentry.issue",
        vec![labels_effect(
            &["outcome.real"],
            json!({ "target": "opened_issue", "add": ["ready"] }),
        )],
    );
    assert_eq!(label_items("ready", &[flow]), [FlowStream::Issue]);
}

/// Catches a reload that puts the old name of a renamed label back in the effects of a loop on a
/// plugin's stream.
#[test]
fn a_reloaded_plugin_loop_keeps_the_unsaved_rename_of_a_label() {
    let flow = loop_with_effects(
        "sentry.issue",
        vec![labels_effect(
            &["outcome.real"],
            json!({ "target": "opened_issue", "add": ["ready"] }),
        )],
    );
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
    drafts.reload_loop(&ConfigurationEntityView {
        key: ConfigurationEntityKey::new("loop", "core/triage"),
        value: flow.raw.clone(),
        text: String::new(),
        number: 2,
        quarantine: None,
        can: None,
    });
    assert_eq!(
        drafts.loops["core/triage"].value["effects"][0]["with"]["add"],
        json!(["queued"])
    );
}
