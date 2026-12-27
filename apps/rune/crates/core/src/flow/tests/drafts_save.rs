use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{Value, json};

use super::*;
use crate::api::client::ApiError;
use crate::api::types::{
    ConfigurationEntityKey, ConfigurationEntityView, ConfigurationReplacement, ConfigurationWrite,
    EntityConfigProblem,
};
use crate::flow::save::{FlowSaveBackend, StoreRead, execute_flow_saves_with};

struct InMemoryStore {
    state: Mutex<StoreState>,
}

struct StoreState {
    revision: u64,
    values: HashMap<String, Value>,
    stale_keys: Vec<String>,
    invalid_keys: Vec<String>,
    writes: Vec<String>,
}

impl InMemoryStore {
    fn new(values: Vec<(&str, Value)>, revision: u64) -> Self {
        Self {
            state: Mutex::new(StoreState {
                revision,
                values: values.into_iter().map(|(k, v)| (k.to_owned(), v)).collect(),
                stale_keys: Vec::new(),
                invalid_keys: Vec::new(),
                writes: Vec::new(),
            }),
        }
    }

    fn set_external_change(&self, key: &str, value: Value) {
        let mut st = self.state.lock().expect("lock");
        st.values.insert(key.to_owned(), value);
        st.revision += 1;
    }

    fn mark_invalid(&self, key: &str) {
        self.state
            .lock()
            .expect("lock")
            .invalid_keys
            .push(key.to_owned());
    }

    fn writes(&self) -> Vec<String> {
        self.state.lock().expect("lock").writes.clone()
    }
}

impl FlowSaveBackend for InMemoryStore {
    async fn replace_entity(
        &self,
        key: &ConfigurationEntityKey,
        payload: &ConfigurationReplacement,
    ) -> Result<u64, ApiError> {
        let mut st = self.state.lock().expect("lock");
        let k = key.as_key_string();
        if st.invalid_keys.contains(&k) {
            return Err(ApiError::ConfigurationInvalid {
                message: "Validation failed".to_owned(),
                problems: vec![EntityConfigProblem {
                    entity: key.clone(),
                    path: vec![json!("body")],
                    message: "Blank prompt".to_owned(),
                    expression: None,
                    position: None,
                }],
            });
        }
        if payload.expected != st.revision || st.stale_keys.contains(&k) {
            return Err(ApiError::StaleRevision {
                expected: payload.expected,
                current: st.revision,
                message: "The configuration changed.".to_owned(),
            });
        }
        if let Some(val) = &payload.value {
            st.values.insert(k.clone(), val.clone());
        }
        st.revision += 1;
        st.writes.push(k);
        Ok(st.revision)
    }

    async fn delete_entity(
        &self,
        key: &ConfigurationEntityKey,
        payload: &ConfigurationWrite,
    ) -> Result<u64, ApiError> {
        let mut st = self.state.lock().expect("lock");
        let k = key.as_key_string();
        if payload.expected != st.revision || st.stale_keys.contains(&k) {
            return Err(ApiError::StaleRevision {
                expected: payload.expected,
                current: st.revision,
                message: "The configuration changed.".to_owned(),
            });
        }
        st.values.remove(&k);
        st.revision += 1;
        st.writes.push(format!("-{k}"));
        Ok(st.revision)
    }

    async fn read_entity(&self, key: &ConfigurationEntityKey) -> Result<StoreRead, ApiError> {
        let st = self.state.lock().expect("lock");
        let k = key.as_key_string();
        let value = if st.stale_keys.contains(&k) {
            Some(json!({ "changed": true }))
        } else {
            st.values.get(&k).cloned()
        };
        Ok(StoreRead {
            value,
            number: st.revision,
        })
    }
}

fn stored_loop_pair(name: &str, rev: u64) -> (StoredEntity, FlowLoop) {
    let val = dogfood_loop_json(name);
    let flow = read_flow_loop(name, &val).expect("flow");
    (
        StoredEntity {
            can: None,
            value: val,
            text: String::new(),
            number: rev,
        },
        flow,
    )
}

fn stored_project(rev: u64) -> StoredEntity {
    StoredEntity {
        can: None,
        value: dogfood_project_json(),
        text: String::new(),
        number: rev,
    }
}

#[test]
fn validates_label_name_color_and_description() {
    let others = vec!["ready-for-agent".to_owned(), "needs-design".to_owned()];
    assert_eq!(
        name_problem(&others, None, "   "),
        Some(LabelNameProblem::Blank)
    );
    assert_eq!(
        name_problem(&others, None, &"x".repeat(51)),
        Some(LabelNameProblem::Long)
    );
    assert_eq!(
        name_problem(&others, None, "Needs-Design"),
        Some(LabelNameProblem::Taken)
    );
    assert_eq!(
        name_problem(&others, Some("needs-design"), "Needs-Design"),
        None
    );
    assert_eq!(name_problem(&others, None, " needs-review "), None);
    assert!(!color_problem("0e8a16"));
    assert!(color_problem("#0e8a16"));
    assert!(description_problem(&"x".repeat(101)));
    assert!(!description_problem(&"x".repeat(100)));
}

#[test]
fn loop_drafts_handle_field_edits_invalid_body_undo_and_reload() {
    let (stored, flow) = stored_loop_pair("usine/review-pr", 7);
    let mut drafts = FlowDrafts::new("usine");

    let findings_add = LabelSlot::Moment {
        moment: MomentRef::Outcome("findings".to_owned()),
        key: MomentLabelKey::Add,
    };
    drafts.edit_loop_labels(
        &stored,
        &flow,
        &label_edit(findings_add.clone(), "needs-design", true),
    );
    assert!(drafts.is_dirty());
    assert_eq!(drafts.dirty_counts().loops, 1);

    // Undoing drops the draft completely.
    drafts.edit_loop_labels(
        &stored,
        &flow,
        &label_edit(findings_add.clone(), "needs-design", false),
    );
    assert!(!drafts.is_dirty());

    // Blank body keeps the last valid FlowLoop and subsequent label edits keep body blank.
    drafts.edit_loop_field(&stored, &flow, "body", Some(json!("")));
    assert_eq!(drafts.loops["usine/review-pr"].value["body"], json!(""));
    assert_eq!(drafts.loops["usine/review-pr"].flow, flow);
    drafts.edit_loop_labels(
        &stored,
        &flow,
        &label_edit(findings_add, "needs-design", true),
    );
    assert_eq!(drafts.loops["usine/review-pr"].value["body"], json!(""));

    // Removing optional field when set to None reverts to stored baseline.
    let mut d2 = FlowDrafts::new("usine");
    d2.edit_loop_field(&stored, &flow, "trigger.if", Some(json!("!item.isDraft")));
    assert!(d2.is_dirty());
    d2.edit_loop_field(&stored, &flow, "trigger.if", None);
    assert!(!d2.is_dirty());
}

#[test]
fn editing_a_label_preserves_loaded_fields_and_clears_the_description() {
    let raw = json!({
        "name": "review", "color": "aabbcc", "description": "old",
        "rank": 4, "policy": {"notify": true}
    });
    let label: LabelFields = serde_json::from_value(raw.clone()).expect("label");
    let mut drafts = FlowDrafts::new("usine");
    drafts.edit_label_entry(
        &[label],
        Some("review"),
        Some(LabelFields {
            name: "review".into(),
            color: Some("112233".into()),
            ..LabelFields::default()
        }),
        None,
    );
    let saves = plan_flow_saves(&drafts);
    assert_eq!(saves[0].base.value.as_ref(), Some(&raw));
    assert_eq!(
        saves[0].payload,
        EntitySavePayload::Value(json!({
            "name": "review", "color": "112233", "rank": 4, "policy": {"notify": true}
        }))
    );
}

#[test]
fn plans_saves_in_strict_dependency_order_for_renames_case_changes_and_chains() {
    let declared = vec![
        LabelFields {
            extra: Default::default(),
            name: "ready-for-agent".to_owned(),
            color: Some("1f883d".to_owned()),
            description: None,
        },
        LabelFields {
            extra: Default::default(),
            name: "needs-design".to_owned(),
            color: Some("c5def5".to_owned()),
            description: None,
        },
    ];
    let project = stored_project(7);
    let lanes = dogfood_lanes();
    let stored_loops = vec![
        stored_loop_pair("usine/start-dev", 7),
        stored_loop_pair("usine/review-pr", 7),
    ];

    let mut drafts = FlowDrafts::new("usine");
    drafts.apply_label_edit(
        &declared,
        &project,
        &lanes,
        &stored_loops,
        Some("ready-for-agent"),
        LabelFields {
            extra: Default::default(),
            name: "ready-for-dev".to_owned(),
            color: Some("1f883d".to_owned()),
            description: None,
        },
        Some("Ready"),
    );
    drafts.apply_label_edit(
        &declared,
        &project,
        &lanes,
        &stored_loops,
        None,
        LabelFields {
            extra: Default::default(),
            name: "needs-triage".to_owned(),
            color: None,
            description: Some("Not looked at yet".to_owned()),
        },
        Some("Triage"),
    );

    let saves = plan_flow_saves(&drafts);
    let ops: Vec<String> = saves
        .iter()
        .map(|s| {
            let prefix = if matches!(s.payload, EntitySavePayload::Delete) {
                "-"
            } else {
                ""
            };
            format!("{prefix}{}", s.key.as_key_string())
        })
        .collect();
    assert_eq!(
        ops,
        vec![
            "label:usine/needs-triage",
            "label:usine/ready-for-dev",
            "project:usine",
            "loop:usine/start-dev",
            "-label:usine/ready-for-agent",
        ]
    );

    let remove_old = saves.last().expect("remove");
    assert!(remove_old.after.contains(&"lanes".to_owned()));
    assert!(
        remove_old
            .after
            .contains(&"loop:usine/start-dev".to_owned())
    );
    assert!(remove_old.after.iter().any(|id| id.ends_with(":create")));

    // Case-only rename deletes first, then creates.
    let mut case_drafts = FlowDrafts::new("usine");
    case_drafts.edit_label_entry(
        &declared,
        Some("needs-design"),
        Some(LabelFields {
            extra: Default::default(),
            name: "Needs-Design".to_owned(),
            color: Some("c5def5".to_owned()),
            description: None,
        }),
        None,
    );
    let case_saves = plan_flow_saves(&case_drafts);
    assert_eq!(case_saves.len(), 2);
    assert!(matches!(case_saves[0].payload, EntitySavePayload::Delete));
    assert_eq!(case_saves[1].after, vec![case_saves[0].id.clone()]);

    // Chained rename: needs-design -> design, then ready-for-agent -> needs-design.
    let mut chain = FlowDrafts::new("usine");
    chain.edit_label_entry(
        &declared,
        Some("needs-design"),
        Some(LabelFields {
            extra: Default::default(),
            name: "design".to_owned(),
            color: Some("c5def5".to_owned()),
            description: None,
        }),
        None,
    );
    chain.edit_label_entry(
        &declared,
        Some("ready-for-agent"),
        Some(LabelFields {
            extra: Default::default(),
            name: "needs-design".to_owned(),
            color: Some("1f883d".to_owned()),
            description: None,
        }),
        None,
    );
    let chain_ops: Vec<String> = plan_flow_saves(&chain)
        .iter()
        .map(|s| {
            format!(
                "{}{}",
                if matches!(s.payload, EntitySavePayload::Delete) {
                    "-"
                } else {
                    ""
                },
                s.key.as_key_string()
            )
        })
        .collect();
    assert_eq!(
        chain_ops,
        vec![
            "label:usine/design",
            "-label:usine/needs-design",
            "label:usine/needs-design",
            "-label:usine/ready-for-agent",
        ]
    );
}

#[tokio::test]
async fn execute_flow_saves_auto_retries_unchanged_entities_and_gates_dependents() {
    // 1. Two loops read at rev 4 both save despite rev incrementing after the first write.
    let store = InMemoryStore::new(
        vec![
            ("loop:usine/review-pr", json!({ "agent": "reviewer" })),
            ("loop:usine/rebase-pr", json!({ "agent": "finisher" })),
        ],
        4,
    );
    let saves = vec![
        EntitySave {
            id: "loop:usine/review-pr".to_owned(),
            key: ConfigurationEntityKey::new("loop", "usine/review-pr"),
            base: EntitySaveBase {
                value: Some(json!({ "agent": "reviewer" })),
                number: Some(4),
            },
            payload: EntitySavePayload::Value(json!({ "agent": "reviewer", "step": "v2" })),
            after: Vec::new(),
            message: None,
        },
        EntitySave {
            id: "loop:usine/rebase-pr".to_owned(),
            key: ConfigurationEntityKey::new("loop", "usine/rebase-pr"),
            base: EntitySaveBase {
                value: Some(json!({ "agent": "finisher" })),
                number: Some(4),
            },
            payload: EntitySavePayload::Value(json!({ "agent": "finisher", "step": "v2" })),
            after: Vec::new(),
            message: None,
        },
    ];
    let results = execute_flow_saves_with(&store, saves).await;
    assert!(matches!(
        results[0].status,
        EntitySaveStatus::Saved { revision: 5 }
    ));
    assert!(matches!(
        results[1].status,
        EntitySaveStatus::Saved { revision: 6 }
    ));
    assert_eq!(
        store.writes(),
        vec!["loop:usine/review-pr", "loop:usine/rebase-pr"]
    );

    // 2. Concurrent edit on review-pr causes Stale, skips dependent delete, still saves rebase-pr.
    let store2 = InMemoryStore::new(
        vec![
            ("loop:usine/review-pr", json!({ "agent": "reviewer" })),
            ("loop:usine/rebase-pr", json!({ "agent": "finisher" })),
            ("label:usine/old", json!({ "name": "old" })),
        ],
        4,
    );
    store2.set_external_change("loop:usine/review-pr", json!({ "agent": "other" }));
    let saves2 = vec![
        EntitySave {
            id: "review".to_owned(),
            key: ConfigurationEntityKey::new("loop", "usine/review-pr"),
            base: EntitySaveBase {
                value: Some(json!({ "agent": "reviewer" })),
                number: Some(4),
            },
            payload: EntitySavePayload::Value(json!({ "agent": "x" })),
            after: Vec::new(),
            message: None,
        },
        EntitySave {
            id: "rebase".to_owned(),
            key: ConfigurationEntityKey::new("loop", "usine/rebase-pr"),
            base: EntitySaveBase {
                value: Some(json!({ "agent": "finisher" })),
                number: Some(4),
            },
            payload: EntitySavePayload::Value(json!({ "agent": "y" })),
            after: Vec::new(),
            message: None,
        },
        EntitySave {
            id: "delete-old".to_owned(),
            key: ConfigurationEntityKey::new("label", "usine/old"),
            base: EntitySaveBase {
                value: Some(json!({ "name": "old" })),
                number: None,
            },
            payload: EntitySavePayload::Delete,
            after: vec!["rebase".to_owned(), "review".to_owned()],
            message: None,
        },
    ];
    let res2 = execute_flow_saves_with(&store2, saves2).await;
    assert!(matches!(
        res2[0].status,
        EntitySaveStatus::NotSaved(EntitySaveFailure::Stale { .. })
    ));
    assert!(matches!(res2[1].status, EntitySaveStatus::Saved { .. }));
    assert!(matches!(res2[2].status, EntitySaveStatus::Skipped { .. }));
    assert_eq!(store2.writes(), vec!["loop:usine/rebase-pr"]);

    // 3. Partial rename recovery: new label saved, loop invalid -> old label stays pending delete.
    let declared = vec![LabelFields {
        extra: Default::default(),
        name: "ready-for-agent".to_owned(),
        color: Some("1f883d".to_owned()),
        description: None,
    }];
    let project = stored_project(7);
    let lanes = dogfood_lanes();
    let (start_stored, start_flow) = stored_loop_pair("usine/start-dev", 7);
    let mut drafts = FlowDrafts::new("usine");
    drafts.apply_label_edit(
        &declared,
        &project,
        &lanes,
        &[(start_stored.clone(), start_flow)],
        Some("ready-for-agent"),
        LabelFields {
            extra: Default::default(),
            name: "ready-for-dev".to_owned(),
            color: Some("1f883d".to_owned()),
            description: None,
        },
        Some("Ready"),
    );

    let store3 = InMemoryStore::new(
        vec![
            (
                "label:usine/ready-for-agent",
                json!({ "name": "ready-for-agent", "color": "1f883d" }),
            ),
            ("project:usine", project.value.clone()),
            ("loop:usine/start-dev", start_stored.value.clone()),
        ],
        7,
    );
    store3.mark_invalid("loop:usine/start-dev");

    let plan = plan_flow_saves(&drafts);
    let res3 = execute_flow_saves_with(&store3, plan).await;
    let summary = drafts.apply_save_results(&res3);
    assert_eq!(summary.remaining.loops, 1);
    assert_eq!(summary.remaining.labels, 1);
    assert_eq!(summary.remaining.lanes, 0);
    // Remaining label draft now knows `ready-for-dev` was created and only old label delete remains.
    let remaining_label = drafts.labels.values().next().expect("label draft");
    assert!(remaining_label.deleted);
    assert_eq!(remaining_label.created.as_deref(), Some("ready-for-dev"));
    assert!(matches!(
        drafts.loops["usine/start-dev"].failure,
        Some(EntitySaveFailure::Invalid { .. })
    ));

    // Reloading loop re-applies active saved rename!
    drafts.reload_loop(&ConfigurationEntityView {
        key: ConfigurationEntityKey::new("loop", "usine/start-dev"),
        value: start_stored.value.clone(),
        text: String::new(),
        number: 8,
        quarantine: None,
        can: None,
    });
    assert_eq!(
        drafts.loops["usine/start-dev"].flow.label,
        vec!["ready-for-dev"]
    );
}

#[test]
fn drafts_rename_label_updates_github_labels_effects_and_preserves_plugin_fields() {
    let raw = json!({
        "name": "usine/triage",
        "repository": { "_tag": "Some", "value": "basaltbytes/usine" },
        "trigger": {
            "on": "github.issue",
            "if": "item.state == \"OPEN\""
        },
        "selector": { "_tag": "None" },
        "approval": "none",
        "maxCycles": 3,
        "ci": { "_tag": "None" },
        "check": { "_tag": "None" },
        "labels": { "_tag": "None" },
        "tools": ["slack.post"],
        "toolBudget": 25,
        "outcomes": {
            "triaged": { "when": "Categorized." }
        },
        "effects": [
            {
                "use": "github.labels",
                "on": ["outcome.triaged"],
                "with": { "add": ["triaged"], "remove": ["needs-triage"] }
            },
            {
                "use": "slack.notify",
                "on": ["succeeded"],
                "with": { "channel": "#ops", "text": "needs-triage" }
            }
        ],
        "permissions": "write",
        "priority": { "_tag": "None" },
        "step": "run",
        "agent": "developer",
        "body": "Triage #{{ item.number }}.\n"
    });
    let stored = StoredEntity {
        can: None,
        value: raw.clone(),
        text: String::new(),
        number: 10,
    };
    let flow = read_flow_loop("usine/triage", &raw).expect("decode flow");
    let declared = vec![LabelFields {
        extra: Default::default(),
        name: "needs-triage".to_owned(),
        color: Some("1d76db".to_owned()),
        description: None,
    }];
    let project = stored_project(10);
    let lanes = dogfood_lanes();

    let mut drafts = FlowDrafts::new("usine");
    drafts.apply_label_edit(
        &declared,
        &project,
        &lanes,
        &[(stored.clone(), flow.clone())],
        Some("needs-triage"),
        LabelFields {
            extra: Default::default(),
            name: "triage-queue".to_owned(),
            color: Some("1d76db".to_owned()),
            description: None,
        },
        None,
    );

    let draft_loop = drafts
        .loops
        .get("usine/triage")
        .expect("loop with github.labels effect must be dirtied by label rename");
    assert_eq!(
        draft_loop.value["effects"][0]["with"],
        json!({ "add": ["triaged"], "remove": ["triage-queue"] })
    );
    assert_eq!(draft_loop.value["effects"][1], raw["effects"][1]);
    assert_eq!(draft_loop.value["tools"], raw["tools"]);
    assert_eq!(draft_loop.value["toolBudget"], raw["toolBudget"]);
    assert_eq!(draft_loop.value["outcomes"], raw["outcomes"]);
    assert_eq!(draft_loop.value["repository"], raw["repository"]);
    assert_eq!(draft_loop.value["labels"], json!({ "_tag": "None" }));

    // Save planner makes deleting the old label wait for `loop:usine/triage`.
    let saves = plan_flow_saves(&drafts);
    let delete_old = saves
        .iter()
        .find(|s| {
            matches!(s.payload, EntitySavePayload::Delete)
                && s.key.as_key_string() == "label:usine/needs-triage"
        })
        .expect("old label delete step");
    assert!(delete_old.after.contains(&"loop:usine/triage".to_owned()));

    // Form edit on top of renamed draft preserves renamed effects and plugin fields.
    let mut edited = draft_loop.flow.clone();
    edited.max_cycles = 5;
    drafts.edit_loop_full(&stored, &flow, edited);
    let after_form = &drafts.loops["usine/triage"].value;
    assert_eq!(after_form["maxCycles"], json!(5));
    assert_eq!(
        after_form["effects"][0]["with"]["remove"],
        json!(["triage-queue"])
    );
    assert_eq!(after_form["tools"], raw["tools"]);
    assert_eq!(after_form["toolBudget"], raw["toolBudget"]);
    assert_eq!(after_form["outcomes"], raw["outcomes"]);
    assert_eq!(after_form["repository"], raw["repository"]);

    // Reverting the label rename restores `needs-triage` in `effects` and drops clean draft.
    let mut revert_drafts = FlowDrafts::new("usine");
    revert_drafts.edit_loop_labels(
        &stored,
        &flow,
        &LoopEdit::RenameLabel {
            from: "needs-triage".to_owned(),
            to: "triage-queue".to_owned(),
        },
    );
    assert!(revert_drafts.loops.contains_key("usine/triage"));
    revert_drafts.edit_loop_labels(
        &stored,
        &flow,
        &LoopEdit::RenameLabel {
            from: "triage-queue".to_owned(),
            to: "needs-triage".to_owned(),
        },
    );
    assert!(!revert_drafts.loops.contains_key("usine/triage"));
}
