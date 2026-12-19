use rune::{Key, KeyEvent, Runtime, TextEdit};
use serde_json::json;
use usine_rune_core::api::types::{
    Can, ConfigurationEntityKey, ConfigurationEntityView, FactoryOverview, InterventionTarget,
    NeedView,
};
use usine_rune_core::commands::{AppCommand, InterveneKind, RunActionKind};

use super::build_scene_runtime;
use crate::state::{AppState, Route, RunDrawerTab};

fn commands(rt: &mut Runtime<AppState>, query: &str) -> Vec<String> {
    rt.state.palette_open = true;
    rt.state.palette_query = TextEdit::new(query);
    rt.state.palette_query.focused = true;
    rt.state.palette_index = 0;
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.elements()
        .into_iter()
        .filter(|el| {
            !el.exiting
                && el
                    .key
                    .as_deref()
                    .is_some_and(|k| k.starts_with("palette-item-page-"))
        })
        .filter_map(|el| el.label)
        .collect()
}

fn run(rt: &mut Runtime<AppState>, title: &str) {
    let matches = commands(rt, title);
    assert_eq!(
        matches.first().map(String::as_str),
        Some(title),
        "{matches:?}"
    );
    rt.key(KeyEvent::from(Key::Enter));
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.palette_open, "{title} should close the palette");
}

#[test]
fn opening_a_folded_lane_loads_its_cards_and_offers_fold_next() {
    let (mut rt, mut rx) = build_scene_runtime("board");
    run(&mut rt, "Open Closed");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::SetLaneFolded {project, lane_id, folded: false}) if project == "core" && lane_id == "closed")
    );
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::LoadFoldedLane {lane, offset: 0, ..}) if lane == "closed")
    );
    assert_eq!(commands(&mut rt, ""), ["Fold Closed"]);
}

#[test]
fn task_palette_moves_the_current_item_and_omits_its_current_lane() {
    let (mut rt, mut rx) = build_scene_runtime("task-palette");
    let entries = commands(&mut rt, "Move to");
    assert!(entries.contains(&"Move to Ready".to_owned()));
    assert!(!entries.contains(&"Move to Reviewing".to_owned()));
    run(&mut rt, "Move to Ready");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::MoveItemLane {number: 142, item_key, to_lane, ..}) if item_key == "acme/core#142" && to_lane == "ready")
    );
    assert!(commands(&mut rt, "Move to").is_empty());
}

#[test]
fn task_history_only_offers_the_newest_run_and_merge_confirms_the_checked_head() {
    let (mut rt, mut rx) = build_scene_runtime("task");
    assert_eq!(
        commands(&mut rt, "run again"),
        ["Run again", "Edit and run again"]
    );
    run(&mut rt, "Run again");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::RunAgainUnchanged {run_id, open_on_claim: true, ..}) if run_id == "run-142")
    );
    run(&mut rt, "Merge #188");
    assert_eq!(
        rt.state.active_task.as_ref().unwrap().confirm_merge_pr,
        Some((188, "a91f4c82d1b20e31".to_owned()))
    );
    assert!(rx.try_recv().is_err());
}

#[test]
fn session_commands_target_the_live_attempt_on_the_page_and_transcript_drawer() {
    for scene in ["run", "run-drawer"] {
        let (mut rt, mut rx) = build_scene_runtime(scene);
        if scene == "run-drawer" {
            assert_eq!(commands(&mut rt, ""), ["Cancel run"]);
            rt.state.run_drawer.as_mut().unwrap().tab = RunDrawerTab::Transcript;
        }
        assert_eq!(commands(&mut rt, ""), ["Cancel run", "Pause session"]);
        rt.state.active_run.as_mut().unwrap().composer_input = TextEdit::new("Continue");
        run(&mut rt, "Send");
        assert!(matches!(rx.try_recv(), Ok(AppCommand::Intervene {
            run_id, attempt_id, target: Some(InterventionTarget::Parent),
            action: InterveneKind::OperatorMessage(body),
        }) if run_id == "run-142" && attempt_id == "att-142-2" && body == "Continue"));
        assert!(commands(&mut rt, "Send").is_empty());
    }
}

#[test]
fn drawer_cancel_stops_at_the_drawer_confirmation() {
    let (mut rt, mut rx) = build_scene_runtime("run-drawer");
    run(&mut rt, "Cancel run");
    assert!(rt.state.run_drawer.as_ref().unwrap().confirm_cancel);
    assert!(rx.try_recv().is_err());
    assert!(commands(&mut rt, "Cancel run").is_empty());
}

#[test]
fn permission_refusal_explains_why_cancel_is_disabled_and_blocks_enter_and_click() {
    let (mut rt, mut rx) = build_scene_runtime("run-access-denied");
    assert_eq!(commands(&mut rt, "Cancel run"), ["Cancel run"]);
    assert!(
        rt.elements()
            .iter()
            .any(|e| e.path.contains("palette-item-page-")
                && e.text.as_deref()
                    == Some("You need the operate permission on core to call operator.cancel."))
    );
    rt.key(KeyEvent::from(Key::Enter));
    rt.click("palette-item-page-0");
    assert!(rt.state.palette_open);
    assert!(!rt.state.run_drawer.as_ref().unwrap().confirm_cancel);
    assert!(rx.try_recv().is_err());
}

#[test]
fn overview_uses_the_selected_needs_operation_and_confirmation() {
    let (mut rt, mut rx) = build_scene_runtime("overview");
    let Some(FactoryOverview::Ready { needs_you, .. }) = &mut rt.state.overview else {
        panic!()
    };
    for name in ["first", "second"] {
        needs_you.push(NeedView::from_raw(json!({
            "_tag": "SourceFailureNeed", "id": name,
            "notice": {"title": name, "actions": [{
                "_tag": "Operation", "label": "Repair", "operation": "source.repair",
                "parameters": {"name": name}, "confirm": name == "first"
            }]}
        })));
    }
    assert_eq!(
        commands(&mut rt, "Repair"),
        ["Repair · first", "Repair · second"]
    );
    run(&mut rt, "Repair · second");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::CallOperation {operation, parameters, ..}) if operation == "source.repair" && parameters["name"] == "second")
    );
    run(&mut rt, "Repair · first");
    assert_eq!(
        rt.state
            .pending_operation_confirm
            .as_ref()
            .unwrap()
            .parameters["name"],
        "first"
    );
    assert!(rx.try_recv().is_err());
}

#[test]
fn instance_settings_distinguish_provider_targets_and_upgrade_timings() {
    let (mut rt, mut rx) = build_scene_runtime("instance-settings");
    rt.state.upgrade_ui.can_check = true;
    assert_eq!(
        commands(&mut rt, "upgrade"),
        ["Check for upgrades", "Upgrade when idle", "Upgrade now"]
    );
    run(
        &mut rt,
        "Disconnect · Primary Provider (worker:eu-hetzner-1)",
    );
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::DisconnectProvider {target, provider}) if target == "worker:eu-hetzner-1" && provider == "primary-provider")
    );
    run(&mut rt, "Upgrade when idle");
    assert!(matches!(rx.try_recv(), Ok(AppCommand::StartUpgrade {timing, ..}) if timing == "idle"));
    assert!(commands(&mut rt, "Upgrade now").is_empty());
}

#[test]
fn plugin_preflight_ignores_unloaded_and_busy_plugins() {
    let (mut rt, mut rx) = build_scene_runtime("plugins");
    assert!(commands(&mut rt, "legacy-alerts").is_empty());
    run(&mut rt, "Run preflight · source-sync");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::RunPluginPreflight {name}) if name == "source-sync")
    );
    assert!(commands(&mut rt, "source-sync").is_empty());
}

#[test]
fn worker_preflight_skips_leased_workers_and_runs_once_for_the_idle_worker() {
    let (mut rt, mut rx) = build_scene_runtime("workers");
    assert_eq!(
        commands(&mut rt, "preflight"),
        ["Run preflight · edge-sandbox-1"]
    );
    run(&mut rt, "Run preflight · edge-sandbox-1");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::RunWorkerPreflight {worker}) if worker == "edge-sandbox-1")
    );
    assert!(commands(&mut rt, "preflight").is_empty());
}

#[test]
fn add_member_requires_a_login_and_submits_the_trimmed_value() {
    let (mut rt, mut rx) = build_scene_runtime("members");
    assert!(commands(&mut rt, "member").is_empty());
    rt.state.members_ui.add_login = TextEdit::new(" octocat ");
    run(&mut rt, "Add member");
    assert!(matches!(rx.try_recv(), Ok(AppCommand::AddMember {login}) if login == "octocat"));
}

#[test]
fn loops_list_offers_resume_for_paused_loops_and_pauses_the_named_loop() {
    let (mut rt, mut rx) = build_scene_runtime("loops-list");
    assert_eq!(commands(&mut rt, "resume"), ["Resume nightly-audit"]);
    run(&mut rt, "Pause implement");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::ToggleLoopPause {loop_name, pause: true}) if loop_name == "core/implement")
    );
}

#[test]
fn entity_editor_saves_the_loaded_revision_and_hides_save_while_pending() {
    let (mut rt, mut rx) = build_scene_runtime("agent-detail");
    assert!(commands(&mut rt, "").contains(&"Delete".to_owned()));
    run(&mut rt, "Save changes");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::SaveConfigurationEntity {kind, identifier, replacement}) if replacement.expected == 18 && kind == "agent" && identifier == "coding-agent")
    );
    assert!(commands(&mut rt, "Save").is_empty());
}

#[test]
fn project_settings_open_the_repository_picker_and_load_candidates() {
    let (mut rt, mut rx) = build_scene_runtime("project-settings");
    run(&mut rt, "New repository");
    assert!(matches!(
        rx.try_recv(),
        Ok(AppCommand::LoadConfigurationRepositories)
    ));
    assert!(rt.find("instance-new-repo-picker").is_some());
    assert!(commands(&mut rt, "New repository").is_empty());
}

#[test]
fn the_run_page_offers_overflow_actions_and_hides_them_during_approval() {
    let (mut rt, mut rx) = build_scene_runtime("run");
    let run_state = rt.state.active_run.as_mut().unwrap();
    run_state.detail.as_mut().unwrap().run.can.approve = Can::allowed();
    let entries = commands(&mut rt, "");
    assert!(entries.contains(&"Cancel run".to_owned()));
    run(&mut rt, "Approve");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::RunAction {run_id, action: RunActionKind::Approve}) if run_id == "run-142")
    );
    assert!(commands(&mut rt, "Cancel run").is_empty());
}

#[test]
fn resume_opens_the_loop_preview_before_changing_its_state() {
    let (mut rt, mut rx) = build_scene_runtime("loops-list");
    run(&mut rt, "Resume nightly-audit");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::PreviewLoop {name, ..}) if name == "core/nightly-audit")
    );
    assert!(rt.state.loops_ui.preview.as_ref().unwrap().for_resume);
    assert!(rx.try_recv().is_err());
}

#[test]
fn save_flow_submits_the_edited_loop_and_disappears_while_saving() {
    let (mut rt, mut rx) = build_scene_runtime("loops-drawer");
    rt.click("drawer-trig-without-rm-blocked");
    run(&mut rt, "Save the Flow");
    let saved = std::iter::from_fn(|| rx.try_recv().ok()).find_map(|cmd| match cmd {
        AppCommand::SaveFlowBatch { project, saves } => Some((project, saves)),
        _ => None,
    });
    let (project, saves) = saved.unwrap();
    assert_eq!(project, "core");
    assert_eq!(saves.len(), 1);
    assert!(commands(&mut rt, "Save").is_empty());
}

#[test]
fn plugin_settings_switch_from_edit_to_save_and_keep_one_preflight_action() {
    let (mut rt, mut rx) = build_scene_runtime("plugins");
    rt.state.route = Route::PluginDetail {
        name: "source-sync".into(),
    };
    let editor = &mut rt.state.entity_editor;
    editor.kind = "plugin".into();
    editor.identifier = "source-sync".into();
    editor.entity = Some(ConfigurationEntityView {
        key: ConfigurationEntityKey::new("plugin", "source-sync"),
        number: 12,
        value: json!({}),
        text: "{}".into(),
        quarantine: None,
        can: None,
    });
    run(&mut rt, "Edit");
    assert_eq!(
        commands(&mut rt, "preflight"),
        ["Run preflight · source-sync"]
    );
    rt.state.entity_editor.form_value = json!({"poll_interval": 45});
    run(&mut rt, "Save plugin settings");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::SaveConfigurationEntity {kind, identifier, replacement}) if kind == "plugin" && identifier == "source-sync" && replacement.value == Some(json!({"poll_interval": 45})))
    );
}
