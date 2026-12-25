//! The Loops page of a member who can read a project but can't change its loops.

use rune::{Key, KeyEvent, Runtime};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    ConfigurationEntityCan, ConfigurationEntityKey, ConfigurationEntityView,
};
use usine_rune_core::commands::{AppCommand, BackendEvent};
use usine_rune_core::flow::{Focus, StoredEntity};

use super::drawer::click_in_drawer;
use super::{build_loops_runtime, click_key};
use crate::commands::ids;
use crate::state::AppState;
use crate::ui::loops::LoopsViewMode;

const ID: &str = "core/implement";

/// The controls that change a loop in the drawer of `core/implement`.
const DRAWER_CONTROLS: [&str; 12] = [
    "drawer-stream-pr",
    "drawer-trig-start-add-btn",
    "drawer-condition-input",
    "drawer-agent-select-trigger",
    "drawer-prompt-preview",
    "drawer-prompt-expand-btn",
    "drawer-approval-seg",
    "drawer-ci-switch",
    "drawer-max-cycles",
    "drawer-permissions-seg",
    "drawer-priority-input",
    "drawer-step-input",
];

fn refresh(rt: &mut Runtime<AppState>) {
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn shows_text(rt: &Runtime<AppState>, expected: &str) -> bool {
    rt.elements()
        .iter()
        .any(|element| element.text.as_deref() == Some(expected))
}

fn checks_a_loop(rx: &mut UnboundedReceiver<AppCommand>) -> bool {
    std::iter::from_fn(|| rx.try_recv().ok())
        .any(|command| matches!(command, AppCommand::CheckLoopDraft { .. }))
}

#[test]
fn only_members_who_can_create_loops_see_new_loop() {
    for (scene, creates) in [("loops", true), ("loops-read-only", false)] {
        let (mut rt, _rx) = build_loops_runtime(scene);
        assert_eq!(rt.find("loops-new-btn").is_some(), creates, "{scene}");

        rt.state.loops_ui.view_mode = LoopsViewMode::List;
        if let Some(configuration) = rt.state.configuration.as_mut() {
            configuration.loops.clear();
            configuration.projects.clear();
        }
        refresh(&mut rt);
        let shown = rt.find("loops-list-empty-new").is_some();
        assert_eq!(shown, creates, "empty list of {scene}");

        rt.state.loops_ui.view_mode = LoopsViewMode::Flow;
        rt.state.loops_ui.stored_loops.clear();
        rt.state.loops_ui.stored_labels.clear();
        rt.state.loops_ui.stored_lanes.clear();
        refresh(&mut rt);
        let shown = rt.find("flow-empty-new-loop").is_some();
        assert_eq!(shown, creates, "empty canvas of {scene}");
    }
}

#[test]
fn a_viewer_selects_labels_on_the_canvas_but_opens_no_form() {
    let (mut rt, _rx) = build_loops_runtime("loops-read-only");
    assert!(rt.find("flow-new-label").is_none());

    click_key(&mut rt, "flow-label-ready");
    assert!(rt.state.loops_ui.open_label.is_none());
    let ready = Some(Focus::Label("ready".to_owned()));
    assert_eq!(rt.state.loops_ui.selected, ready);
    click_key(&mut rt, "flow-label-ready");
    assert_eq!(rt.state.loops_ui.selected, None);

    click_key(&mut rt, "flow-row-core/implement-start");
    assert!(rt.state.loops_ui.open_moment.is_none());
}

#[test]
fn a_viewer_reads_the_fields_of_a_loop_as_facts() {
    let (admin, mut rx) = build_loops_runtime("loops-drawer");
    for control in DRAWER_CONTROLS {
        assert!(admin.find(control).is_some(), "an admin lacks {control}");
    }
    assert!(checks_a_loop(&mut rx));

    let (mut rt, mut rx) = build_loops_runtime("loops-drawer-read-only");
    assert!(rt.find("flow-loop-drawer").is_some());
    for control in DRAWER_CONTROLS {
        assert!(rt.find(control).is_none(), "a viewer gets {control}");
    }
    for fact in [
        "Issues",
        "item.state == \"OPEN\"",
        "coding-agent — default · primary-model",
        "Not required",
        "fix-ci",
        "30 min",
        "All project repositories",
    ] {
        assert!(shows_text(&rt, fact), "missing {fact}");
    }

    click_in_drawer(&mut rt, "drawer-row-core/implement-start");
    assert!(rt.state.loops_ui.open_moment.is_none());
    // The server refuses the check of a loop for members who can't edit it.
    assert!(!checks_a_loop(&mut rx));
}

#[test]
fn a_viewer_reads_when_an_agent_picks_an_outcome() {
    let (mut rt, _rx) = build_loops_runtime("loops-read-only");
    crate::ui::loops::open_loop_drawer(&mut rt.state, "core/review");
    refresh(&mut rt);
    assert!(shows_text(
        &rt,
        "Review found blocking bugs or missing tests."
    ));
    assert!(rt.find("drawer-add-outcome-btn").is_none());
}

#[test]
fn keys_in_the_source_of_a_loop_change_nothing_for_a_viewer() {
    for (scene, edits) in [("loops-drawer", true), ("loops-drawer-read-only", false)] {
        let (mut rt, _rx) = build_loops_runtime(scene);
        click_key(&mut rt, "drawer-mode-seg/segment1");
        refresh(&mut rt);
        click_key(&mut rt, "drawer-yaml-editor");
        rt.key(KeyEvent::from(Key::Text("x".into())));
        refresh(&mut rt);

        assert_eq!(rt.state.loops_ui.has_unsaved_changes(), edits, "{scene}");
        for control in [
            "loops-save-btn",
            "drawer-yaml-save-btn",
            "drawer-yaml-check-btn",
        ] {
            assert_eq!(rt.find(control).is_some(), edits, "{control} in {scene}");
        }
    }
}

#[test]
fn losing_access_closes_the_open_form_and_removes_save() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    click_key(&mut rt, "drawer-trig-without-rm-blocked");
    click_in_drawer(&mut rt, "drawer-row-core/implement-start");
    assert!(rt.state.loops_ui.open_moment.is_some());
    assert!(rt.find("loops-save-btn").is_some());

    let view = |kind: &str, identifier: &str, stored: &StoredEntity| ConfigurationEntityView {
        key: ConfigurationEntityKey::new(kind, identifier),
        value: stored.value.clone(),
        text: stored.text.clone(),
        number: stored.number,
        quarantine: None,
        can: Some(ConfigurationEntityCan::default()),
    };
    let ui = &rt.state.loops_ui;
    let project_entity = ui
        .stored_project
        .as_ref()
        .map(|stored| view("project", "core", stored));
    let loop_entities = vec![view("loop", ID, &ui.stored_loops[ID].0)];
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::FlowProjectLoaded {
                error: None,
                project: "core".into(),
                head_number: 13,
                project_entity,
                loop_entities,
            },
            tx,
        );
    });
    refresh(&mut rt);

    assert!(rt.state.loops_ui.open_moment.is_none());
    assert!(rt.find("loops-save-btn").is_none());
    rt.update(|s, tx| {
        assert!(!s.run_command(ids::FLOW_SAVE, tx));
    });
}
