//! Which loops Flow has on its canvas and below it, the labels that effects set, and the empty state.

use rune::{Key, KeyEvent, Runtime};
use rune_kit::headless::select_option_key;
use serde_json::{Value, json};
use usine_rune_core::api::types::{
    ConfigProblem, ConfigurationEntityKey, ConfigurationEntityView, LoopFileView,
    QuarantinedLoopView,
};
use usine_rune_core::commands::BackendEvent;
use usine_rune_core::flow::{EdgeKind, Focus, new_loop_template};

use super::drawer::click_in_drawer;
use super::read_only::{apply, refresh, shows_text};
use super::{build_loops_runtime, click_key, project_entity, stored_entity};
use crate::state::AppState;
use crate::ui::loops::{LoopsViewMode, open_loop_drawer};
use crate::ui::tests_design::keyed;

const SENTRY: &str = "loop-strip-core/triage-errors";
const TRIAGE: &str = "core/triage-errors";
const IMPLEMENT: &str = "core/implement";
const REVIEW: &str = "core/review";
/// A loop that a test creates.
const DEMO: &str = "core/demo";
/// The issue loop of `loops-flow-opened-issue`.
const START_DEV: &str = "core/start-dev";

fn shows_in(rt: &Runtime<AppState>, key: &str, expected: &str) -> bool {
    // A path has the `/` of a key encoded.
    let key = key.replace('/', "%2F");
    rt.elements()
        .iter()
        .any(|e| e.path.contains(&key) && e.text.as_deref() == Some(expected))
}

/// Catches a loop on a plugin's stream that Flow leaves out, and a press on it that opens nothing.
#[test]
fn flow_shows_a_loop_on_a_plugin_stream_beside_the_other_loops() {
    let (mut rt, _rx) = build_loops_runtime("loops-plugin");
    for key in [
        "flow-loop-node-core/implement",
        "loop-strip-core/nightly-audit",
        SENTRY,
    ] {
        assert!(rt.find(key).is_some(), "{key}");
    }
    assert!(shows_in(&rt, SENTRY, "sentry.issue"));
    assert!(!shows_in(&rt, SENTRY, "paused"));
    assert!(rt.find("flow-loop-node-core/triage-errors").is_none());

    click_key(&mut rt, SENTRY);
    assert_eq!(
        rt.state.loops_ui.drawer_loop.as_deref(),
        Some("core/triage-errors")
    );
}

/// Catches the empty state in a project whose only loop is on a plugin's stream.
#[test]
fn a_project_with_only_a_plugin_loop_is_not_empty() {
    let (rt, _rx) = build_loops_runtime("loops-plugin-only");
    assert!(rt.find("flow-empty-state").is_none());
    assert!(shows_in(&rt, SENTRY, "sentry.issue"));
    assert!(shows_in(&rt, SENTRY, "paused"));
    // The heading is about loops that start on a clock.
    assert!(!shows_text(&rt, "Schedule loops"));
}

/// Catches the empty state in a project with a loop that didn't load, and a project without loops
/// that doesn't get it.
#[test]
fn only_a_project_without_loops_is_empty() {
    let (mut rt, _rx) = build_loops_runtime("loops-plugin-only");
    rt.state.loops_ui.stored_loops.clear();
    if let Some(configuration) = rt.state.configuration.as_mut() {
        configuration.loops.clear();
        configuration.quarantined_loops = vec![QuarantinedLoopView {
            name: "core/broken".to_owned(),
            file: "loops/core/broken.md".to_owned(),
            ..QuarantinedLoopView::default()
        }];
    }
    refresh(&mut rt);
    assert!(rt.find("flow-empty-state").is_none());
    assert!(rt.find("quarantined-strip-core/broken").is_some());

    if let Some(configuration) = rt.state.configuration.as_mut() {
        configuration.quarantined_loops.clear();
    }
    refresh(&mut rt);
    assert!(rt.find("flow-empty-state").is_some());
}

fn edit_field(rt: &mut Runtime<AppState>, id: &str, path: &str, value: Option<Value>) {
    let ui = &mut rt.state.loops_ui;
    let (stored, flow) = ui.stored_loops[id].clone();
    ui.drafts.edit_loop_field(&stored, &flow, path, value);
    refresh(rt);
}

fn label_effect(on: &str, with: Value) -> Value {
    json!({ "use": "github.labels", "on": [on], "with": with })
}

/// Takes every label change from an issue loop, and the CI policy that needs one of them.
fn clear_label_changes(rt: &mut Runtime<AppState>, id: &str) {
    for key in ["ci", "labels"] {
        edit_field(rt, id, key, Some(json!({ "_tag": "None" })));
    }
}

/// Returns whether the canvas has a node for the loop, and whether a strip below it has the loop.
fn places(rt: &Runtime<AppState>, id: &str) -> (bool, bool) {
    (
        rt.find(&format!("flow-loop-node-{id}")).is_some(),
        rt.find(&format!("loop-strip-{id}")).is_some(),
    )
}

fn opacity(rt: &Runtime<AppState>, id: &str) -> f32 {
    rt.state.loops_ui.live_hover.loop_opacity(id).get()
}

/// Catches a loop that is in neither place, or in both, when it gets its first label or loses its
/// last one: an issue loop, a plugin loop, and a schedule loop.
#[test]
fn a_loop_is_on_the_canvas_only_while_it_has_a_label() {
    let (mut rt, _rx) = build_loops_runtime("loops-plugin");
    edit_field(&mut rt, IMPLEMENT, "trigger.label", None);
    assert_eq!(places(&rt, IMPLEMENT), (true, false), "it changes labels");
    clear_label_changes(&mut rt, IMPLEMENT);
    assert_eq!(places(&rt, IMPLEMENT), (false, true));
    assert!(shows_in(&rt, "loop-strip-core/implement", "Issue"));

    for id in [TRIAGE, "core/nightly-audit"] {
        assert_eq!(places(&rt, id), (false, true));
        let outcomes = json!({ "real": { "when": "You opened an issue for the defect." } });
        edit_field(&mut rt, id, "outcomes", Some(outcomes));
        let with = json!({ "target": "opened_issue", "add": ["ready"] });
        let effects = json!([label_effect("outcome.real", with)]);
        edit_field(&mut rt, id, "effects", Some(effects));
        assert_eq!(places(&rt, id), (true, false));
    }
}

/// Catches a hand-off between two loops that the canvas doesn't connect, a row that doesn't say that
/// the label is on the opened issue, and a node without the name of the loop's stream.
#[test]
fn an_opened_issue_leads_from_the_plugin_loop_to_the_issue_loop() {
    let (rt, _rx) = build_loops_runtime("loops-flow-opened-issue");
    let state = &rt.state;
    let scene = state
        .loops_ui
        .build_scene_data("core", state.configuration.as_ref());
    let edges: Vec<_> = scene
        .layout
        .edges
        .iter()
        .map(|edge| (edge.kind, edge.loop_id.as_str(), edge.label_name.as_str()))
        .collect();
    assert_eq!(edges.len(), 3, "{edges:?}");
    let [ready, working] = ["ready-for-agent", "agent-in-progress"];
    for edge in [
        (EdgeKind::Adds, TRIAGE, ready),
        (EdgeKind::Start, START_DEV, ready),
        (EdgeKind::Adds, START_DEV, working),
    ] {
        assert!(edges.contains(&edge), "{edge:?}");
    }

    let node = "flow-loop-node-core/triage-errors";
    for expected in ["sentry.issue", "real", "Opened issue", "+ ready-for-agent"] {
        assert!(shows_in(&rt, node, expected), "{expected}");
    }
}

/// Catches a node or a loop below the canvas without the mark of where its items come from, with
/// the mark of another tool, or with one mark for each kind of item.
#[test]
fn flow_marks_where_the_items_of_each_node_come_from() {
    let (rt, _rx) = build_loops_runtime("loops-flow-sources");
    let elements = rt.elements();
    for (key, mark) in [
        ("flow-label-ready-for-agent", "GitHub"),
        // This label is on issues and pull requests.
        ("flow-label-agent-in-progress", "GitHub"),
        ("flow-loop-node-core/start-dev", "GitHub"),
        ("flow-loop-node-core/review-pr", "GitHub"),
        ("flow-loop-node-core/triage-errors", "Sentry"),
        ("flow-loop-node-core/weekly-audit", "Schedule"),
        ("loop-strip-core/nightly-report", "Schedule"),
        ("loop-strip-core/count-errors", "Sentry"),
    ] {
        let node = keyed(&elements, key);
        let inside = elements.iter().filter(|e| e.path.starts_with(&node.path));
        let marks: Vec<_> = inside
            .filter(|e| e.role == "icon")
            .filter_map(|e| e.label.as_deref())
            .collect();
        assert_eq!(marks, [mark], "{key}");
    }
}

/// Catches an effect's row that opens the editor of the `labels` block, which doesn't have it.
#[test]
fn a_row_of_an_effect_opens_no_editor() {
    let (mut rt, _rx) = build_loops_runtime("loops-flow-opened-issue");
    click_key(&mut rt, "flow-row-core/triage-errors-opened-issue:real");
    assert_eq!(rt.state.loops_ui.open_moment, None);
}

/// Catches effects that the drawer leaves out or lets a member edit, and the label section on a
/// stream whose items have no labels.
#[test]
fn the_drawer_lists_the_effects_of_a_plugin_loop() {
    let (rt, _rx) = build_loops_runtime("loops-drawer-opened-issue");
    let effect = "drawer-effect-0-outcome.real";
    for expected in ["real", "Opened issue", "+ ready-for-agent"] {
        assert!(shows_in(&rt, effect, expected), "{expected}");
    }
    assert!(shows_text(&rt, "github.labels"));
    assert!(!shows_text(&rt, "Label changes"));
    assert!(rt.find("drawer-declare-labels-btn").is_none());
}

/// Catches a row of the canvas that cuts the names of its label changes, instead of the number of
/// the changes that don't fit, with all of them in the help. The count, the mark of a problem, and
/// the wider start of an "Opened issue" row each leave less room for the names. A single name that
/// is too long for the row still shows.
#[test]
fn a_row_shows_whole_label_changes_and_the_number_of_the_others() {
    let (mut rt, _rx) = build_loops_runtime("loops-flow-opened-issue");
    let question = (START_DEV, "question", "question");
    let opened_issue = (TRIAGE, "outcome.real", "opened-issue:real");
    let long = "waits-for-the-review-of-an-operator-of-this-project";
    let long_change = format!("+ {long}");
    for ((id, on, row), problem, add, remove, shown) in [
        (
            question,
            false,
            "review",
            &["changes-requested", "ci-failed"][..],
            &["+ review", "+2"][..],
        ),
        (
            question,
            false,
            "question",
            &["working"],
            &["+ question", "− working"],
        ),
        // The two names fit without the mark of the problem.
        (
            question,
            false,
            "question",
            &["under-review"],
            &["+ question", "− under-review"],
        ),
        (
            question,
            true,
            "question",
            &["under-review"],
            &["+ question", "+1"],
        ),
        // The two names fit in a row with the usual start.
        (
            opened_issue,
            false,
            "question",
            &["working"],
            &["+ question", "+1"],
        ),
        // The second name fits beside the first one, but not with the count.
        (
            question,
            false,
            "changes-requested",
            &["a", "b", "working"],
            &["+ changes-requested", "+3"],
        ),
        // The first name fits alone, but not with the count.
        (
            question,
            false,
            "ready-for-implementation",
            &["working"],
            &["+2"],
        ),
        (question, false, long, &["working"], &["+2"]),
        (question, false, long, &[], &[&long_change]),
    ] {
        let mut change = json!({ "add": [add], "remove": remove });
        if id == TRIAGE {
            change["target"] = json!("opened_issue");
        }
        edit_field(
            &mut rt,
            id,
            "effects",
            Some(json!([label_effect(on, change)])),
        );
        let problems = problem.then(|| ConfigProblem {
            path: vec![json!("labels"), json!("onQuestion")],
            message: "Unknown label".to_owned(),
            expression: None,
            position: None,
        });
        let ui = &mut rt.state.loops_ui;
        ui.loop_problems
            .insert(id.to_owned(), problems.into_iter().collect());
        refresh(&mut rt);

        let elements = rt.elements();
        let row = keyed(&elements, &format!("flow-row-{id}-{row}"));
        let texts = elements.iter().filter(|e| e.path.starts_with(&row.path));
        let changes: Vec<_> = texts
            .filter_map(|e| Some((e.text.as_deref()?, e.text_cut)))
            .filter(|(text, _)| text.starts_with(['+', '−']))
            .collect();
        let is_cut = |text: &str| text == long_change;
        let expected: Vec<_> = shown.iter().map(|text| (*text, is_cut(text))).collect();
        assert_eq!(changes, expected, "+ {add}, − {remove:?} in {on}");
        let removed = remove.iter().map(|name| format!(", − {name}"));
        let all = format!(": + {add}{}", removed.collect::<String>());
        let help = row.help.as_deref().unwrap_or_default();
        assert!(help.ends_with(&all), "{help}");
    }
}

/// Catches an effect that the drawer leaves out because the canvas has no row for it, and a removal
/// that the drawer or the canvas leaves out.
#[test]
fn the_drawer_lists_each_effect_that_the_loop_declares() {
    let (mut rt, _rx) = build_loops_runtime("loops-flow-opened-issue");
    let label = "agent-in-progress";
    let effects = json!([
        label_effect("succeeded", json!({ "add": ["ready-for-agent"] })),
        label_effect("start", json!({ "add": [], "remove": [] })),
        label_effect("question", json!({ "remove": [label] })),
    ]);
    edit_field(&mut rt, START_DEV, "effects", Some(effects));
    let removal = "− agent-in-progress";
    assert!(shows_in(&rt, "flow-row-core/start-dev-question", removal));

    open_loop_drawer(&mut rt.state, START_DEV);
    refresh(&mut rt);
    for (effect, shown) in [
        ("0-succeeded", ["succeeded", "Issue", "+ ready-for-agent"]),
        ("1-start", ["At start", "Issue", "No label changes"]),
        ("2-question", ["Question", "Issue", removal]),
    ] {
        for expected in shown {
            let row = format!("drawer-effect-{effect}");
            assert!(shows_in(&rt, &row, expected), "{effect}: {expected}");
        }
    }
}

/// Catches a node that says that its loop changes no labels when an effect without a row does, and one
/// that says nothing when no effect does.
#[test]
fn a_node_without_rows_says_whether_its_loop_changes_labels() {
    let (mut rt, _rx) = build_loops_runtime("loops-flow-opened-issue");
    clear_label_changes(&mut rt, START_DEV);
    for (moment, with, unchanged) in [
        ("start", json!({ "add": [], "remove": [] }), true),
        ("succeeded", json!({ "add": ["agent-in-progress"] }), false),
    ] {
        let effects = json!([label_effect(moment, with)]);
        edit_field(&mut rt, START_DEV, "effects", Some(effects));
        let node = "flow-loop-node-core/start-dev";
        assert!(rt.find(node).is_some(), "{moment}");
        assert_eq!(
            shows_in(&rt, node, "No label changes"),
            unchanged,
            "{moment}"
        );
        let elements = rt.elements();
        let mut keys = elements.iter().filter_map(|e| e.key.as_deref());
        assert!(!keys.any(|key| key.starts_with("flow-row-core/start-dev-")));
    }
}

/// Catches a label editor that moves or closes when its loop gets its first label or loses its last
/// one, and an open editor that takes another loop to the canvas.
#[test]
fn the_label_editor_stays_open_while_the_loop_changes_place() {
    let (mut rt, _rx) = build_loops_runtime("loops-flow-opened-issue");
    edit_field(&mut rt, TRIAGE, "effects", None);
    edit_field(&mut rt, START_DEV, "trigger.label", None);
    clear_label_changes(&mut rt, START_DEV);
    let editor = |rt: &Runtime<AppState>| rt.presented("change-editor-body").map(|(rect, _)| rect);
    let escape = |rt: &mut Runtime<AppState>| {
        rt.key(KeyEvent::from(Key::Escape));
        refresh(rt);
    };
    let below = (false, true);
    let on_canvas = (true, false);

    click_key(&mut rt, "loop-strip-core/start-dev");
    refresh(&mut rt);
    click_in_drawer(&mut rt, "drawer-declare-labels-btn");
    click_in_drawer(&mut rt, "drawer-row-core/start-dev-start");
    let opened = editor(&rt).expect("the editor beside the drawer");
    assert_eq!(places(&rt, START_DEV), below);
    click_key(&mut rt, "change-add-pick-ready-for-agent");
    refresh(&mut rt);
    assert_eq!(places(&rt, START_DEV), on_canvas);
    let moved = editor(&rt).expect("the editor after the first label");
    assert_eq!(moved[0], opened[0]);
    escape(&mut rt);
    assert_eq!(editor(&rt), None);
    click_key(&mut rt, "drawer-close-btn");
    refresh(&mut rt);

    let row = "flow-row-core/start-dev-start";
    click_key(&mut rt, row);
    refresh(&mut rt);
    let right_of_row = |rt: &Runtime<AppState>| {
        let ([x, _, width, _], _) = rt.presented(row).expect("the edited row");
        editor(rt).is_some_and(|editor| editor[0] >= x + width)
    };
    assert!(right_of_row(&rt));
    click_key(&mut rt, "change-add-rm-ready-for-agent");
    refresh(&mut rt);
    assert!(right_of_row(&rt));
    assert_eq!(places(&rt, START_DEV), on_canvas);
    assert_eq!(places(&rt, TRIAGE), below);
    escape(&mut rt);
    assert_eq!(places(&rt, START_DEV), below);
}

/// Catches a canvas that stays dimmed because the selected loop left it.
#[test]
fn a_selected_loop_that_leaves_the_canvas_dims_nothing() {
    let (mut rt, _rx) = build_loops_runtime("loops-plugin");
    rt.state.loops_ui.selected = Some(Focus::Loop(IMPLEMENT.to_owned()));
    refresh(&mut rt);
    assert!(opacity(&rt, "core/fix-ci") < 0.5);
    edit_field(&mut rt, IMPLEMENT, "trigger.label", None);
    clear_label_changes(&mut rt, IMPLEMENT);
    assert_eq!(opacity(&rt, "core/fix-ci"), 1.0);
}

/// Delivers a configuration that quarantines the loop, then the read of the project without it.
fn quarantine(rt: &mut Runtime<AppState>, id: &str) {
    let mut configuration = rt.state.configuration.clone().expect("configuration");
    configuration.loops.retain(|entry| entry.name != id);
    configuration.quarantined_loops = vec![QuarantinedLoopView {
        name: id.to_owned(),
        file: format!("loops/{id}.md"),
        ..QuarantinedLoopView::default()
    }];
    let stored = rt.state.loops_ui.stored_loops.iter();
    let loop_entities = stored
        .filter(|(stored, _)| *stored != id)
        .map(|(id, (entity, _))| stored_entity("loop", id, entity))
        .collect();
    let read = BackendEvent::FlowProjectLoaded {
        project: "core".into(),
        error: None,
        head_number: 13,
        project_entity: Some(project_entity(&rt.state)),
        loop_entities,
    };
    apply(rt, BackendEvent::ConfigurationLoaded(configuration));
    apply(rt, read);
}

/// Catches a loop that keeps its node, its lines or its chip after it's quarantined, because the open
/// drawer keeps its last read.
#[test]
fn a_quarantined_loop_has_only_its_card() {
    for (scene, before) in [
        ("loops-flow-opened-issue", (true, false)),
        ("loops-plugin", (false, true)),
    ] {
        let (mut rt, _rx) = build_loops_runtime(scene);
        open_loop_drawer(&mut rt.state, TRIAGE);
        refresh(&mut rt);
        assert_eq!(places(&rt, TRIAGE), before, "{scene}");

        quarantine(&mut rt, TRIAGE);

        assert!(rt.find("quarantined-strip-core/triage-errors").is_some());
        assert_eq!(places(&rt, TRIAGE), (false, false), "{scene}");
        let state = &rt.state;
        assert_eq!(state.loops_ui.drawer_loop.as_deref(), Some(TRIAGE));
        let flow = state
            .loops_ui
            .build_scene_data("core", state.configuration.as_ref());
        let mut edges = flow.layout.edges.iter();
        assert!(edges.all(|edge| edge.loop_id != TRIAGE), "{scene}");
    }
}

/// Catches a label editor that stays open without its row after its loop is quarantined, where it's
/// invisible and blocks the keys of the canvas, and one beside the drawer that closes with it.
#[test]
fn quarantine_closes_the_label_editor_of_the_canvas_only() {
    let (mut rt, _rx) = build_loops_runtime("loops");
    click_key(&mut rt, "flow-row-core/implement-start");
    refresh(&mut rt);
    click_key(&mut rt, "change-add-pick-review");
    refresh(&mut rt);
    assert!(rt.presented("change-editor-body").is_some());

    quarantine(&mut rt, IMPLEMENT);
    assert!(rt.find("quarantined-strip-core/implement").is_some());
    assert_eq!(places(&rt, IMPLEMENT), (false, false));
    assert!(rt.find("change-editor-body").is_none());
    let drafts = &rt.state.loops_ui.drafts.loops;
    assert!(drafts.contains_key(IMPLEMENT), "the draft is lost");
    rt.key(KeyEvent::from(Key::Text(" ".to_owned())));
    refresh(&mut rt);
    assert!(rt.find("flow-space-shield").is_some());

    let (mut rt, _rx) = build_loops_runtime("loops");
    open_loop_drawer(&mut rt.state, IMPLEMENT);
    refresh(&mut rt);
    click_in_drawer(&mut rt, "drawer-row-core/implement-start");
    quarantine(&mut rt, IMPLEMENT);
    assert!(rt.presented("change-editor-body").is_some());
}

/// Catches the form of a label that stays open and invisible when the only loop with the label is
/// quarantined, and the form of a label that the canvas keeps, which closes with it.
#[test]
fn quarantine_closes_the_form_of_a_label_that_leaves_the_canvas() {
    for (label, stays) in [("only-here", false), ("review", true)] {
        let (mut rt, _rx) = build_loops_runtime("loops");
        let trigger = Some(json!(["only-here"]));
        edit_field(&mut rt, IMPLEMENT, "trigger.label", trigger);
        // The new label is outside the window.
        click_key(&mut rt, "flow-zoom-fit");
        refresh(&mut rt);
        rt.click(&format!("flow-label-{label}"));
        refresh(&mut rt);
        assert!(rt.state.loops_ui.open_label.is_some(), "{label}");

        quarantine(&mut rt, IMPLEMENT);
        assert_eq!(rt.state.loops_ui.open_label.is_some(), stays, "{label}");
        rt.key(KeyEvent::from(Key::Text(" ".to_owned())));
        refresh(&mut rt);
        assert_eq!(rt.find("flow-space-shield").is_none(), stays, "{label}");
    }
}

/// Catches the form of a label that closes and loses its text when a loop is quarantined, although
/// another loop keeps the label on the canvas in a different case.
#[test]
fn quarantine_keeps_the_form_of_a_label_that_another_loop_spells_differently() {
    let (mut rt, _rx) = build_loops_runtime("loops");
    for (id, label) in [(IMPLEMENT, "Triage"), (REVIEW, "triage")] {
        edit_field(&mut rt, id, "trigger.label", Some(json!([label])));
    }
    // The new label is outside the window.
    click_key(&mut rt, "flow-zoom-fit");
    refresh(&mut rt);
    rt.click("flow-label-triage");
    refresh(&mut rt);
    click_key(&mut rt, "label-form-description");
    rt.paste("keep this");
    refresh(&mut rt);
    let form = rt.state.loops_ui.open_label.as_ref().expect("form");
    assert_eq!(form.original_name.as_deref(), Some("Triage"));

    quarantine(&mut rt, IMPLEMENT);

    let labels = rt
        .state
        .loops_ui
        .build_scene_data("core", rt.state.configuration.as_ref())
        .labels;
    assert!(labels.iter().any(|label| label.name == "triage"));
    assert!(rt.presented("label-form-body").is_some());
    let form = rt.state.loops_ui.open_label.as_ref().expect("form");
    assert_eq!(form.desc_edit.text, "keep this");
}

/// Returns the reply to the creation of `core/demo` from the default template, with `labels`.
fn demo_created(labels: Value) -> BackendEvent {
    let mut value = new_loop_template("core", "demo", "coding-agent");
    value["labels"] = labels;
    BackendEvent::LoopCreated {
        project: "core".into(),
        name: DEMO.into(),
        entity: ConfigurationEntityView {
            key: ConfigurationEntityKey::new("loop", DEMO),
            value,
            text: String::new(),
            number: 13,
            quarantine: None,
            can: None,
        },
    }
}

/// Catches a created loop that is nowhere until the configuration has it, or in both places
/// or twice in one, and a canvas that stays dimmed for the loop that was selected before.
#[test]
fn a_created_loop_without_labels_is_below_the_canvas_at_once() {
    let (mut rt, _rx) = build_loops_runtime("loops");
    rt.state.loops_ui.selected = Some(Focus::Loop(IMPLEMENT.to_owned()));
    refresh(&mut rt);
    apply(&mut rt, demo_created(json!({ "_tag": "None" })));
    let ui = &rt.state.loops_ui;
    assert_eq!(ui.drawer_loop.as_deref(), Some(DEMO));
    assert_eq!(ui.selected, None);
    assert_eq!(opacity(&rt, "core/fix-ci"), 1.0);
    assert_eq!(places(&rt, DEMO), (false, true));

    edit_field(&mut rt, DEMO, "trigger.label", Some(json!(["ready"])));
    assert_eq!(places(&rt, DEMO), (true, false));
    edit_field(&mut rt, DEMO, "trigger.label", None);
    assert_eq!(places(&rt, DEMO), (false, true));

    let configuration = rt.state.configuration.as_mut().expect("configuration");
    configuration.loops.push(LoopFileView {
        name: DEMO.to_owned(),
        stream: "issue".to_owned(),
        paused: true,
        ..LoopFileView::default()
    });
    refresh(&mut rt);
    assert_eq!(places(&rt, DEMO), (false, true));
    // The runtime renames the second of two siblings with the same key.
    assert!(rt.duplicate_keys().is_empty(), "{:?}", rt.duplicate_keys());
}

/// Catches a created loop on the canvas that isn't selected.
#[test]
fn a_created_loop_with_labels_is_selected_on_the_canvas() {
    let (mut rt, _rx) = build_loops_runtime("loops");
    let labels = json!({
        "_tag": "Some",
        "value": { "onStart": { "add": ["working"], "remove": ["ready"] } }
    });
    apply(&mut rt, demo_created(labels));
    let demo = Some(Focus::Loop(DEMO.to_owned()));
    assert_eq!(rt.state.loops_ui.selected, demo);
    assert_eq!(places(&rt, DEMO), (true, false));
}

/// Catches a list without the way to a plugin loop on the canvas, and a drawer that opens for one
/// without selecting its node, or over it.
#[test]
fn the_list_and_the_drawer_select_a_plugin_loop_on_the_canvas() {
    let open_in_flow = "list-loop-flow-core/triage-errors";
    let (mut rt, _rx) = build_loops_runtime("loops-plugin");
    rt.state.loops_ui.view_mode = LoopsViewMode::List;
    refresh(&mut rt);
    assert!(rt.find("list-loop-flow-core/implement").is_some());
    assert!(rt.find(open_in_flow).is_none());

    let triage = Some(Focus::Loop(TRIAGE.to_owned()));
    for control in [open_in_flow, "list-loop-edit-core/triage-errors"] {
        let (mut rt, _rx) = build_loops_runtime("loops-flow-opened-issue");
        rt.state.loops_ui.view_mode = LoopsViewMode::List;
        refresh(&mut rt);
        click_key(&mut rt, control);
        refresh(&mut rt);
        assert_eq!(rt.state.loops_ui.selected, triage, "{control}");
        assert_eq!(opacity(&rt, TRIAGE), 1.0, "{control}");
        let node = rt.presented("flow-loop-node-core/triage-errors");
        let ([x, _, width, _], _) = node.expect("the loop's node");
        let drawer = rt.presented("flow-loop-drawer").map(|(rect, _)| rect[0]);
        assert_eq!(drawer.is_none(), control == open_in_flow, "{control}");
        assert!(drawer.is_none_or(|drawer| x + width <= drawer), "{x}");
    }
}

/// Catches a loop that can't fix a pull request among the fix loops, and as the one that a new CI
/// policy starts with.
#[test]
fn only_issue_and_pull_request_loops_can_fix_ci() {
    let (mut rt, _rx) = build_loops_runtime("loops-plugin");
    open_loop_drawer(&mut rt.state, IMPLEMENT);
    refresh(&mut rt);
    click_in_drawer(&mut rt, "drawer-ci-fix-select-trigger");
    let offers = |id: &str| {
        rt.find(&select_option_key("drawer-ci-fix-select", id))
            .is_some()
    };
    for id in [IMPLEMENT, REVIEW, "core/fix-ci"] {
        assert!(offers(id), "{id}");
    }
    for id in [TRIAGE, "core/nightly-audit"] {
        assert!(!offers(id), "{id}");
    }

    let (mut rt, _rx) = build_loops_runtime("loops-plugin");
    open_loop_drawer(&mut rt.state, TRIAGE);
    refresh(&mut rt);
    click_in_drawer(&mut rt, "drawer-ci-switch");
    let draft = &rt.state.loops_ui.drafts.loops[TRIAGE];
    assert_eq!(draft.value["ci"]["value"]["fixLoop"], "core/fix-ci");
}
