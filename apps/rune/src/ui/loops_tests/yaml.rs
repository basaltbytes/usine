//! Unsaved edits in the YAML of a loop, while reads and saves deliver other revisions of it.

use rune::Runtime;
use serde_json::json;
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    ConfigFileError, ConfigurationEntityView, ConfigurationView, QuarantinedLoopView,
};
use usine_rune_core::commands::{AppCommand, BackendEvent};

use super::drawer::click_in_drawer;
use super::read_only::{ID, apply, implement, read, refresh};
use super::{build_loops_runtime, can, click_key, project_entity};
use crate::state::AppState;
use crate::ui::tests::run;

const FORM: &str = "drawer-mode-seg/segment0";
const YAML: &str = "drawer-mode-seg/segment1";

fn press(rt: &mut Runtime<AppState>, key: &str) {
    click_key(rt, key);
    refresh(rt);
}

fn yaml(rt: &Runtime<AppState>) -> String {
    rt.state.loops_ui.yaml_edit.text.clone()
}

/// Types in the YAML of the open drawer. Returns the text before and after the edit.
fn edit(rt: &mut Runtime<AppState>) -> (String, String) {
    press(rt, YAML);
    let original = yaml(rt);
    press(rt, "drawer-yaml-editor");
    rt.paste("# Mine");
    refresh(rt);
    let edited = yaml(rt);
    assert_ne!(edited, original);
    (original, edited)
}

/// Returns the next revision of the open loop, as another member saves it.
fn next_revision(rt: &Runtime<AppState>, prompt: &str) -> ConfigurationEntityView {
    let mut entity = implement(rt);
    entity.number += 1;
    entity.text.push_str(prompt);
    entity.value["body"] = json!(prompt);
    entity
}

/// Delivers the next revision of the open loop. Returns its text.
fn revise(rt: &mut Runtime<AppState>, prompt: &str) -> String {
    let entity = next_revision(rt, prompt);
    let text = entity.text.clone();
    let project = project_entity(&rt.state);
    read(rt, Some(project), entity);
    text
}

/// Delivers a read of the page without any loop.
fn read_without_loops(rt: &mut Runtime<AppState>, error: Option<&str>) {
    let mut project = project_entity(&rt.state);
    project.can = Some(can(error.is_none(), false));
    let loaded = BackendEvent::FlowProjectLoaded {
        error: error.map(Into::into),
        project: "core".into(),
        head_number: 12,
        project_entity: Some(project),
        loop_entities: vec![],
    };
    apply(rt, loaded);
}

fn configuration(rt: &mut Runtime<AppState>) -> &mut ConfigurationView {
    let configuration = rt.state.configuration.as_mut();
    configuration.expect("the scene's configuration")
}

fn acknowledge(rt: &mut Runtime<AppState>, revision: u64, text: &str) {
    let saved = BackendEvent::LoopTextSaved {
        project: "core".into(),
        name: ID.into(),
        revision,
        text: text.into(),
    };
    apply(rt, saved);
}

/// Saves the YAML, and returns the revision, the original text, and the new text that it sends.
fn save(
    rt: &mut Runtime<AppState>,
    rx: &mut UnboundedReceiver<AppCommand>,
) -> (u64, String, String) {
    while rx.try_recv().is_ok() {}
    press(rt, "loops-save-btn");
    let mut sent = std::iter::from_fn(|| rx.try_recv().ok());
    let save = sent.find_map(|command| match command {
        AppCommand::SaveLoopText {
            expected,
            original_text,
            text,
            ..
        } => Some((expected, original_text, text)),
        _ => None,
    });
    save.expect("the save of the YAML")
}

/// Catches a save that replaces another member's revision without a conflict.
#[test]
fn saving_yaml_names_the_revision_that_the_edits_started_from() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let (original, edited) = edit(&mut rt);
    let revised = revise(&mut rt, "Another edit.");
    assert_eq!(yaml(&rt), edited);
    assert_eq!(save(&mut rt, &mut rx), (12, original, edited));

    // After a discard, the edits start from the revision of the other member.
    press(&mut rt, "loops-discard-btn");
    assert_eq!(yaml(&rt), revised);
    let (_, edited) = edit(&mut rt);
    assert_eq!(save(&mut rt, &mut rx), (13, revised, edited));
}

/// Catches YAML edits that a refresh or a change of the form drops while the form shows.
#[test]
fn yaml_edits_stay_while_the_form_shows() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let (original, edited) = edit(&mut rt);
    press(&mut rt, FORM);
    revise(&mut rt, "Another edit.");
    assert_eq!(rt.state.loops_ui.prompt_edit.text, "Another edit.");
    click_in_drawer(&mut rt, "drawer-stream-pr");
    press(&mut rt, YAML);
    assert_eq!(yaml(&rt), edited);
    assert_eq!(save(&mut rt, &mut rx), (12, original, edited));
}

/// Catches YAML edits that go away with a loop that is only missing from one read.
#[test]
fn yaml_edits_outlast_a_failed_read_of_the_loop() {
    for quarantined in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let (original, edited) = edit(&mut rt);
        let next = next_revision(&rt, "Another edit.");
        let mut project = project_entity(&rt.state);
        project.can = Some(can(true, false));
        if quarantined {
            let configuration = configuration(&mut rt);
            configuration.loops.retain(|lp| lp.name != ID);
            configuration.quarantined_loops.push(QuarantinedLoopView {
                name: ID.into(),
                file: "projects/core/loops/implement.md".into(),
                error: ConfigFileError::default(),
            });
        }
        read_without_loops(&mut rt, Some("service unavailable"));
        assert!(rt.find("drawer-yaml-editor").is_some(), "{quarantined}");
        assert_eq!(yaml(&rt), edited);

        read(&mut rt, Some(project), next);
        assert_eq!(yaml(&rt), edited);
        assert_eq!(save(&mut rt, &mut rx), (12, original, edited));
    }
}

/// Catches a deleted loop that stays for its YAML edits, and a drawer that opens again on its own
/// when the loop is back.
#[test]
fn the_drawer_of_a_deleted_loop_closes_for_good() {
    for edits in [false, true] {
        let (mut rt, _rx) = build_loops_runtime("loops-drawer");
        let entity = implement(&rt);
        if edits {
            edit(&mut rt);
        }
        configuration(&mut rt).loops.retain(|lp| lp.name != ID);
        read_without_loops(&mut rt, None);
        assert!(!rt.state.loops_ui.has_unsaved_changes());
        let project = project_entity(&rt.state);
        read(&mut rt, Some(project), entity);
        assert!(rt.state.loops_ui.stored_loops.contains_key(ID));
        assert!(rt.find("flow-loop-drawer").is_none(), "{edits}");
    }
}

/// Catches a new revision that shows up as an edit of the member.
#[test]
fn a_new_revision_replaces_yaml_without_edits() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer-read-only");
    press(&mut rt, YAML);
    let revised = revise(&mut rt, "Add tests.");
    assert_eq!(yaml(&rt), revised);
    press(&mut rt, "loops-view-switch/segment1");
    assert!(rt.find("leave-guard-discard-btn").is_none());
    assert!(rt.find("loops-list-view").is_some());
}

/// Catches a refresh that drops the edits of the form or of the YAML because the other has some.
#[test]
fn a_new_revision_keeps_the_edits_of_the_form_and_of_the_yaml_apart() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    click_in_drawer(&mut rt, "drawer-prompt-preview");
    click_in_drawer(&mut rt, "drawer-prompt-editor");
    rt.paste("My prompt");
    refresh(&mut rt);
    let prompt = rt.state.loops_ui.prompt_edit.text.clone();
    assert!(rt.state.loops_ui.drafts.is_dirty());

    // An edit in the form isn't an edit of the YAML.
    let revised = revise(&mut rt, "Add tests.");
    assert_eq!(yaml(&rt), revised);
    assert!(rt.find("drawer-prompt-editor").is_some());
    assert_eq!(rt.state.loops_ui.prompt_edit.text, prompt);

    let (_, edited) = edit(&mut rt);
    revise(&mut rt, "Add more tests.");
    assert_eq!(yaml(&rt), edited);
    assert!(rt.state.loops_ui.drafts.is_dirty());
    press(&mut rt, FORM);
    assert_eq!(rt.state.loops_ui.prompt_edit.text, prompt);
}

/// Catches YAML that stays unsaved, or a caret that jumps, when a new revision has the same text.
#[test]
fn a_new_revision_with_the_same_text_ends_the_edit() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    let (_, edited) = edit(&mut rt);
    let editor = rt.state.loops_ui.yaml_edit.clone();
    let mut entity = next_revision(&rt, "Add tests.");
    entity.text = edited;
    let project = project_entity(&rt.state);
    read(&mut rt, Some(project), entity);
    assert!(!rt.state.loops_ui.has_unsaved_changes());
    assert!(rt.state.loops_ui.yaml_edit == editor);
    assert_eq!(rt.state.loops_ui.prompt_edit.text, "Add tests.");

    let revised = revise(&mut rt, "Add more tests.");
    assert_eq!(yaml(&rt), revised);
}

/// Catches a save that conflicts with the member's own previous save, or that takes a revision of
/// someone else for it.
#[test]
fn edits_after_a_save_start_from_the_saved_text() {
    // The refresh can deliver the saved revision before or after the answer to the save.
    for refresh_first in [true, false] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let (_, saved) = edit(&mut rt);
        save(&mut rt, &mut rx);
        let mut entity = next_revision(&rt, "Mine");
        entity.text = saved.clone();
        let project = project_entity(&rt.state);
        press(&mut rt, "drawer-yaml-editor");
        rt.paste("# More");
        refresh(&mut rt);
        let edited = yaml(&rt);
        if refresh_first {
            read(&mut rt, Some(project), entity);
        } else {
            acknowledge(&mut rt, 13, &saved);
        }
        assert_eq!(yaml(&rt), edited);
        assert_eq!(save(&mut rt, &mut rx), (13, saved, edited));
    }

    // Another member saved after the server took the text, and before its answer.
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let (_, saved) = edit(&mut rt);
    save(&mut rt, &mut rx);
    let mut entity = next_revision(&rt, "Another edit.");
    entity.number = 14;
    let project = project_entity(&rt.state);
    let revised = entity.text.clone();
    read(&mut rt, Some(project), entity);
    acknowledge(&mut rt, 13, &saved);
    assert_eq!(yaml(&rt), revised);
    assert!(!rt.state.loops_ui.has_unsaved_changes());
}

/// Catches a text that the member saved before, and that another member restores, taken for the start
/// of later edits.
#[test]
fn a_restored_text_is_a_conflict_for_edits_of_the_revision_after_it() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let (_, saved) = edit(&mut rt);
    save(&mut rt, &mut rx);
    acknowledge(&mut rt, 13, &saved);
    let project = project_entity(&rt.state);
    let mut entity = next_revision(&rt, "Another edit.");
    entity.number = 14;
    let revised = entity.text.clone();
    read(&mut rt, Some(project.clone()), entity.clone());
    let (_, edited) = edit(&mut rt);
    entity.number = 15;
    entity.text = saved;
    read(&mut rt, Some(project), entity);
    assert_eq!(save(&mut rt, &mut rx), (14, revised, edited));
}

/// Catches a read that started before a save, and that brings the old YAML back.
#[test]
fn a_late_read_of_the_old_revision_keeps_the_saved_yaml() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let (_, saved) = edit(&mut rt);
    save(&mut rt, &mut rx);
    acknowledge(&mut rt, 13, &saved);
    let old = implement(&rt);
    let project = project_entity(&rt.state);
    read(&mut rt, Some(project), old);
    assert_eq!(yaml(&rt), saved);
    assert!(!rt.state.loops_ui.has_unsaved_changes());
}

/// Catches an undo during a save that the answer replaces with the saved text.
#[test]
fn an_undo_during_a_save_stays() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let (original, saved) = edit(&mut rt);
    save(&mut rt, &mut rx);
    rt.state.loops_ui.yaml_edit = rune::TextEdit::new(original.clone());
    acknowledge(&mut rt, 13, &saved);
    assert_eq!(save(&mut rt, &mut rx), (13, saved, original));
}

/// Catches YAML edits that take the revision of **Edit as text**, which they aren't based on.
#[test]
fn a_save_from_the_source_editor_is_a_conflict_for_yaml_edits() {
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    let (original, edited) = edit(&mut rt);
    acknowledge(&mut rt, 13, "Saved as text.");
    assert_eq!(yaml(&rt), edited);
    assert_eq!(save(&mut rt, &mut rx), (12, original, edited));
}

/// Catches the YAML edits of one loop in the drawer of another one, which isn't loaded yet.
#[test]
fn the_drawer_of_a_loop_that_loads_later_starts_without_edits() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    let mut entity = implement(&rt);
    entity.key.identifier = "core/new".into();
    entity.value["name"] = json!("core/new");
    entity.text = "The new loop.".into();
    edit(&mut rt);
    press(&mut rt, FORM);
    run(&mut rt.state, "loop.open:core/new");
    let project = project_entity(&rt.state);
    read(&mut rt, Some(project), entity);
    press(&mut rt, YAML);
    assert_eq!(yaml(&rt), "The new loop.");
}
