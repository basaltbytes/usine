//! Where Flow shows the loops that aren't on issues or pull requests, and its empty state.

use rune::Runtime;
use serde_json::json;
use usine_rune_core::api::types::QuarantinedLoopView;

use super::read_only::{refresh, shows_text};
use super::{build_loops_runtime, click_key};
use crate::state::AppState;

const SENTRY: &str = "loop-strip-core/triage-errors";

fn strip_shows(rt: &Runtime<AppState>, chip: &str, expected: &str) -> bool {
    // A path has the `/` of a key encoded.
    let chip = chip.replace('/', "%2F");
    rt.elements()
        .iter()
        .any(|e| e.path.contains(&chip) && e.text.as_deref() == Some(expected))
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
    assert!(strip_shows(&rt, SENTRY, "sentry.issue"));
    assert!(!strip_shows(&rt, SENTRY, "paused"));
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
    assert!(strip_shows(&rt, SENTRY, "sentry.issue"));
    assert!(strip_shows(&rt, SENTRY, "paused"));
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

/// Catches a loop that is in neither place, or in both, while a change of its stream is unsaved.
#[test]
fn an_unsaved_change_of_the_stream_moves_the_loop() {
    let (mut rt, _rx) = build_loops_runtime("loops-plugin");
    for (id, stream) in [
        ("core/implement", "sentry.issue"),
        ("core/triage-errors", "issue"),
    ] {
        let ui = &mut rt.state.loops_ui;
        let (stored, flow) = ui.stored_loops[id].clone();
        ui.drafts
            .edit_loop_field(&stored, &flow, "trigger.on", Some(json!(stream)));
    }
    refresh(&mut rt);
    assert!(rt.find("flow-loop-node-core/implement").is_none());
    assert!(strip_shows(
        &rt,
        "loop-strip-core/implement",
        "sentry.issue"
    ));
    assert!(rt.find("flow-loop-node-core/triage-errors").is_some());
    assert!(rt.find(SENTRY).is_none());
}
