//! Runtime invariant suites: strict `PaintKeep` parity across all registered debug scenes,
//! `rune::motion_gate` regression checks across critical UI transitions, and
//! `Runtime::accessibility_json` semantic audits.

use std::cell::Cell;
use std::path::PathBuf;
use std::rc::Rc;

use rune::motion_gate::{self, AllowRow, Job, Run};
use rune::rune_json::Value;
use rune::{Env, Key, KeyEvent, Mods, Runtime, Tx, el, memo};
use serde_json::json;
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    AgentSessionView, ConversationListEntry, ConversationRecord, ConversationStatusView,
    TranscriptEventView,
};
use usine_rune_core::commands::{AppCommand, BackendEvent};

use crate::commands::{Command, ids};
use crate::registry::Owner;
use crate::slots::Entry;
use crate::state::{AppState, scenes};
use crate::ui::live_clock::poll_live_timers;
use crate::ui::scenes::demo_brain;
use crate::ui::tests::run;
use crate::ui::{on_key, view};

fn build_invariant_runtime(
    scene_name: &str,
    with_poll: bool,
) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-invariant"), Some(tx));
    let Some((_, setup_fn)) = scenes().iter().find(|(name, _)| *name == scene_name) else {
        panic!("scene `{scene_name}` should exist");
    };
    setup_fn(&mut state);

    let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
    rt.set_paint_keep_strict(true);
    rt.on_key = Some(on_key);
    if with_poll {
        rt.poll = Some(poll_live_timers);
    }
    (rt, rx)
}

#[test]
fn all_debug_scenes_satisfy_strict_paint_keep_and_live_only_invariants() {
    let list = scenes();

    for &(name, _) in list {
        let (mut rt, _rx) = build_invariant_runtime(name, true);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        // Realistic interactive scroll step in the main content area.
        rt.pointer_move(760.0, 420.0);
        rt.wheel_xy(760.0, 420.0, 0.0, -240.0);
        rt.frame(1.0 / 60.0);
        rt.frame(1.0 / 60.0);
        rt.wheel_xy(760.0, 420.0, 0.0, 120.0);
        rt.frame(1.0 / 60.0);

        // Minor viewport resize step.
        rt.set_viewport((1280.0, 820.0), 1.0);
        rt.frame(1.0 / 60.0);

        // Advance virtual clock beyond LIVE_ONLY_CHECK (250 ms) with pointer motion.
        for step in 0..20 {
            rt.pointer_move(760.0 + step as f32 * 2.0, 420.0 + step as f32);
            rt.frame(1.0 / 60.0);
        }

        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "scene `{name}` had PaintKeep mismatches"
        );
        assert!(
            rt.live_only_warnings().is_empty(),
            "scene `{name}` emitted live_only warnings: {:?}",
            rt.live_only_warnings()
        );
        assert!(
            rune::memo::region_warnings().is_empty(),
            "scene `{name}` emitted reactive region warnings: {:?}",
            rune::memo::region_warnings()
        );
    }
}

/// Catches a value that the shell provides anew in each render, also for the commands of a script:
/// every memoized row of the page is then built again with it.
#[test]
fn a_render_that_changes_nothing_keeps_memoized_rows() {
    let builds = Rc::new(Cell::new(0));
    let built = builds.clone();
    let (mut rt, _rx) = build_invariant_runtime("overview", true);
    let row = Entry::new("acme.row", move |_| {
        memo("row", (), || {
            built.set(built.get() + 1);
            el().h(1.0)
        })
    });
    rt.state.slots.overview.register(row);
    let dismiss = Command::new(ids::NEED_DISMISS, "Dismiss", |_, _| {});
    let commands = &mut rt.state.commands;
    commands.register_for(Owner::Script("acme".to_owned()), dismiss);
    rt.frame(0.0);
    let built = builds.get();
    assert!(built > 0);
    rt.update(|_, _| {});
    rt.frame(1.0 / 60.0);
    assert_eq!(builds.get(), built);
}

const INTERACTIVE_ROLES: &[&str] = &[
    "button",
    "default-button",
    "tab",
    "switch",
    "check-box",
    "combo-box",
    "editable-combo-box",
    "text-input",
    "multiline-text-input",
    "search-input",
    "password-input",
    "radio-button",
    "slider",
    "spin-button",
    "menu-item",
    "menu-item-check-box",
    "menu-item-radio",
];

fn collect_unlabeled_interactive(node: &Value, path: &mut Vec<String>, out: &mut Vec<String>) {
    let role = node.get("role").and_then(Value::as_str).unwrap_or("");
    let key = node.get("key").and_then(Value::as_str).unwrap_or("");
    let seg = if key.is_empty() {
        role.to_owned()
    } else {
        format!("{role}#{key}")
    };
    path.push(seg);

    if INTERACTIVE_ROLES.contains(&role) {
        let name = node
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if name.is_empty() {
            let placeholder = node
                .get("placeholder")
                .and_then(Value::as_str)
                .unwrap_or("");
            let desc = node
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("");
            out.push(format!(
                "{} (role={role}, key={key:?}, placeholder={placeholder:?}, description={desc:?})",
                path.join(" > ")
            ));
        }
    }

    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for child in children {
            collect_unlabeled_interactive(child, path, out);
        }
    }
    path.pop();
}

#[test]
fn accessibility_json_core_scenes_have_well_formed_named_interactive_controls() {
    let core_scenes = [
        "overview",
        "overview-stats",
        "board",
        "tasks",
        "task-files",
        "task-walkthrough",
        "run",
        "conversations",
        "loops",
        "instance-settings",
        "workers",
        "plugins",
        "access",
        "tokens",
        "connections",
        "browser-sign-in",
        "version-mismatch",
        "desktop-updates",
        "version-mismatch-channel",
    ];
    for required in core_scenes {
        assert!(
            scenes().iter().any(|(name, _)| *name == required),
            "required core scene `{required}` must be registered"
        );
    }

    let mut all_failures = Vec::new();
    for &(scene, _) in scenes() {
        let (mut rt, _rx) = build_invariant_runtime(scene, false);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let tree = rt.accessibility_json();
        assert!(
            tree.is_object(),
            "scene `{scene}` accessibility_json must be a JSON object"
        );
        assert!(
            tree.get("children")
                .and_then(Value::as_array)
                .is_some_and(|c| !c.is_empty()),
            "scene `{scene}` accessibility tree must be non-empty"
        );

        let mut path = Vec::new();
        let mut unlabeled = Vec::new();
        collect_unlabeled_interactive(&tree, &mut path, &mut unlabeled);
        for item in unlabeled {
            all_failures.push(format!("[{scene}] {item}"));
        }
    }

    // Also audit interactive floating overlays that are closed in default scenes
    // (CommandPalette and slide-over ConversationPanel).
    {
        let (mut rt, _rx) = build_invariant_runtime("overview", false);
        rt.frame(0.0);
        rt.settle_all();
        rt.key(KeyEvent {
            key: Key::Command('k'),
            mods: Mods {
                cmd: true,
                ..Mods::default()
            },
        });
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let tree = rt.accessibility_json();
        let mut path = Vec::new();
        let mut unlabeled = Vec::new();
        collect_unlabeled_interactive(&tree, &mut path, &mut unlabeled);
        for item in unlabeled {
            all_failures.push(format!("[overlay:command-palette] {item}"));
        }
    }
    {
        let (mut rt, _rx) = build_invariant_runtime("overview", false);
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
        rt.state.toggle_conversation_panel();
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let tree = rt.accessibility_json();
        let mut path = Vec::new();
        let mut unlabeled = Vec::new();
        collect_unlabeled_interactive(&tree, &mut path, &mut unlabeled);
        for item in unlabeled {
            all_failures.push(format!("[overlay:conversation-panel] {item}"));
        }
    }

    assert!(
        all_failures.is_empty(),
        "found {} unlabeled interactive AccessKit node(s):\n{}",
        all_failures.len(),
        all_failures.join("\n")
    );
}

// ---------------------------------------------------------------------------
// `rune::motion_gate` regression suite
// ---------------------------------------------------------------------------

const MOTION_ALLOW: &[AllowRow] = &[
    AllowRow::new(
        "pop-in",
        "split/sidebar-peek-edge",
        "sidebar/toggle",
        "rune-kit SplitView mounts its invisible pointer-peek edge hit sensor with Transition::none() when collapsed",
    )
    .max(4),
    AllowRow::new(
        "pop-out",
        "split/sidebar-peek-edge",
        "sidebar/toggle",
        "rune-kit SplitView unmounts its invisible pointer-peek edge hit sensor with Transition::none() when expanded",
    )
    .max(4),
    AllowRow::new(
        "jump",
        "plugin-page-ci-builds.builds@1/",
        "sidebar/toggle-beside-plugin-page",
        "the rows of a virtual list take their final width at once, as on the Tasks page",
    )
    .max(84),
    AllowRow::new(
        "jump",
        "plugin-diff-lines/",
        "sidebar/toggle-beside-plugin-nodes",
        "the lines of a patch are virtual rows, which take their final width at once",
    )
    .max(40),
    AllowRow::new(
        "pop-in",
        "page-container/",
        "route/switch",
        "top-level route navigation intentionally swaps screens immediately via tx.instant()",
    )
    .max(5),
    AllowRow::new(
        "pop-out",
        "page-container/",
        "route/switch",
        "top-level route navigation intentionally unmounts the outgoing screen immediately via tx.instant()",
    )
    .max(5),
    AllowRow::new(
        "jump",
        "toolbar/#0",
        "route/switch",
        "rune-kit Toolbar leading slot and the wing around it resize instantaneously to fit the new route's breadcrumb trail",
    )
    .max(4),
];

fn toggle_sidebar(rt: &mut Runtime<AppState>) {
    rt.key(KeyEvent {
        key: Key::Command('b'),
        mods: Mods {
            cmd: true,
            shift: true,
            ..Mods::default()
        },
    });
}

fn sidebar_toggle_recording() -> motion_gate::Recording {
    let (rt, _rx) = build_invariant_runtime("overview", false);
    let mut r = Run::new(rt, 120.0);
    r.idle(1.0);
    r.step();
    r.act("collapse sidebar", toggle_sidebar);
    r.play(0.8);
    assert!(
        !r.rt.state.sidebar.is_open(),
        "sidebar should collapse after Shift+Cmd+B"
    );
    r.act("expand sidebar", toggle_sidebar);
    r.play(0.8);
    assert!(
        r.rt.state.sidebar.is_open(),
        "sidebar should expand after second Shift+Cmd+B"
    );
    r.quiet();
    r.play(1.2);
    r.rec
}

fn inspector_toggle_recording() -> motion_gate::Recording {
    let (rt, _rx) = build_invariant_runtime("agent-detail", false);
    let mut r = Run::new(rt, 120.0);
    r.idle(1.0);
    r.step();
    for (label, open) in [("hide inspector", false), ("show inspector", true)] {
        r.act(label, |rt| Run::tap(rt, "inspector-toggle"));
        r.play(0.8);
        assert_eq!(r.rt.state.inspector.is_open(), open, "{label}");
    }
    r.quiet();
    r.play(1.2);
    r.rec
}

/// The engine keeps the card of a script between frames, so a reflow has to move it with the page.
fn plugin_card_recording() -> motion_gate::Recording {
    let (rt, _rx) = build_invariant_runtime("overview-plugin-card", true);
    let mut r = Run::new(rt, 120.0);
    r.idle(1.0);
    r.step();
    let inside = r.rt.elements().into_iter();
    let targets: Vec<_> = inside
        .filter(|e| e.path.contains("/plugin-card-releases.releases/"))
        .filter(|e| matches!(e.text.as_deref(), Some("Show board" | "acme/core")))
        .map(|e| e.rect)
        .collect();
    assert_eq!(targets.len(), 4, "a button and three rows to point at");
    for [x, y, w, h] in targets {
        r.act("point into the card", |rt| {
            rt.pointer_move(x + w / 2.0, y + h / 2.0);
        });
        r.play(0.4);
    }
    for open in [false, true] {
        r.act("toggle sidebar beside the card", toggle_sidebar);
        r.play(0.8);
        assert_eq!(r.rt.state.sidebar.is_open(), open);
    }
    r.quiet();
    r.play(1.2);
    r.rec
}

fn plugin_page_recording() -> motion_gate::Recording {
    let (rt, _rx) = build_invariant_runtime("plugin-page", true);
    let mut r = Run::new(rt, 120.0);
    r.idle(1.0);
    r.step();
    let mut elements = r.rt.elements().into_iter();
    let list = elements.find(|e| e.key.as_deref() == Some("plugin-page-scroll"));
    let [x, y, w, h] = list.expect("the list").rect;
    for down in [1.0, 2.0] {
        r.act("point into the page", |rt| {
            rt.pointer_move(x + w / 2.0, y + h * down / 3.0);
        });
        r.play(0.4);
    }
    for open in [false, true] {
        r.act("toggle sidebar beside the page", toggle_sidebar);
        r.play(0.8);
        assert_eq!(r.rt.state.sidebar.is_open(), open);
    }
    r.quiet();
    r.play(1.2);
    r.rec
}

fn plugin_nodes_recording() -> motion_gate::Recording {
    let (rt, _rx) = build_invariant_runtime("plugin-nodes", true);
    let mut r = Run::new(rt, 120.0);
    r.idle(1.0);
    r.step();
    let switch = r.rt.elements().into_iter().find(|e| {
        let is_form = e.path.contains("/plugin-page") && e.role == "switch";
        is_form && e.label.as_deref() == Some("Only failed")
    });
    let [x, y, w, h] = switch.expect("the switch of the nodes").rect;
    for _ in 0..2 {
        r.act("move the switch of a script", |rt| {
            rt.pointer_move(x + w / 2.0, y + h / 2.0);
            rt.pointer_down(x + w / 2.0, y + h / 2.0);
            rt.pointer_up(x + w / 2.0, y + h / 2.0);
        });
        r.play(0.4);
    }
    // The first lines of the diff are in the window only without the form above them.
    r.act("scroll past the form", |rt| {
        rt.wheel(x, y + 200.0, -80.0);
    });
    r.play(0.8);
    let inside = r.rt.elements().into_iter();
    let lines = [
        "eu-hetzner-1",
        "local",
        "+        let most = self.characters;",
    ];
    let targets: Vec<_> = inside
        .filter(|e| e.path.contains("/plugin-page"))
        .filter(|e| e.text.as_deref().is_some_and(|text| lines.contains(&text)))
        .map(|e| e.rect)
        .collect();
    assert_eq!(
        targets.len(),
        3,
        "two rows of the table and a line of the diff"
    );
    for [x, y, _, h] in targets {
        r.act("point into the nodes", |rt| {
            rt.pointer_move(x + 4.0, y + h / 2.0);
        });
        r.play(0.4);
    }
    for open in [false, true] {
        r.act("toggle sidebar beside the nodes", toggle_sidebar);
        r.play(0.8);
        assert_eq!(r.rt.state.sidebar.is_open(), open);
    }
    r.quiet();
    r.play(1.2);
    r.rec
}

fn run_drawer_open_close_recording() -> motion_gate::Recording {
    let (mut rt, _rx) = build_invariant_runtime("run-drawer", false);
    // Start with board settled and drawer closed, keeping active_run preloaded so opening
    // transitions cleanly straight to the loaded drawer card.
    rt.state.run_drawer = None;
    let mut r = Run::new(rt, 120.0);
    r.idle(1.0);
    r.step();
    r.act("open run drawer", |rt| {
        run(&mut rt.state, ids::RUN_OPEN.on("run-142"));
        rt.invalidate();
    });
    r.play(0.9);
    assert!(
        r.rt.find("run-drawer").is_some(),
        "run-drawer should be mounted when open"
    );
    r.act("close run drawer", |rt| {
        rt.key(KeyEvent::from(Key::Escape));
    });
    r.play(0.9);
    assert!(
        r.rt.find("run-drawer").is_none(),
        "run-drawer should unmount after Escape"
    );
    r.quiet();
    r.play(1.2);
    r.rec
}

fn conversation_panel_open_close_recording() -> motion_gate::Recording {
    let (mut rt, _rx) = build_invariant_runtime("overview", false);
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
    let mut r = Run::new(rt, 120.0);
    r.idle(1.0);
    r.step();
    r.act("open conversation panel", |rt| {
        Run::tap(rt, "toolbar-conversations");
    });
    r.play(0.9);
    assert!(
        r.rt.find("conv-panel").is_some(),
        "conv-panel should mount after clicking toolbar-conversations"
    );
    r.act("close conversation panel", |rt| {
        Run::tap(rt, "conv-panel-close");
    });
    r.play(0.9);
    assert!(
        r.rt.find("conv-panel").is_none(),
        "conv-panel should unmount after clicking conv-panel-close"
    );
    r.quiet();
    r.play(1.2);
    r.rec
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TabsMode {
    Off,
    On,
}

fn route_switch_recording(tabs: TabsMode) -> motion_gate::Recording {
    let (mut rt, _rx) = build_invariant_runtime("overview", false);
    if tabs == TabsMode::On {
        rt.state.show_tabs();
        // The pages after this one take its place in the temporary tab.
        rt.update(|state, tx| assert!(state.run_command("nav.loops:core", tx)));
        rt.settle_all();
    }
    let mut r = Run::new(rt, 120.0);
    r.idle(1.0);
    r.step();
    r.act("navigate to tasks", |rt| {
        Run::tap(rt, "nav-tasks-core");
    });
    r.play(0.6);
    r.act("navigate tasks -> board", |rt| {
        Run::tap(rt, "nav-board-core");
    });
    r.play(0.6);
    r.quiet();
    r.play(1.2);
    r.rec
}

fn deliver_live_transcript_append(state: &mut AppState, _dt: f64, tx: &mut Tx) -> bool {
    let Some(mut detail) = state.active_run.as_ref().and_then(|r| r.detail.clone()) else {
        return false;
    };
    let next_seq = detail
        .transcript
        .iter()
        .map(|e| e.sequence)
        .max()
        .unwrap_or(0)
        + 1;
    detail.earlier_transcript.clear();
    detail.transcript = vec![TranscriptEventView {
        sequence: next_seq,
        attempt_id: "att-142-2".to_owned(),
        received_at: "2026-12-08T21:37:00Z".to_owned(),
        direction: "outbound".to_owned(),
        target: None,
        operator: None,
        payload: json!({
            "_tag": "SessionEvent",
            "event": {
                "_tag": "TextOutput",
                "session": AgentSessionView::ParentSession {
                    id: "sess-1".to_owned(),
                    agent: "coding-agent".to_owned(),
                    brain: demo_brain(),
                    pool: Some("default".to_owned()),
                    endpoint: None,
                },
                "text": "Verified incremental SSE append stays pinned smoothly at the bottom."
            }
        }),
    }];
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

fn transcript_append_recording() -> motion_gate::Recording {
    let (rt, _rx) = build_invariant_runtime("run", false);
    let mut r = Run::new(rt, 120.0);
    r.idle(1.0);
    r.step();
    assert_eq!(
        r.rt.scroll_pinned("run-detail-scroll"),
        Some(true),
        "live run transcript should start pinned to bottom"
    );
    r.act("event transcript append", |rt| {
        rt.poll = Some(deliver_live_transcript_append);
        rt.invalidate();
    });
    r.rt.poll = None;
    r.play(0.8);
    assert_eq!(
        r.rt.scroll_pinned("run-detail-scroll"),
        Some(true),
        "live run transcript must stay pinned to bottom after tail append"
    );
    r.quiet();
    r.play(1.2);
    r.rec
}

#[test]
fn motion_gate_critical_transitions() {
    let cells: Vec<(String, Job)> = vec![
        (
            "sidebar/toggle".to_owned(),
            Box::new(sidebar_toggle_recording),
        ),
        (
            "inspector/toggle".to_owned(),
            Box::new(inspector_toggle_recording),
        ),
        (
            "sidebar/toggle-beside-plugin-card".to_owned(),
            Box::new(plugin_card_recording),
        ),
        (
            "sidebar/toggle-beside-plugin-page".to_owned(),
            Box::new(plugin_page_recording),
        ),
        (
            "sidebar/toggle-beside-plugin-nodes".to_owned(),
            Box::new(plugin_nodes_recording),
        ),
        (
            "run-drawer/open-close".to_owned(),
            Box::new(run_drawer_open_close_recording),
        ),
        (
            "conversation-panel/open-close".to_owned(),
            Box::new(conversation_panel_open_close_recording),
        ),
        (
            "route/switch".to_owned(),
            Box::new(|| route_switch_recording(TabsMode::Off)),
        ),
        (
            "route/switch-in-tab".to_owned(),
            Box::new(|| route_switch_recording(TabsMode::On)),
        ),
        (
            "transcript/append".to_owned(),
            Box::new(transcript_append_recording),
        ),
    ];
    motion_gate::gate_rows(cells, MOTION_ALLOW);
}
