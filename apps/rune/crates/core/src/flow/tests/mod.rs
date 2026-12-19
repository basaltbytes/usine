mod drafts_save;
mod fields;
mod layout;

use serde_json::{Value, json};

use crate::api::types::{ConfigProblem, ConfigurationView};
use crate::flow::*;

pub(super) fn dogfood_loop_json(name: &str) -> Value {
    match name {
        "usine/start-dev" => json!({
            "name": "usine/start-dev",
            "trigger": { "on": "issue", "label": ["ready-for-agent"] },
            "selector": { "_tag": "None" },
            "approval": "none",
            "maxCycles": 3,
            "ci": { "_tag": "Some", "value": { "fixLoop": "usine/act-on-findings", "timeoutSeconds": 1800 } },
            "check": { "_tag": "None" },
            "labels": {
                "_tag": "Some",
                "value": {
                    "onStart": { "add": ["agent-in-progress"], "remove": ["ready-for-agent"] },
                    "onGreen": {
                        "add": [],
                        "remove": ["agent-in-progress"],
                        "pullRequest": { "add": ["ready-for-review"], "remove": [] }
                    }
                }
            },
            "permissions": "write",
            "priority": { "_tag": "None" },
            "step": "run",
            "agent": "developer",
            "body": "Implement the issue.\n"
        }),
        "usine/review-pr" => json!({
            "name": "usine/review-pr",
            "trigger": {
                "on": "pr",
                "label": ["ready-for-review"],
                "without": ["review-passed", "ready-to-merge"]
            },
            "selector": { "_tag": "None" },
            "approval": "none",
            "maxCycles": 3,
            "ci": { "_tag": "None" },
            "check": { "_tag": "None" },
            "labels": {
                "_tag": "Some",
                "value": {
                    "onStart": { "add": [], "remove": ["ready-for-review"] },
                    "outcomes": {
                        "passed": {
                            "when": "No finding blocks the merge.",
                            "add": ["ready-to-merge"],
                            "remove": ["agent-review-findings"]
                        },
                        "findings": {
                            "when": "A finding blocks the merge.",
                            "add": ["agent-review-findings"],
                            "remove": []
                        },
                        "head-moved": {
                            "when": "The pull request has a newer head than the one reviewed.",
                            "add": ["ready-for-review"],
                            "remove": []
                        }
                    }
                }
            },
            "permissions": "write",
            "priority": { "_tag": "None" },
            "step": "run",
            "agent": "reviewer",
            "body": "Review the pull request.\n"
        }),
        "usine/act-on-findings" => json!({
            "name": "usine/act-on-findings",
            "trigger": { "on": "pr", "label": ["agent-review-findings"] },
            "selector": { "_tag": "None" },
            "approval": "none",
            "maxCycles": 3,
            "ci": { "_tag": "Some", "value": { "fixLoop": "usine/act-on-findings", "timeoutSeconds": 1800 } },
            "check": { "_tag": "None" },
            "labels": {
                "_tag": "Some",
                "value": {
                    "onStart": { "add": [], "remove": ["agent-review-findings"] },
                    "onQuestion": { "add": ["agent-review-findings"], "remove": [] },
                    "onGreen": { "add": ["ready-for-review"], "remove": [] },
                    "outcomes": {
                        "nothing-to-fix": {
                            "when": "Each finding has an answer and nothing was pushed.",
                            "add": ["ready-for-review"],
                            "remove": []
                        }
                    }
                }
            },
            "permissions": "write",
            "priority": { "_tag": "None" },
            "step": "run",
            "agent": "developer",
            "body": "Address the review findings.\n"
        }),
        "usine/rebase-pr" => json!({
            "name": "usine/rebase-pr",
            "trigger": {
                "on": "pr",
                "if": "item.mergeable == \"CONFLICTING\"",
                "label": ["ready-to-merge", "ready-for-review"]
            },
            "selector": { "_tag": "None" },
            "approval": "none",
            "maxCycles": 3,
            "ci": { "_tag": "None" },
            "check": { "_tag": "None" },
            "labels": {
                "_tag": "Some",
                "value": {
                    "onBlocked": { "add": [], "remove": ["ready-for-review", "ready-to-merge"] },
                    "outcomes": {
                        "rebased": {
                            "when": "The pull request has the base branch merged in.",
                            "add": [],
                            "remove": []
                        },
                        "head-moved": {
                            "when": "Someone pushed before the run began.",
                            "add": [],
                            "remove": []
                        }
                    }
                }
            },
            "permissions": "write",
            "priority": { "_tag": "None" },
            "step": "run",
            "agent": "finisher",
            "body": "Merge the base branch into the pull request.\n"
        }),
        other => panic!("unknown dogfood loop {other}"),
    }
}

pub(super) const DOGFOOD_NAMES: [&str; 4] = [
    "usine/start-dev",
    "usine/review-pr",
    "usine/act-on-findings",
    "usine/rebase-pr",
];

pub(super) fn dogfood_flow_loop(name: &str) -> FlowLoop {
    read_flow_loop(name, &dogfood_loop_json(name)).expect("valid dogfood loop")
}

pub(super) fn dogfood_loops() -> Vec<FlowLoop> {
    DOGFOOD_NAMES
        .iter()
        .map(|name| dogfood_flow_loop(name))
        .collect()
}

pub(super) fn dogfood_lanes() -> Vec<FlowLane> {
    [
        ("Ready", "ready-for-agent"),
        ("In progress", "agent-in-progress"),
        ("Review", "ready-for-review"),
        ("Findings", "agent-review-findings"),
        ("Passed", "review-passed"),
        ("Merge", "ready-to-merge"),
    ]
    .into_iter()
    .map(|(name, label)| FlowLane {
        extra: Default::default(),
        name: name.to_owned(),
        sources: vec![FlowLaneSource::label(label.to_owned())],
    })
    .collect()
}

pub(super) fn dogfood_project_json() -> Value {
    json!({
        "id": "usine",
        "name": "Usine",
        "repositories": ["basaltbytes/usine"],
        "lanes": lanes_array_json(&dogfood_lanes())
    })
}

pub(super) fn dogfood_declared_labels() -> Vec<LabelFields> {
    vec![
        LabelFields {
            extra: Default::default(),
            name: "ready-for-agent".to_owned(),
            color: Some("1f883d".to_owned()),
            description: None,
        },
        LabelFields {
            extra: Default::default(),
            name: "agent-in-progress".to_owned(),
            color: Some("fbca04".to_owned()),
            description: None,
        },
        LabelFields {
            extra: Default::default(),
            name: "ready-for-review".to_owned(),
            color: Some("0e8a16".to_owned()),
            description: None,
        },
        LabelFields {
            extra: Default::default(),
            name: "agent-review-findings".to_owned(),
            color: Some("d73a4a".to_owned()),
            description: None,
        },
        LabelFields {
            extra: Default::default(),
            name: "review-passed".to_owned(),
            color: None,
            description: None,
        },
        LabelFields {
            extra: Default::default(),
            name: "ready-to-merge".to_owned(),
            color: Some("5319e7".to_owned()),
            description: None,
        },
        LabelFields {
            extra: Default::default(),
            name: "needs-design".to_owned(),
            color: Some("c5def5".to_owned()),
            description: Some("Waits for a design decision".to_owned()),
        },
    ]
}

#[test]
fn round_trips_dogfood_loops_and_preserves_unknown_fields() {
    for name in DOGFOOD_NAMES {
        let mut raw = dogfood_loop_json(name);
        raw.as_object_mut()
            .expect("obj")
            .insert("futureField".to_owned(), json!({ "keep": 1 }));
        let flow = read_flow_loop(name, &raw).expect("read");
        let written = write_flow_loop(&flow);
        assert!(same_json(&written, &raw), "round-trip mismatch for {name}");
    }
}

#[test]
fn loop_edits_preserve_unrecognized_fields_on_options_and_nested_objects() {
    let name = "usine/start-dev";
    let mut raw = dogfood_loop_json(name);
    raw["timeout"] = json!(30);
    raw["selector"] = json!({"_tag": "Some", "value": {"repos": ["acme/web"], "owner": "acme"}});
    raw["ci"]["value"]["retries"] = json!(2);
    raw["labels"]["value"]["onGreen"]["pullRequest"]["notify"] = json!(true);
    raw["labels"]["value"]["onStart"]["color"] = json!("red");
    raw["priority"]["extra"] = json!(["low"]);
    let original = read_flow_loop(name, &raw).expect("loop");
    let mut edited = original.clone();
    edited.agent = "other".into();
    let mut expected = raw.clone();
    expected["agent"] = json!("other");
    assert_eq!(write_flow_loop(&edited), expected);

    edited.selector = None;
    edited.ci.as_mut().expect("ci").timeout_seconds = 900;
    edited.priority = Some(json!(3));
    expected["selector"]["value"] = json!({"owner": "acme"});
    expected["ci"]["value"]["timeoutSeconds"] = json!(900);
    expected["priority"] = json!({"_tag": "Some", "value": 3, "extra": ["low"]});
    let patched = crate::flow::model::codec::patch_flow_loop_value(&raw, &raw, &original, &edited);
    assert_eq!(patched, expected);

    let mut switched = read_flow_loop(name, &patched).expect("patched loop");
    switched.priority = None;
    switched.stream = FlowStream::Pr;
    let saved = write_flow_loop(&switched);
    assert_eq!(saved["priority"], json!({"_tag": "None", "extra": ["low"]}));
    assert_eq!(saved["trigger"]["on"], "pr");
    assert_eq!(
        saved["labels"]["value"]["onGreen"],
        json!({"add": [], "remove": ["agent-in-progress"]})
    );
}

#[test]
fn renaming_an_outcome_moves_its_unknown_fields() {
    let name = "usine/review-pr";
    let mut raw = dogfood_loop_json(name);
    raw["extension"] = json!(17);
    raw["labels"]["value"]["extra"] = json!(true);
    raw["labels"]["value"]["outcomes"]["passed"]["policy"] = json!({"notify": true});
    let original = read_flow_loop(name, &raw).expect("loop");
    let edited = apply_edit(
        &original,
        &LoopEdit::RenameOutcome {
            name: "passed".into(),
            to: "approved".into(),
        },
    );
    let saved = write_flow_loop_labels(&raw, &edited);
    assert_eq!(saved["extension"], 17);
    assert_eq!(saved["labels"]["value"]["extra"], true);
    let outcomes = &saved["labels"]["value"]["outcomes"];
    assert_eq!(
        outcomes["approved"],
        raw["labels"]["value"]["outcomes"]["passed"]
    );
    assert!(outcomes.get("passed").is_none());
}

#[test]
fn renaming_a_label_preserves_refunded_and_charged_outcomes() {
    let name = "usine/review-pr";
    let mut raw = dogfood_loop_json(name);
    let outcomes = &mut raw["labels"]["value"]["outcomes"];
    outcomes["head-moved"]["charge"] = json!(false);
    outcomes["passed"]["charge"] = json!(true);
    let flow = read_flow_loop(name, &raw).expect("read outcomes");
    let edited = apply_edit(
        &flow,
        &LoopEdit::RenameLabel {
            from: "ready-for-review".to_owned(),
            to: "review".to_owned(),
        },
    );
    let saved = write_flow_loop(&edited);
    let outcomes = &saved["labels"]["value"]["outcomes"];
    assert_eq!(outcomes["head-moved"]["add"], json!(["review"]));
    assert_eq!(outcomes["head-moved"]["charge"], false);
    assert_eq!(outcomes["passed"]["charge"], true);
    assert!(outcomes["findings"].get("charge").is_none());
    assert_eq!(
        read_flow_loop(name, &saved).expect("reload").labels,
        edited.labels
    );
}

#[test]
fn restores_none_labels_when_undeclared_loop_edit_is_undone_and_keeps_declared_empty_block() {
    // 1. Loop that originally had labels: None returns to None after add+remove.
    let mut no_labels = dogfood_loop_json("usine/review-pr");
    no_labels["labels"] = json!({ "_tag": "None" });
    let flow = read_flow_loop("usine/review-pr", &no_labels).expect("read");
    let slot = LabelSlot::Moment {
        moment: MomentRef::Start,
        key: MomentLabelKey::Add,
    };
    let added = apply_edit(&flow, &label_edit(slot.clone(), "agent-in-progress", true));
    let added_json = write_flow_loop(&added);
    assert_eq!(
        added_json["labels"],
        json!({ "_tag": "Some", "value": { "onStart": { "add": ["agent-in-progress"], "remove": [] } } })
    );
    let undone = apply_edit(&added, &label_edit(slot, "agent-in-progress", false));
    assert!(same_json(&write_flow_loop(&undone), &no_labels));

    // 2. Loop that originally had labels: Some keeps { _tag: "Some", value: {} } when last change removed.
    let rebase = dogfood_flow_loop("usine/rebase-pr");
    let step1 = apply_edit(
        &rebase,
        &label_edit(
            LabelSlot::Moment {
                moment: MomentRef::Blocked,
                key: MomentLabelKey::Remove,
            },
            "ready-for-review",
            false,
        ),
    );
    let step2 = apply_edit(
        &step1,
        &label_edit(
            LabelSlot::Moment {
                moment: MomentRef::Blocked,
                key: MomentLabelKey::Remove,
            },
            "ready-to-merge",
            false,
        ),
    );
    let step3 = apply_edit(
        &step2,
        &LoopEdit::RemoveOutcome {
            name: "rebased".to_owned(),
        },
    );
    let step4 = apply_edit(
        &step3,
        &LoopEdit::RemoveOutcome {
            name: "head-moved".to_owned(),
        },
    );
    assert_eq!(
        write_flow_loop(&step4)["labels"],
        json!({ "_tag": "Some", "value": {} })
    );
}

#[test]
fn computes_moments_rows_lines_and_problem_places() {
    let all_loops = dogfood_loops();
    let all_lines = lines(&all_loops);
    let got_lines: Vec<(&str, &str, &str)> = all_lines
        .iter()
        .map(|l| (l.loop_id.as_str(), l.moment_id.as_str(), l.label.as_str()))
        .collect();
    assert_eq!(
        got_lines,
        vec![
            ("usine/start-dev", "start", "agent-in-progress"),
            ("usine/start-dev", "green-pr", "ready-for-review"),
            ("usine/review-pr", "outcome:passed", "ready-to-merge"),
            (
                "usine/review-pr",
                "outcome:findings",
                "agent-review-findings"
            ),
            ("usine/review-pr", "outcome:head-moved", "ready-for-review"),
            (
                "usine/act-on-findings",
                "outcome:nothing-to-fix",
                "ready-for-review"
            ),
            ("usine/act-on-findings", "green", "ready-for-review"),
            ("usine/act-on-findings", "question", "agent-review-findings"),
        ]
    );

    let rebase_rows: Vec<String> = rows(&dogfood_flow_loop("usine/rebase-pr"), None)
        .into_iter()
        .map(|m| m.id)
        .collect();
    assert_eq!(rebase_rows, vec!["blocked"]);

    let start_dev_rows: Vec<String> = rows(&dogfood_flow_loop("usine/start-dev"), None)
        .into_iter()
        .map(|m| m.id)
        .collect();
    assert_eq!(start_dev_rows, vec!["start", "green", "green-pr"]);

    let check_place = |path: Vec<Value>| {
        problem_place(&ConfigProblem {
            path,
            message: "msg".to_owned(),
            expression: None,
            position: None,
        })
    };
    assert_eq!(
        check_place(vec![json!("trigger"), json!("if")]),
        ProblemPlace::Field("condition".to_owned())
    );
    assert_eq!(
        check_place(vec![json!("trigger"), json!("label"), json!(0)]),
        ProblemPlace::Field("trigger".to_owned())
    );
    assert_eq!(
        check_place(vec![json!("body")]),
        ProblemPlace::Field("prompt".to_owned())
    );
    assert_eq!(
        check_place(vec![json!("maxCycles")]),
        ProblemPlace::Field("cycles".to_owned())
    );
    assert_eq!(
        check_place(vec![
            json!("labels"),
            json!("value"),
            json!("outcomes"),
            json!("passed"),
            json!("add")
        ]),
        ProblemPlace::Moment(MomentRef::Outcome("passed".to_owned()))
    );
    assert_eq!(
        check_place(vec![
            json!("labels"),
            json!("value"),
            json!("onGreen"),
            json!("pullRequest")
        ]),
        ProblemPlace::Moment(MomentRef::GreenPr)
    );
    assert_eq!(check_place(vec![json!("selector")]), ProblemPlace::General);
}

#[test]
fn new_loop_template_decodes_cleanly() {
    let tpl = new_loop_template("usine", "triage", "developer");
    let flow = read_flow_loop("usine/triage", &tpl).expect("template parses");
    assert_eq!(flow.id, "usine/triage");
    assert_eq!(flow.short_name, "triage");
    assert_eq!(flow.stream, FlowStream::Issue);
    assert_eq!(flow.agent, "developer");
    assert_eq!(flow.max_cycles, 3);
    assert_eq!(flow.step, "run");
}

#[test]
fn moving_a_label_keeps_project_lane_and_source_fields() {
    let project = json!({
        "id": "app", "extra": 7,
        "lanes": [
            {"name": "Ready", "sources": [{"label": "queued", "priority": 2}]},
            {"name": "Review", "color": "blue", "sources": [{"state": "pr-open", "filter": true}]}
        ]
    });
    let lanes = read_lanes(&project).expect("project lanes");
    let moved = with_lane_label(&lanes, "queued", Some("Review"));
    let saved = lanes_json(&project, &moved);
    assert_eq!(saved["extra"], 7);
    assert_eq!(
        saved["lanes"],
        json!([
            {"name": "Review", "color": "blue", "sources": [
                {"state": "pr-open", "filter": true}, {"label": "queued", "priority": 2}
            ]}
        ])
    );
}

#[test]
fn lane_operations_match_board_rules() {
    let lanes = vec![
        FlowLane {
            extra: Default::default(),
            name: "Ready".to_owned(),
            sources: vec![FlowLaneSource::label("ready-for-agent".to_owned())],
        },
        FlowLane {
            extra: Default::default(),
            name: "Review".to_owned(),
            sources: vec![
                FlowLaneSource::label("ready-for-review".to_owned()),
                FlowLaneSource::label("agent-review-findings".to_owned()),
            ],
        },
        FlowLane {
            extra: Default::default(),
            name: "Merge".to_owned(),
            sources: vec![FlowLaneSource::label("ready-to-merge".to_owned())],
        },
        FlowLane {
            extra: Default::default(),
            name: "Done".to_owned(),
            sources: vec![FlowLaneSource::state("pr-merged".to_owned())],
        },
    ];

    let proj = lanes_json(&json!({ "id": "usine" }), &lanes);
    assert_eq!(read_lanes(&proj), Some(lanes.clone()));
    assert_eq!(read_lanes(&json!({ "id": "usine" })), Some(Vec::new()));
    assert_eq!(read_lanes(&json!({ "lanes": [{ "name": "Ready" }] })), None);
    assert_eq!(label_lane_names(&lanes), vec!["Ready", "Review", "Merge"]);
    assert_eq!(
        lane_of(&lanes, "Ready-For-Review").as_deref(),
        Some("Review")
    );
    assert_eq!(lane_of(&lanes, "needs-design"), None);

    let renamed = rename_lane_label(&lanes, "ready-for-review", "review-me");
    assert_eq!(lane_of(&renamed, "review-me").as_deref(), Some("Review"));
    assert_eq!(lane_of(&renamed, "ready-for-review"), None);

    // Dropping the only label removes the empty lane.
    let dropped_ready = without_lane_label(&lanes, "ready-for-agent");
    let names: Vec<&str> = dropped_ready.iter().map(|l| l.name.as_str()).collect();
    assert_eq!(names, vec!["Review", "Merge", "Done"]);

    // New lane replaces emptied lane.
    let ship = with_lane_label(&lanes, "ready-to-merge", Some("Ship"));
    assert_eq!(
        ship.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(),
        vec!["Ready", "Review", "Ship", "Done"]
    );
    // New lane comes after lane that kept another label.
    let findings = with_lane_label(&lanes, "agent-review-findings", Some("Findings"));
    assert_eq!(
        findings.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(),
        vec!["Ready", "Review", "Findings", "Merge", "Done"]
    );
    // Label without a lane creates new lane after last lane with a label.
    let design = with_lane_label(&lanes, "needs-design", Some("Design"));
    assert_eq!(
        design.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(),
        vec!["Ready", "Review", "Merge", "Design", "Done"]
    );
}

#[test]
fn graph_color_lifting_usage_notes_and_trace_linking() {
    // Dark colors lift toward white; bright colors stay unchanged.
    assert!(luminance(0, 0, 0) < 0.01);
    assert!((luminance(255, 255, 255) - 1.0).abs() < 0.01);
    let lifted_dark = label_text_color_rgb("0052cc");
    assert!(lifted_dark.0 > 0x00 && lifted_dark.1 > 0x52 && lifted_dark.2 > 0xcc);
    let bright = label_text_color_rgb("fef2c0");
    assert_eq!(bright, (0xfe, 0xf2, 0xc0));

    let all_loops = dogfood_loops();
    let row = label_row(&dogfood_lanes(), &dogfood_declared_labels(), &all_loops);
    assert_eq!(
        label_note("ready-for-agent", &all_loops),
        Some(LabelNote::ByHand)
    );
    assert_eq!(
        label_note("needs-design", &all_loops),
        Some(LabelNote::Unused)
    );
    assert_eq!(label_note("ready-for-review", &all_loops), None);

    assert_eq!(
        label_items("ready-for-agent", &all_loops),
        vec![FlowStream::Issue]
    );
    assert_eq!(
        label_items("ready-for-review", &all_loops),
        vec![FlowStream::Pr]
    );
    assert_eq!(
        label_items("needs-design", &all_loops),
        Vec::<FlowStream>::new()
    );

    let usage = label_usage("ready-for-review", &all_loops);
    assert_eq!(usage.starts, vec!["usine/review-pr", "usine/rebase-pr"]);
    assert_eq!(usage.adds.len(), 4);

    let layout = layout_flow(&row, &all_loops, None);
    let lit = linked(
        &Focus::Label("agent-review-findings".to_owned()),
        &all_loops,
        &row,
        &layout.edges,
    );
    assert!(lit.contains_loop("usine/act-on-findings"));
    assert!(lit.contains_loop("usine/review-pr"));
    assert!(!lit.contains_loop("usine/start-dev"));
    assert!(lit.contains_edge("usine/review-pr|outcome:findings|agent-review-findings"));
    assert!(lit.contains_edge("usine/act-on-findings|green|ready-for-review"));
    assert!(lit.contains_edge("usine/act-on-findings|trigger|agent-review-findings"));
    assert!(!lit.contains_edge("usine/review-pr|trigger|ready-for-review"));

    let line_lit = linked(
        &Focus::Line("usine/review-pr|outcome:passed|ready-to-merge".to_owned()),
        &all_loops,
        &row,
        &layout.edges,
    );
    assert_eq!(line_lit.loops.len(), 1);
    assert!(line_lit.contains_loop("usine/review-pr"));
    assert!(line_lit.contains_label("ready-to-merge"));
}

#[test]
fn edits_enforce_disjoint_lists_outcome_validation_and_label_renaming() {
    let review = dogfood_flow_loop("usine/review-pr");
    assert_eq!(
        parse_outcome(&review, "Approved Elsewhere", "Ok.", None),
        Err(OutcomeProblem::Name)
    );
    assert_eq!(
        parse_outcome(&review, "findings", "Found.", None),
        Err(OutcomeProblem::Taken)
    );
    assert_eq!(
        parse_outcome(&review, "approved", "  \n", None),
        Err(OutcomeProblem::When)
    );
    assert_eq!(
        parse_outcome(&review, " approved ", " Approved. ", None),
        Ok(ParsedOutcome {
            name: "approved".to_owned(),
            when: "Approved.".to_owned()
        })
    );
    assert!(!can_declare_outcomes(&dogfood_flow_loop("usine/start-dev")));
    assert!(can_declare_outcomes(&dogfood_flow_loop(
        "usine/act-on-findings"
    )));
    assert!(!can_remove_start_label(&dogfood_flow_loop(
        "usine/start-dev"
    )));
    assert!(can_remove_start_label(&dogfood_flow_loop(
        "usine/rebase-pr"
    )));

    // Disjoint enforcement across add/remove and label/without.
    let moved = apply_edit(
        &review,
        &label_edit(
            LabelSlot::Moment {
                moment: MomentRef::Outcome("passed".to_owned()),
                key: MomentLabelKey::Remove,
            },
            "ready-to-merge",
            true,
        ),
    );
    let moved = apply_edit(
        &moved,
        &label_edit(
            LabelSlot::Trigger(TriggerLabelKey::Label),
            "review-passed",
            true,
        ),
    );
    assert!(
        moved.labels.as_ref().expect("labels").outcomes[0]
            .add
            .is_empty()
    );
    assert_eq!(moved.label, vec!["ready-for-review", "review-passed"]);
    assert_eq!(moved.without, vec!["ready-to-merge"]);

    // Case-insensitive label rename with deduplication.
    let renamed = apply_edit(
        &review,
        &LoopEdit::RenameLabel {
            from: "Ready-For-Review".to_owned(),
            to: "review-me".to_owned(),
        },
    );
    assert_eq!(renamed.label, vec!["review-me"]);
    assert_eq!(
        renamed.labels.as_ref().expect("labels").on_start,
        Some(LabelChange {
            add: Vec::new(),
            remove: vec!["review-me".to_owned()]
        })
    );
}

#[test]
fn payload_fields_and_configuration_view_deserialization() {
    let issue_fields = payload_fields_for_stream(FlowStream::Issue);
    assert!(issue_fields.iter().any(|f| f.path == "repo.name"));
    assert!(
        issue_fields
            .iter()
            .any(|f| f.path == "item.labels.nodes[0].name")
    );
    assert!(!issue_fields.iter().any(|f| f.path == "item.mergeable"));

    let pr_fields = payload_fields_for_stream(FlowStream::Pr);
    assert!(pr_fields.iter().any(|f| f.path == "item.mergeable"));
    assert!(
        pr_fields
            .iter()
            .any(|f| f.path == "item.statusCheckRollup.state")
    );

    let sched_fields = payload_fields_for_stream(FlowStream::Schedule);
    assert!(sched_fields.iter().any(|f| f.path == "item.tick.cron"));

    let (inserted, cursor) = insert_payload_field("Fix #", 5, "item.number", true);
    assert_eq!(inserted, "Fix #{{ item.number }}");
    assert_eq!(cursor, inserted.len());

    let (replaced, _) = insert_payload_field("item.la == true", 7, "item.labels.totalCount", false);
    assert_eq!(replaced, "item.labels.totalCount == true");

    // Full ConfigurationView wire JSON matching apps/web fixture.ts.
    let config: ConfigurationView = serde_json::from_value(json!({
        "projects": [{
            "id": "usine",
            "name": "Usine",
            "repositories": ["basaltbytes/usine"],
            "lanes": [
                { "name": "Ready", "sources": [{ "label": "ready" }] },
                { "name": "Done", "sources": [{ "state": "pr-merged" }] }
            ],
            "labels": [{ "name": "ready", "color": "0e8a16", "description": "Ready for work" }],
            "releaseBranches": ["changeset-release/*"]
        }],
        "loops": [],
        "quarantinedLoops": [{
            "name": "usine/broken",
            "file": "projects/usine/loops/broken.md",
            "error": {
                "_tag": "ConfigFileError",
                "file": "projects/usine/loops/broken.md",
                "stage": "schema",
                "message": "Invalid loop"
            }
        }],
        "agents": [{
            "name": "developer",
            "file": "agents/developer.md",
            "harness": "default",
            "model": "primary",
            "effort": "high",
            "persona": "Build changes",
            "loops": ["usine/start-dev"]
        }],
        "repositories": [{
            "name": "basaltbytes/usine",
            "tags": ["engine"],
            "lanes": [{
                "name": "Ready",
                "sources": [
                    { "_tag": "Label", "label": { "name": "ready", "onGitHub": true, "color": "0e8a16", "declared": true } },
                    { "_tag": "State", "state": "pr-open" }
                ]
            }],
            "declaredLabels": [{ "name": "ready", "onGitHub": true, "color": "0e8a16", "declared": true }],
            "loops": ["usine/start-dev"]
        }]
    }))
    .expect("deserialize ConfigurationView");
    assert_eq!(config.projects.len(), 1);
    assert_eq!(
        config.projects[0].release_branches,
        vec!["changeset-release/*"]
    );
    assert_eq!(project_quarantined(&config, "usine").len(), 1);
    assert_eq!(
        config.repositories[0].declared_labels[0].on_github,
        Some(true)
    );
}

#[test]
fn plugin_namespaced_streams_decode_preserve_namespace_and_switch_cleanly() {
    let issue_json = json!({
        "name": "basaltbytes-usine/start-dev",
        "trigger": {
            "on": "github.issue",
            "if": "item.state == \"OPEN\"",
            "label": ["ready-for-agent"]
        },
        "selector": { "_tag": "None" },
        "approval": "none",
        "maxCycles": 3,
        "ci": { "_tag": "None" },
        "check": { "_tag": "None" },
        "labels": { "_tag": "None" },
        "permissions": "write",
        "priority": { "_tag": "None" },
        "step": "implement",
        "agent": "developer",
        "body": "Complete #{{ item.number }}.\n"
    });
    let issue_loop = read_flow_loop("basaltbytes-usine/start-dev", &issue_json)
        .expect("decode github.issue loop");
    assert_eq!(issue_loop.stream, FlowStream::Issue);
    assert!(issue_loop.stream.is_item_stream());

    // Round-trip write preserves plugin-namespaced `github.issue`.
    let written = write_flow_loop(&issue_loop);
    assert_eq!(
        written.get("trigger").and_then(|t| t.get("on")),
        Some(&json!("github.issue"))
    );

    // Switching stream on a namespaced loop emits `github.pr` (not legacy `pr`).
    let mut as_pr = issue_loop.clone();
    as_pr.stream = FlowStream::Pr;
    let patched = crate::flow::model::codec::patch_flow_loop_value(
        &issue_json,
        &issue_json,
        &issue_loop,
        &as_pr,
    );
    assert_eq!(
        patched.get("trigger").and_then(|t| t.get("on")),
        Some(&json!("github.pr"))
    );
    let reparsed_pr =
        read_flow_loop("basaltbytes-usine/start-dev", &patched).expect("decode github.pr loop");
    assert_eq!(reparsed_pr.stream, FlowStream::Pr);

    // Legacy `issue` loops keep legacy wire names on switch for older servers.
    let legacy_json = new_loop_template("usine", "legacy", "developer");
    let legacy_loop = read_flow_loop("usine/legacy", &legacy_json).expect("decode legacy loop");
    let mut legacy_pr = legacy_loop.clone();
    legacy_pr.stream = FlowStream::Pr;
    let legacy_patched = crate::flow::model::codec::patch_flow_loop_value(
        &legacy_json,
        &legacy_json,
        &legacy_loop,
        &legacy_pr,
    );
    assert_eq!(
        legacy_patched.get("trigger").and_then(|t| t.get("on")),
        Some(&json!("pr"))
    );

    // `new_loop_template_on` targets namespaced stream when requested.
    let modern_tpl = new_loop_template_on("usine", "modern", "developer", "github.issue");
    assert_eq!(
        modern_tpl.get("trigger").and_then(|t| t.get("on")),
        Some(&json!("github.issue"))
    );
}

#[test]
fn preserves_plugin_fields_detects_top_level_outcomes_and_tracks_effect_labels() {
    let modern_loop_json = json!({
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
        "tools": [
            "slack.post",
            { "use": "github.comment", "with": { "prefix": "[triage]" } }
        ],
        "toolBudget": 40,
        "outcomes": {
            "triaged": { "when": "Issue is categorized." }
        },
        "effects": [
            {
                "use": "github.labels",
                "on": ["outcome.triaged"],
                "with": {
                    "add": ["triaged", "{{ item.label }}"],
                    "remove": ["needs-triage"],
                    "target": "pull_request"
                }
            },
            {
                "use": "slack.notify",
                "on": ["succeeded"],
                "with": {
                    "channel": "#triage",
                    "add": ["needs-triage"]
                }
            }
        ],
        "permissions": "write",
        "priority": { "_tag": "None" },
        "step": "run",
        "agent": "developer",
        "body": "Triage #{{ item.number }}.\n"
    });

    let flow = read_flow_loop("usine/triage", &modern_loop_json).expect("decode modern loop");
    assert!(flow.has_top_level_outcomes);
    assert!(!can_declare_outcomes(&flow));

    // Top-level outcomes absent / null / Effect None all report false.
    let legacy = dogfood_flow_loop("usine/review-pr");
    assert!(!legacy.has_top_level_outcomes);
    assert!(can_declare_outcomes(&legacy));
    let mut null_outcomes = dogfood_loop_json("usine/review-pr");
    null_outcomes["outcomes"] = Value::Null;
    assert!(
        !read_flow_loop("usine/review-pr", &null_outcomes)
            .expect("null outcomes")
            .has_top_level_outcomes
    );
    let mut none_outcomes = dogfood_loop_json("usine/review-pr");
    none_outcomes["outcomes"] = json!({ "_tag": "None" });
    assert!(
        !read_flow_loop("usine/review-pr", &none_outcomes)
            .expect("none outcomes")
            .has_top_level_outcomes
    );

    // Label discovery and usage include labels referenced only in `github.labels` effects.
    let loops = vec![flow.clone()];
    let usage_removed = label_usage("needs-triage", &loops);
    assert!(usage_removed.starts.is_empty());
    assert!(usage_removed.adds.is_empty());
    assert!(usage_removed.removes.is_empty());
    assert_eq!(usage_removed.effect_removes.len(), 1);
    assert_eq!(usage_removed.effect_removes[0].loop_id, "usine/triage");
    assert_eq!(usage_removed.effect_removes[0].on, vec!["outcome.triaged"]);
    assert_eq!(usage_loops(&usage_removed), vec!["usine/triage"]);

    let usage_added = label_usage("triaged", &loops);
    assert_eq!(usage_added.effect_adds.len(), 1);
    assert_eq!(usage_loops(&usage_added), vec!["usine/triage"]);
    assert_eq!(label_note("triaged", &loops), None);
    assert_eq!(label_note("needs-triage", &loops), None);
    assert_eq!(label_items("triaged", &loops), vec![FlowStream::Pr]);

    // `label_row` discovers literal effect labels while skipping CEL template strings.
    let discovered: Vec<String> = label_row(&[], &[], &loops)
        .into_iter()
        .map(|l| l.name)
        .collect();
    assert_eq!(discovered, vec!["triaged", "needs-triage"]);

    // `RenameLabel` updates `github.labels` effects while preserving other effects and plugin keys.
    let renamed = apply_edit(
        &flow,
        &LoopEdit::RenameLabel {
            from: "Needs-Triage".to_owned(),
            to: "triage-queue".to_owned(),
        },
    );
    let written = write_flow_loop(&renamed);
    assert_eq!(
        written["effects"][0]["with"],
        json!({
            "add": ["triaged", "{{ item.label }}"],
            "remove": ["triage-queue"],
            "target": "pull_request"
        })
    );
    // Unrelated `slack.notify` effect is untouched even though its `with.add` has the same string.
    assert_eq!(written["effects"][1], modern_loop_json["effects"][1]);
    assert_eq!(written["tools"], modern_loop_json["tools"]);
    assert_eq!(written["toolBudget"], modern_loop_json["toolBudget"]);
    assert_eq!(written["outcomes"], modern_loop_json["outcomes"]);
    assert_eq!(written["repository"], modern_loop_json["repository"]);

    // `write_flow_loop_labels` also writes updated `effects` and preserves plugin fields.
    let labels_written = write_flow_loop_labels(&modern_loop_json, &renamed);
    assert!(same_json(&labels_written, &written));

    // Form edits via `patch_flow_loop_value` preserve `tools`, `toolBudget`, `effects`, `outcomes`, `repository`.
    let mut edited = renamed.clone();
    edited.agent = "reviewer".to_owned();
    let patched = crate::flow::model::codec::patch_flow_loop_value(
        &written,
        &modern_loop_json,
        &renamed,
        &edited,
    );
    assert_eq!(patched["agent"], json!("reviewer"));
    assert_eq!(patched["tools"], modern_loop_json["tools"]);
    assert_eq!(patched["toolBudget"], modern_loop_json["toolBudget"]);
    assert_eq!(patched["outcomes"], modern_loop_json["outcomes"]);
    assert_eq!(patched["repository"], modern_loop_json["repository"]);
    assert_eq!(patched["effects"], written["effects"]);
}

#[test]
fn item_access_round_trips_and_is_removed_on_switch_to_schedule() {
    use crate::flow::model::codec::patch_flow_loop_value;

    let mut value = new_loop_template("core", "review", "reviewer");
    let id = "core/review";
    let original = read_flow_loop(id, &value).unwrap();
    assert!(write_flow_loop(&original).get("item").is_none());
    for mode in ["shared", "exclusive"] {
        value["item"] = json!(mode);
        let flow = read_flow_loop(id, &value).unwrap();
        assert_eq!(flow.item.as_deref(), Some(mode));
        assert_eq!(write_flow_loop(&flow)["item"], mode);
        let mut next = flow.clone();
        next.stream = FlowStream::Schedule;
        next.cron = Some("0 * * * *".to_owned());
        assert!(write_flow_loop(&next).get("item").is_none());
        let patch = patch_flow_loop_value(&value, &value, &flow, &next);
        assert!(patch.get("item").is_none());
    }
    assert_eq!(
        problem_place_for_path(&[json!("item")]),
        ProblemPlace::Field("item".to_owned())
    );
}

#[test]
fn plugin_settings_and_explicit_backfill_survive_loop_edits() {
    let mut value = new_loop_template("p", "events", "agent");
    value["trigger"] = json!({"on":"alerts.event","if":"true","depth":3,"backfill":false});
    value["item"] = json!("shared");
    let mut flow = read_flow_loop("p/events", &value).unwrap();
    assert_eq!(flow.stream.as_wire(), "alerts.event");
    assert_eq!(flow.backfill, Some(false));
    flow.backfill = Some(true);
    let written = write_flow_loop(&flow);
    assert_eq!(written["item"], "shared");
    assert_eq!(
        written["trigger"],
        json!({"on":"alerts.event","if":"true","depth":3,"backfill":true})
    );
}

#[test]
fn switching_to_schedule_clears_plugin_settings_and_preserves_edited_cron_and_zone() {
    let mut value = new_loop_template("p", "daily", "agent");
    value["trigger"] = json!({"on":"alerts.event","if":"true","depth":3,"backfill":true});
    let flow = read_flow_loop("p/daily", &value).unwrap();
    let mut daily = flow.clone();
    daily.stream = FlowStream::Schedule;
    daily.cron = Some("0 10 * * *".into());
    daily.time_zone = Some("Europe/Paris".into());
    let patched = crate::flow::model::codec::patch_flow_loop_value(&value, &value, &flow, &daily);
    assert_eq!(
        patched["trigger"],
        json!({"on":"schedule","if":"true","cron":"0 10 * * *","tz":"Europe/Paris"})
    );
    let decoded = read_flow_loop("p/daily", &patched).unwrap();
    assert_eq!(write_flow_loop(&decoded)["trigger"], patched["trigger"]);
    let mut issues = decoded.clone();
    issues.stream = FlowStream::Issue;
    let switched =
        crate::flow::model::codec::patch_flow_loop_value(&patched, &patched, &decoded, &issues);
    assert_eq!(
        switched["trigger"],
        json!({"on":"github.issue","if":"true"})
    );
}
