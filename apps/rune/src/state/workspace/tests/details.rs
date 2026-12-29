//! What a task or a run in a tab keeps, beside another page of its kind and after a reset of the
//! stream of changes.

use rune_kit::diff::DiffMode;
use usine_rune_core::commands::TaskKey;
use usine_rune_core::config::SavedReview;

use super::scrolling::{pass_time, read_messages};
use super::*;
use crate::state::TaskTab;
use crate::state::run::OutlineSelection;

const RUN: &str = "run-142";
const DOCUMENT: &str = "run-workspace-task-scroll";

fn next_tab() -> KeyEvent {
    KeyEvent {
        key: Key::Right,
        mods: Mods {
            cmd: true,
            alt: true,
            ..Mods::default()
        },
    }
}

fn task(number: u64) -> Route {
    Route::TaskDetail {
        project: "core".to_owned(),
        repository: "acme/core".to_owned(),
        number,
    }
}

/// Sends the task on screen again, as another task with items of its own.
fn read_as(rt: &mut Runtime<AppState>, number: u64) {
    let key = TaskKey {
        repository: "acme/core".to_owned(),
        number: 142,
    };
    let mut copy = rt.state.loaded_task(&key).cloned().expect("a task");
    copy.number = number;
    for item in &mut copy.items {
        item.number = if item.number == 142 {
            number
        } else {
            number + 1000
        };
    }
    apply(
        rt,
        BackendEvent::TaskLoaded {
            key: TaskKey { number, ..key },
            task: copy,
            item: None,
            merge: None,
            etag: None,
        },
    );
}

/// The height of the heading of a scrolled page.
fn heading(rt: &Runtime<AppState>, area: &str) -> f32 {
    let within = format!("/{area}/");
    let shown = rt.elements().into_iter().filter(|e| !e.exiting);
    let mut texts = shown.filter(|e| e.path.contains(&within) && e.text.is_some());
    texts.next().expect("a text").rect[1]
}

/// Catches a page that shows as far down as another page of its kind, in its own tab or in the
/// temporary one.
#[test]
fn a_page_does_not_take_the_position_of_another_of_its_kind() {
    const PAGE: &str = "task-detail-scroll";
    let (mut rt, _rx) = open("task", 480.0, |state| state.open_behind(task(143).into()));
    // The app has both others, so they show without a page that loads.
    read_as(&mut rt, 143);
    read_as(&mut rt, 144);
    let start = heading(&rt, PAGE);
    wheel_over(&mut rt, PAGE, 200.0);
    let left = heading(&rt, PAGE);
    assert!(left < start - 100.0);

    for first in ['2', '1', '2'] {
        select_for_one_frame(&mut rt, first);
        let expected = if first == '1' { left } else { start };
        assert_eq!(heading(&rt, PAGE), expected, "tab {first}");
        settle(&mut rt);
        assert_eq!(heading(&rt, PAGE), expected, "tab {first}");
    }

    press(&mut rt, shortcut('1'));
    run(&mut rt, "task.open:core/acme/core#143");
    run(&mut rt, "task.open:core/acme/core#144");
    assert_eq!(rt.state.workspace.len(), 3);
    assert_eq!(heading(&rt, PAGE), start);
}

/// Catches a run that returns to its transcript when the operator left another part of it on screen.
#[test]
fn a_run_returns_with_what_was_selected_in_its_outline() {
    let selection = |rt: &Runtime<AppState>| {
        let run = rt.state.active_run.as_ref().expect("a run");
        run.selection.clone()
    };
    let has_read = |rt: &Runtime<AppState>| {
        let run = rt.state.active_run.as_ref().expect("a run");
        run.reader.anchor().is_some()
    };

    let (mut rt, _rx) = open("run", 360.0, |_| {});
    read_messages(&mut rt, 1..=60);
    wheel_over(&mut rt, "run-detail-scroll", -200.0);
    assert!(has_read(&rt));
    pass_time(&mut rt);
    wheel_over(&mut rt, "run-outline-scroll", -5000.0);
    click(&mut rt, "outline-doc-task");
    wheel_over(&mut rt, DOCUMENT, 40.0);
    let left = heading(&rt, DOCUMENT);
    run(&mut rt, "tab.open:nav.overview");
    select_for_one_frame(&mut rt, '1');
    assert_eq!(selection(&rt), Some(OutlineSelection::Task));
    assert_eq!(heading(&rt, DOCUMENT), left);

    let (mut rt, _rx) = open("run", 860.0, |_| {});
    let elements = rt.elements().into_iter();
    let mut sessions =
        elements.filter_map(|e| e.key.filter(|key| key.starts_with("outline-session-")));
    let session = sessions.next_back().expect("a session in the outline");
    click(&mut rt, &session);
    assert!(has_read(&rt));
    let chosen = selection(&rt);
    assert!(matches!(chosen, Some(OutlineSelection::Session { .. })));
    run(&mut rt, "tab.open:nav.overview");
    press(&mut rt, shortcut('1'));
    assert_eq!(selection(&rt), chosen);
}

/// Catches a field of the supervisor panel that takes the key for its text cursor, and one that
/// loses the focus as the page changes behind it.
#[test]
fn the_next_tab_key_works_in_the_supervisor_panel() {
    let (mut rt, _rx) = open("conversations", 860.0, |_| {});
    let shown = rt.state.active_conversation.clone().expect("conv-1");
    run(&mut rt, "nav.overview");
    run(&mut rt, "tab.open:nav.board:core");
    press(&mut rt, shortcut('2'));
    run(&mut rt, "supervisor.open:conv-1");
    apply(&mut rt, BackendEvent::ConversationLoaded(shown));
    click(&mut rt, "panel-conv-composer-input");
    let before = rt.state.workspace.selected_position();
    press(&mut rt, next_tab());
    assert_eq!(rt.state.workspace.selected_position(), before + 1);
    assert!(rt.state.conversation_panel.open);
    rt.paste("Two words");
    settle(&mut rt);
    assert!(on_screen(&rt, "Two words"));
}

/// Catches a server that restarts and takes with it what the operator typed on the pages.
#[test]
fn a_reset_of_the_changes_keeps_what_the_operator_typed_and_chose() {
    for parked in [false, true] {
        let (mut rt, _rx) = open("task-files-comment-box", 860.0, |_| {});
        click(&mut rt, "review-input");
        rt.paste("Why?");
        settle(&mut rt);
        let active = rt.state.active_task.as_mut().expect("a task");
        active.diff_mode = DiffMode::Split;
        active.body_expanded = true;
        if parked {
            run(&mut rt, "tab.open:nav.overview");
        }
        apply(&mut rt, BackendEvent::DetailsReset);
        if parked {
            press(&mut rt, shortcut('1'));
        }
        let active = rt.state.active_task.as_ref().expect("a task");
        assert!(active.task.is_none() && active.loading);
        let kept = rt.state.diff_comments.saved().expect("valid quotes");
        let box_of = |review: &SavedReview| Some(review.draft.as_ref()?.text.clone());
        let typed: Vec<_> = kept.0.iter().filter_map(box_of).collect();
        assert_eq!(typed, ["Why?"]);
        assert_eq!(active.active_tab, Some(TaskTab::Files));
        assert_eq!(active.diff_mode, DiffMode::Split);
        assert!(active.body_expanded);

        let (mut rt, _rx) = open("run", 860.0, |state| {
            let run = state.active_run.as_mut().expect("a run");
            run.composer_input = TextEdit::new("Go on");
        });
        let detail = rt.state.loaded_run(RUN).cloned().expect("the run");
        click(&mut rt, "outline-doc-task");
        if parked {
            run(&mut rt, "tab.open:nav.overview");
        }
        apply(&mut rt, BackendEvent::DetailsReset);
        if parked {
            press(&mut rt, shortcut('1'));
        }
        assert!(rt.state.active_run.as_ref().is_some_and(|run| run.loading));
        apply(
            &mut rt,
            BackendEvent::RunLoaded {
                detail,
                append_tail: false,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
        );
        let shown = rt.state.active_run.as_ref().expect("a run");
        assert!(!shown.loading);
        assert_eq!(shown.composer_input.text, "Go on");
        assert_eq!(shown.selection, Some(OutlineSelection::Task));
    }
}
