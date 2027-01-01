//! Settings pages with a list open, and the tabs of a page under the pointer and with the focus.

use rune_kit::ComboboxEvent;
use serde_json::json;
use usine_rune_core::api::types::RepositoryLabelView;

use super::{codex_agent, scene_instance_settings, scene_project_settings};
use crate::state::AppState;

/// Labels with the colors that GitHub and this repository give them.
const LABELS: [(&str, &str); 16] = [
    ("ready-for-agent", "0e8a16"),
    ("agent-in-progress", "fbca04"),
    ("ready-for-review", "0e8a16"),
    ("agent-review-findings", "d93f0b"),
    ("ready-to-merge", "5319e7"),
    ("needs-walkthrough", "0e8a16"),
    ("architecture", "1d76db"),
    ("bug", "d73a4a"),
    ("dependencies", "0366d6"),
    ("desktop", "c5def5"),
    ("documentation", "0075ca"),
    ("duplicate", "cfd3d7"),
    ("enhancement", "a2eeef"),
    ("flaky-test", "fbca04"),
    ("github_actions", "000000"),
    ("good first issue", "7057ff"),
];

fn open(state: &mut AppState, select: &str, current: Option<&str>) {
    let list = state.entity_editor.value_lists.entry(select.to_owned());
    list.or_default().step(ComboboxEvent::Toggle { current });
}

/// The models to choose for an agent.
pub(crate) fn agent_models(state: &mut AppState) {
    codex_agent(state, "gpt-6.2-astra", "high");
    open(state, "agent-model-coding-agent", Some("2"));
}

/// A project whose repository has many labels, with the ones to add to a lane.
pub(crate) fn project_add_label(state: &mut AppState) {
    scene_project_settings(state);
    let labels = LABELS.map(|(name, color)| RepositoryLabelView {
        name: name.to_owned(),
        color: color.to_owned(),
        description: None,
    });
    let labels_of = &mut state.config_catalog.repo_labels;
    labels_of.insert("acme/core".to_owned(), labels.to_vec());
    let form = &mut state.entity_editor.form_value;
    form["repositories"] = json!(["acme/core"]);
    form["lanes"] = json!([
        { "name": "Ready", "sources": [{ "label": "ready-for-agent" }] },
        { "name": "Findings", "sources": [
            { "label": "agent-review-findings" }, { "label": "needs-walkthrough" },
            { "label": "architecture" }, { "label": "flaky-test" }, { "label": "unlisted" },
        ] },
        { "name": "Pull requests", "sources": [{ "state": "pr-open" }] },
        { "name": "Done", "sources": [
            { "state": "pr-merged" }, { "state": "pr-closed" }, { "state": "issue-closed" },
        ] },
    ]);
    open(state, "project-lane-add-label-core-0", None);
}

pub(crate) fn tab_hover(state: &mut AppState) {
    scene_instance_settings(state);
    rune::scene_hover("instance-tab-access");
}

pub(crate) fn tab_focus(state: &mut AppState) {
    scene_instance_settings(state);
    rune::scene_focus("instance-tab-access", true);
}
