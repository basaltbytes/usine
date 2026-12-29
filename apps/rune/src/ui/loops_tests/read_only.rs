//! The Loops page of a member who can read a project but can't change its loops.

use rune::{Key, KeyEvent, Mods, Runtime};
use serde_json::json;
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    Can, ConfigurationEntityKey, ConfigurationEntityView, FactoryOverview, ProjectView,
};
use usine_rune_core::commands::{AppCommand, BackendEvent};
use usine_rune_core::flow::{
    EntitySaveFailure, EntitySaveResult, EntitySaveStatus, Focus, LoopText,
};

use super::drawer::click_in_drawer;
use super::yaml::sent_in;
use super::{build_loops_runtime, can, click_key, project_entity, stored_entity};
use crate::commands::ids;
use crate::state::{AppState, Route};
use crate::ui::loops::state::LoopsAccess;
use crate::ui::loops::{LoopsViewMode, open_loop_drawer};
use crate::ui::tests::open_page;

pub(super) const ID: &str = "core/implement";
pub(super) const REVIEW: &str = "core/review";

/// The controls that change a loop in the drawer of `core/implement`.
const DRAWER_CONTROLS: [&str; 12] = [
    "drawer-stream",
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

pub(super) fn refresh(rt: &mut Runtime<AppState>) {
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

pub(super) fn shows_text(rt: &Runtime<AppState>, expected: &str) -> bool {
    rt.elements()
        .iter()
        .any(|element| element.text.as_deref() == Some(expected))
}

pub(super) fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|s, tx| s.apply_backend_event(event, tx));
    refresh(rt);
}

pub(super) fn implement(rt: &Runtime<AppState>) -> ConfigurationEntityView {
    stored_entity("loop", ID, &rt.state.loops_ui.stored_loops[ID].0)
}

/// Delivers a read of the page. The read of the project's entity failed when `project` is `None`.
pub(super) fn read(
    rt: &mut Runtime<AppState>,
    project: Option<ConfigurationEntityView>,
    entity: ConfigurationEntityView,
) {
    let loaded = BackendEvent::FlowProjectLoaded {
        error: project.is_none().then(|| "service unavailable".into()),
        project: "core".into(),
        head_number: entity.number,
        project_entity: project,
        loop_entities: vec![entity],
    };
    apply(rt, loaded);
}

fn reload_failure(project: &str, kind: &str, identifier: &str) -> BackendEvent {
    BackendEvent::FlowEntityReloadFailed {
        project: project.into(),
        key: ConfigurationEntityKey::new(kind, identifier),
        error: "forbidden".into(),
    }
}

/// Returns the project of the page with other answers on what the member can create.
fn creating(rt: &Runtime<AppState>, a_loop: Can, a_label: Can) -> ProjectView {
    let mut project = rt.state.projects["core"].clone();
    let create = &mut project.can.get_or_insert_default().create_entity;
    create.loop_entity = a_loop;
    create.label = a_label;
    project
}

fn checks_a_loop(rx: &mut UnboundedReceiver<AppCommand>) -> bool {
    std::iter::from_fn(|| rx.try_recv().ok())
        .any(|command| matches!(command, AppCommand::CheckLoopDraft { .. }))
}

/// Catches **New loop** that follows another permission than the one to create loops.
#[test]
fn only_members_who_can_create_loops_see_new_loop() {
    for (scene, a_loop, a_label) in [
        ("loops", Can::denied(), Can::allowed()),
        ("loops-read-only", Can::allowed(), Can::denied()),
    ] {
        let creates = a_loop.allowed;
        let (mut rt, _rx) = build_loops_runtime(scene);
        let project = creating(&rt, a_loop, a_label);
        apply(&mut rt, BackendEvent::ProjectLoaded(project));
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

/// Catches a **New loop** dialog that stays open, or still sends, after the member loses access.
#[test]
fn losing_the_right_to_create_loops_closes_new_loop() {
    let open_dialog = || {
        let (mut rt, rx) = build_loops_runtime("loops");
        click_key(&mut rt, "loops-new-btn");
        rt.key(KeyEvent::from(Key::Text("demo".into())));
        refresh(&mut rt);
        (rt, rx)
    };
    let creates = |rx: &mut UnboundedReceiver<AppCommand>| {
        std::iter::from_fn(|| rx.try_recv().ok())
            .any(|command| matches!(command, AppCommand::CreateLoop { .. }))
    };
    let (mut rt, mut rx) = open_dialog();
    click_key(&mut rt, "new-loop-submit-btn");
    assert!(creates(&mut rx));

    let (mut rt, _rx) = open_dialog();
    let project = creating(&rt, Can::denied(), Can::allowed());
    apply(&mut rt, BackendEvent::ProjectLoaded(project.clone()));
    assert!(rt.find("new-loop-submit-btn").is_none());

    // The press reaches the dialog of the last frame.
    let (mut rt, mut rx) = open_dialog();
    rt.state.projects.insert("core".into(), project);
    click_key(&mut rt, "new-loop-submit-btn");
    assert!(!creates(&mut rx));
}

/// Catches a created loop that opens in another project, or that leaves the dialog open.
#[test]
fn a_created_loop_opens_in_its_own_project() {
    let (mut rt, _rx) = build_loops_runtime("loops");
    click_key(&mut rt, "loops-new-btn");
    rt.key(KeyEvent::from(Key::Text("demo".into())));
    refresh(&mut rt);
    click_key(&mut rt, "new-loop-submit-btn");
    refresh(&mut rt);
    let created = |project: &str, entity| BackendEvent::LoopCreated {
        project: project.into(),
        name: "core/demo".into(),
        entity,
    };
    let mut entity = implement(&rt);
    entity.key = ConfigurationEntityKey::new("loop", "core/demo");
    entity.number += 1;
    apply(&mut rt, created("other", entity.clone()));
    assert!(rt.find("new-loop-submit-btn").is_some());
    assert!(rt.find("flow-loop-drawer").is_none());

    apply(&mut rt, created("core", entity));
    assert!(rt.find("new-loop-submit-btn").is_none());
    assert!(rt.find("flow-loop-drawer").is_some());
    let open = rt.state.loops_ui.drawer_loop.as_deref();
    assert_eq!(open, Some("core/demo"));
}

/// Catches editing that outlives the server's permission, or that follows another permission.
#[test]
fn editing_needs_the_permission_of_the_last_read() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    let editable = |rt: &Runtime<AppState>| {
        let controls = ["flow-new-label", "drawer-condition-input"];
        let [label, condition] = controls.map(|control| rt.find(control).is_some());
        assert_eq!(label, condition);
        label
    };
    assert!(editable(&rt));
    let entity = implement(&rt);
    let project = project_entity(&rt.state);
    let answer = |can| {
        let mut project = project.clone();
        project.can = can;
        Some(project)
    };
    for (case, refused) in [
        ("failed read", None),
        ("no permissions", answer(None)),
        ("only delete", answer(Some(can(false, true)))),
    ] {
        read(&mut rt, refused, entity.clone());
        assert!(!editable(&rt), "{case}");
        read(&mut rt, answer(Some(can(true, false))), entity.clone());
        assert!(editable(&rt), "only replace, after {case}");
    }

    let mut other = rt.state.projects["core"].clone();
    other.id = Some("other".into());
    let Some(FactoryOverview::Ready { projects, .. }) = rt.state.overview.as_mut() else {
        panic!("expected a ready factory");
    };
    projects.push(other);
    let other = Route::Loops {
        project: "other".into(),
    };
    open_page(&mut rt.state, other);
    assert!(!rt.state.loops_ui.can_edit(), "before the first read");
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

/// Catches facts that ignore the agent's workers, or that call hidden workers unrestricted.
#[test]
fn a_viewer_reads_the_workers_that_the_loop_and_its_agent_allow() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer-read-only");
    let owned = |names: &[&str]| names.iter().map(ToString::to_string).collect::<Vec<_>>();
    for (own, agent, shown) in [
        (None, None, "Any worker"),
        (None, Some(["gpu", "arm"]), "gpu, arm"),
        (Some(["local", "arm"]), Some(["gpu", "arm"]), "arm"),
        (Some(["local", "gpu"]), None, "local, gpu"),
    ] {
        let project = project_entity(&rt.state);
        let mut entity = implement(&rt);
        entity.value["workers"] = own.map_or(json!(null), |own| json!(own));
        let configuration = rt.state.configuration.as_mut().expect("configuration");
        for entry in &mut configuration.agents {
            entry.workers = agent.map(|names| owned(&names));
        }
        read(&mut rt, Some(project), entity);
        assert!(shows_text(&rt, shown), "{own:?} and {agent:?}");
    }

    let configuration = rt.state.configuration.as_mut().expect("configuration");
    configuration.workers.clear();
    refresh(&mut rt);
    assert!(!shows_text(&rt, "Workers"));
}

#[test]
fn a_viewer_opens_a_loop_from_the_canvas_and_reads_when_an_agent_picks_an_outcome() {
    let (mut rt, _rx) = build_loops_runtime("loops-read-only");
    click_key(&mut rt, "flow-zoom-fit");
    refresh(&mut rt);
    click_key(&mut rt, "flow-loop-header-core/review");
    refresh(&mut rt);
    assert!(shows_text(
        &rt,
        "Review found blocking bugs or missing tests."
    ));
    assert!(rt.find("drawer-add-outcome-btn").is_none());
}

/// Catches a timeout that is rounded to whole minutes.
#[test]
fn a_viewer_reads_the_exact_ci_timeout() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer-read-only");
    for (seconds, shown) in [(29, "29s"), (90, "1 min 30s"), (3600, "60 min")] {
        let project = project_entity(&rt.state);
        let mut entity = implement(&rt);
        entity.value["ci"]["value"]["timeoutSeconds"] = json!(seconds);
        read(&mut rt, Some(project), entity);
        assert!(shows_text(&rt, shown), "{seconds} seconds");
    }
}

/// Catches a required approval that reads as a condition, and a condition that isn't shown.
#[test]
fn a_viewer_reads_when_runs_need_an_approval() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer-read-only");
    let condition = "item.author != \"octocat\"";
    for (approval, shown) in [
        ("none", "Not required"),
        ("required", "Always required"),
        (condition, condition),
    ] {
        let project = project_entity(&rt.state);
        let mut entity = implement(&rt);
        entity.value["approval"] = json!(approval);
        read(&mut rt, Some(project), entity);
        assert!(shows_text(&rt, shown), "{approval}");
        let is_condition = shows_text(&rt, "Approval condition (CEL)");
        assert_eq!(is_condition, approval == condition, "{approval}");
    }
}

#[test]
fn only_editors_add_label_changes_to_a_loop_without_any() {
    for (scene, edits) in [("loops-drawer", true), ("loops-drawer-read-only", false)] {
        let (mut rt, _rx) = build_loops_runtime(scene);
        let project = project_entity(&rt.state);
        let mut entity = implement(&rt);
        entity.value["labels"] = json!({ "_tag": "None" });
        read(&mut rt, Some(project), entity);
        assert!(shows_text(&rt, "No label changes"), "{scene}");
        let adds = rt.find("drawer-declare-labels-btn").is_some();
        assert_eq!(adds, edits, "{scene}");
    }
}

#[test]
fn the_list_offers_view_instead_of_edit_to_a_viewer() {
    for (scene, shown, hidden) in [
        ("loops", "Edit", "View"),
        ("loops-read-only", "View", "Edit"),
    ] {
        let (mut rt, _rx) = build_loops_runtime(scene);
        click_key(&mut rt, "loops-view-switch/segment1");
        refresh(&mut rt);
        assert!(shows_text(&rt, shown), "{scene}");
        assert!(!shows_text(&rt, hidden), "{scene}");
        click_key(&mut rt, "list-loop-edit-core/implement");
        refresh(&mut rt);
        assert!(rt.find("flow-loop-drawer").is_some(), "{scene}");
    }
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

/// Returns the project of the page for a member who can delete it but not change it.
fn denied(rt: &Runtime<AppState>) -> ConfigurationEntityView {
    let mut project = project_entity(&rt.state);
    project.can = Some(can(false, true));
    project
}

/// Returns the next revision of the open loop, as another member saves it.
pub(super) fn next_revision(rt: &Runtime<AppState>, prompt: &str) -> ConfigurationEntityView {
    let mut entity = implement(rt);
    entity.number += 1;
    entity.text.push_str(prompt);
    entity.value["body"] = json!(prompt);
    entity
}

pub(super) fn command_key(rt: &mut Runtime<AppState>, key: char) {
    rt.key(KeyEvent {
        key: Key::Command(key),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
}

pub(super) fn open_yaml(rt: &mut Runtime<AppState>) {
    click_key(rt, "drawer-mode-seg/segment1");
    refresh(rt);
    click_key(rt, "drawer-yaml-editor");
}

/// Returns the text that a member copies from the **YAML** tab.
pub(super) fn copied_yaml(rt: &mut Runtime<AppState>) -> Option<String> {
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    click_key(rt, "drawer-yaml-editor");
    command_key(rt, 'a');
    refresh(rt);
    command_key(rt, 'c');
    refresh(rt);
    clipboard.text().map(|text| text.to_string())
}

/// Returns the request ID of the save that the server hasn't answered yet.
pub(super) fn running_save(rt: &Runtime<AppState>) -> u64 {
    rt.state.loops_ui.saving.expect("a running save")
}

/// Returns the reply to the running save: the form of `loop_id` is saved, and the lanes aren't.
pub(super) fn form_saved(rt: &Runtime<AppState>, loop_id: &str, revision: u64) -> BackendEvent {
    let result = |id: String, key, status| EntitySaveResult { id, key, status };
    BackendEvent::FlowSaveFinished {
        request_id: running_save(rt),
        project: "core".into(),
        results: vec![
            result(
                format!("loop:{loop_id}"),
                ConfigurationEntityKey::new("loop", loop_id),
                EntitySaveStatus::Saved { revision },
            ),
            result(
                "lanes".into(),
                ConfigurationEntityKey::new("project", "core"),
                EntitySaveStatus::NotSaved(EntitySaveFailure::Failed {
                    message: "service unavailable".into(),
                }),
            ),
        ],
        summary: "Saved 1 of 2 changes.".into(),
    }
}

pub(super) fn yaml_tab(rt: &Runtime<AppState>) -> &str {
    &rt.state.loops_ui.shown_yaml().text
}

/// Saves the YAML and returns the revision, the original text, and the text that the command names.
pub(super) fn save_yaml(
    rt: &mut Runtime<AppState>,
    rx: &mut UnboundedReceiver<AppCommand>,
) -> Option<(u64, LoopText, String)> {
    while rx.try_recv().is_ok() {}
    click_key(rt, "loops-save-btn");
    refresh(rt);
    std::iter::from_fn(|| rx.try_recv().ok()).find_map(|command| match command {
        AppCommand::SaveLoopText {
            expected,
            original_text,
            text,
            ..
        } => Some((expected, original_text, text)),
        _ => None,
    })
}

/// Catches a **YAML** tab that is empty, or shows the loop that was open before, for a viewer.
#[test]
fn a_viewer_reads_the_yaml_of_each_loop_that_they_open() {
    let (mut rt, _rx) = build_loops_runtime("loops-read-only");
    for id in [ID, REVIEW] {
        open_loop_drawer(&mut rt.state, id);
        refresh(&mut rt);
        open_yaml(&mut rt);
        let text = &rt.state.loops_ui.stored_loops[id].0.text;
        assert_eq!(yaml_tab(&rt), text, "{id}");
    }
}

/// Catches a member's reversal of an edit that is lost because they can only read when the server's
/// text of the edit arrives, before the reply to the save.
#[test]
fn an_edit_undone_during_its_save_comes_back_with_access() {
    for pastes in [false, true] {
        for fails in [false, true] {
            for old_read_first in [None, Some(false), Some(true)] {
                let case = format!("{pastes}, {fails}, {old_read_first:?}");
                let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
                let allowed = project_entity(&rt.state);
                let refused = (!fails).then(|| denied(&rt));
                let old = implement(&rt);
                open_yaml(&mut rt);
                rt.paste("# allow a retry");
                refresh(&mut rt);
                let sent = yaml_tab(&rt).to_owned();
                let save = save_yaml(&mut rt, &mut rx);
                let base = LoopText::Stored(old.text.clone());
                assert_eq!(save, Some((old.number, base, sent.clone())));

                click_key(&mut rt, "drawer-yaml-editor");
                if pastes {
                    command_key(&mut rt, 'a');
                    rt.paste(&old.text);
                } else {
                    command_key(&mut rt, 'z');
                }
                refresh(&mut rt);
                assert_eq!(yaml_tab(&rt), old.text, "{case}");
                if let Some(can_edit) = old_read_first {
                    let project = can_edit.then(|| allowed.clone());
                    read(&mut rt, project, old.clone());
                }

                // The server formats the text that it stores.
                let stored = next_revision(&rt, "Allow a retry.");
                read(&mut rt, refused, stored.clone());
                assert_eq!(yaml_tab(&rt), stored.text, "{case}");
                assert!(!rt.state.loops_ui.has_unsaved_changes(), "{case}");
                let reply = BackendEvent::LoopTextSaved {
                    request_id: running_save(&rt),
                    project: "core".into(),
                    name: ID.into(),
                    revision: stored.number,
                    text: sent_in(stored.number, &sent),
                };
                apply(&mut rt, reply);
                assert_eq!(yaml_tab(&rt), stored.text, "{case}");

                read(&mut rt, Some(allowed), stored.clone());
                assert_eq!(yaml_tab(&rt), old.text, "{case}");
                let save = save_yaml(&mut rt, &mut rx);
                let base = LoopText::Stored(stored.text);
                assert_eq!(save, Some((stored.number, base, old.text)), "{case}");
            }
        }
    }
}

/// Catches an edit that the member undid without saving, and that hides the current YAML from them
/// or has to be discarded once they can only read.
#[test]
fn an_undone_edit_is_no_edit_of_a_viewer() {
    for pastes in [false, true] {
        let (mut rt, _rx) = build_loops_runtime("loops-drawer");
        let allowed = project_entity(&rt.state);
        let old = implement(&rt);
        open_yaml(&mut rt);
        rt.key(KeyEvent::from(Key::Text("x".into())));
        refresh(&mut rt);
        assert!(rt.state.loops_ui.has_unsaved_changes());
        if pastes {
            command_key(&mut rt, 'a');
            rt.paste(&old.text);
        } else {
            command_key(&mut rt, 'z');
        }
        refresh(&mut rt);
        assert!(!rt.state.loops_ui.has_unsaved_changes());

        let entity = next_revision(&rt, "Add tests.");
        read(&mut rt, Some(allowed), entity.clone());
        let refused = denied(&rt);
        read(&mut rt, Some(refused), entity.clone());
        assert_eq!(yaml_tab(&rt), entity.text, "{pastes}");
        click_key(&mut rt, "loops-view-switch/segment1");
        refresh(&mut rt);
        assert!(rt.find("leave-guard-discard-btn").is_none(), "{pastes}");
        assert!(rt.find("loops-list-view").is_some(), "{pastes}");
    }
}

/// Catches an edit that is lost without a question, and one that was undone but has to be discarded,
/// when it has more steps than the undo history of the editor keeps.
#[test]
fn a_long_edit_is_told_from_an_undone_one() {
    for undone in [false, true] {
        let (mut rt, _rx) = build_loops_runtime("loops-drawer");
        let old = implement(&rt);
        let review = stored_entity("loop", REVIEW, &rt.state.loops_ui.stored_loops[REVIEW].0);
        let edited = format!("{}Add tests.", old.text);
        open_yaml(&mut rt);
        command_key(&mut rt, 'a');
        rt.paste(&edited);
        for _ in 0..127 {
            rt.paste("x");
        }
        command_key(&mut rt, 'a');
        rt.paste(if undone { &old.text } else { &edited });
        refresh(&mut rt);

        let entity = if undone {
            next_revision(&rt, "Allow a retry.")
        } else {
            old
        };
        let denial = BackendEvent::FlowProjectLoaded {
            project: "core".into(),
            error: None,
            head_number: entity.number,
            project_entity: Some(denied(&rt)),
            loop_entities: vec![entity.clone(), review],
        };
        apply(&mut rt, denial);
        let shown = if undone { entity.text } else { edited };
        assert_eq!(copied_yaml(&mut rt), Some(shown), "{undone}");

        rt.update(|s, tx| assert!(s.run_command("loop.open:core/review", tx)));
        refresh(&mut rt);
        let asks = rt.find("leave-guard-discard-btn").is_some();
        assert_eq!(asks, !undone, "{undone}");
        let open = if undone { REVIEW } else { ID };
        assert_eq!(rt.state.loops_ui.drawer_loop.as_deref(), Some(open));
    }
}

/// Catches a new revision that a viewer has to discard as an edit of their own, also when the read
/// that delivers it changes what the member can do.
#[test]
fn a_new_revision_of_the_yaml_is_no_edit_of_a_viewer() {
    for (scene, replaces) in [
        ("loops-drawer-read-only", false),
        ("loops-drawer-read-only", true),
        ("loops-drawer", false),
    ] {
        let (mut rt, _rx) = build_loops_runtime(scene);
        click_key(&mut rt, "drawer-mode-seg/segment1");
        refresh(&mut rt);
        let mut project = project_entity(&rt.state);
        project.can = Some(can(replaces, false));
        let entity = next_revision(&rt, "Add tests.");
        let text = entity.text.clone();
        read(&mut rt, Some(project), entity);
        assert_eq!(yaml_tab(&rt), text, "{scene}");

        click_key(&mut rt, "loops-view-switch/segment1");
        refresh(&mut rt);
        assert!(rt.find("leave-guard-discard-btn").is_none(), "{scene}");
        assert!(rt.find("loops-list-view").is_some(), "{scene}");
    }
}

/// Catches a save that restores the YAML of an old revision, which the member only read, because the
/// form has a draft. The first new revision arrives before or after the member loses access.
#[test]
fn a_form_draft_is_saved_without_the_yaml_that_a_viewer_read() {
    for revision_before_denial in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        click_key(&mut rt, "drawer-trig-without-rm-blocked");
        let allowed = project_entity(&rt.state);
        let denied = denied(&rt);
        if revision_before_denial {
            let entity = next_revision(&rt, "Add a changelog.");
            read(&mut rt, Some(allowed.clone()), entity);
        }
        let entity = implement(&rt);
        read(&mut rt, Some(denied.clone()), entity.clone());
        click_key(&mut rt, "drawer-mode-seg/segment1");
        refresh(&mut rt);
        assert_eq!(yaml_tab(&rt), entity.text);

        let entity = next_revision(&rt, "Add tests.");
        read(&mut rt, Some(denied), entity.clone());
        assert_eq!(yaml_tab(&rt), entity.text);
        assert!(rt.state.loops_ui.drafts.loops.contains_key(ID));

        read(&mut rt, Some(allowed), entity);
        click_key(&mut rt, "loops-save-btn");
        let sent: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        let saves = |command: &AppCommand| match command {
            AppCommand::SaveFlowBatch { saves, .. } => saves.len(),
            _ => 0,
        };
        assert_eq!(sent.iter().map(saves).sum::<usize>(), 1);
        assert!(
            !sent
                .iter()
                .any(|command| matches!(command, AppCommand::SaveLoopText { .. }))
        );
    }
}

/// Catches an old revision that stays in the **YAML** tab, and that the member has to discard, when
/// a reload of the project ends their access.
#[test]
fn losing_access_on_a_reload_shows_the_current_yaml() {
    for fails in [false, true] {
        let (mut rt, _rx) = build_loops_runtime("loops-drawer");
        click_key(&mut rt, "drawer-mode-seg/segment1");
        refresh(&mut rt);
        let project = project_entity(&rt.state);
        let entity = next_revision(&rt, "Add tests.");
        read(&mut rt, Some(project), entity.clone());

        let ended = if fails {
            reload_failure("core", "project", "core")
        } else {
            BackendEvent::FlowEntityReloaded {
                project: "core".into(),
                entity: denied(&rt),
            }
        };
        apply(&mut rt, ended);
        assert!(!rt.state.loops_ui.can_edit());
        assert_eq!(yaml_tab(&rt), entity.text, "{fails}");
        assert!(!rt.state.loops_ui.has_unsaved_changes(), "{fails}");
    }
}

/// Catches **Reload lanes** that ends the access of a member and shows them an older loop than the
/// app read before the answer to their form save.
#[test]
fn losing_access_after_a_form_save_shows_the_last_read_of_the_loop() {
    for fails in [false, true] {
        // The last read can be newer than the save.
        for reads in [1, 2] {
            let case = format!("{fails}, {reads}");
            let (mut rt, _rx) = build_loops_runtime("loops-drawer");
            click_key(&mut rt, "drawer-trig-without-rm-blocked");
            click_key(&mut rt, "loops-save-btn");
            let allowed = project_entity(&rt.state);
            let saved = implement(&rt).number + 1;
            for prompt in &["Implement the issue.", "Add tests."][..reads] {
                let entity = next_revision(&rt, prompt);
                read(&mut rt, Some(allowed.clone()), entity);
            }
            let last = implement(&rt);
            let reply = form_saved(&rt, ID, saved);
            apply(&mut rt, reply);

            let ended = if fails {
                reload_failure("core", "project", "core")
            } else {
                BackendEvent::FlowEntityReloaded {
                    project: "core".into(),
                    entity: denied(&rt),
                }
            };
            apply(&mut rt, ended);
            let (flow, ..) = rt.state.loops_ui.effective_loop_pair(ID).unwrap();
            assert_eq!(Some(flow.body.as_str()), last.value["body"].as_str());
            click_key(&mut rt, "drawer-mode-seg/segment1");
            refresh(&mut rt);
            assert_eq!(copied_yaml(&mut rt), Some(last.text), "{case}");
            assert!(!rt.state.loops_ui.has_unsaved_changes(), "{case}");

            let next = next_revision(&rt, "Run lint.");
            let refused = denied(&rt);
            read(&mut rt, Some(refused), next.clone());
            assert_eq!(copied_yaml(&mut rt), Some(next.text), "{case}");
        }
    }
}

/// Catches YAML from before the last read or the last save of the YAML, for a member who saved twice
/// before a reload of the project ended their access.
#[test]
fn losing_access_after_a_second_save_shows_the_latest_yaml() {
    for saves_yaml in [false, true] {
        let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
        let allowed = project_entity(&rt.state);
        click_key(&mut rt, "drawer-trig-without-rm-blocked");
        click_key(&mut rt, "loops-save-btn");
        let last = next_revision(&rt, "Implement the issue.");
        read(&mut rt, Some(allowed), last.clone());
        let reply = form_saved(&rt, ID, last.number);
        apply(&mut rt, reply);

        let second = last.number + 1;
        let latest = if saves_yaml {
            open_yaml(&mut rt);
            rt.paste("# Add tests");
            refresh(&mut rt);
            let (.., text) = save_yaml(&mut rt, &mut rx).expect("a save");
            let saved = BackendEvent::LoopTextSaved {
                request_id: running_save(&rt),
                project: "core".into(),
                name: ID.into(),
                revision: second,
                text: sent_in(second, &text),
            };
            apply(&mut rt, saved);
            text
        } else {
            click_key(&mut rt, "drawer-stream/segment1");
            assert!(rt.state.loops_ui.drafts.loops.contains_key(ID));
            click_key(&mut rt, "loops-save-btn");
            let reply = form_saved(&rt, ID, second);
            apply(&mut rt, reply);
            last.text
        };
        let (saved, ..) = rt.state.loops_ui.effective_loop_pair(ID).unwrap();
        apply(&mut rt, reload_failure("core", "project", "core"));
        let (shown, ..) = rt.state.loops_ui.effective_loop_pair(ID).unwrap();
        assert_eq!(shown.stream, saved.stream, "{saves_yaml}");
        click_key(&mut rt, "drawer-mode-seg/segment1");
        refresh(&mut rt);
        assert_eq!(copied_yaml(&mut rt), Some(latest), "{saves_yaml}");
        assert!(!rt.state.loops_ui.has_unsaved_changes(), "{saves_yaml}");
    }
}

/// Catches the answer to a form save that brings back the YAML from before the save, at once or when
/// the drawer opens again, for a member who lost access meanwhile.
#[test]
fn a_form_save_that_ends_after_access_leaves_no_yaml_edit() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    click_key(&mut rt, "drawer-trig-without-rm-blocked");
    click_key(&mut rt, "loops-save-btn");
    let allowed = project_entity(&rt.state);
    let denied = denied(&rt);
    let saved = next_revision(&rt, "Implement the issue.");
    read(&mut rt, Some(denied.clone()), saved.clone());
    let reply = form_saved(&rt, ID, saved.number);
    apply(&mut rt, reply);
    click_key(&mut rt, "drawer-mode-seg/segment1");
    refresh(&mut rt);
    assert_eq!(yaml_tab(&rt), saved.text);
    assert!(!rt.state.loops_ui.has_unsaved_changes());

    open_loop_drawer(&mut rt.state, ID);
    refresh(&mut rt);
    assert!(rt.find("flow-loop-drawer").is_none());
    open_loop_drawer(&mut rt.state, ID);
    refresh(&mut rt);
    click_key(&mut rt, "drawer-mode-seg/segment1");
    refresh(&mut rt);
    assert_eq!(yaml_tab(&rt), saved.text);

    // The access can come back without a read of the loop.
    let reload = |entity| BackendEvent::FlowEntityReloaded {
        project: "core".into(),
        entity,
    };
    apply(&mut rt, reload(allowed));
    assert_eq!(yaml_tab(&rt), saved.text);
    assert!(!rt.state.loops_ui.has_unsaved_changes());
    apply(&mut rt, reload(denied.clone()));

    let next = next_revision(&rt, "Add tests.");
    read(&mut rt, Some(denied), next.clone());
    assert_eq!(yaml_tab(&rt), next.text);
}

/// Catches unsaved YAML that a later read drops because the member lost access in between, also when
/// the form shows and has a draft.
#[test]
fn losing_access_keeps_unsaved_yaml() {
    for form_draft in [false, true] {
        let (mut rt, _rx) = build_loops_runtime("loops-drawer");
        if form_draft {
            click_key(&mut rt, "drawer-trig-without-rm-blocked");
        }
        click_key(&mut rt, "drawer-mode-seg/segment1");
        refresh(&mut rt);
        click_key(&mut rt, "drawer-yaml-editor");
        rt.paste("# Mine");
        refresh(&mut rt);
        if form_draft {
            click_key(&mut rt, "drawer-mode-seg/segment0");
            refresh(&mut rt);
        }
        let edited = yaml_tab(&rt).to_owned();
        assert!(edited.contains("# Mine"));
        for prompt in ["Add tests.", "Add more tests."] {
            let entity = next_revision(&rt, prompt);
            read(&mut rt, None, entity);
            assert!(!rt.state.loops_ui.can_edit());
            assert_eq!(yaml_tab(&rt), edited, "{prompt}");
        }
    }
}

/// Catches a form or a picker that outlives the permission to edit on one of the reads that deliver
/// it, or that comes back with the permission.
#[test]
fn losing_access_closes_each_open_form() {
    #[derive(Clone, Copy, Debug)]
    enum Loss {
        DeniedReload,
        FailedReload,
        DeniedRead,
    }
    let cases = [
        (ID, "drawer-row-core/implement-start", "change-editor-body"),
        (ID, "drawer-prompt-expand-btn", "flow-writing-sheet"),
        (ID, "drawer-prompt-preview", "drawer-prompt-editor"),
        (ID, "drawer-condition-fields-btn", "payload-field-status"),
        (
            ID,
            "drawer-trig-start-add-btn",
            "drawer-trig-start-pick-review",
        ),
        (
            ID,
            "drawer-agent-select-trigger",
            "drawer-agent-select-content",
        ),
        (
            ID,
            "drawer-ci-fix-select-trigger",
            "drawer-ci-fix-select-content",
        ),
        (REVIEW, "drawer-add-outcome-btn", "outcome-form"),
        (ID, "flow-label-ready", "label-form-apply"),
    ];
    for (id, opens, form) in cases {
        for loss in [Loss::DeniedReload, Loss::FailedReload, Loss::DeniedRead] {
            let (mut rt, _rx) = build_loops_runtime("loops");
            rt.state.capabilities.streams.clear();
            if opens.starts_with("flow-") {
                click_key(&mut rt, opens);
            } else {
                open_loop_drawer(&mut rt.state, id);
                refresh(&mut rt);
                click_in_drawer(&mut rt, opens);
            }
            refresh(&mut rt);
            assert!(rt.find(form).is_some(), "{form} doesn't open");

            let allowed = project_entity(&rt.state);
            let mut denied = allowed.clone();
            denied.can = Some(can(false, true));
            let reload = |entity| BackendEvent::FlowEntityReloaded {
                project: "core".into(),
                entity,
            };
            match loss {
                Loss::DeniedReload => apply(&mut rt, reload(denied)),
                Loss::FailedReload => apply(&mut rt, reload_failure("core", "project", "core")),
                Loss::DeniedRead => {
                    let entity = stored_entity("loop", id, &rt.state.loops_ui.stored_loops[id].0);
                    read(&mut rt, Some(denied), entity);
                }
            }
            assert!(rt.find(form).is_none(), "{form}, {loss:?}");
            apply(&mut rt, reload(allowed));
            assert!(rt.state.loops_ui.can_edit());
            assert!(rt.find(form).is_none(), "{form} is back, {loss:?}");
        }
    }
}

/// Catches editing that a failed **Reload lanes** leaves on, or that the failure of another reload
/// ends.
#[test]
fn only_a_failed_reload_of_the_open_project_ends_editing() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    for (project, kind, identifier) in [("core", "loop", ID), ("other", "project", "other")] {
        apply(&mut rt, reload_failure(project, kind, identifier));
        assert!(rt.find("drawer-condition-input").is_some(), "{kind}");
    }
    apply(&mut rt, reload_failure("core", "project", "core"));
    assert!(rt.find("flow-new-label").is_none());
    assert!(rt.find("drawer-condition-input").is_none());
    assert!(shows_text(&rt, "Reload project core: forbidden"));
}

/// Catches a save of the drafts that a member made before losing access.
#[test]
fn losing_access_keeps_drafts_from_being_saved() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer");
    click_key(&mut rt, "drawer-trig-without-rm-blocked");
    assert!(rt.find("loops-save-btn").is_some());
    let mut project = project_entity(&rt.state);
    project.can = Some(can(false, true));
    let entity = implement(&rt);
    read(&mut rt, Some(project), entity);
    assert!(rt.state.loops_ui.drafts.is_dirty());
    assert!(rt.find("loops-save-btn").is_none());
    rt.update(|s, tx| assert!(!s.run_command(ids::FLOW_SAVE, tx)));

    // The press reaches the button of the last frame.
    let (mut rt, mut rx) = build_loops_runtime("loops-drawer");
    click_key(&mut rt, "drawer-mode-seg/segment1");
    refresh(&mut rt);
    click_key(&mut rt, "drawer-yaml-editor");
    rt.paste("# Mine");
    refresh(&mut rt);
    rt.update(|_, tx| tx.scroll_center_in_instant("loop-drawer-scroll", "drawer-yaml-save-btn"));
    refresh(&mut rt);
    rt.state.loops_ui.access = LoopsAccess::ReadOnly;
    click_key(&mut rt, "drawer-yaml-save-btn");
    assert!(
        !std::iter::from_fn(|| rx.try_recv().ok())
            .any(|command| matches!(command, AppCommand::SaveLoopText { .. }))
    );
}
