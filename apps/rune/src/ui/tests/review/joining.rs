//! Comments on the page of a pull request that becomes the page of its task, and on a diff that
//! fills without a read.

use super::sending::{load_review, lookup};
use super::*;
use crate::state::Route;
use usine_rune_core::api::types::FilePatchView;
use usine_rune_core::commands::TaskKey;

const NEXT_HEAD: &str = "0c5d7e9fa1b23c4d";

fn key(number: u64) -> TaskKey {
    TaskKey {
        repository: "acme/core".into(),
        number,
    }
}

fn page_of(number: u64) -> Route {
    Route::TaskDetail {
        project: "core".into(),
        repository: "acme/core".into(),
        number,
    }
}

fn go(rt: &mut Runtime<AppState>, route: Route) {
    rt.update(|state, _| open_page(state, route));
    settle(rt);
}

/// Task 142, which has #188.
fn task_142(state: &mut AppState) -> BackendEvent {
    BackendEvent::TaskLoaded {
        key: key(142),
        task: task(state).clone(),
        item: None,
        merge: None,
        etag: None,
    }
}

/// Shows #188 on a page of its own, as before it had an issue.
fn unlink(state: &mut AppState) {
    state.route = page_of(188);
    state.active_task.as_mut().unwrap().key = key(188);
    let task = task(state);
    task.number = 188;
    task.current = "acme/core#188".into();
    task.items.retain(|item| item.number == 188);
}

/// The numbers of the tasks whose comments the app asked the disk to keep.
fn saved_tasks(rx: &mut Commands) -> Vec<u64> {
    let saved = saved(rx).expect("a save").0.into_iter();
    saved.map(|review| review.key.task.number).collect()
}

/// Catches comments that vanish with the number of their page, or that the disk keeps under it.
#[test]
fn comments_on_a_pull_request_go_on_with_its_task() {
    let (mut scene, _) = page(|_| ());
    let linked = task_142(&mut scene.state);
    for reopened in [false, true] {
        let (mut rt, mut rx) = page(|s| {
            unlink(s);
            comment(s, (REDUCER, 115, 115), run_144(), "Why sort?");
        });
        click(&mut rt, "df0.n117/gutter/plus");
        type_text(&mut rt, "Half a tho");
        if reopened {
            // The page is gone, and only its comments have the old number.
            rt.state.active_task = None;
            go(&mut rt, page_of(142));
        }
        apply(&mut rt, linked.clone());
        assert_eq!(rt.state.active_task.as_ref().unwrap().key, key(142));
        assert_eq!(saved_tasks(&mut rx), [142]);
        if reopened {
            click(&mut rt, "task-tab-files");
            let files = changes(&scene.state);
            load_files(&mut rt, 188, FileChangesScope::PullRequestFiles, files);
        }
        assert_eq!(texts(&rt), ["Why sort?"]);
        assert!(shows(&rt, "Why sort?"));
        assert_eq!(input_text(&rt), Some("Half a tho"));
        assert!(rt.find("review-input").is_some());
        rt.state.cancel_comment();
        assert_eq!(rt.state.default_destination(), Some(run_144()));
    }
}

/// Catches a second box that replaces the text of the first, or that goes without a trace.
#[test]
fn two_open_boxes_on_one_pull_request_keep_both_texts() {
    let (mut rt, mut rx) = page(|s| comment(s, (REDUCER, 115, 115), run_144(), "Why sort?"));
    let linked = task_142(&mut rt.state);
    click(&mut rt, "df0.n116/gutter/plus");
    type_text(&mut rt, "On the task");
    rt.update(|state, _| {
        unlink(state);
        comment(state, (REDUCER, 115, 115), run_144(), "Faster?");
    });
    settle(&mut rt);
    click(&mut rt, "df0.n117/gutter/plus");
    type_text(&mut rt, "On the pull request");
    apply(&mut rt, linked);
    assert_eq!(input_text(&rt), Some("On the task"));
    assert_eq!(texts(&rt), ["Why sort?", "Faster?", "On the pull request"]);
    assert_eq!(saved_tasks(&mut rx), [142]);
}

/// Catches a message that waits for a conversation under the old number for good, and one that goes
/// to the conversation of the old number.
#[test]
fn a_message_to_the_supervisor_goes_out_for_the_task() {
    let (mut scene, _) = page(|_| ());
    let loaded = task_142(&mut scene.state);
    let renamed = BackendEvent::TaskRenamed {
        key: key(188),
        canonical: key(142),
    };
    for (linked, waits) in [(loaded, false), (renamed.clone(), false), (renamed, true)] {
        sends_for_the_task(linked, waits);
    }
}

/// Sends a comment before the page gets the number of its task, so that the message `waits` for the
/// conversation of #188, or after that.
fn sends_for_the_task(linked: BackendEvent, waits: bool) {
    let (mut rt, mut rx) = page(|state| {
        unlink(state);
        comment(state, (REDUCER, 115, 115), supervisor(), "Why sort?");
        let task = state.active_task.as_mut().unwrap();
        if waits {
            task.review = Default::default();
        } else {
            task.set_review(0, Some(&conversation("Asked about #188")));
        }
    });
    let mut old = 0;
    if waits {
        click(&mut rt, "review-send");
        old = lookup(&mut rx).expect("a lookup for #188");
    }
    apply(&mut rt, linked);
    let new = lookup(&mut rx).expect("a lookup for the task");
    if !waits {
        click(&mut rt, "review-send");
    }
    load_review(&mut rt, old, None);
    assert!(sent(&mut rx).is_empty());
    load_review(&mut rt, new, None);
    let sent = sent(&mut rx);
    let creates = |command: &AppCommand| match command {
        AppCommand::CreateConversation { anchor, body, .. } => {
            let anchor = serde_json::to_string(anchor).unwrap();
            anchor.contains("142") && body.contains("Why sort?")
        }
        _ => false,
    };
    assert_eq!(
        sent.iter().filter(|command| creates(command)).count(),
        1,
        "{sent:?}"
    );
}

/// Catches a diff that shows files it already had without the comments on their lines.
#[test]
fn comments_show_on_a_diff_that_fills_without_a_read() {
    for parked in [false, true] {
        let (mut rt, _) = page(|s| {
            comment(s, (REDUCER, 115, 115), run_144(), "Why sort?");
        });
        let first = task_142(&mut rt.state);
        load_task(&mut rt, 188, NEXT_HEAD);
        let mut files = changes(&rt.state);
        files.head = NEXT_HEAD.into();
        if let FilePatchView::Text { text, .. } = &mut files.files[REDUCER].patch {
            *text = add_line(text);
        }
        load_files(&mut rt, 188, FileChangesScope::PullRequestFiles, files);
        assert_eq!(comments(&rt)[0].quote.range.from, 116);
        if parked {
            go(&mut rt, Route::Overview);
        }
        apply(&mut rt, first);
        if parked {
            go(&mut rt, page_of(142));
        }
        assert_eq!(comments(&rt)[0].quote.range.from, 115, "parked: {parked}");
        let line = rt.presented("df0.n115/line").unwrap().0;
        let row = rt.presented(&row(&rt, 0)).unwrap().0;
        assert!((line[1] + line[3] - row[1]).abs() < 1.);
    }
}
