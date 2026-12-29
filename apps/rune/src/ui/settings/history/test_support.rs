//! Revisions for the tests of the configuration history, with the texts that the server writes.

use serde_json::{Value, json};
use usine_rune_core::api::types::{ConfigurationEntityKey, ConfigurationRevisionChange};

use crate::state::AppState;

/// One side of a change: the stored value and its text, or `None` where the entity doesn't exist.
pub(crate) type Side = Option<(Value, String)>;

/// Makes revision 18 of the scene `history` one change of `key`, from the first side to the second.
pub(crate) fn show_change(state: &mut AppState, key: &ConfigurationEntityKey, sides: [Side; 2]) {
    let [(before, before_text), (after, after_text)] = sides.map(Option::unzip);
    let history = &mut state.history_ui;
    history.revisions[0].entities = vec![key.clone()];
    let detail = history.details.get_mut(&18).expect("revision");
    detail.entities = vec![key.clone()];
    detail.changes = vec![ConfigurationRevisionChange {
        key: key.clone(),
        before,
        after,
        position: None,
        before_text: Some(before_text.unwrap_or_default()),
        after_text: Some(after_text.unwrap_or_default()),
    }];
}

/// The agent `coding-agent` as its Markdown file. `persona` ends with a line break.
pub(crate) fn agent_file(effort: &str, persona: &str) -> (Value, String) {
    let value = json!({
        "name": "coding-agent",
        "harness": "codex",
        "model": "gpt-6.1-sol",
        "effort": effort,
        "persona": persona,
    });
    let text = format!("---\nharness: codex\nmodel: gpt-6.1-sol\neffort: {effort}\n---\n{persona}");
    (value, text)
}

/// The agent `coding-agent` without an effort, which today's rules refuse, as YAML.
pub(crate) fn refused_agent(model: &str) -> (Value, String) {
    let value = json!({
        "name": "coding-agent",
        "harness": "codex",
        "model": model,
        "effort": "",
        "persona": "Run the tests.\n",
    });
    let text = format!(
        "name: coding-agent\nharness: codex\nmodel: {model}\neffort: \"\"\npersona: |\n  Run the tests.\n"
    );
    (value, text)
}

/// The project `core` as YAML.
pub(crate) fn project(name: &str) -> (Value, String) {
    let value = json!({
        "id": "core",
        "name": name,
        "repositories": ["acme/core"],
        "lanes": [],
        "release_branches": [],
    });
    let text = format!(
        "id: core\nname: {name}\nrepositories:\n  - acme/core\nlanes: []\nrelease_branches: []\n"
    );
    (value, text)
}

/// The loop `core/nightly` as its Markdown file. `body` ends with a line break.
pub(crate) fn loop_file(body: &str) -> (Value, String) {
    let value = json!({
        "name": "core/nightly",
        "repository": {"_tag": "None"},
        "trigger": {"on": "schedule", "if": "true", "cron": "0 3 * * *", "tz": "UTC"},
        "selector": {"_tag": "None"},
        "approval": "none",
        "maxCycles": 3,
        "ci": {"_tag": "None"},
        "check": {"_tag": "None"},
        "labels": {"_tag": "None"},
        "tools": [],
        "toolBudget": 200,
        "effects": [],
        "permissions": "write",
        "priority": {"_tag": "None"},
        "step": "run",
        "agent": "coding-agent",
        "body": body,
    });
    let frontmatter = concat!(
        "trigger:\n  on: schedule\n  if: \"true\"\n  cron: 0 3 * * *\n  tz: UTC\n",
        "approval: none\nstep: run\nagent: coding-agent\nmax_cycles: 3\npermissions: write\n",
        "tools: []\ntool_budget: 200\neffects: []\n",
    );
    (value, format!("---\n{frontmatter}---\n{body}"))
}

/// The loop of [`loop_file`] with outcome labels, which today's rules refuse, as YAML.
pub(crate) fn refused_loop(body: &str) -> (Value, String) {
    let (mut value, _) = loop_file(body);
    value["outcomeLabels"] = json!(["passed"]);
    let fields = concat!(
        "name: core/nightly\nrepository:\n  _tag: None\n",
        "trigger:\n  on: schedule\n  if: \"true\"\n  cron: 0 3 * * *\n  tz: UTC\n",
        "selector:\n  _tag: None\napproval: none\nmaxCycles: 3\nci:\n  _tag: None\n",
        "check:\n  _tag: None\nlabels:\n  _tag: None\ntools: []\ntoolBudget: 200\neffects: []\n",
        "permissions: write\npriority:\n  _tag: None\nstep: run\nagent: coding-agent\n",
    );
    let body: String = body.lines().map(|line| format!("  {line}\n")).collect();
    let text = format!("{fields}body: |\n{body}outcomeLabels:\n  - passed\n");
    (value, text)
}

/// Gives a loop a condition of more than 128 KiB, which is in both texts of the loop as it is.
pub(crate) fn with_long_condition((mut value, text): (Value, String)) -> (Value, String) {
    let lines = vec![format!("\"{}\" != \"\" &&", "a".repeat(900)); 160];
    let condition = format!("{}\ntrue", lines.join("\n"));
    let block = condition.replace('\n', "\n    ");
    value["trigger"]["if"] = json!(condition);
    let text = text.replace("  if: \"true\"\n", &format!("  if: |-\n    {block}\n"));
    (value, text)
}
