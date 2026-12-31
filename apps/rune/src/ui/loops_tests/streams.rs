//! Which loops Flow has on its canvas and below it, the labels that effects set, and the empty state.

use rune::Runtime;
use serde_json::{Value, json};
use usine_rune_core::api::types::QuarantinedLoopView;
use usine_rune_core::flow::{EdgeKind, Focus, MomentRef};

use super::read_only::{refresh, shows_text};
use super::{build_loops_runtime, click_key};
use crate::state::AppState;
use crate::ui::loops::nodes::row_anchor_key;
use crate::ui::loops::state::open_moment_popover;

const SENTRY: &str = "loop-strip-core/triage-errors";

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

fn label_effect(on: &str, target: &str) -> Value {
    json!([{ "use": "github.labels", "on": [on], "with": { "target": target, "add": ["ready"] } }])
}

/// Catches a loop that is in neither place, or in both, when it gets its first label or loses its
/// last one: an issue loop, a plugin loop, and a schedule loop.
#[test]
fn a_loop_is_on_the_canvas_only_while_it_has_a_label() {
    let (mut rt, _rx) = build_loops_runtime("loops-plugin");
    let places = |rt: &Runtime<AppState>, id: &str| {
        (
            rt.find(&format!("flow-loop-node-{id}")).is_some(),
            rt.find(&format!("loop-strip-{id}")).is_some(),
        )
    };
    let issue = "core/implement";
    edit_field(&mut rt, issue, "trigger.label", None);
    assert_eq!(places(&rt, issue), (true, false), "it still changes labels");
    edit_field(&mut rt, issue, "labels", Some(json!({ "_tag": "None" })));
    assert_eq!(places(&rt, issue), (false, true));
    assert!(shows_in(&rt, "loop-strip-core/implement", "Issue"));

    for id in ["core/triage-errors", "core/nightly-audit"] {
        assert_eq!(places(&rt, id), (false, true));
        let effects = label_effect("outcome.real", "opened_issue");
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
    assert_eq!(edges.len(), 2, "{edges:?}");
    assert!(edges.contains(&(EdgeKind::Adds, "core/triage-errors", "ready")));
    assert!(edges.contains(&(EdgeKind::Start, "core/implement", "ready")));

    let node = "flow-loop-node-core/triage-errors";
    for expected in ["sentry.issue", "real", "Opened issue", "+ ready"] {
        assert!(shows_in(&rt, node, expected), "{expected}");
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
    let (mut rt, _rx) = build_loops_runtime("loops-drawer-opened-issue");
    let effect = "drawer-effect-0-outcome.real";
    for expected in ["real", "Opened issue", "+ ready"] {
        assert!(shows_in(&rt, effect, expected), "{expected}");
    }
    assert!(!shows_text(&rt, "Label changes"));
    assert!(rt.find("drawer-declare-labels-btn").is_none());

    let id = "core/triage-errors";
    let effects = label_effect("succeeded", "item");
    edit_field(&mut rt, id, "effects", Some(effects));
    let effect = "drawer-effect-0-succeeded";
    for expected in ["succeeded", "sentry.issue", "+ ready"] {
        assert!(shows_in(&rt, effect, expected), "{expected}");
    }
}

/// Catches a label editor that doesn't open for a loop below the canvas, so that it can't get its
/// first label, and one that closes with the last label of a loop on the canvas.
#[test]
fn the_label_editor_works_while_the_loop_changes_place() {
    let (mut rt, _rx) = build_loops_runtime("loops-plugin");
    let id = "core/implement";
    edit_field(&mut rt, id, "trigger.label", None);
    edit_field(&mut rt, id, "labels", Some(json!({ "_tag": "None" })));
    let row = format!("drawer-row-{id}-start");
    open_moment_popover(&mut rt.state, id.to_owned(), MomentRef::Start, row, true);
    refresh(&mut rt);
    assert!(rt.find("change-add-pick-ready").is_some());
    assert!(rt.find("flow-loop-node-core/implement").is_none());

    rt.state.loops_ui.open_moment = None;
    let row = row_anchor_key(id, "start");
    open_moment_popover(&mut rt.state, id.to_owned(), MomentRef::Start, row, false);
    refresh(&mut rt);
    assert!(rt.find("flow-loop-node-core/implement").is_some());
    assert!(rt.find("loop-strip-core/implement").is_none());
}

/// Catches a canvas that stays dimmed because the selected loop left it.
#[test]
fn a_selected_loop_that_leaves_the_canvas_dims_nothing() {
    let (mut rt, _rx) = build_loops_runtime("loops-plugin");
    let id = "core/implement";
    rt.state.loops_ui.selected = Some(Focus::Loop(id.to_owned()));
    refresh(&mut rt);
    let opacity = |rt: &Runtime<AppState>| {
        let hover = &rt.state.loops_ui.live_hover;
        hover.loop_opacity("core/fix-ci").get()
    };
    assert!(opacity(&rt) < 0.5);
    edit_field(&mut rt, id, "trigger.label", None);
    edit_field(&mut rt, id, "labels", Some(json!({ "_tag": "None" })));
    assert_eq!(opacity(&rt), 1.0);
}
