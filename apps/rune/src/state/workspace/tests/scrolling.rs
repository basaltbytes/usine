//! The positions of a page that leaves the screen and returns.

use usine_rune_core::api::types::{
    ConfigurationEntityKey, ConfigurationEntityView, TranscriptEventView, UncardedRunView,
};

use super::*;
use crate::state::run::OutlineSelection;
use crate::state::{StepOutputCache, WalkthroughDiffMode};

const WINDOW: (f32, f32) = (1360.0, 480.0);
const SMALL: (f32, f32) = (960.0, 620.0);

const THREAD: &str = "page-conv-scroll-conv-1";

fn as_seeded(_: &mut AppState) {}

fn on_repository(state: &mut AppState) {
    let (kind, repository) = ("repository", "acme/core");
    let editor = &mut state.entity_editor;
    editor.open_for(kind, repository, false);
    editor.loading = false;
    editor.entity = Some(ConfigurationEntityView {
        key: ConfigurationEntityKey::new(kind, repository),
        number: 9,
        value: json!({}),
        text: String::new(),
        quarantine: None,
        can: None,
    });
    state.route = Route::InstanceRepository {
        repository: repository.to_owned(),
    };
}

/// Opens the preview of an output that is wider than the page.
fn on_wide_output(state: &mut AppState) {
    let task = state.active_task.as_mut().expect("a task");
    let output = ("run-142".to_owned(), "verification-report".to_owned());
    let preview = format!("output:{}:{}", output.0, output.1);
    task.expanded_step_details.insert(preview);
    let value = json!({"log": "Checked every page of the app. ".repeat(20)});
    task.outputs_cache
        .insert(output, StepOutputCache::from_walkthrough_json(value));
}

fn on_task_of_run(state: &mut AppState) {
    state.active_run.as_mut().expect("a run").selection = Some(OutlineSelection::Task);
}

/// Opens the raw details of an event that is longer than the page.
fn on_event_of_run(state: &mut AppState) {
    let run = state.active_run.as_mut().expect("a run");
    run.selection = Some(OutlineSelection::Event);
    run.raw_trigger_open = true;
    let lines: Vec<_> = (0..40).collect();
    run.detail.as_mut().expect("a loaded run").event_payload = json!({"lines": lines});
}

/// Shows a board with a run that no card has.
fn on_board(state: &mut AppState) {
    let mut run = crate::ui::scenes::sample_run_summary("run-7", "core/implement", "Running");
    run.item_key = "acme/core#7".to_owned();
    let project = state.projects.get_mut("core").expect("core");
    project.uncarded_runs = Some(vec![UncardedRunView {
        run_id: run.id.clone(),
        item: None,
        issues: Vec::new(),
    }]);
    project.runs.get_or_insert_default().push(run);
}

/// Every text in `area`, with its place.
pub(super) fn texts(rt: &Runtime<AppState>, area: &str) -> Vec<(String, [f32; 2])> {
    let within = format!("/{area}/");
    let shown = rt.elements().into_iter().filter(|e| !e.exiting);
    shown
        .filter(|e| e.path.contains(&within) && e.text.is_some())
        .map(|e| (e.path, [e.rect[0], e.rect[1]]))
        .collect()
}

/// Catches a scrolling area that never tells where it is, as when its scroll bar is added first.
#[test]
fn every_scrolling_area_of_a_page_comes_back_in_place() {
    // A scene, its area, the way to scroll it, the size of the window, and what the scene lacks.
    type Case = (
        &'static str,
        &'static str,
        [f32; 2],
        (f32, f32),
        fn(&mut AppState),
    );
    let cases: [Case; 20] = [
        (
            "overview",
            "overview-scroll",
            [0.0, 40.0],
            WINDOW,
            as_seeded,
        ),
        ("board", "board-scroll-x", [60.0, 0.0], SMALL, as_seeded),
        ("board", "board-scroll-y", [0.0, 40.0], WINDOW, on_board),
        (
            "board",
            "uncarded-x-scroll",
            [40.0, 0.0],
            (700.0, 1200.0),
            on_board,
        ),
        ("tasks", "tasks-scroll", [0.0, 40.0], WINDOW, as_seeded),
        (
            "tasks",
            "tasks-table-x-scroll",
            [100.0, 0.0],
            SMALL,
            as_seeded,
        ),
        (
            "task-walkthrough",
            "walkthrough-sections-scroll",
            [0.0, 40.0],
            WINDOW,
            as_seeded,
        ),
        (
            "task-walkthrough",
            "walkthrough-nav-scroll",
            [0.0, 40.0],
            WINDOW,
            as_seeded,
        ),
        ("run", "run-outline-scroll", [0.0, 40.0], WINDOW, as_seeded),
        (
            "run",
            "run-workspace-task-scroll",
            [0.0, 40.0],
            (960.0, 620.0),
            on_task_of_run,
        ),
        (
            "run",
            "run-workspace-event-scroll",
            [0.0, 40.0],
            (960.0, 620.0),
            on_event_of_run,
        ),
        (
            "run-long-output",
            "run-detail-scroll",
            [0.0, 40.0],
            WINDOW,
            as_seeded,
        ),
        (
            "run-token-read",
            "run-header-scroll",
            [0.0, 40.0],
            (960.0, 480.0),
            as_seeded,
        ),
        (
            "loops-list",
            "loops-list-view",
            [0.0, 40.0],
            WINDOW,
            as_seeded,
        ),
        (
            "loops-drawer",
            "loop-drawer-scroll",
            [0.0, 90.0],
            WINDOW,
            as_seeded,
        ),
        ("conversations", THREAD, [0.0, -300.0], WINDOW, as_seeded),
        (
            "worker-detail",
            "document-scroll-worker-eu-hetzner-1",
            [0.0, 40.0],
            WINDOW,
            as_seeded,
        ),
        (
            "agent-detail",
            "inspector-scroll-agent-coding-agent",
            [0.0, 40.0],
            WINDOW,
            as_seeded,
        ),
        (
            "project-settings",
            "repo-declared-labels-x-scroll-acme_core",
            [40.0, 0.0],
            (760.0, 1400.0),
            on_repository,
        ),
        (
            "task",
            "task-output-x-scroll-run-142-verification-report",
            [100.0, 0.0],
            (1360.0, 860.0),
            on_wide_output,
        ),
    ];
    for (scene, area, by, size, change) in cases {
        let (mut rt, _rx) = mount_scene(scene, size, |state| {
            state.show_tabs();
            change(state);
            let other = match state.route {
                Route::Overview => board(),
                _ => Route::Overview,
            };
            state.open_behind(other.into());
        });
        let start = texts(&rt, area);
        wheel_both(&mut rt, area, by);
        let left = texts(&rt, area);
        assert_ne!(left, start, "{area} scrolls by {by:?}");
        press(&mut rt, shortcut('2'));
        assert!(texts(&rt, area).is_empty(), "{area} leaves");
        select_for_one_frame(&mut rt, '1');
        assert_eq!(texts(&rt, area), left, "{area}");
    }
}

/// Shows a walkthrough with one block of each kind that scrolls sideways, all of them too wide.
fn on_wide_walkthrough(state: &mut AppState) {
    const PATH: &str = "src/lib.rs";
    let wide = "one more word ".repeat(30);
    let code = |view: &str| {
        json!({"b": "code", "file": PATH, "from": 1, "to": 1, "lang": "text", "view": view,
            "lines": [wide], "changed": [1], "mark": []})
    };
    let node = |at: u64| {
        json!({"id": format!("n{at}"), "model": "Model", "change": "new", "col": at, "row": 0,
            "compartments": []})
    };
    let blocks = json!([
        {"b": "fields", "rows": [{"name": "field", "kind": "u64", "badges": [], "tags": [],
            "note": [wide]}]},
        {"b": "matrix", "head": vec!["Case"; 12], "rows": [{"label": "row", "cells": vec![true; 12]}]},
        {"b": "table", "head": vec![["Head"]; 12], "rows": [vec![["cell"]; 12]]},
        {"b": "i18n", "rows": [{"path": PATH, "status": "M", "lang": "fr", "additions": 1,
            "deletions": 1, "entries": {"new": 1, "updated": 1, "removed": 1}}]},
        {"b": "fence", "lang": "text", "source": wide},
        code("plain"),
        code("diff"),
        {"b": "diagram", "nodes": (0..8).map(node).collect::<Vec<_>>(), "edges": []},
        {"b": "mermaid", "source": format!("kanban\n  todo[{}]", wide.trim())},
        {"b": "files", "paths": [PATH]},
        {"b": "files", "paths": [PATH]},
        {"b": "mermaid", "source": "sequenceDiagram\n  One->>Two: a\n  Two->>Three: b\n  \
            Three->>Four: c\n  Four->>Five: d\n  Five->>Six: e"},
    ]);
    let diff = format!("@@ -1,2 +1,2 @@ {wide}\n-old {wide}\n+new {wide}\n\\ {wide}");
    let payload = json!({
        "format": 2, "walkthrough": 1, "title": "Wide", "commit": "a91f4c82d1b20e31",
        "headDistance": 0, "lang": "en", "meta": {},
        "files": [{"path": PATH, "status": "M", "additions": 1, "deletions": 1, "hash": "h",
            "lang": "text", "diff": {"unified": diff, "newContent": wide}}],
        "nav": [{"kind": "section", "label": "Wide", "ref": "wide"}],
        "sections": [{"id": "wide", "title": "Wide", "hash": "s", "blocks": blocks}],
        "errors": [], "sourcePath": "walkthroughs/wide.md"
    });
    let task = state.active_task.as_mut().expect("a task");
    task.outputs_cache.insert(
        ("run-142".to_owned(), "walkthrough".to_owned()),
        StepOutputCache::from_walkthrough_json(payload),
    );
    let ui = &mut task.walkthrough;
    ui.active_section = Some("wide".to_owned());
    for block in [9, 10] {
        ui.expanded_files
            .insert(format!("wt-block-0-{block}:p0:{PATH}"));
    }
    let split = format!("wt-block-0-10:p0:{PATH}");
    ui.file_diff_modes.insert(split, WalkthroughDiffMode::Split);
    task.recompute_open_file_diffs(&state.theme);
}

/// Catches a block of a walkthrough that forgets how far it was scrolled sideways.
#[test]
fn the_wide_blocks_of_a_walkthrough_come_back_in_place() {
    const SECTIONS: &str = "walkthrough-sections-scroll";
    let (mut rt, _rx) = mount_scene("task-walkthrough", (760.0, 3200.0), |state| {
        state.show_tabs();
        on_wide_walkthrough(state);
        state.open_behind(Route::Overview.into());
    });
    let within = format!("/{SECTIONS}/");
    let elements = rt.elements().into_iter();
    let areas: Vec<String> = elements
        .filter(|e| !e.exiting && e.scroll_axes[0] && e.path.contains(&within))
        .map(|e| e.key.unwrap_or_else(|| panic!("no key at {}", e.path)))
        .collect();
    // Ten blocks, the unified diff, and the header, both sides, and the note of the split one.
    assert_eq!(areas.len(), 15, "{areas:?}");
    for area in &areas {
        let start = texts(&rt, area);
        wheel_both(&mut rt, area, [60.0, 0.0]);
        // The next wheel event would still go to this area.
        pass_time(&mut rt);
        assert_ne!(texts(&rt, area), start, "{area} scrolls");
    }
    let left: Vec<_> = areas.iter().map(|area| texts(&rt, area)).collect();
    press(&mut rt, shortcut('2'));
    assert!(texts(&rt, SECTIONS).is_empty());
    select_for_one_frame(&mut rt, '1');
    for (area, left) in areas.iter().zip(left) {
        assert_eq!(texts(&rt, area), left, "{area}");
    }
}

/// The last text of the conversation on screen, and whether it is in sight.
fn end_of_thread(rt: &Runtime<AppState>) -> (String, bool) {
    let ([_, top, _, height], _) = rt.presented(THREAD).expect("the thread");
    let within = format!("/{THREAD}/");
    let shown = rt.elements().into_iter().filter(|e| !e.exiting);
    let last = shown
        .filter(|e| e.path.contains(&within) && e.text.is_some())
        .max_by(|a, b| a.rect[1].total_cmp(&b.rect[1]))
        .expect("a message");
    let bottom = last.rect[1] + last.rect[3];
    (
        last.text.unwrap_or_default(),
        bottom > top && bottom <= top + height,
    )
}

/// The first text in sight of `area`, and its height on screen.
fn first_in_sight(rt: &Runtime<AppState>, area: &str) -> (String, f32) {
    let ([_, top, _, _], _) = rt.presented(area).expect("the area");
    let within = format!("/{area}/");
    let shown = rt.elements().into_iter().filter(|e| !e.exiting);
    let mut texts = shown.filter(|e| e.path.contains(&within) && e.rect[1] >= top);
    texts
        .find_map(|e| Some((e.text?, e.rect[1])))
        .expect("a text in sight")
}

/// Draws a second of frames. `settle_all` would send a thread to its end.
pub(super) fn pass_time(rt: &mut Runtime<AppState>) {
    for _ in 0..60 {
        rt.frame(FRAME);
    }
}

/// Catches a thread that stays where its end was when it left, and one that jumps to a message
/// which came while the operator read an earlier part.
#[test]
fn a_thread_follows_its_end_or_stays_where_it_was_read() {
    for scrolled in [false, true] {
        let (mut rt, _rx) = open("conversations", 480.0, |_| {});
        if scrolled {
            wheel_over(&mut rt, THREAD, -300.0);
        }
        let (_, in_sight) = end_of_thread(&rt);
        assert_eq!(in_sight, !scrolled);
        let first = first_in_sight(&rt, THREAD);
        run(&mut rt, "tab.open:nav.overview");

        let mut conversation = rt.state.active_conversation.clone().expect("conv-1");
        let mut message = conversation.messages[1].clone();
        message.sequence = 9;
        message.turn = "turn-2".to_owned();
        message.body = json!("One.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.");
        conversation.messages.push(message);
        rt.key(shortcut('1'));
        pass_time(&mut rt);
        // The page reads its conversation again when it returns.
        let loaded = BackendEvent::ConversationLoaded(conversation);
        rt.update(|state, tx| state.apply_backend_event(loaded, tx));
        pass_time(&mut rt);

        assert!(on_screen(&rt, "Five."));
        if scrolled {
            assert_eq!(first_in_sight(&rt, THREAD), first);
        } else {
            assert!(end_of_thread(&rt).1);
        }
    }
}

/// Catches a thread that returns after a restart where its end was, above the messages since then.
#[test]
fn a_thread_that_was_at_its_end_opens_at_its_end_after_a_restart() {
    let (mut rt, mut rx) = open("conversations", 480.0, |_| {});
    let mut conversation = rt.state.active_conversation.clone().expect("conv-1");
    start(&mut rt, "one", WorkspaceMemory::default());
    wheel_over(&mut rt, THREAD, -300.0);
    wheel_over(&mut rt, THREAD, 2000.0);
    assert!(end_of_thread(&rt).1);
    rt.state.save_workspace();
    let memory = saves(&mut rx).pop().expect("a save");

    let mut message = conversation.messages[1].clone();
    message.sequence = 9;
    message.turn = "turn-2".to_owned();
    message.body = json!("One.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.");
    conversation.messages.push(message);
    let (mut rt, _rx) = open("conversations", 480.0, |state| {
        state.workspace = Default::default();
        state.route = Route::Overview;
        state.active_conversation = None;
        state.conversation_ui.selected_conversation_id = None;
    });
    start(&mut rt, "one", memory);
    assert_eq!(rt.state.page_conversation(), Some("conv-1"));
    let loaded = BackendEvent::ConversationLoaded(conversation);
    rt.update(|state, tx| state.apply_backend_event(loaded, tx));
    pass_time(&mut rt);
    assert!(on_screen(&rt, "Five."));
    assert!(end_of_thread(&rt).1);
}

/// Reads the run again, with a transcript of these messages.
pub(super) fn read_messages(rt: &mut Runtime<AppState>, sequences: std::ops::RangeInclusive<u64>) {
    let mut detail = rt.state.loaded_run("run-142").cloned().expect("the run");
    let attempt = detail.run.attempts.last().expect("an attempt").id.clone();
    let message = |sequence| TranscriptEventView {
        sequence,
        attempt_id: attempt.clone(),
        received_at: "2026-12-08T21:36:00Z".to_owned(),
        direction: "inbound".to_owned(),
        target: None,
        operator: None,
        payload: json!({"_tag": "OperatorMessage", "message": format!("Message {sequence}")}),
    };
    detail.transcript = sequences.map(message).collect();
    apply(
        rt,
        BackendEvent::RunLoaded {
            detail,
            append_tail: false,
            prepend_earlier: false,
            earlier_attempt_id: None,
        },
    );
}

/// Catches a transcript that returns to its old height, though the messages above the one being
/// read have changed since then.
#[test]
fn a_transcript_stays_at_its_message_while_the_run_goes_on() {
    for forget_bookmark in [false, true] {
        follow_a_message(forget_bookmark);
    }
}

/// `forget_bookmark` leaves the message of the run to its tab, as after 20 other runs.
fn follow_a_message(forget_bookmark: bool) {
    let (mut rt, _rx) = open("run", 860.0, |_| {});
    read_messages(&mut rt, 1..=60);
    rt.update(|_, tx| tx.scroll_key_to("vrow-event_20", -12.0));
    settle(&mut rt);
    let place = top(&rt, "row-msg-event:20");

    run(&mut rt, "tab.open:nav.overview");
    if forget_bookmark {
        let memory = &mut rt.state.reader_memory;
        let now = rune::time::system_now();
        for other in 0..20 {
            memory.remember(format!("other-{other}"), Default::default(), now);
        }
        assert!(memory.get("run-142", now).is_none());
    }
    read_messages(&mut rt, 10..=61);
    press(&mut rt, shortcut('1'));
    assert!((top(&rt, "row-msg-event:20") - place).abs() < 1.0);
}

/// Catches the position of a page that is saved with the page that took its place in the tab.
#[test]
fn a_page_that_takes_the_tab_of_another_is_saved_without_a_position() {
    let (mut rt, mut rx) = open("board", 420.0, |state| {
        state.route = Route::Overview;
    });
    start(&mut rt, "one", WorkspaceMemory::default());
    click(&mut rt, "nav-board-core");
    let start = texts(&rt, "lane-scroll-ready");
    wheel_over(&mut rt, "lane-scroll-ready", 40.0);
    assert_ne!(texts(&rt, "lane-scroll-ready"), start);
    saves(&mut rx);
    run(&mut rt, "nav.tasks:core");
    assert_eq!(rt.state.workspace.len(), 2);
    assert_eq!(saving::positions(saves(&mut rx)), [json!({}), json!({})]);
}
