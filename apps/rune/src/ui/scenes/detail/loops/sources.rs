//! Loops whose items come from each kind of stream.

use serde_json::{Value, json};
use usine_rune_core::api::types::LoopFileView;

use super::{add_loop, scene_loops_flow_opened_issue};
use crate::state::AppState;

/// One loop on each kind of stream, on the canvas and below it: issues, pull requests, a plugin's
/// stream, and a schedule. One label is on issues and pull requests, and one has a long name.
pub(crate) fn scene_loops_flow_sources(state: &mut AppState) {
    scene_loops_flow_opened_issue(state);
    let labels_opened_issue = json!([{
        "use": "github.labels",
        "on": ["outcome.found"],
        "with": { "target": "opened_issue", "add": ["ready-for-agent"] }
    }]);
    let loops = [
        (
            "core/review-pr",
            "github.pr",
            json!({
                "trigger": { "on": "github.pr", "label": ["ready-for-review-by-the-platform-team"] },
                "labels": { "_tag": "Some", "value": {
                    "onStart": { "add": ["agent-in-progress"], "remove": [] }
                } }
            }),
        ),
        (
            "core/weekly-audit",
            "schedule",
            json!({
                "trigger": { "on": "schedule", "if": "true", "cron": "0 6 * * 1", "tz": "UTC" },
                "outcomes": { "found": { "when": "You opened an issue for the finding." } },
                "effects": labels_opened_issue
            }),
        ),
        (
            "core/nightly-report",
            "schedule",
            json!({
                "trigger": { "on": "schedule", "if": "true", "cron": "0 4 * * *", "tz": "UTC" }
            }),
        ),
        (
            "core/count-errors",
            "sentry.issue",
            json!({ "trigger": { "on": "sentry.issue", "if": "true" } }),
        ),
    ];
    for (name, stream, fields) in loops {
        let trigger = &fields["trigger"];
        let view = LoopFileView {
            name: name.to_owned(),
            stream: stream.to_owned(),
            cron: trigger["cron"].as_str().map(str::to_owned),
            agent: "coding-agent".to_owned(),
            ..LoopFileView::default()
        };
        let mut value = json!({
            "name": name,
            "selector": { "_tag": "None" },
            "approval": "none",
            "maxCycles": 3,
            "ci": { "_tag": "None" },
            "check": { "_tag": "None" },
            "labels": { "_tag": "None" },
            "permissions": "write",
            "priority": { "_tag": "None" },
            "step": "run",
            "agent": "coding-agent",
            "body": "Run the loop."
        });
        if let (Value::Object(value), Value::Object(fields)) = (&mut value, fields) {
            value.extend(fields);
        }
        add_loop(state, view, value, String::new());
    }
}
