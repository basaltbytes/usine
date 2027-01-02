use rune::{Key, KeyEvent, Runtime, TextEdit};
use serde_json::json;
use usine_rune_core::api::types::{
    Can, ConfigurationEntityCan, ConfigurationEntityKey, ConfigurationEntityView, FactoryOverview,
    InstanceCan, InterventionTarget, Message, NeedView, RunCan, RunSummaryView,
};
use usine_rune_core::commands::{AppCommand, InterveneKind, RunActionKind};

use super::build_scene_runtime;
use crate::state::{AppState, BoardMovePhase, MergeCheck, MergeConfirmation, Route, RunDrawerTab};
use crate::ui::scenes::sample_run_summary;
use crate::ui::tests_design::is_disabled;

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

fn refused(reason: &str) -> Can {
    Can::refused(Message {
        code: "access.denied".into(),
        message: reason.into(),
        ..Message::default()
    })
}

fn assert_refused(rt: &mut Runtime<AppState>, title: &str, reason: &str) {
    assert_eq!(commands(rt, title), [title]);
    assert!(
        rt.elements().iter().any(|e| !e.exiting
            && e.path.contains("palette-item-page-")
            && e.text.as_deref() == Some(reason)),
        "{title}"
    );
    rt.key(KeyEvent::from(Key::Enter));
    rt.frame(1.0 / 60.0);
    assert!(rt.state.palette_open, "{title} should stay disabled");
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

    // A different card's save locks the project only until the server responds.
    rt.state.board_ui.moves.get_mut("core").unwrap()[0].item_key = "acme/core#139".into();
    assert!(commands(&mut rt, "Move to").is_empty());
    assert!(rt.find("task-move-to-btn").is_none());
    rt.state.board_ui.moves.get_mut("core").unwrap()[0].phase = BoardMovePhase::Syncing;
    assert!(commands(&mut rt, "Move to").contains(&"Move to Ready".to_owned()));
    assert!(rt.find("task-move-to-btn").is_some());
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
        Some(MergeConfirmation {
            pull_number: 188,
            title: "feat: incremental SSE transcript tailing".to_owned(),
            head: "a91f4c82d1b20e31".to_owned(),
            method: "squash".to_owned(),
        })
    );
    assert!(rx.try_recv().is_err());
}

fn newest_run(rt: &mut Runtime<AppState>) -> &mut RunSummaryView {
    let task = rt.state.active_task.as_mut().unwrap();
    &mut task.task.as_mut().unwrap().runs[0]
}

#[test]
fn history_cancel_hides_commands_until_confirmation() {
    let (mut rt, mut rx) = build_scene_runtime("task");
    *newest_run(&mut rt) = sample_run_summary("run-142", "core/implement", "Running");
    run(&mut rt, "Cancel run");
    assert!(rt.find("cancel-run-confirm-btn").is_some());
    assert!(commands(&mut rt, "Cancel run").is_empty());
    assert!(rx.try_recv().is_err());
}

#[test]
fn submitting_a_history_edit_hides_retry_commands() {
    let (mut rt, mut rx) = build_scene_runtime("task");
    *newest_run(&mut rt) = sample_run_summary("run-142", "core/implement", "Failed");
    run(&mut rt, "Edit and retry");
    assert!(matches!(rx.try_recv(), Ok(AppCommand::LoadRunText { .. })));
    let (_, form) = rt
        .state
        .active_task
        .as_mut()
        .unwrap()
        .step_editing
        .as_mut()
        .unwrap();
    form.task_edit = TextEdit::new("Updated task");
    form.submitting = true;
    assert!(commands(&mut rt, "retry").is_empty());
}

/// Catches an edited task that is sent while another action on its run is on its way, or that locks
/// the form without being sent.
#[test]
fn a_history_edit_waits_for_the_other_action_on_its_run() {
    let (mut rt, mut rx) = build_scene_runtime("task");
    *newest_run(&mut rt) = sample_run_summary("run-142", "core/implement", "Failed");
    run(&mut rt, "Edit and retry");
    let editing = &mut rt.state.active_task.as_mut().unwrap().step_editing;
    editing.as_mut().unwrap().1.task_edit = TextEdit::new("Updated task");
    // Tall enough for the whole form.
    rt.set_viewport((1360.0, 1400.0), 1.0);
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let submit = "task-step-edit-submit-run-142";
    assert!(!is_disabled(&rt, submit));
    rt.state
        .start_run_action("run-142", RunActionKind::Retry, "Retrying…");
    while rx.try_recv().is_ok() {}
    rt.click(submit);
    assert!(is_disabled(&rt, submit));
    assert!(rx.try_recv().is_err());
    let editing = &rt.state.active_task.as_ref().unwrap().step_editing;
    assert!(!editing.as_ref().unwrap().1.submitting);
}

#[test]
fn refused_merge_explains_the_denial_without_opening_confirmation() {
    let (mut rt, mut rx) = build_scene_runtime("task");
    let page = rt.state.active_task.as_mut().unwrap();
    let Some(MergeCheck::Checked(check)) = page.merge_checks.get_mut(&188) else {
        panic!("no answer for #188");
    };
    check.can.merge = refused("Requires maintain access.");
    assert_refused(&mut rt, "Merge #188", "Requires maintain access.");
    assert!(
        rt.state
            .active_task
            .as_ref()
            .unwrap()
            .confirm_merge_pr
            .is_none()
    );
    assert!(rx.try_recv().is_err());
}

#[test]
fn session_commands_target_the_live_attempt_on_the_page_and_transcript_drawer() {
    for scene in ["run", "run-drawer"] {
        let (mut rt, mut rx) = build_scene_runtime(scene);
        let mut expected = vec!["Cancel run", "Pause coding-agent"];
        if scene == "run-drawer" {
            let beside = ["Open Closed", "Open run page"];
            assert_eq!(commands(&mut rt, ""), ["Cancel run", beside[0], beside[1]]);
            rt.state.run_drawer.as_mut().unwrap().tab = RunDrawerTab::Transcript;
            expected.extend(beside);
        }
        assert_eq!(commands(&mut rt, ""), expected);
        rt.state.active_run.as_mut().unwrap().composer_input = TextEdit::new("Continue");
        run(&mut rt, "Send");
        assert!(matches!(rx.try_recv(), Ok(AppCommand::Intervene {
            run_id, attempt_id, target: Some(InterventionTarget::Parent),
            action: InterveneKind::Message { text: body, .. },
            review_request: None,
        }) if run_id == "run-142" && attempt_id == "att-142-2" && body == "Continue"));
        assert!(commands(&mut rt, "Send").is_empty());
    }
}

#[test]
fn drawer_cancel_stops_at_the_drawer_confirmation() {
    let (mut rt, mut rx) = build_scene_runtime("run-drawer");
    run(&mut rt, "Cancel run");
    let drawer = rt.state.run_drawer.as_ref().unwrap();
    assert!(drawer.confirm_cancel.is_some() && drawer.actions_more_open);
    assert!(rx.try_recv().is_err());
    assert!(commands(&mut rt, "Cancel run").is_empty());
}

#[test]
fn run_refusal_explains_missing_access_and_blocks_enter_and_click() {
    let (mut rt, mut rx) = build_scene_runtime("run-access-denied");
    assert_refused(
        &mut rt,
        "Run actions",
        "You need the operate permission on core to call operator.cancel.",
    );
    rt.click("palette-item-page-Run actions");
    assert!(rt.state.palette_open);
    assert!(
        rt.state
            .run_drawer
            .as_ref()
            .unwrap()
            .confirm_cancel
            .is_none()
    );
    assert!(rx.try_recv().is_err());
}

#[test]
fn read_only_runs_never_offer_state_specific_actions() {
    let deny = || refused("Requires operate access.");
    let can = RunCan {
        approve: deny(),
        retry: deny(),
        retry_with_current_agent: deny(),
        edit_and_retry: deny(),
        resolve_failure: deny(),
        apply_ci_labels: deny(),
        pick_outcome: deny(),
        cancel: deny(),
        run_again: deny(),
        intervene: deny(),
    };
    // The board stays in reach beside the drawer.
    for (scene, expected) in [
        ("run", &["Run actions"][..]),
        (
            "run-drawer",
            &["Run actions", "Open Closed", "Open run page"],
        ),
    ] {
        let (mut rt, _rx) = build_scene_runtime(scene);
        rt.state
            .active_run
            .as_mut()
            .unwrap()
            .detail
            .as_mut()
            .unwrap()
            .run
            .can = can.clone();
        assert_eq!(commands(&mut rt, ""), expected, "{scene}");
    }
    let (mut rt, _rx) = build_scene_runtime("task");
    newest_run(&mut rt).can = can;
    let entries = commands(&mut rt, "");
    assert!(
        entries
            .iter()
            .all(|title| title.starts_with("Move to ") || title == "Merge #188"),
        "{entries:?}"
    );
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
    assert_eq!(commands(&mut rt, "Repair"), ["Repair · first"]);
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

/// Catches two choices of one operation that share a command ID, so that the second runs the first.
#[test]
fn each_choice_of_one_operation_sends_its_own_parameters() {
    let (mut rt, mut rx) = build_scene_runtime("overview");
    let Some(FactoryOverview::Ready { needs_you, .. }) = &mut rt.state.overview else {
        panic!()
    };
    let pick = |label: &str, outcome: &str| {
        json!({
            "_tag": "Operation", "label": label, "operation": "usine.pick_outcome",
            "parameters": {"runId": "run-9", "outcome": outcome}
        })
    };
    needs_you.push(NeedView::from_raw(json!({
        "_tag": "SourceFailureNeed", "id": "pick", "notice": {
            "title": "Report", "actions": [pick("Ship", "ship"), pick("Rework", "rework")]
        }
    })));
    run(&mut rt, "Rework · Report");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::CallOperation { parameters, .. }) if parameters["outcome"] == "rework")
    );
}

#[test]
fn refused_notice_operation_shows_the_reason_without_dispatching() {
    let (mut rt, mut rx) = build_scene_runtime("overview");
    let Some(FactoryOverview::Ready { needs_you, .. }) = &mut rt.state.overview else {
        panic!()
    };
    needs_you.push(NeedView::from_raw(json!({
        "_tag": "SourceFailureNeed", "id": "sync",
        "notice": {"title": "Sync", "actions": [{
            "_tag": "Operation", "label": "Repair", "operation": "source.repair",
            "can": refused("Repair requires operate access.")
        }]}
    })));
    assert_refused(&mut rt, "Repair · Sync", "Repair requires operate access.");
    assert!(rx.try_recv().is_err());
}

#[test]
fn refused_approval_and_budget_reset_show_the_reason_and_send_nothing() {
    let approve = "Approve requires operate access.";
    let reset = "Reset requires operate access.";
    let (mut rt, mut rx) = build_scene_runtime("overview");
    let Some(FactoryOverview::Ready { needs_you, .. }) = &mut rt.state.overview else {
        panic!()
    };
    *needs_you = vec![
        NeedView::from_raw(json!({
            "_tag": "ApprovalNeed", "id": "review", "runId": "run-142",
            "notice": {"title": "Review", "actions": [{
                "_tag": "Operation", "label": "Approve", "operation": "usine.approve",
                "can": refused(approve)
            }]}
        })),
        NeedView::from_raw(json!({
            "_tag": "CycleBudgetNeed", "id": "budget", "ask": {"id": "ask-1"},
            "notice": {"title": "Build", "actions": [{
                "_tag": "Operation", "label": "Reset cycle budget",
                "operation": "usine.reset_cycle_budget", "can": refused(reset)
            }]}
        })),
    ];
    assert_refused(&mut rt, "Approve · Review", approve);
    assert_refused(&mut rt, "Reset cycle budget · Build", reset);
    assert!(rx.try_recv().is_err());
}

#[test]
fn an_approval_locks_the_commands_of_its_entry_while_pending() {
    let (mut rt, mut rx) = build_scene_runtime("overview");
    let Some(FactoryOverview::Ready { needs_you, .. }) = &mut rt.state.overview else {
        panic!()
    };
    *needs_you = vec![NeedView::from_raw(json!({
        "_tag": "ApprovalNeed", "id": "review", "runId": "run-142",
        "can": {"approve": Can::allowed()},
        "notice": {"title": "Review", "actions": [
            {"_tag": "Operation", "label": "Approve", "operation": "usine.approve",
                "parameters": {"runId": "run-142"}},
            {"_tag": "Operation", "label": "Deploy", "operation": "acme.deploy"}
        ]}
    }))];
    assert_eq!(
        commands(&mut rt, "Review"),
        [
            "Approve · Review",
            "Deploy · Review",
            "Cancel run · Review",
            "Dismiss · Review"
        ]
    );
    run(&mut rt, "Approve · Review");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::CallOperation { operation, parameters, .. })
            if operation == "usine.approve" && parameters["runId"] == "run-142")
    );
    assert!(commands(&mut rt, "Review").is_empty());
}

/// Catches approvals of one loop whose commands read the same, and a failure whose commands name an
/// item that its entry doesn't show.
#[test]
fn the_commands_of_an_approval_name_its_item() {
    let (mut rt, mut rx) = build_scene_runtime("need-approvals");
    let stream = "#142 Stream SSE delta updates directly into active transcript";
    let webhook = "#151 Retry a webhook delivery that the receiver answered with HTTP 503";
    let notice = "core/implement: approval needed";
    for label in ["Approve", "Cancel run", "Dismiss"] {
        assert_eq!(
            commands(&mut rt, &format!("{label} ·")),
            [stream, webhook].map(|item| format!("{label} · {item} · {notice}"))
        );
    }
    run(&mut rt, &format!("Approve · {webhook} · {notice}"));
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::CallOperation { parameters, .. })
            if parameters["runId"] == "run-151")
    );

    let overview = rt.state.overview.as_mut().unwrap();
    let needs = overview.needs_you().to_vec();
    overview.set_attention(vec![], needs);
    rt.state.dismissed_expanded = true;
    assert_eq!(
        commands(&mut rt, "Undo").first(),
        Some(&format!("Undo · {stream} · {notice}"))
    );

    let (mut rt, _rx) = build_scene_runtime("overview-approval-plugin-item");
    let sentry = "CORE-M Error: write conflict · core/triage: approval needed";
    for label in ["Approve", "Cancel run", "Dismiss"] {
        let command = format!("{label} · {sentry}");
        assert_eq!(commands(&mut rt, &command), [command]);
    }

    let (mut rt, _rx) = build_scene_runtime("overview-running-plugin-item");
    let dismiss = "Dismiss · core/triage: failed";
    assert_eq!(commands(&mut rt, "Dismiss ·"), [dismiss]);
}

#[test]
fn loading_hides_even_a_refused_upgrade_check() {
    let (mut rt, _rx) = build_scene_runtime("instance-settings");
    rt.state.session_can = Some(InstanceCan {
        check_upgrade: refused("Admin access required."),
        ..InstanceCan::default()
    });
    rt.state.upgrade_ui.can_check = false;
    assert_refused(&mut rt, "Check for upgrades", "Admin access required.");
    rt.state.upgrade_ui.loading = true;
    assert!(commands(&mut rt, "Check for upgrades").is_empty());
}

#[test]
fn instance_settings_distinguish_provider_targets_and_upgrade_timings() {
    let (mut rt, mut rx) = build_scene_runtime("instance-settings");
    rt.state.upgrade_ui.can_check = true;
    assert_eq!(
        commands(&mut rt, "upgrade"),
        ["Check for upgrades", "Upgrade now"]
    );
    run(
        &mut rt,
        "Disconnect · Primary Provider (worker:eu-hetzner-1)",
    );
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::DisconnectProvider {target, provider}) if target == "worker:eu-hetzner-1" && provider == "primary-provider")
    );
    run(&mut rt, "Wait for running attempts");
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
fn denied_add_member_blocks_enter_in_both_the_form_and_the_palette() {
    let (mut rt, mut rx) = build_scene_runtime("members");
    rt.state.session_can = Some(InstanceCan {
        add_member: refused("Cannot add members."),
        ..InstanceCan::default()
    });
    rt.state.members_ui.add_login = TextEdit::new("octocat");
    let submit = |rt: &mut Runtime<AppState>| {
        rt.update(|state, _| state.members_ui.add_login.focused = true);
        rt.frame(1.0 / 60.0);
        rt.key(KeyEvent::from(Key::Enter));
        rt.frame(1.0 / 60.0);
    };
    submit(&mut rt);
    assert!(rx.try_recv().is_err());
    assert_refused(&mut rt, "Add member", "Cannot add members.");
    assert!(rx.try_recv().is_err());

    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(1.0 / 60.0);
    rt.state.session_can.as_mut().unwrap().add_member = Can::allowed();
    submit(&mut rt);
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
fn refused_entity_replacement_keeps_the_worker_editor_read_only() {
    let (mut rt, _rx) = build_scene_runtime("worker-detail");
    rt.state.entity_editor.entity.as_mut().unwrap().can = Some(ConfigurationEntityCan {
        replace_configuration_entity: refused("Cannot edit workers."),
        ..ConfigurationEntityCan::default()
    });
    assert_refused(&mut rt, "Edit", "Cannot edit workers.");
    assert!(rt.find("entity-view-worker-eu-hetzner-1").is_none());
}

#[test]
fn entity_editor_saves_the_loaded_revision_and_hides_save_while_pending() {
    let (mut rt, mut rx) = build_scene_runtime("agent-detail");
    assert!(commands(&mut rt, "").contains(&"Delete".to_owned()));
    rt.state.entity_editor.dirty = true;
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
fn refused_repository_creation_keeps_the_picker_closed() {
    let (mut rt, mut rx) = build_scene_runtime("project-settings");
    let mut can = InstanceCan::default();
    can.create_entity.repository = refused("Cannot register repositories.");
    rt.state.session_can = Some(can);
    assert_refused(&mut rt, "New repository", "Cannot register repositories.");
    assert!(!rt.state.config_catalog.creating_repo_picker_open);
    assert!(rx.try_recv().is_err());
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
        AppCommand::SaveFlowBatch { project, saves, .. } => Some((project, saves)),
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

#[test]
fn delete_from_the_palette_shows_the_confirmation_in_a_hidden_inspector() {
    let (mut rt, _rx) = build_scene_runtime("agent-detail");
    rt.state.inspector.toggle();
    run(&mut rt, "Delete");
    rt.settle_all();
    assert!(rt.state.inspector.is_open());
    assert!(
        rt.find("entity-delete-confirm-agent-coding-agent")
            .is_some()
    );
}
