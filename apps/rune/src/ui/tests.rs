//! Headless layout, essential-mode invariant, keyboard shortcut, and command dispatch tests.

mod access;
mod document;
mod palette;
mod review;
mod row_menus;
mod run_edits;
mod stacking;

use std::path::PathBuf;
use std::sync::Mutex;

use rune::{Env, ImageCache, Key, KeyEvent, Mods, Runtime, TextEdit, Tx};
use serde_json::json;
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    AuthMember, AuthSessionResponse, Can, ConfigurationEntityKey, ConfigurationEntityView,
    ConfigurationRevisionPage, ConfigurationRevisionSummary, ConfigurationRevisionView,
    ConversationEventEntry, ConversationListEntry, ConversationMessageView, ConversationRecord,
    ConversationStatusView, ConversationView, CreatedTokenResponse, FactoryOverview,
    GitHubIdentityView, InstanceTokenView, MemberView, MergeCan, PermissionGrant,
    PermissionRequestView, PermissionScope, RequestActorView, RunStatisticsView, StandingGrantView,
    StandingGrantsView, StatisticsView, StatisticsWindow, SupervisorActionsView, TurnView,
    UpgradeView, WorkersResponse,
};
use usine_rune_core::commands::{
    AppCommand, BackendEvent, ConfigSection, ConfigurationWriteError, ConversationCreateOrigin,
    MergeOrigin, PermissionAnswer, TaskKey,
};
use usine_rune_core::conversations::PendingMessage;
use usine_rune_core::version_gate::VersionGateState;

use crate::commands::{CommandCall, ids, page_call};
use crate::state::{AppState, ConversationPanelView, OwnerAvatarEntry, Route, scenes};
use crate::ui::tests_design::keyed;
use crate::ui::{on_key, view};

fn collect_visible_text(rt: &Runtime<AppState>) -> Vec<String> {
    let mut out = Vec::new();
    for el in rt.elements() {
        if let Some(t) = el.text {
            out.push(t);
        }
        if let Some(l) = el.label {
            out.push(l);
        }
    }
    out
}

/// Runs `work`, and returns what the app wrote to its log meanwhile.
pub(crate) fn traced<T>(work: impl FnOnce() -> T) -> (T, String) {
    let folder = tempfile::tempdir().expect("a folder");
    let file = folder.path().join("usine.log");
    let writer = std::fs::File::create(&file).expect("a file");
    let subscriber = tracing_subscriber::fmt()
        .with_writer(Mutex::new(writer))
        .with_ansi(false)
        .finish();
    // With one subscriber alone, `tracing` asks the thread that first comes to a line whether
    // anybody listens, and that can be the thread of another test. With two, it asks both.
    let second = tracing::Dispatch::new(tracing_subscriber::registry());
    let done = tracing::subscriber::with_default(subscriber, work);
    drop(second);
    let written = std::fs::read_to_string(&file).expect("the log");
    (done, written)
}

/// Command and a character, as the window delivers it (Ctrl off macOS).
pub(crate) fn shortcut(c: char) -> KeyEvent {
    KeyEvent {
        key: Key::Command(c),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    }
}

/// Shift, Command, and a character.
pub(crate) fn shifted(c: char) -> KeyEvent {
    let mut key = shortcut(c);
    key.mods.shift = true;
    key
}

/// Runs a command that has to be available.
/// Opens the select `key`, types `text` in its list, and takes the first entry.
pub(crate) fn enter_value(rt: &mut Runtime<AppState>, key: &str, text: &str) {
    let frame = |rt: &mut Runtime<AppState>| {
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    };
    rt.click(&format!("{key}-trigger"));
    frame(rt);
    rt.paste(text);
    frame(rt);
    rt.key(KeyEvent::from(Key::Enter));
    frame(rt);
}

pub(crate) fn run(state: &mut AppState, call: impl Into<CommandCall>) {
    let call = call.into();
    let ran = state.run_command(call.clone(), &mut Tx::default());
    assert!(ran, "{call} can't run");
}

/// Opens a page by its command.
pub(crate) fn open_page(state: &mut AppState, route: Route) {
    run(state, page_call(&route));
}

pub(crate) fn build_scene_runtime(
    scene_name: &str,
) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-test"), Some(tx));
    let Some((_, setup_fn)) = scenes().iter().find(|(name, _)| *name == scene_name) else {
        panic!("scene `{scene_name}` should exist");
    };
    setup_fn(&mut state);

    let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
    rt.set_paint_keep_strict(true);
    rt.on_key = Some(on_key);
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    (rt, rx)
}

#[test]
fn overview_refresh_keeps_first_seen_times_pending_spinners_and_refusals() {
    let (mut rt, _) = build_scene_runtime("needs-attention");
    rt.update(|state, tx| {
        let overview = state.overview.clone().expect("ready overview");
        state.deterministic_now_ms = state.deterministic_now_ms.map(|now| now + 120_000);
        state.apply_backend_event(BackendEvent::OverviewLoaded(overview), tx);
    });
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    let elements = rt.elements();
    assert!(
        elements
            .iter()
            .any(|el| el.key.as_deref() == Some("usine-tile-0")
                && el
                    .path
                    .split('/')
                    .any(|key| key == "need-notice-action-delivery-0")),
        "the pending Send again button should contain the busy mark"
    );
    let refusal = "You need write access to this repository.";
    let has = |shows: fn(&rune::ElementInfo) -> Option<&str>, expected| {
        elements.iter().any(|el| shows(el) == Some(expected))
    };
    assert!(has(|el| el.text.as_deref(), "First seen"));
    assert!(has(|el| el.help.as_deref(), refusal), "missing {refusal}");
    for (relative, exact) in [
        ("24m ago", "2026-12-08T21:24:00Z"),
        ("38m ago", "2026-12-08T21:10:00Z"),
        ("2m ago", "2026-12-08T21:46:00+00:00"),
    ] {
        assert!(
            elements.iter().any(|el| el.text.as_deref() == Some(relative) && el.help.as_deref() == Some(exact)),
            "missing {relative} with tooltip {exact}"
        );
    }
}

#[test]
fn overview_shows_what_asked_for_an_approval_on_one_line_in_both_lists() {
    let (rt, _) = build_scene_runtime("overview-approvals");
    let elements = rt.elements();
    for (row, run) in [
        ("running", &rt.state.desk.running[0].run),
        ("outcome", &rt.state.desk.last_outcomes[0].run),
    ] {
        let key = format!("{row}-{}", run.id);
        let decision = run.approval_decision.as_ref().expect("decision");
        let reason = decision.reason().expect("reason").to_string();
        assert!(
            elements
                .iter()
                .any(|el| el.path.split('/').any(|part| part == key)
                    && el.text.as_deref() == Some(reason.as_str())
                    && el.truncate
                    && !el.wrap),
            "missing single-line approval reason in {key}"
        );
    }
}

#[test]
fn pending_scenes_show_the_action_in_progress() {
    for (scene, label) in [
        ("overview-cancelling", "Cancelling…"),
        ("overview-dismissing", "Dismissing…"),
        ("overview-undoing", "Undoing…"),
    ] {
        let (rt, _) = build_scene_runtime(scene);
        assert!(
            collect_visible_text(&rt).iter().any(|text| text == label),
            "{scene}"
        );
    }
}

#[test]
fn run_again_unchanged_reuses_only_the_matching_loaded_run() {
    let (mut rt, mut rx) = build_scene_runtime("run");
    while rx.try_recv().is_ok() {}
    rt.state.run_again_unchanged("run-142", None, None);
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::RunAgainUnchanged {loaded:Some(request), ..})
        if request.agent=="coding-agent" && request.task=="Implement SSE delta tailing for run transcripts.")
    );
    rt.state.run_again_unchanged("other", None, None);
    assert!(matches!(
        rx.try_recv(),
        Ok(AppCommand::RunAgainUnchanged { loaded: None, .. })
    ));
}

#[test]
fn overview_omits_statistics_and_hides_conversations_until_supervisor_ready() {
    let (mut rt, _rx) = build_scene_runtime("overview");
    let texts = collect_visible_text(&rt);

    assert!(
        !texts
            .iter()
            .any(|t| t.to_ascii_lowercase().contains("statistics")),
        "essential overview must never render Statistics"
    );
    assert!(
        rt.find("section-conversations").is_none(),
        "Conversations nav item must stay hidden when supervisor is not ready"
    );
    assert!(
        rt.find("nav-overview").is_some(),
        "Overview nav item should be visible"
    );

    // Flip supervisor status to ready -> Conversations nav item appears.
    rt.state.conversation_status = Some(ConversationStatusView {
        state: "ready".to_owned(),
        reason: None,
        placement: Some("container".to_owned()),
        tools: Some("read-only".to_owned()),
        refusal: None,
    });
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("section-conversations").is_some(),
        "Conversations nav item must appear once supervisor is ready"
    );
}

#[test]
fn conversations_permission_card_never_shows_standing_grants_and_dispatches_answers() {
    let (mut rt, mut rx) = build_scene_runtime("conversations");
    let texts = collect_visible_text(&rt);

    assert!(
        texts.iter().any(|t| t == "Allow once"),
        "waiting permission request must expose Allow once"
    );
    assert!(
        texts.iter().any(|t| t == "Deny"),
        "waiting permission request must expose Deny"
    );
    assert!(
        !texts.iter().any(|t| {
            let lower = t.to_ascii_lowercase();
            lower == "always" || lower.contains("allow always")
        }),
        "essential mode must NEVER render standing grant ('Always' / 'Allow always') controls"
    );

    let Some((once_x, once_y)) = rt.find("perm-allow-once-perm-1") else {
        panic!("Allow once button should be findable");
    };
    rt.pointer_down(once_x, once_y);
    rt.pointer_up(once_x, once_y);
    rt.frame(1.0 / 60.0);

    let Ok(cmd_once) = rx.try_recv() else {
        panic!("Allow once press should dispatch AppCommand");
    };
    assert!(
        matches!(
            cmd_once,
            AppCommand::AnswerPermissionRequest {
                ref conversation_id,
                ref request_id,
                answer: PermissionAnswer::Once
            } if conversation_id == "conv-1" && request_id == "perm-1"
        ),
        "Allow once must dispatch PermissionAnswer::Once"
    );

    let Some((deny_x, deny_y)) = rt.find("perm-deny-perm-1") else {
        panic!("Deny button should be findable");
    };
    // While "Allow once" is in-flight, clicking "Deny" must NOT double-dispatch.
    rt.pointer_down(deny_x, deny_y);
    rt.pointer_up(deny_x, deny_y);
    rt.frame(1.0 / 60.0);
    assert!(
        rx.try_recv().is_err(),
        "in-flight permission request buttons must stay disabled until the request settles"
    );

    // Delivering PermissionAnswerFailed surfaces the inline error and re-enables buttons.
    fn deliver_perm_failed(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::PermissionAnswerFailed {
                conversation_id: "conv-1".to_owned(),
                request_id: "perm-1".to_owned(),
                message: "Temporary network timeout".to_owned(),
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_perm_failed);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert!(
        rt.find("perm-error-perm-1").is_some(),
        "PermissionAnswerFailed must render inline error banner on the card"
    );

    let Some((deny_x, deny_y)) = rt.find("perm-deny-perm-1") else {
        panic!("Deny button should remain findable after retry unlock");
    };
    rt.pointer_down(deny_x, deny_y);
    rt.pointer_up(deny_x, deny_y);
    rt.frame(1.0 / 60.0);

    let Ok(cmd_deny) = rx.try_recv() else {
        panic!("Deny press should dispatch AppCommand after failure unlock");
    };
    assert!(
        matches!(
            cmd_deny,
            AppCommand::AnswerPermissionRequest {
                ref conversation_id,
                ref request_id,
                answer: PermissionAnswer::Deny
            } if conversation_id == "conv-1" && request_id == "perm-1"
        ),
        "Deny must dispatch PermissionAnswer::Deny"
    );
}

#[test]
fn new_loop_submits_shared_item_access() {
    let (mut rt, mut rx) = build_scene_runtime("loops");
    rt.click("loops-new-btn");
    rt.click("new-loop-name-input");
    rt.paste("inspect");
    rt.click("loop-item-access/segment1");
    rt.click("new-loop-submit-btn");
    let created = std::iter::from_fn(|| rx.try_recv().ok()).find_map(|cmd| match cmd {
        AppCommand::CreateLoop { item, .. } => Some(item),
        _ => None,
    });
    assert_eq!(created.as_deref(), Some("shared"));
}

#[test]
fn loops_view_shows_agent_name_as_plain_text_without_agent_page_links() {
    let (rt, _rx) = build_scene_runtime("loops");
    let texts = collect_visible_text(&rt);

    assert!(
        texts.iter().any(|t| t.contains("coding-agent")),
        "loops view should display the loop's agent name"
    );
    assert!(
        rt.find("nav-agents").is_none(),
        "essential mode must hide Instance Agents navigation"
    );
    assert!(
        !texts.iter().any(|t| t == "Tokens" || t == "Members"),
        "essential mode sidebar must hide Instance Members and Tokens pages"
    );
}

#[test]
fn keyboard_shortcuts_toggle_palette_sidebar_and_dispatch_commands() {
    let (mut rt, mut rx) = build_scene_runtime("tasks");

    // ⌘K opens command palette
    assert!(!rt.state.palette_open);
    rt.key(KeyEvent {
        key: Key::Command('k'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.state.palette_open, "Cmd+K should open command palette");
    assert!(
        rt.find("command-palette-panel").is_some(),
        "command palette panel should render when open"
    );

    // Escape closes command palette
    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(1.0 / 60.0);
    assert!(
        !rt.state.palette_open,
        "Escape should close command palette"
    );

    // Re-open ⌘K, press Down, then find the board and press Enter.
    rt.key(KeyEvent {
        key: Key::Command('k'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.state.palette_open);
    rt.key(KeyEvent::from(Key::Down));
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.palette_index, 1,
        "Down should advance palette selection"
    );
    rt.paste("core · board");
    rt.frame(1.0 / 60.0);
    rt.key(KeyEvent::from(Key::Enter));
    rt.frame(1.0 / 60.0);
    assert!(
        !rt.state.palette_open,
        "Enter should close palette after executing"
    );
    assert_eq!(
        rt.state.route,
        Route::Board {
            project: "core".to_owned()
        },
        "Enter on the board's row should open it"
    );
    while rx.try_recv().is_ok() {}

    // ⇧⌘B toggles sidebar
    assert!(rt.state.sidebar.is_open());
    rt.key(KeyEvent {
        key: Key::Command('b'),
        mods: Mods {
            cmd: true,
            shift: true,
            ..Mods::default()
        },
    });
    rt.frame(1.0 / 60.0);
    assert!(
        !rt.state.sidebar.is_open(),
        "Shift+Cmd+B should close sidebar"
    );

    // ⌘R dispatches RefreshAll
    rt.key(KeyEvent {
        key: Key::Command('r'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    rt.frame(1.0 / 60.0);
    let mut saw_refresh = false;
    while let Ok(cmd) = rx.try_recv() {
        if matches!(cmd, AppCommand::RefreshAll) {
            saw_refresh = true;
        }
    }
    assert!(saw_refresh, "Cmd+R should dispatch AppCommand::RefreshAll");

    // Navigating to Board dispatches SelectProject
    open_page(
        &mut rt.state,
        Route::Board {
            project: "core".to_owned(),
        },
    );
    let Ok(cmd) = rx.try_recv() else {
        panic!("navigate should dispatch command");
    };
    assert!(
        matches!(cmd, AppCommand::SelectProject(ref p) if p == "core"),
        "navigating to Board should dispatch SelectProject(\"core\")"
    );
}

fn deliver_needs_setup(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
    let needs_setup = FactoryOverview::NeedsSetup {
        error_tag: "IdentityMissing".to_owned(),
        identities: Vec::new(),
        projects: Vec::new(),
        loops: Vec::new(),
        needs_you: Vec::new(),
        dismissed_needs: Vec::new(),
        web_pages: "essential".to_owned(),
    };
    state.apply_backend_event(BackendEvent::OverviewLoaded(needs_setup), tx);
    true
}

#[test]
fn needs_setup_auto_routes_from_overview_and_setup_renders_dynamic_providers() {
    let (mut rt, mut rx) = build_scene_runtime("overview");
    assert_eq!(rt.state.route, Route::Overview);

    rt.poll = Some(deliver_needs_setup);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert_eq!(
        rt.state.route,
        Route::Setup,
        "NeedsSetup overview should auto-route Overview -> Setup"
    );
    let Ok(cmd) = rx.try_recv() else {
        panic!("auto-routing to Setup should dispatch OpenSetup");
    };
    assert!(matches!(cmd, AppCommand::OpenSetup));

    let (setup_rt, _rx) = build_scene_runtime("setup");
    let texts = collect_visible_text(&setup_rt);
    assert!(
        texts.iter().any(|t| t == "Primary Model API"),
        "Setup should dynamically render provider labels from ProviderStatusView"
    );
    assert!(
        texts.iter().any(|t| t == "Subscription Account"),
        "Setup should dynamically render all provider cards from ProviderStatusView"
    );
}

fn deliver_switch_and_error(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
    let mut snap = usine_rune_core::commands::ServerSnapshot::idle(PathBuf::from("/tmp/other"));
    snap.phase = usine_rune_core::commands::ServerPhase::Error;
    snap.error = Some("SQLite busy".to_owned());
    state.apply_backend_event(BackendEvent::ServerStatusChanged(snap), tx);
    true
}

#[test]
fn switch_instance_clears_stale_overview_so_boot_error_renders() {
    let (mut rt, _rx) = build_scene_runtime("overview");
    assert!(rt.state.overview.is_some());

    rt.poll = Some(deliver_switch_and_error);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert!(rt.state.overview.is_none());
    let texts = collect_visible_text(&rt);
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Local server failed to start")),
        "boot error view should appear after switching to a failing instance"
    );
}

fn deliver_merge_check_for_linked_pr(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
    state.apply_backend_event(
        BackendEvent::MergeCheckLoaded {
            task: TaskKey {
                repository: "acme/core".to_owned(),
                number: 142,
            },
            pull_number: 188,
            merge: usine_rune_core::api::types::PullRequestMergeCheckView {
                pull_request: 188,
                head: Some("a91f4c82d1b20e31".to_owned()),
                method: Some("rebase".to_owned()),
                can: MergeCan {
                    merge: Can::allowed(),
                },
            },
            origin: MergeOrigin::Automatic,
        },
        tx,
    );
    true
}

#[test]
fn merge_check_preserves_issue_task_key_and_renders_merge_action() {
    let (mut rt, _rx) = build_scene_runtime("task");
    let before_key = rt.state.active_task.as_ref().map(|t| t.key.clone());

    rt.poll = Some(deliver_merge_check_for_linked_pr);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert_eq!(
        rt.state.active_task.as_ref().map(|t| t.key.clone()),
        before_key,
        "MergeCheckLoaded must keep the issue's TaskKey instead of switching to the PR number"
    );
    let texts = collect_visible_text(&rt);
    assert!(
        texts.iter().any(|t| t.contains("Merge PR (rebase)")),
        "open PR with wire state `pr-open` must show Merge PR button"
    );
}

fn deliver_live_tail_event(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
    let Some(mut detail) = state.active_run.as_ref().and_then(|r| r.detail.clone()) else {
        return false;
    };
    detail.earlier_transcript.clear();
    detail.transcript.clear();
    state.apply_backend_event(
        BackendEvent::RunLoaded {
            detail,
            append_tail: true,
            prepend_earlier: false,
            earlier_attempt_id: None,
        },
        tx,
    );
    true
}

#[test]
fn live_transcript_tail_preserves_earlier_transcript_cursors() {
    let (mut rt, _rx) = build_scene_runtime("run");
    let initial_cursors = rt
        .state
        .active_run
        .as_ref()
        .and_then(|r| r.detail.as_ref())
        .map(|d| d.earlier_transcript.len())
        .unwrap_or(0);
    assert!(initial_cursors > 0);

    rt.poll = Some(deliver_live_tail_event);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    let after_cursors = rt
        .state
        .active_run
        .as_ref()
        .and_then(|r| r.detail.as_ref())
        .map(|d| d.earlier_transcript.len())
        .unwrap_or(0);
    assert_eq!(
        after_cursors, initial_cursors,
        "tail response with empty earlierTranscript must preserve existing cursors"
    );
}

#[test]
fn conversation_panel_opens_steps_back_on_escape_and_pops_out_to_page() {
    let (mut rt, mut rx) = build_scene_runtime("board");
    rt.state.conversation_status = Some(ConversationStatusView {
        state: "ready".to_owned(),
        reason: None,
        placement: Some("container".to_owned()),
        tools: Some("read-only".to_owned()),
        refusal: None,
    });
    rt.state.conversations = vec![ConversationListEntry {
        conversation: ConversationRecord {
            id: "conv-1".to_owned(),
            title: "Investigate stalled review loop".to_owned(),
            scope: json!({ "_tag": "Project", "project": "core" }),
            anchor: None,
            created_by: "operator".to_owned(),
            created_at: "2026-12-08T21:20:00Z".to_owned(),
            place: Default::default(),
        },
        last_turn: None,
        running: false,
        last_message: 2,
        last_activity: "2026-12-08T21:44:00Z".to_owned(),
        preview: "Checking loop status.".to_owned(),
        unread: Some(true),
        archived: Some(false),
    }];
    rt.invalidate();
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    while rx.try_recv().is_ok() {}

    // Clicking toolbar inbox button opens ConversationPanel over Board without changing route.
    let Some((bx, by)) = rt.find("toolbar-conversations") else {
        panic!("toolbar-conversations should be visible when supervisor is ready");
    };
    rt.pointer_down(bx, by);
    rt.pointer_up(bx, by);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(rt.state.conversation_panel.open);
    assert_eq!(
        rt.state.conversation_panel.view,
        ConversationPanelView::Inbox
    );
    assert_eq!(
        rt.state.route,
        Route::Board {
            project: "core".to_owned()
        }
    );
    assert!(rt.find("conv-panel").is_some());

    // Opening a conversation enters Thread view inside the slide-over panel.
    let Some((rx_pt, ry_pt)) = rt.find("panel-conv-row-conv-1") else {
        panic!("panel inbox row should be visible");
    };
    rt.pointer_down(rx_pt, ry_pt);
    rt.pointer_up(rx_pt, ry_pt);
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.conversation_panel.view,
        ConversationPanelView::Thread("conv-1".to_owned())
    );

    // First Escape steps back Thread -> Inbox without closing the panel.
    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(1.0 / 60.0);
    assert!(rt.state.conversation_panel.open);
    assert_eq!(
        rt.state.conversation_panel.view,
        ConversationPanelView::Inbox
    );

    // Clicking + enters New conversation view inside the panel; Escape steps New -> Inbox -> Close.
    let Some((nx, ny)) = rt.find("panel-conv-new-btn") else {
        panic!("panel new conversation button should be visible");
    };
    rt.pointer_down(nx, ny);
    rt.pointer_up(nx, ny);
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.conversation_panel.view, ConversationPanelView::New);

    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(1.0 / 60.0);
    assert!(rt.state.conversation_panel.open);
    assert_eq!(
        rt.state.conversation_panel.view,
        ConversationPanelView::Inbox
    );

    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.conversation_panel.open);
    assert!(rt.find("conv-panel").is_none());

    // Re-open panel -> Thread -> pop-out navigates to Route::Conversations and closes panel.
    run(&mut rt.state, ids::SUPERVISOR_OPEN.on("conv-1"));
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    let Some((px, py)) = rt.find("conv-panel-popout") else {
        panic!("pop-out button should be visible in ConversationPanel");
    };
    rt.pointer_down(px, py);
    rt.pointer_up(px, py);
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.conversation_panel.open);
    assert_eq!(rt.state.route, Route::Conversations);
}

#[test]
fn conversations_auto_marks_read_on_load_and_optimistically_clears_unread() {
    let (mut rt, mut rx) = build_scene_runtime("conversations");
    assert_eq!(rt.state.conversations[0].unread, Some(true));
    while rx.try_recv().is_ok() {}

    fn deliver_conv_loaded(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        let Some(conv) = state.active_conversation.clone() else {
            return false;
        };
        state.apply_backend_event(BackendEvent::ConversationLoaded(conv), tx);
        true
    }
    rt.poll = Some(deliver_conv_loaded);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    let mut marked: Vec<(String, u64)> = Vec::new();
    while let Ok(cmd) = rx.try_recv() {
        if let AppCommand::MarkConversationRead {
            conversation_id,
            through,
        } = cmd
        {
            marked.push((conversation_id, through));
        }
    }
    assert_eq!(
        marked,
        vec![("conv-1".to_owned(), 3)],
        "opening conv-1 must dispatch MarkConversationRead through max message sequence"
    );
    assert_eq!(
        rt.state.conversations[0].unread,
        Some(false),
        "MarkConversationRead must optimistically clear unread flag in inbox"
    );

    // Repeating the same snapshot must NOT re-dispatch MarkConversationRead.
    rt.poll = Some(deliver_conv_loaded);
    rt.frame(1.0 / 60.0);
    rt.poll = None;
    let mut duplicate = false;
    while let Ok(cmd) = rx.try_recv() {
        if matches!(cmd, AppCommand::MarkConversationRead { .. }) {
            duplicate = true;
        }
    }
    assert!(
        !duplicate,
        "identical sequence should not re-dispatch MarkConversationRead"
    );

    // A newer message sequence DOES dispatch an updated MarkConversationRead.
    fn deliver_newer_message(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        let Some(mut conv) = state.active_conversation.clone() else {
            return false;
        };
        conv.messages.push(ConversationMessageView {
            automatic: None,
            conversation: "conv-1".to_owned(),
            sequence: 4,
            turn: "turn-2".to_owned(),
            format: "markdown".to_owned(),
            body: json!("Budget reset completed."),
            created_at: "2026-12-08T21:45:00Z".to_owned(),
            role: "supervisor".to_owned(),
            author: None,
            sources: Vec::new(),
            reports: None,
        });
        state.apply_backend_event(BackendEvent::ConversationLoaded(conv), tx);
        true
    }
    rt.poll = Some(deliver_newer_message);
    rt.frame(1.0 / 60.0);
    rt.poll = None;
    let mut saw_seq_4 = false;
    while let Ok(cmd) = rx.try_recv() {
        if matches!(
            cmd,
            AppCommand::MarkConversationRead {
                ref conversation_id,
                through: 4
            } if conversation_id == "conv-1"
        ) {
            saw_seq_4 = true;
        }
    }
    assert!(
        saw_seq_4,
        "new message sequence 4 must advance MarkConversationRead"
    );
}

#[test]
fn conversations_thread_renders_burst_result_panel_chips_and_two_step_queued_cancel() {
    let (mut rt, mut rx) = build_scene_runtime("conversations");
    let texts = collect_visible_text(&rt);
    let joined = texts.join("\n");

    // Verify rich thread pieces from scene_conversations.
    assert!(
        joined.contains("Done") && joined.contains("#129"),
        "closed task #129 with merged PR should render Done chip: {joined}"
    );
    assert!(
        joined.contains("src/state.rs:42"),
        "source reference should render shortened repo-relative link: {joined}"
    );
    assert!(
        joined.contains("coding-agent"),
        "agent name should render as plain code: {joined}"
    );
    assert!(
        rt.find("perm-result-toggle-perm-ran").is_some(),
        "Ran permission card should expose expandable Result disclosure"
    );
    assert!(
        rt.find("perm-failed-box-perm-failed").is_some(),
        "Failed permission card should render red error panel"
    );

    // Append a Queued turn and test two-step cancel confirmation.
    if let Some(conv) = rt.state.active_conversation.as_mut() {
        conv.turns.push(TurnView {
            id: "turn-queued-3".to_owned(),
            conversation: "conv-1".to_owned(),
            member: AuthMember {
                id: 1,
                login: "operator".to_owned(),
            },
            message: 3,
            reply: "queued".to_owned(),
            queued_at: "2026-12-08T21:46:00Z".to_owned(),
            state: json!({ "_tag": "Queued" }),
            notice: None,
            place: Default::default(),
            ran_on: None,
        });
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    while rx.try_recv().is_ok() {}

    let Some((cx, cy)) = rt.find("turn-cancel-turn-queued-3") else {
        panic!("Queued turn should show Cancel turn button");
    };
    rt.pointer_down(cx, cy);
    rt.pointer_up(cx, cy);
    rt.frame(1.0 / 60.0);
    assert!(
        rx.try_recv().is_err(),
        "first click on Cancel turn must ask for confirmation before canceling"
    );
    assert!(rt.find("turn-keep-queued-turn-queued-3").is_some());

    let Some((ok_x, ok_y)) = rt.find("turn-confirm-cancel-turn-queued-3") else {
        panic!("Confirm cancel button should appear after first click");
    };
    rt.pointer_down(ok_x, ok_y);
    rt.pointer_up(ok_x, ok_y);
    rt.frame(1.0 / 60.0);

    let Ok(cmd) = rx.try_recv() else {
        panic!("Confirm cancel should dispatch CancelConversationTurn");
    };
    assert!(matches!(
        cmd,
        AppCommand::CancelConversationTurn {
            ref conversation_id,
            ref turn_id
        } if conversation_id == "conv-1" && turn_id == "turn-queued-3"
    ));
}

#[test]
fn owner_avatar_requests_dedupe_and_decode_through_image_cache() {
    let (mut rt, mut rx) = build_scene_runtime("overview");
    let (wake, decoded) = std::sync::mpsc::channel();
    rt.state.avatar_cache = Some(ImageCache::new(std::sync::Arc::new(move || {
        wake.send(()).ok();
    })));
    while rx.try_recv().is_ok() {}

    rt.state.request_owner_avatar("acme/core");
    rt.state.request_owner_avatar("ACME/other-repo");
    let mut requested = Vec::new();
    while let Ok(cmd) = rx.try_recv() {
        if let AppCommand::LoadOwnerAvatar { owner } = cmd {
            requested.push(owner);
        }
    }
    assert_eq!(
        requested,
        vec!["acme".to_owned()],
        "owner avatar fetches must deduplicate case-insensitively per GitHub owner"
    );
    assert!(matches!(
        rt.state.owner_avatars.get("acme"),
        Some(OwnerAvatarEntry::Pending)
    ));

    fn deliver_avatar_png(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        // Minimal valid 1x1 transparent PNG.
        const PNG_1X1: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];
        state.apply_backend_event(
            BackendEvent::OwnerAvatarLoaded {
                owner: "acme".to_owned(),
                bytes: PNG_1X1.to_vec(),
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_avatar_png);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert!(
        matches!(
            rt.state.owner_avatars.get("acme"),
            Some(OwnerAvatarEntry::Ready(_))
        ),
        "OwnerAvatarLoaded should enqueue decoded Image into owner_avatars"
    );
    decoded
        .recv_timeout(std::time::Duration::from_secs(120))
        .expect("the avatar should decode");
    assert!(
        rt.state.poll_decodes(),
        "a decoded avatar should build the view again"
    );
    assert!(rt.state.owner_avatar_pixels("acme/core").is_some());
}

pub(crate) fn sample_conversation_view(id: &str, title: &str, msg_body: &str) -> ConversationView {
    ConversationView {
        conversation: ConversationRecord {
            id: id.to_owned(),
            title: title.to_owned(),
            scope: json!({ "_tag": "Project", "project": "core" }),
            anchor: None,
            created_by: "operator".to_owned(),
            created_at: "2026-12-08T21:00:00Z".to_owned(),
            place: Default::default(),
        },
        messages: vec![ConversationMessageView {
            automatic: None,
            conversation: id.to_owned(),
            sequence: 1,
            turn: "turn-1".to_owned(),
            format: "markdown".to_owned(),
            body: json!(msg_body),
            created_at: "2026-12-08T21:00:00Z".to_owned(),
            role: "operator".to_owned(),
            author: Some("operator".to_owned()),
            sources: Vec::new(),
            reports: None,
        }],
        turns: Vec::new(),
        requests: Vec::new(),
    }
}

#[test]
fn stale_conversation_load_and_events_do_not_clobber_active_thread_or_mark_read() {
    let (mut rt, mut rx) = build_scene_runtime("conversations");
    // Mark conv-1 as having unread messages so maybe_mark_conversation_read WOULD fire if unguarded.
    if let Some(entry) = rt
        .state
        .conversations
        .iter_mut()
        .find(|c| c.conversation.id == "conv-1")
    {
        entry.unread = Some(true);
    }

    // Switch selection synchronously to conv-2 (preserving existing conv-1 title & events untouched).
    let original_title = rt
        .state
        .active_conversation
        .as_ref()
        .map(|c| c.conversation.title.clone());
    let original_events_len = rt
        .state
        .conversation_events
        .get("conv-1")
        .map_or(0, Vec::len);
    rt.state
        .open_conversation_thread("conv-2".to_owned(), false);
    rt.state.conversation_ui.cancel_errors.insert(
        "turn-settled-1".to_owned(),
        "Temporary cancel error".to_owned(),
    );
    while rx.try_recv().is_ok() {}

    // Inject a stale ConversationLoaded & ConversationEventsLoaded for conv-1.
    fn deliver_stale_conv1(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        let mut stale = sample_conversation_view("conv-1", "Stale Thread", "Stale body");
        stale.turns.push(TurnView {
            id: "turn-settled-1".to_owned(),
            conversation: "conv-1".to_owned(),
            member: AuthMember {
                id: 1,
                login: "operator".to_owned(),
            },
            message: 1,
            reply: "Done".to_owned(),
            queued_at: "2026-12-08T21:01:00Z".to_owned(),
            state: json!({ "_tag": "Completed", "endedAt": "2026-12-08T21:02:00Z" }),
            notice: None,
            place: Default::default(),
            ran_on: None,
        });
        state.apply_backend_event(BackendEvent::ConversationLoaded(stale), tx);
        state.apply_backend_event(
            BackendEvent::ConversationEventsLoaded {
                conversation_id: "conv-1".to_owned(),
                events: vec![ConversationEventEntry {
                    conversation: "conv-1".to_owned(),
                    sequence: 99,
                    turn: "turn-settled-1".to_owned(),
                    event: json!({ "_tag": "TextOutput", "text": "stale" }),
                }],
                next: 100,
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_stale_conv1);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert_eq!(
        rt.state.conversation_ui.selected_conversation_id.as_deref(),
        Some("conv-2")
    );
    assert_eq!(
        rt.state
            .active_conversation
            .as_ref()
            .map(|c| c.conversation.title.clone()),
        original_title,
        "stale conv-1 load must NOT overwrite active_conversation while conv-2 is selected"
    );
    assert_eq!(
        rt.state
            .conversation_events
            .get("conv-1")
            .map_or(0, Vec::len),
        original_events_len,
        "stale conv-1 events must NOT append while conv-2 is selected"
    );
    assert!(
        !rt.state
            .conversation_ui
            .cancel_errors
            .contains_key("turn-settled-1"),
        "settled non-active turns must clear stale cancel_errors"
    );
    let mut marked_conv1 = false;
    while let Ok(cmd) = rx.try_recv() {
        if matches!(
            cmd,
            AppCommand::MarkConversationRead { ref conversation_id, .. }
                if conversation_id == "conv-1"
        ) {
            marked_conv1 = true;
        }
    }
    assert!(
        !marked_conv1,
        "stale conv-1 load must NOT mark conv-1 as read"
    );
}

#[test]
fn panel_create_does_not_hijack_route_and_post_failures_stay_scoped_per_thread() {
    let (mut rt, mut rx) = build_scene_runtime("overview");
    rt.state.conversation_status = Some(ConversationStatusView {
        state: "ready".to_owned(),
        reason: None,
        placement: Some("container".to_owned()),
        tools: Some("read-only".to_owned()),
        refusal: None,
    });
    // Start creating in panel, then close panel before ConversationCreated arrives.
    rt.state.toggle_conversation_panel();
    rt.state.start_new_conversation_view(true);
    rt.state.close_conversation_panel();
    assert!(!rt.state.conversation_panel.open);
    assert_eq!(rt.state.route, Route::Overview);

    fn deliver_panel_created(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::ConversationCreated {
                conversation: sample_conversation_view("conv-new", "Panel New", "hello"),
                origin: ConversationCreateOrigin::Panel,
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_panel_created);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert_eq!(
        rt.state.route,
        Route::Overview,
        "Panel ConversationCreated after closing panel must NEVER hijack route to Conversations"
    );
    assert!(!rt.state.conversation_panel.open);

    // Per-conversation draft preservation and scoped post failures + explicit ConversationMessagePosted.
    rt.state
        .open_conversation_thread("conv-1".to_owned(), false);
    rt.state.composer_input = TextEdit::new("Draft for conv-1".to_owned());
    rt.state.conversation_ui.posting_pending.insert(
        "conv-1".to_owned(),
        PendingMessage {
            body: "Sent on conv-1".to_owned(),
            author: "operator".to_owned(),
            created_at: "2026-12-08T21:10:00Z".to_owned(),
        },
    );
    rt.state
        .conversation_ui
        .last_post_draft
        .insert("conv-1".to_owned(), "Sent on conv-1".to_owned());

    // Switch to conv-2 and start typing.
    rt.state
        .open_conversation_thread("conv-2".to_owned(), false);
    rt.state.composer_input = TextEdit::new("Draft for conv-2".to_owned());
    while rx.try_recv().is_ok() {}

    // A ConversationPostFailed for conv-1 must NOT touch conv-2's composer or error banner.
    fn deliver_conv1_post_failed(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::ConversationPostFailed {
                conversation_id: "conv-1".to_owned(),
                message: "HTTP 500".to_owned(),
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_conv1_post_failed);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert_eq!(
        rt.state.composer_input.text, "Draft for conv-2",
        "conv-1 post failure must NEVER overwrite conv-2's composer"
    );
    assert!(
        !rt.state.conversation_ui.send_errors.contains_key("conv-2"),
        "conv-1 post failure must NOT show an error on conv-2"
    );
    assert!(
        rt.state.conversation_ui.send_errors.contains_key("conv-1"),
        "conv-1 post failure must stay recorded under conv-1"
    );

    // Acknowledging a post releases the composer while the thread catches up.
    rt.state.conversation_ui.posting_pending.insert(
        "conv-2".to_owned(),
        PendingMessage {
            body: "Queued msg".to_owned(),
            author: "operator".to_owned(),
            created_at: "2026-12-08T21:11:00Z".to_owned(),
        },
    );
    fn deliver_conv2_posted(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::ConversationMessagePosted {
                sequence: 2,
                conversation_id: "conv-2".to_owned(),
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_conv2_posted);
    rt.frame(1.0 / 60.0);
    rt.poll = None;
    assert!(
        !rt.state
            .conversation_ui
            .posting_pending
            .contains_key("conv-2")
    );
    let mut conv = sample_conversation_view("conv-2", "Second", "Queued msg");
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::ConversationLoaded(conv.clone()), tx));
    assert_eq!(
        rt.state.conversation_ui.posted_messages["conv-2"][0].1.body,
        "Queued msg"
    );
    conv.messages[0].sequence = 2;
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::ConversationLoaded(conv), tx));
    assert!(
        !rt.state
            .conversation_ui
            .posted_messages
            .contains_key("conv-2")
    );
}

#[test]
fn overlays_close_conversation_panel_and_avatar_buffers_until_cache_init() {
    let (mut rt, mut rx) = build_scene_runtime("overview");
    rt.state.conversation_status = Some(ConversationStatusView {
        state: "ready".to_owned(),
        reason: None,
        placement: Some("container".to_owned()),
        tools: Some("read-only".to_owned()),
        refusal: None,
    });

    // Opening RunDrawer closes an open ConversationPanel.
    rt.state.toggle_conversation_panel();
    assert!(rt.state.conversation_panel.open);
    run(&mut rt.state, ids::RUN_OPEN.on("run-001"));
    assert!(
        !rt.state.conversation_panel.open,
        "open_project_run must close ConversationPanel to avoid overlay stacking"
    );
    rt.state.close_run_drawer();

    // Pressing Cmd+K closes ConversationPanel and opens the command palette without stacking.
    rt.state.toggle_conversation_panel();
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(rt.state.conversation_panel.open);
    rt.key(KeyEvent {
        key: Key::Command('k'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.state.palette_open);
    assert!(
        !rt.state.conversation_panel.open,
        "opening Command Palette must close ConversationPanel"
    );

    // OwnerAvatarLoaded arriving while avatar_cache is None buffers bytes and decodes on init.
    rt.state.avatar_cache = None;
    rt.state.owner_avatars.clear();
    rt.state.request_owner_avatar("acme/core");
    while rx.try_recv().is_ok() {}

    fn deliver_buffered_avatar(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        const PNG_1X1: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];
        state.apply_backend_event(
            BackendEvent::OwnerAvatarLoaded {
                owner: "acme".to_owned(),
                bytes: PNG_1X1.to_vec(),
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_buffered_avatar);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert!(
        matches!(
            rt.state.owner_avatars.get("acme"),
            Some(OwnerAvatarEntry::Buffered(_))
        ),
        "OwnerAvatarLoaded before avatar_cache init must buffer bytes instead of staying Pending"
    );

    rt.state
        .init_avatar_cache(ImageCache::new(std::sync::Arc::new(|| {})));
    assert!(
        matches!(
            rt.state.owner_avatars.get("acme"),
            Some(OwnerAvatarEntry::Ready(_))
        ),
        "init_avatar_cache must flush buffered avatar payloads into Ready entries"
    );
}

#[test]
fn unknown_permission_state_renders_neutral_fallback_and_preload_dedupes_fetches() {
    let (mut rt, mut rx) = build_scene_runtime("conversations");

    // Verify scene fixture Ran permission renders "Allowed once by operator" (not "Allowed (Once)").
    let initial_texts = collect_visible_text(&rt);
    assert!(
        initial_texts
            .iter()
            .any(|t| t.contains("Allowed once by operator")),
        "Ran permission card should render 'Allowed once by operator'; got: {initial_texts:?}"
    );

    // Replace requests with an Unknown wire state tag and verify neutral fallback with no buttons.
    if let Some(conv) = rt.state.active_conversation.as_mut() {
        conv.requests = vec![PermissionRequestView {
            id: "perm-unknown".to_owned(),
            conversation: "conv-1".to_owned(),
            turn: "turn-2".to_owned(),
            tool_call: Some("call-u1".to_owned()),
            operation: "future_tool".to_owned(),
            summary: "Inspect future state".to_owned(),
            arguments: json!({}),
            target: "acme/core".to_owned(),
            project: Some("core".to_owned()),
            permission: "inspect".to_owned(),
            grantable: false,
            requested_at: "2026-12-08T21:45:00Z".to_owned(),
            state: json!({ "_tag": "FuturePolicyPending" }),
            reported_in: None,
            answerable: false,
        }];
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let texts = collect_visible_text(&rt);
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Status: FuturePolicyPending")),
        "Unknown permission state must render neutral 'Status: <tag>' label"
    );
    assert!(
        !texts.iter().any(|t| t.contains("Waiting for an answer")),
        "Unknown permission state must NOT claim 'Waiting for an answer'; got: {texts:?}"
    );
    assert!(rt.find("perm-allow-once-perm-unknown").is_none());
    assert!(rt.find("perm-deny-perm-unknown").is_none());

    // Reference preloading dispatches LoadProject / LoadConfiguration at most once per project/instance.
    rt.state.projects.clear();
    rt.state.projects_full.clear();
    rt.state.configuration = None;
    rt.state.preloaded_reference_projects.clear();
    rt.state.preloaded_configuration = false;
    while rx.try_recv().is_ok() {}

    let conv_with_refs = sample_conversation_view("conv-1", "Refs", "Check #142 and `core/review`");
    rt.state.preload_conversation_references(&conv_with_refs);
    rt.state.preload_conversation_references(&conv_with_refs);

    let mut load_project_count = 0usize;
    let mut load_config_count = 0usize;
    while let Ok(cmd) = rx.try_recv() {
        match cmd {
            AppCommand::LoadProject { project, .. } if project == "core" => {
                load_project_count += 1;
            }
            AppCommand::LoadConfiguration => load_config_count += 1,
            _ => {}
        }
    }
    assert_eq!(
        load_project_count, 1,
        "preload_conversation_references must dispatch LoadProject at most once per project"
    );
    assert_eq!(
        load_config_count, 1,
        "preload_conversation_references must dispatch LoadConfiguration at most once per instance"
    );

    // start_new_conversation_view clears confirm_cancel_turn, and Escape exits creating_conversation
    // while clearing focus on new_conversation_input.
    rt.state.conversation_ui.confirm_cancel_turn = Some("turn-x".to_owned());
    rt.state.start_new_conversation_view(false);
    assert!(
        rt.state.conversation_ui.confirm_cancel_turn.is_none(),
        "start_new_conversation_view must clear confirm_cancel_turn"
    );
    assert!(rt.state.new_conversation_input.focused);
    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.creating_conversation);
    assert!(
        !rt.state.new_conversation_input.focused,
        "Escape leaving new conversation view must clear new_conversation_input.focused"
    );

    rt.state.conversation_ui.confirm_cancel_turn = Some("turn-y".to_owned());
    rt.state.return_panel_to_inbox();
    assert!(
        rt.state.conversation_ui.confirm_cancel_turn.is_none(),
        "returning to inbox must clear confirm_cancel_turn"
    );
}

fn set_web_pages(state: &mut AppState, mode: &str) {
    if let Some(overview) = state.overview.as_mut() {
        match overview {
            FactoryOverview::Ready { web_pages, .. }
            | FactoryOverview::NeedsSetup { web_pages, .. } => {
                *web_pages = mode.to_owned();
            }
        }
    }
}

#[test]
fn full_mode_sidebar_permissions_breadcrumbs_and_page_not_shown_guard() {
    let (mut rt, mut rx) = build_scene_runtime("overview");

    // Essential mode: full-mode nav rows hidden and navigating to hidden routes shows PageNotShown.
    assert!(rt.find("nav-new-project").is_none());
    assert!(rt.find("nav-project-settings-core").is_none());
    assert!(rt.find("nav-agents").is_none());
    assert!(rt.find("nav-workers").is_none());
    assert!(rt.find("nav-plugins").is_none());
    assert!(rt.find("nav-members").is_none());
    assert!(rt.find("nav-instance-settings").is_none());
    rt.click("sidebar-account");
    rt.settle_all();
    assert!(
        rt.find("sidebar-account-menu-item-connections").is_some()
            && rt.find("sidebar-account-menu-item-updates").is_some()
    );
    assert!(rt.find("sidebar-account-menu-item-tokens").is_none());
    rt.state.sidebar_ui.account_menu_open = false;

    for hidden_route in [
        Route::Agents,
        Route::Workers,
        Route::Plugins,
        Route::PluginDetail {
            name: "source-sync".to_owned(),
        },
        Route::Members,
        Route::Tokens,
        Route::NewProject,
        Route::ProjectSettings {
            project: "core".to_owned(),
        },
    ] {
        rt.state.route = hidden_route;
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        assert!(
            rt.find("page-not-shown").is_some(),
            "essential mode must guard hidden route {:?} with PageNotShown",
            rt.state.route
        );
    }

    let Some((back_x, back_y)) = rt.find("page-not-shown-overview-btn") else {
        panic!("PageNotShown must offer Back to Overview button");
    };
    rt.pointer_down(back_x, back_y);
    rt.pointer_up(back_x, back_y);
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.route, Route::Overview);

    // Flip to full mode (`web_pages = "all"`): Conversations unlocks even before supervisor is ready,
    // plus all full-mode sidebar sections unlock for an admin.
    set_web_pages(&mut rt.state, "all");
    rt.state.conversation_status = None;
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    assert!(
        rt.find("section-conversations").is_some(),
        "full mode must show Conversations even before supervisor is ready"
    );
    assert!(rt.find("nav-new-project").is_some());
    assert!(rt.find("nav-project-settings-core").is_some());
    assert!(rt.find("nav-agents").is_some());
    assert!(rt.find("nav-workers").is_some());
    assert!(rt.find("nav-plugins").is_some());
    assert!(rt.find("nav-members").is_some());
    assert!(rt.find("nav-instance-settings").is_some());
    rt.click("sidebar-account");
    rt.settle_all();
    assert!(rt.find("sidebar-account-menu-item-tokens").is_some());
    assert!(rt.find("sidebar-account-menu-item-sign-out").is_some());
    rt.state.sidebar_ui.account_menu_open = false;

    // Non-admin member sees project Settings + Instance Settings (routing to InstanceAccess) + Tokens,
    // while admin-only rows (New project, Agents, Workers, Members) stay hidden.
    rt.state.session_loaded = true;
    rt.state.session_permissions = vec![
        PermissionGrant {
            permission: "read".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        },
        PermissionGrant {
            permission: "maintain".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        },
    ];
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.is_admin());
    assert!(rt.state.can_edit_entity("project", Some("core")));
    assert!(!rt.state.can_edit_entity("agent", None));
    assert!(rt.find("nav-new-project").is_none());
    assert!(rt.find("nav-agents").is_none());
    assert!(rt.find("nav-workers").is_none());
    assert!(rt.find("nav-plugins").is_none());
    assert!(rt.find("nav-members").is_none());
    assert!(rt.find("nav-project-settings-core").is_some());
    assert!(rt.find("nav-instance-settings").is_some());

    let Some((sx, sy)) = rt.find("nav-instance-settings") else {
        panic!("non-admin Instance Settings link should be clickable");
    };
    rt.pointer_down(sx, sy);
    rt.pointer_up(sx, sy);
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.route,
        Route::InstanceAccess,
        "non-admin clicking Instance Settings must open InstanceAccess"
    );

    // Restore admin permissions and exercise every full-mode route's layout, breadcrumbs, and commands.
    rt.state.session_permissions = vec![PermissionGrant {
        permission: "admin".to_owned(),
        scope: PermissionScope::Instance,
    }];
    let full_routes: Vec<(Route, &[&str])> = vec![
        (Route::NewProject, &["New project"]),
        (
            Route::ProjectSettings {
                project: "core".to_owned(),
            },
            &["Core", "Settings"],
        ),
        (
            Route::ProjectRepository {
                project: "core".to_owned(),
                repository: "acme/core".to_owned(),
            },
            &["Core", "Settings", "acme/core"],
        ),
        (
            Route::ProjectAccess {
                project: "core".to_owned(),
            },
            &["Core", "Access"],
        ),
        (
            Route::ProjectBinding {
                project: "core".to_owned(),
                binding: "core-maintainer".to_owned(),
            },
            &["Core", "Access", "core-maintainer"],
        ),
        (
            Route::ProjectHistory {
                project: "core".to_owned(),
            },
            &["Core", "History"],
        ),
        (Route::Agents, &["Instance", "Agents"]),
        (
            Route::AgentDetail {
                agent: "coding-agent".to_owned(),
            },
            &["Instance", "Agents", "coding-agent"],
        ),
        (Route::Workers, &["Instance", "Workers"]),
        (
            Route::WorkerDetail {
                worker: "local-worker".to_owned(),
            },
            &["Instance", "Workers", "local-worker"],
        ),
        (Route::Plugins, &["Instance", "Plugins"]),
        (
            Route::PluginDetail {
                name: "source-sync".to_owned(),
            },
            &["Instance", "Plugins", "source-sync"],
        ),
        (Route::Members, &["Instance", "Members"]),
        (Route::InstanceSettings, &["Instance", "Settings"]),
        (
            Route::InstanceRepository {
                repository: "acme/core".to_owned(),
            },
            &["Instance", "Settings", "acme/core"],
        ),
        (Route::InstanceAccess, &["Instance", "Access"]),
        (
            Route::InstanceBinding {
                binding: "admin-operator".to_owned(),
            },
            &["Instance", "Access", "admin-operator"],
        ),
        (Route::InstanceHistory, &["Instance", "History"]),
        (Route::Tokens, &["Tokens"]),
        (Route::AppSettings, &["App settings"]),
    ];

    for (route, expected_crumbs) in full_routes {
        while rx.try_recv().is_ok() {}
        open_page(&mut rt.state, route.clone());
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        assert!(
            rt.find("page-not-shown").is_none(),
            "full mode must render route {route:?} without PageNotShown"
        );
        let elements = rt.elements();
        let path = &keyed(&elements, &format!("breadcrumbs-{route:?}")).path;
        let texts = elements.iter().filter(|e| e.path.starts_with(path));
        let texts: Vec<&str> = texts.filter_map(|e| e.text.as_deref()).collect();
        for crumb in expected_crumbs {
            assert!(
                texts.contains(crumb),
                "route {route:?} must display breadcrumb `{crumb}`; got: {texts:?}"
            );
        }
        let cmds: Vec<AppCommand> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        match &route {
            Route::Agents => {
                assert!(cmds.iter().any(|c| matches!(
                    c,
                    AppCommand::EnterConfigSection {
                        section: ConfigSection::Configuration
                    }
                )));
            }
            Route::AgentDetail { agent } => {
                assert!(cmds.iter().any(|c| matches!(
                    c,
                    AppCommand::LoadConfigurationEntity { kind, identifier }
                        if kind == "agent" && identifier == agent
                )));
            }
            Route::Workers => {
                assert!(cmds.iter().any(|c| matches!(
                    c,
                    AppCommand::EnterConfigSection {
                        section: ConfigSection::Workers
                    }
                )));
            }
            Route::Plugins => {
                // The toolbar's refresh reads the section that the page entered.
                assert!(cmds.iter().any(|c| matches!(
                    c,
                    AppCommand::EnterConfigSection {
                        section: ConfigSection::Configuration
                    }
                )));
                assert!(cmds.iter().any(|c| matches!(c, AppCommand::LoadPlugins)));
            }
            Route::PluginDetail { name } => {
                assert!(cmds.iter().any(|c| matches!(
                    c,
                    AppCommand::LoadConfigurationEntity { kind, identifier }
                        if kind == "plugin" && identifier == name
                )));
            }
            Route::Members => {
                assert!(cmds.iter().any(|c| matches!(
                    c,
                    AppCommand::EnterConfigSection {
                        section: ConfigSection::Members
                    }
                )));
            }
            Route::Tokens => {
                assert!(cmds.iter().any(|c| matches!(
                    c,
                    AppCommand::EnterConfigSection {
                        section: ConfigSection::Tokens
                    }
                )));
                assert!(
                    cmds.iter()
                        .any(|c| matches!(c, AppCommand::LoadPluginOperations))
                );
            }
            Route::InstanceHistory => {
                assert!(cmds.iter().any(|c| matches!(
                    c,
                    AppCommand::EnterConfigSection {
                        section: ConfigSection::History { project: None, .. }
                    }
                )));
            }
            _ => {}
        }
    }

    // Navigating back to Overview in full mode dispatches LoadStatistics.
    while rx.try_recv().is_ok() {}
    open_page(&mut rt.state, Route::Overview);
    let overview_cmds: Vec<AppCommand> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
    assert!(
        overview_cmds
            .iter()
            .any(|c| matches!(c, AppCommand::LoadStatistics { .. })),
        "entering Overview in full mode must dispatch LoadStatistics"
    );
}

/// Opening the history of an agent used to drop the agent from the trail.
#[test]
fn the_history_of_one_entity_keeps_it_in_the_breadcrumbs() {
    let (mut rt, _rx) = build_scene_runtime("sidebar");
    run(&mut rt.state, "history.open:agent/release-agent");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.route, Route::InstanceHistory);
    let texts = collect_visible_text(&rt);
    assert!(texts.iter().any(|t| t == "release-agent"), "got: {texts:?}");
}

#[test]
fn full_mode_permission_card_unlocks_allow_always_and_dispatches_always_answer() {
    let (mut rt, mut rx) = build_scene_runtime("conversations");

    // Essential mode hides Allow always even though perm-1 is grantable.
    assert!(rt.find("perm-allow-always-perm-1").is_none());

    // Switch to full mode -> "Allow always in Core" appears between "Allow once" and "Deny".
    set_web_pages(&mut rt.state, "all");
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    while rx.try_recv().is_ok() {}

    let texts = collect_visible_text(&rt);
    assert!(
        texts.iter().any(|t| t == "Allow always in Core"),
        "full mode project-scoped grantable request must show 'Allow always in Core'; got: {texts:?}"
    );
    rt.click("perm-allow-always-perm-1");

    let Ok(cmd) = rx.try_recv() else {
        panic!("clicking Allow always must dispatch AppCommand");
    };
    assert!(
        matches!(
            cmd,
            AppCommand::AnswerPermissionRequest {
                ref conversation_id,
                ref request_id,
                answer: PermissionAnswer::Always
            } if conversation_id == "conv-1" && request_id == "perm-1"
        ),
        "expected PermissionAnswer::Always, got: {cmd:?}"
    );

    // Instance-scoped grantable waiting request renders plain "Allow always".
    if let Some(conv) = rt.state.active_conversation.as_mut() {
        conv.requests.push(PermissionRequestView {
            id: "perm-inst".to_owned(),
            conversation: "conv-1".to_owned(),
            turn: "turn-2".to_owned(),
            tool_call: Some("call-inst".to_owned()),
            operation: "update_settings".to_owned(),
            summary: "Update instance settings".to_owned(),
            arguments: json!({}),
            target: "instance".to_owned(),
            project: None,
            permission: "admin".to_owned(),
            grantable: true,
            requested_at: "2026-12-08T21:46:00Z".to_owned(),
            state: json!({ "_tag": "Waiting" }),
            reported_in: None,
            answerable: true,
        });
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let inst_texts = collect_visible_text(&rt);
    assert!(
        inst_texts.iter().any(|t| t == "Allow always"),
        "instance-scoped grantable request in full mode must show 'Allow always'"
    );
    assert!(rt.find("perm-allow-always-perm-inst").is_some());
}

#[test]
fn full_mode_loops_drawer_unlocks_edit_agent_button_and_keeps_its_edits() {
    let (mut rt, _rx) = build_scene_runtime("loops-drawer");
    rt.state.show_tabs();

    // Essential mode hides "Edit agent".
    assert!(
        rt.find("drawer-edit-agent-btn").is_none(),
        "essential mode Loops drawer must not render Edit agent link"
    );

    // Full mode shows "Edit agent".
    set_web_pages(&mut rt.state, "all");
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("drawer-edit-agent-btn").is_some(),
        "full mode Loops drawer must render Edit agent button"
    );

    // Dirty the loop draft via a real drawer interaction, then click "Edit agent".
    rt.click("drawer-trig-without-rm-blocked");
    assert!(rt.state.loops_ui.has_unsaved_changes());
    rt.click("drawer-edit-agent-btn");

    // The agent opens in a tab of its own, so that the draft stays in the tab of the loops.
    assert_eq!(
        rt.state.route,
        Route::AgentDetail {
            agent: "coding-agent".to_owned(),
        }
    );
    assert!(rt.state.leave_guard.is_none());
    assert_eq!(rt.state.workspace.len(), 2);

    rt.settle_all();
    rt.frame(1.0 / 60.0);
    rt.key(shortcut('1'));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(matches!(rt.state.route, Route::Loops { .. }));
    assert!(rt.state.loops_ui.has_unsaved_changes());
    assert!(rt.find("drawer-edit-agent-btn").is_some());
    assert!(rt.find("drawer-trig-without-rm-blocked").is_none());
}

#[test]
fn full_mode_palette_lists_config_routes_and_searches_tasks_and_runs() {
    let (mut rt, _rx) = build_scene_runtime("overview");
    rt.state.palette_open = true;
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    // Essential mode palette omits full-mode destinations.
    assert!(rt.find("palette-item-nav.agents").is_none());
    assert!(rt.find("palette-item-nav.tokens").is_none());
    assert!(rt.find("palette-item-nav.project-settings:core").is_none());

    // Full mode unlocks every instance & project config destination.
    set_web_pages(&mut rt.state, "all");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    for id in [
        "palette-item-nav.project-settings:core",
        "palette-item-nav.project-access:core",
        "palette-item-nav.project-history:core",
        "palette-item-project.new",
        "palette-item-nav.agents",
        "palette-item-nav.workers",
        "palette-item-nav.members",
        "palette-item-nav.settings",
        "palette-item-nav.access",
        "palette-item-nav.history",
        "palette-item-nav.tokens",
    ] {
        assert!(
            rt.find(id).is_some(),
            "full mode palette must include `{id}`"
        );
    }

    // Typing "#142" surfaces matching cached task and navigates on click.
    rt.state.palette_query = TextEdit::new("#142".to_owned());
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let Some((tx_pt, ty_pt)) = rt.find("palette-item-task.open:core/acme/core#142") else {
        panic!("palette query `#142` must surface task #142");
    };
    rt.pointer_down(tx_pt, ty_pt);
    rt.pointer_up(tx_pt, ty_pt);
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.palette_open);
    assert_eq!(
        rt.state.route,
        Route::TaskDetail {
            project: "core".to_owned(),
            repository: "acme/core".to_owned(),
            number: 142,
        }
    );

    // Typing a cached run id surfaces matching run and opens RunDrawer on click.
    let run_id = rt.state.desk.running[0].run.id.clone();
    rt.state.palette_open = true;
    rt.state.palette_query = TextEdit::new(run_id.clone());
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let run_key = format!("palette-item-run.open:{run_id}");
    let Some((rx_pt, ry_pt)) = rt.find(&run_key) else {
        panic!("palette query `{run_id}` must surface run `{run_key}`");
    };
    rt.pointer_down(rx_pt, ry_pt);
    rt.pointer_up(rx_pt, ry_pt);
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
        Some(run_id.as_str())
    );
}

#[test]
fn sign_out_modal_warns_for_remote_token_revocation_and_dispatches_sign_out() {
    let (mut rt, mut rx) = build_scene_runtime("overview");
    set_web_pages(&mut rt.state, "all");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    while rx.try_recv().is_ok() {}

    // Local Sign out modal offers Cancel + Sign out (no Disconnect).
    rt.click("sidebar-account");
    rt.settle_all();
    rt.click("sidebar-account-menu-item-sign-out");
    rt.frame(1.0 / 60.0);
    assert!(rt.state.sign_out_confirm_open);
    assert!(rt.find("sign-out-local-btn").is_none());
    assert!(rt.find("sign-out-confirm-btn").is_some());

    // Escape closes the confirmation modal.
    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.sign_out_confirm_open);

    // Remote mode warns about token revocation and offers Disconnect + Sign out & revoke.
    rt.state.server.remote_origin = Some("https://usine.example.com".to_owned());
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    rt.click("sidebar-account");
    rt.settle_all();
    rt.click("sidebar-account-menu-item-sign-out");
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    let modal_texts = collect_visible_text(&rt);
    assert!(
        modal_texts
            .iter()
            .any(|t| t.contains("revokes this device's access token")),
        "remote sign-out modal must warn about revoking the device token"
    );
    let Some((lx, ly)) = rt.find("sign-out-local-btn") else {
        panic!("remote sign-out modal must offer Disconnect locally");
    };
    rt.pointer_move(lx, ly);
    rt.pointer_down(lx, ly);
    rt.pointer_up(lx, ly);
    rt.frame(1.0 / 60.0);
    let local_cmd = rx.try_recv();
    assert!(
        matches!(
            local_cmd,
            Ok(AppCommand::SignOut {
                revoke_remote: false
            })
        ),
        "expected SignOut(revoke_remote: false), got: {local_cmd:?}"
    );

    // Reset signing_out and click Sign out & revoke token.
    rt.state.signing_out = false;
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    let Some((rx_pt, ry_pt)) = rt.find("sign-out-confirm-btn") else {
        panic!("remote sign-out modal must offer Sign out & revoke token");
    };
    rt.pointer_move(rx_pt, ry_pt);
    rt.pointer_down(rx_pt, ry_pt);
    rt.pointer_up(rx_pt, ry_pt);
    rt.frame(1.0 / 60.0);
    let revoke_cmd = rx.try_recv();
    assert!(
        matches!(
            revoke_cmd,
            Ok(AppCommand::SignOut {
                revoke_remote: true
            })
        ),
        "expected SignOut(revoke_remote: true), got: {revoke_cmd:?}"
    );
}

#[test]
fn full_mode_backend_events_update_stores_and_reset_clears_them() {
    let (mut rt, _rx) = build_scene_runtime("overview");

    fn deliver_full_mode_events(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::SessionLoaded(AuthSessionResponse {
                member: Some(AuthMember {
                    id: 7,
                    login: "octocat".to_owned(),
                }),
                permissions: vec![PermissionGrant {
                    permission: "admin".to_owned(),
                    scope: PermissionScope::Instance,
                }],
                operations: Some(vec!["operator.approve".to_owned()]),
                plugin_operations: Vec::new(),
                csrf: None,
                refusal: None,
                can: None,
                grantable: Vec::new(),
            }),
            tx,
        );
        state.entity_editor.open_for("agent", "coding-agent", false);
        state.apply_backend_event(
            BackendEvent::StatisticsLoaded {
                window: StatisticsWindow::Days30,
                result: Ok(StatisticsView::default()),
            },
            tx,
        );
        state.apply_backend_event(
            BackendEvent::RunStatisticsLoaded {
                window: StatisticsWindow::Days30,
                result: Ok(RunStatisticsView::default()),
            },
            tx,
        );
        state.apply_backend_event(
            BackendEvent::ConfigurationEntityLoaded {
                kind: "agent".to_owned(),
                identifier: "coding-agent".to_owned(),
                result: Ok(ConfigurationEntityView {
                    key: ConfigurationEntityKey::new("agent", "coding-agent"),
                    value: json!({ "name": "coding-agent" }),
                    text: "name: coding-agent\n".to_owned(),
                    number: 5,
                    quarantine: None,
                    can: None,
                }),
            },
            tx,
        );
        state.apply_backend_event(
            BackendEvent::ConfigurationRevisionsLoaded {
                project: None,
                kind: None,
                identifier: None,
                before: None,
                result: Ok(ConfigurationRevisionPage {
                    revisions: vec![ConfigurationRevisionSummary {
                        number: 5,
                        actor: Some("octocat".to_owned()),
                        time: "2026-12-08T21:40:00Z".to_owned(),
                        message: Some("Update agent".to_owned()),
                        entities: vec![ConfigurationEntityKey::new("agent", "coding-agent")],
                        existing: Vec::new(),
                    }],
                    next_before: Some(4),
                }),
            },
            tx,
        );
        state.apply_backend_event(
            BackendEvent::WorkersLoaded(Ok(WorkersResponse::default())),
            tx,
        );
        state.apply_backend_event(
            BackendEvent::MembersLoaded(Ok(vec![MemberView {
                id: 7,
                login: "octocat".to_owned(),
                added_at: 1_700_000_000_000,
                added_by: "local".to_owned(),
                personal_identity: None,
            }])),
            tx,
        );
        state.apply_backend_event(
            BackendEvent::GitHubIdentityLoaded(Ok(GitHubIdentityView::Personal {
                login: "octocat".to_owned(),
                source: "gh".to_owned(),
            })),
            tx,
        );
        state.apply_backend_event(
            BackendEvent::UpgradeLoaded(Ok(UpgradeView {
                running: "0.9.0".to_owned(),
                channel: "stable".to_owned(),
                mode: "manual".to_owned(),
                supported: true,
                available: Some("0.9.1".to_owned()),
                phase: "idle".to_owned(),
                target: None,
                message: None,
                attempts: None,
                effect: None,
                outcome: None,
            })),
            tx,
        );
        state.apply_backend_event(
            BackendEvent::SupervisorGrantsLoaded(Ok(StandingGrantsView {
                grants: vec![StandingGrantView {
                    id: "g-1".to_owned(),
                    operation: "retry_run".to_owned(),
                    summary: "Retry failed runs".to_owned(),
                    project: "core".to_owned(),
                    member: RequestActorView {
                        id: "7".to_owned(),
                        login: "octocat".to_owned(),
                    },
                    request: "perm-1".to_owned(),
                    created_at: "2026-12-08T21:40:00Z".to_owned(),
                    last_used_at: None,
                    revoked: None,
                    applies: true,
                    revocable: true,
                }],
            })),
            tx,
        );
        state.apply_backend_event(
            BackendEvent::SupervisorActionsLoaded(Ok(SupervisorActionsView {
                actions: Vec::new(),
            })),
            tx,
        );
        state.apply_backend_event(
            BackendEvent::TokensLoaded(Ok(vec![InstanceTokenView {
                id: "tok-1".to_owned(),
                name: "CI".to_owned(),
                created_at: 1_700_000_000_000,
                last_used_at: None,
                kind: "device".to_owned(),
                scopes: Vec::new(),
                operations: None,
                plugin_operations: Vec::new(),
                unknown_operations: None,
                expires_at: None,
            }])),
            tx,
        );
        state.apply_backend_event(
            BackendEvent::TokenCreated {
                name: "Local".to_owned(),
                result: Ok(CreatedTokenResponse {
                    token: "usine_secret_value".to_owned(),
                }),
            },
            tx,
        );
        true
    }

    rt.poll = Some(deliver_full_mode_events);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert!(rt.state.session_loaded);
    assert!(rt.state.is_admin());
    assert!(
        rt.state
            .statistics
            .data_for(StatisticsWindow::Days30)
            .is_some()
    );
    assert!(
        rt.state
            .statistics
            .runs_data_for(StatisticsWindow::Days30)
            .is_some()
    );
    assert_eq!(rt.state.entity_editor.identifier, "coding-agent");
    assert!(rt.state.entity_editor.entity.is_some());
    assert_eq!(rt.state.history_ui.revisions.len(), 1);
    assert!(rt.state.workers_ui.data.is_some());
    assert_eq!(rt.state.members_ui.members.len(), 1);
    assert!(rt.state.members_ui.github_identity.is_some());
    assert!(rt.state.upgrade_ui.data.is_some());
    assert_eq!(rt.state.access_ui.grants.len(), 1);
    assert_eq!(rt.state.tokens_ui.tokens.len(), 1);
    assert_eq!(
        rt.state.tokens_ui.created_secret.as_deref(),
        Some("usine_secret_value")
    );

    // SignedOut resets session & clears sensitive full-mode stores while keeping session_loaded=true
    // with empty permissions (so can() / is_admin() are strictly false).
    fn deliver_signed_out(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::SignedOut {
                error: None,
                disconnected: true,
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_signed_out);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert!(rt.state.signed_out);
    assert!(rt.state.session_loaded);
    assert!(!rt.state.is_admin());
    assert!(rt.state.overview.is_none());
    assert!(rt.state.tokens_ui.tokens.is_empty());
    assert!(rt.state.members_ui.members.is_empty());
    assert!(rt.state.statistics.data_by_window.is_empty());
}

#[test]
fn c1_signed_out_screen_hides_stale_data_preserves_session_on_error_and_signs_back_in() {
    let (mut rt, mut rx) = build_scene_runtime("overview-stats");

    // Failed sign-out (`disconnected: false`) keeps the operator signed in and surfaces error.
    fn deliver_failed_sign_out(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::SignedOut {
                error: Some("Remote revocation timed out".to_owned()),
                disconnected: false,
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_failed_sign_out);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert!(!rt.state.signed_out);
    assert!(rt.state.overview.is_some());
    assert!(rt.find("signed-out-screen").is_none());
    assert!(rt.state.has_error_toast("Remote revocation timed out"));

    // Successful sign-out renders dedicated Signed out screen and revokes privileges.
    fn deliver_ok_sign_out(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::SignedOut {
                error: None,
                disconnected: true,
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_ok_sign_out);
    rt.frame(1.0 / 60.0);
    rt.poll = None;
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    assert!(rt.state.signed_out);
    assert!(rt.state.session_loaded);
    assert!(!rt.state.is_admin());
    assert!(!rt.state.can("read", Some("core")));
    assert!(rt.find("signed-out-screen").is_some());
    let texts = collect_visible_text(&rt);
    assert!(texts.iter().any(|t| t == "Signed out"));
    assert!(
        !texts.iter().any(|t| t.contains("Stream SSE delta updates")),
        "signed-out screen must never show stale private workspace data; got: {texts:?}"
    );

    // Clicking "Sign in" clears signed_out and requests RefreshAll on local Ready server.
    rt.click("signed-out-sign-in-btn");
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.signed_out);
    let mut cmds = Vec::new();
    while let Ok(cmd) = rx.try_recv() {
        cmds.push(cmd);
    }
    assert!(cmds.iter().any(|c| matches!(c, AppCommand::RefreshAll)));
}

#[test]
fn c2_c3_instance_settings_navigation_providers_refresh_and_repo_head_sync() {
    let (mut rt, mut rx) = build_scene_runtime("instance-settings");
    while rx.try_recv().is_ok() {}

    // C2: Navigating to Route::InstanceSettings emits ONE EnterConfigSection(InstanceSettings)
    // plus independent LoadProviders, LoadUpgrade, LoadConfigurationEntity, and LoadGitHubIdentity.
    open_page(&mut rt.state, Route::Overview);
    while rx.try_recv().is_ok() {}
    open_page(&mut rt.state, Route::InstanceSettings);
    let mut nav_cmds = Vec::new();
    while let Ok(cmd) = rx.try_recv() {
        nav_cmds.push(cmd);
    }
    let section_cmds: Vec<_> = nav_cmds
        .iter()
        .filter(|c| matches!(c, AppCommand::EnterConfigSection { .. }))
        .collect();
    assert_eq!(
        section_cmds.len(),
        1,
        "InstanceSettings must emit a single EnterConfigSection"
    );
    assert!(matches!(
        section_cmds[0],
        AppCommand::EnterConfigSection {
            section: ConfigSection::InstanceSettings
        }
    ));
    assert!(
        nav_cmds
            .iter()
            .any(|c| matches!(c, AppCommand::LoadProviders))
    );
    assert!(
        nav_cmds
            .iter()
            .any(|c| matches!(c, AppCommand::LoadUpgrade))
    );
    assert!(
        nav_cmds
            .iter()
            .any(|c| matches!(c, AppCommand::LoadGitHubIdentity))
    );
    assert!(nav_cmds.iter().any(|c| matches!(
        c,
        AppCommand::LoadConfigurationEntity { kind, identifier }
            if kind == "settings" && identifier == "instance"
    )));

    // C2: Provider Connections "Refresh" dispatches LoadProviders (not EnterConfigSection) and surfaces errors.
    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let mut state2 = AppState::new(PathBuf::from("/tmp/usine-test-inst"), Some(tx2));
    if let Some((_, setup_fn)) = scenes()
        .iter()
        .find(|(name, _)| *name == "instance-settings")
    {
        setup_fn(&mut state2);
    }
    let mut rt2 = Runtime::new(state2, view, (1360.0, 3200.0), Env::new(true, 1.0));
    rt2.on_key = Some(on_key);
    rt2.frame(0.0);
    rt2.settle_all();
    rt2.frame(1.0 / 60.0);
    while rx2.try_recv().is_ok() {}
    rt2.click("instance-providers-refresh");
    rt2.frame(1.0 / 60.0);
    assert!(
        matches!(rx2.try_recv(), Ok(AppCommand::LoadProviders)),
        "expected LoadProviders"
    );

    fn deliver_providers_err(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::ProvidersLoaded(Err("Provider gateway unavailable".to_owned())),
            tx,
        );
        true
    }
    rt2.poll = Some(deliver_providers_err);
    rt2.frame(1.0 / 60.0);
    rt2.poll = None;
    assert!(rt2.find("instance-providers-error").is_some());

    // C3: Saving a repository on InstanceSettings advances settings:instance revision and reloads when clean.
    while rx2.try_recv().is_ok() {}
    fn deliver_repo_saved(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::ConfigurationEntitySaved {
                kind: "repository".to_owned(),
                identifier: "acme/new-repo".to_owned(),
                save: None,
                result: Ok(ConfigurationRevisionView {
                    number: 19,
                    actor: Some("operator".to_owned()),
                    time: "2026-12-10T18:05:00Z".to_owned(),
                    message: Some("Register acme/new-repo".to_owned()),
                    entities: vec![ConfigurationEntityKey::new("repository", "acme/new-repo")],
                    changes: Vec::new(),
                    can: None,
                }),
            },
            tx,
        );
        true
    }
    rt2.poll = Some(deliver_repo_saved);
    rt2.frame(1.0 / 60.0);
    rt2.poll = None;

    assert_eq!(
        rt2.state.entity_editor.entity.as_ref().map(|e| e.number),
        Some(19)
    );
    let mut cmds_clean = Vec::new();
    while let Ok(cmd) = rx2.try_recv() {
        cmds_clean.push(cmd);
    }
    assert!(cmds_clean.iter().any(|c| matches!(
        c,
        AppCommand::LoadConfigurationEntity { kind, identifier }
            if kind == "settings" && identifier == "instance"
    )));

    // When dirty, saving a repository still advances entity.number without clobbering the draft.
    rt2.state.entity_editor.dirty = true;
    fn deliver_repo_saved_dirty(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::ConfigurationEntitySaved {
                kind: "repository".to_owned(),
                identifier: "acme/another".to_owned(),
                save: None,
                result: Ok(ConfigurationRevisionView {
                    number: 20,
                    actor: Some("operator".to_owned()),
                    time: "2026-12-10T18:06:00Z".to_owned(),
                    message: None,
                    entities: vec![ConfigurationEntityKey::new("repository", "acme/another")],
                    changes: Vec::new(),
                    can: None,
                }),
            },
            tx,
        );
        true
    }
    rt2.poll = Some(deliver_repo_saved_dirty);
    rt2.frame(1.0 / 60.0);
    rt2.poll = None;
    assert_eq!(
        rt2.state.entity_editor.entity.as_ref().map(|e| e.number),
        Some(20)
    );
    assert!(rt2.state.entity_editor.dirty);
    let mut cmds_dirty = Vec::new();
    while let Ok(cmd) = rx2.try_recv() {
        cmds_dirty.push(cmd);
    }
    assert!(!cmds_dirty.iter().any(|c| matches!(
        c,
        AppCommand::LoadConfigurationEntity { kind, identifier }
            if kind == "settings" && identifier == "instance"
    )));
}

#[test]
fn c5_non_admin_route_guards_palette_visibility_and_hidden_admin_links() {
    let (mut rt, mut rx) = build_scene_runtime("overview-stats");
    rt.state.session_loaded = true;
    rt.state.session_permissions = vec![PermissionGrant {
        permission: "read".to_owned(),
        scope: PermissionScope::Project {
            project: "core".to_owned(),
        },
    }];
    while rx.try_recv().is_ok() {}

    // Non-admin catalog excludes configuration references.
    assert!(!rt.state.reference_catalog().shows_configuration);

    open_page(
        &mut rt.state,
        Route::ProjectBinding {
            project: "core".to_owned(),
            binding: "b1".to_owned(),
        },
    );

    // Shell renders clean Access restricted card when on an admin route.
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("access-restricted").is_some());

    // Non-admin navigating to ProjectSettings / ProjectRepository does NOT fire LoadConfigurationEntity.
    open_page(
        &mut rt.state,
        Route::ProjectSettings {
            project: "core".to_owned(),
        },
    );
    open_page(
        &mut rt.state,
        Route::ProjectRepository {
            project: "core".to_owned(),
            repository: "acme/core".to_owned(),
        },
    );
    let mut ro_cmds = Vec::new();
    while let Ok(cmd) = rx.try_recv() {
        ro_cmds.push(cmd);
    }
    assert!(
        !ro_cmds
            .iter()
            .any(|c| matches!(c, AppCommand::LoadConfigurationEntity { .. })),
        "non-admin viewing ProjectSettings/ProjectRepository must not fire 403 LoadConfigurationEntity"
    );

    // The server lets a reader read the revisions of their own project only.
    assert!(!rt.state.can_access_route(&Route::ProjectHistory {
        project: "other".to_owned()
    }));
    rt.state.route = Route::Overview;
    rt.state.palette_open = true;
    rt.state.palette_query = TextEdit::new("History");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let viewer_texts = collect_visible_text(&rt);
    assert!(
        viewer_texts.iter().any(|t| t.contains("Core · History")),
        "project reader must see ProjectHistory in command palette"
    );
}

#[test]
fn m2_m2_statistics_windows_cache_independently_and_workers_preload_providers() {
    let (mut rt, mut rx) = build_scene_runtime("overview-stats");
    while rx.try_recv().is_ok() {}

    // M2: Overview (Days30) and AgentDetail (Days7) coexist in data_by_window without clobbering.
    fn deliver_7d_stats(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::StatisticsLoaded {
                window: StatisticsWindow::Days7,
                result: Ok(StatisticsView {
                    window: StatisticsWindow::Days7,
                    first_time_right: 5,
                    ..StatisticsView::default()
                }),
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_7d_stats);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    assert_eq!(
        rt.state
            .statistics
            .data_for(StatisticsWindow::Days30)
            .map(|s| s.first_time_right),
        Some(12)
    );
    assert_eq!(
        rt.state
            .statistics
            .data_for(StatisticsWindow::Days7)
            .map(|s| s.first_time_right),
        Some(5)
    );

    // m2: Navigating to Workers or WorkerDetail when providers is None dispatches LoadProviders.
    rt.state.providers = None;
    open_page(&mut rt.state, Route::Workers);
    let mut worker_cmds = Vec::new();
    while let Ok(cmd) = rx.try_recv() {
        worker_cmds.push(cmd);
    }
    assert!(
        worker_cmds
            .iter()
            .any(|c| matches!(c, AppCommand::LoadProviders))
    );

    rt.state.providers = None;
    open_page(
        &mut rt.state,
        Route::WorkerDetail {
            worker: "eu-hetzner-1".to_owned(),
        },
    );
    let mut detail_cmds = Vec::new();
    while let Ok(cmd) = rx.try_recv() {
        detail_cmds.push(cmd);
    }
    assert!(
        detail_cmds
            .iter()
            .any(|c| matches!(c, AppCommand::LoadProviders))
    );
}

#[test]
fn m1_m4_entity_editor_delete_create_conflicts_and_dirty_leave_guard() {
    let (mut rt, mut rx) = build_scene_runtime("agent-detail");
    while rx.try_recv().is_ok() {}

    // M1: DeleteConfigurationEntity failing with StaleRevision dispatches LoadConfigurationEntity
    // even when !dirty, and the reloaded entity populates `conflict_latest`.
    assert!(!rt.state.entity_editor.dirty);
    fn deliver_delete_stale(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::ConfigurationEntityDeleted {
                kind: "agent".to_owned(),
                identifier: "coding-agent".to_owned(),
                save: Some("delete".to_owned()),
                result: Err(ConfigurationWriteError::StaleRevision {
                    expected: 18,
                    current: 21,
                    message: "Changed by another user".to_owned(),
                }),
            },
            tx,
        );
        true
    }
    rt.state.entity_editor.save_id = Some("delete".to_owned());
    rt.poll = Some(deliver_delete_stale);
    rt.frame(1.0 / 60.0);
    rt.poll = None;

    let mut del_cmds = Vec::new();
    while let Ok(cmd) = rx.try_recv() {
        del_cmds.push(cmd);
    }
    assert!(del_cmds.iter().any(|c| matches!(
        c,
        AppCommand::LoadConfigurationEntity { kind, identifier }
            if kind == "agent" && identifier == "coding-agent"
    )));

    fn deliver_conflict_entity(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::ConfigurationEntityLoaded {
                kind: "agent".to_owned(),
                identifier: "coding-agent".to_owned(),
                result: Ok(ConfigurationEntityView {
                    key: ConfigurationEntityKey::new("agent", "coding-agent"),
                    value: json!({ "name": "coding-agent", "effort": "max" }),
                    text: "---\neffort: max\n---\n".to_owned(),
                    number: 21,
                    quarantine: None,
                    can: None,
                }),
            },
            tx,
        );
        true
    }
    rt.poll = Some(deliver_conflict_entity);
    rt.frame(1.0 / 60.0);
    rt.poll = None;
    assert_eq!(
        rt.state
            .entity_editor
            .conflict_latest
            .as_ref()
            .map(|e| e.number),
        Some(21)
    );

    // M1: Creating an entity and hitting StaleRevision stores create_head without 404 LoadConfigurationEntity.
    rt.state.entity_editor.start_create("agent", None, None);
    rt.state.entity_editor.identifier = "brand-new".to_owned();
    while rx.try_recv().is_ok() {}
    fn deliver_create_stale(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
        state.apply_backend_event(
            BackendEvent::ConfigurationEntitySaved {
                kind: "agent".to_owned(),
                identifier: "brand-new".to_owned(),
                save: Some("create".to_owned()),
                result: Err(ConfigurationWriteError::StaleRevision {
                    expected: 21,
                    current: 24,
                    message: "Head moved".to_owned(),
                }),
            },
            tx,
        );
        true
    }
    rt.state.entity_editor.save_id = Some("create".to_owned());
    rt.poll = Some(deliver_create_stale);
    rt.frame(1.0 / 60.0);
    rt.poll = None;
    assert_eq!(rt.state.entity_editor.create_head, Some(24));
    assert!(
        rx.try_recv().is_err(),
        "create StaleRevision must not issue 404 LoadConfigurationEntity"
    );

    // m4: another settings page takes the place of a dirty one: Stay keeps the draft, Discard leaves.
    rt.state.entity_editor.dirty = true;
    rt.state.entity_editor.saving = false;
    open_page(&mut rt.state, Route::Workers);
    assert_eq!(
        rt.state.route,
        Route::AgentDetail {
            agent: "coding-agent".to_owned()
        }
    );
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("leave-guard-stay-btn").is_some());
    assert!(rt.find("leave-guard-discard-btn").is_some());

    rt.click("leave-guard-stay-btn");
    rt.frame(1.0 / 60.0);
    assert!(rt.find("leave-guard-stay-btn").is_none());
    assert!(rt.state.entity_editor.dirty);
    assert_eq!(
        rt.state.route,
        Route::AgentDetail {
            agent: "coding-agent".to_owned()
        }
    );

    open_page(&mut rt.state, Route::Workers);
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.click("leave-guard-discard-btn");
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.entity_editor.dirty);
    assert_eq!(rt.state.route, Route::Workers);
}

#[test]
fn desktop_connection_browser_sign_in_and_version_gate_scenes_audit() {
    // 1. "connections" scene: modal, no-keychain notice, active device token, list, and form.
    let (conn_rt, _rx) = build_scene_runtime("connections");
    assert!(
        conn_rt.find("connections-modal-dialog").is_some(),
        "connections scene must mount connections-modal dialog surface"
    );
    assert!(
        conn_rt.find("connections-no-keychain-notice").is_some(),
        "connections scene must mount connections-no-keychain-notice"
    );
    assert!(
        conn_rt.find("connections-active-token").is_some(),
        "connections scene must mount connections-active-token"
    );
    assert!(
        conn_rt.find("connections-list").is_some(),
        "connections scene must mount connections-list"
    );
    assert!(
        conn_rt.find("connections-add-remote-form").is_some(),
        "connections scene must mount connections-add-remote-form"
    );
    let conn_texts = collect_visible_text(&conn_rt);
    assert!(
        conn_texts
            .iter()
            .any(|t| t.contains("usine desktop on macbook")),
        "connections scene must display the active device token name"
    );
    assert!(
        conn_texts.iter().any(|t| t.starts_with("Expires ")),
        "connections scene must display the active device token expiry"
    );
    assert!(
        conn_texts.iter().any(|t| t == "https://usine.example.com"),
        "connections scene must list the remote origin URL"
    );

    // 2. "browser-sign-in" scene: waiting state, Open again + Cancel, no-keychain notice, zero inputs.
    let (auth_rt, _rx) = build_scene_runtime("browser-sign-in");
    assert!(
        auth_rt.find("browser-auth-waiting").is_some(),
        "browser-sign-in scene must mount browser-auth-waiting"
    );
    assert!(
        auth_rt.find("browser-auth-open-again-btn").is_some(),
        "browser-sign-in scene must mount Open again button"
    );
    assert!(
        auth_rt.find("browser-auth-cancel-btn").is_some(),
        "browser-sign-in scene must mount Cancel button"
    );
    assert!(
        auth_rt.find("sign-in-no-keychain-notice").is_some(),
        "browser-sign-in scene must mount sign-in-no-keychain-notice"
    );
    let auth_texts = collect_visible_text(&auth_rt);
    assert!(auth_texts.iter().any(|t| t == "Waiting for the browser"));
    assert!(auth_texts.iter().any(|t| t == "Open again"));
    assert!(auth_texts.iter().any(|t| t == "Cancel"));
    let auth_a11y = auth_rt.accessibility_json().to_string();
    assert!(
        !auth_a11y.contains("\"text-input\"") && !auth_a11y.contains("\"password-input\""),
        "browser-sign-in scene must never render code-entry or pasted-link text inputs"
    );

    // 3. "version-mismatch" scene: blocking screen with both versions, Switch connection…, no Reload.
    let (ver_rt, _rx) = build_scene_runtime("version-mismatch");
    assert!(
        ver_rt.find("version-gate-screen").is_some(),
        "version-mismatch scene must mount version-gate-screen"
    );
    assert!(
        ver_rt.find("version-gate-switch-connection").is_some(),
        "version-mismatch scene must mount version-gate-switch-connection"
    );
    let ver_texts = collect_visible_text(&ver_rt);
    assert!(
        ver_texts.iter().any(|t| t.contains("0.10.0")),
        "version-mismatch scene must display client version 0.10.0"
    );
    assert!(
        ver_texts.iter().any(|t| t.contains("0.11.0")),
        "version-mismatch scene must display server version 0.11.0"
    );
    assert!(
        ver_texts.iter().any(|t| t == "Switch connection…"),
        "version-mismatch scene must display Switch connection… button"
    );
    assert!(
        !ver_texts.iter().any(|t| t.eq_ignore_ascii_case("reload")),
        "version-mismatch scene must never render a Reload button; got: {ver_texts:?}"
    );
    let has_reload_btn = ver_rt.elements().into_iter().any(|el| {
        el.label
            .as_deref()
            .is_some_and(|l| l.eq_ignore_ascii_case("reload"))
            || el
                .text
                .as_deref()
                .is_some_and(|t| t.eq_ignore_ascii_case("reload"))
    });
    assert!(
        !has_reload_btn,
        "version-mismatch scene must have zero elements labeled Reload"
    );

    // 4. VersionGateState::OneMajorBehind renders non-blocking banner in the main workspace.
    let (mut banner_rt, _rx) = build_scene_runtime("overview");
    assert!(
        banner_rt.find("version-compatibility-banner").is_none(),
        "compatible overview must not show version-compatibility-banner"
    );
    banner_rt.state.version_gate = VersionGateState::OneMajorBehind {
        server: "1.9.0".to_owned(),
        client: "2.0.0".to_owned(),
        server_major: 1,
        supported_major: 2,
    };
    banner_rt.invalidate();
    banner_rt.settle_all();
    banner_rt.frame(1.0 / 60.0);

    assert!(
        banner_rt.find("version-compatibility-banner").is_some(),
        "OneMajorBehind must render version-compatibility-banner in the main workspace"
    );
    assert!(
        banner_rt.find("version-gate-screen").is_none(),
        "OneMajorBehind must not mount the blocking version-gate-screen"
    );
    assert!(
        banner_rt.find("nav-overview").is_some(),
        "OneMajorBehind must keep main workspace navigation accessible"
    );
    let banner_texts = collect_visible_text(&banner_rt);
    assert!(
        banner_texts
            .iter()
            .any(|t| t.contains("1.9.0") && t.contains("API v1")),
        "OneMajorBehind banner must explain the server version and API major"
    );
}
