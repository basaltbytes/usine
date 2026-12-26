//! Comments while the diff under them changes: a push, another range, another pull request.

use super::two_pages::{loaded, page_of, show};
use super::*;
use crate::state::Route;
use usine_rune_core::api::types::FilePatchView;

const NEXT_HEAD: &str = "0c5d7e9fa1b23c4d";
const WHOLE: FileChangesScope = FileChangesScope::PullRequestFiles;

/// The changes of the scene at another head, with an edit of the reducer's patch.
fn changed(state: &AppState, head: &str, edit: impl Fn(&str) -> String) -> FileChangesView {
    let mut next = changes(state);
    next.head = head.into();
    if let FilePatchView::Text { text, .. } = &mut next.files[REDUCER].patch {
        *text = edit(text);
    }
    next
}

fn without_the_last_line(patch: &str) -> String {
    patch.replace("dedup_by(", "dedup_by_key(")
}

/// Marks a comment as one that its run got.
fn mark_sent(state: &mut AppState, index: usize) {
    let review = state.review_mut().unwrap();
    review.comments[index].state = CommentState::Sent(rune::time::system_now());
    state.place_comments();
}

/// Catches a load of the files that leaves the comments on the old lines or the old commit.
#[test]
fn a_push_moves_comments_to_the_new_lines_and_the_new_commit() {
    let (mut rt, mut rx) = page(|s| {
        comment(s, (REDUCER, 115, 115), run_144(), "Why sort?");
    });
    load_task(&mut rt, 188, NEXT_HEAD);
    let asked = sent(&mut rx).into_iter().any(|command| {
        matches!(command, AppCommand::LoadPullRequestFiles { comparison, .. }
            if comparison.pull_number == 188 && comparison.head == NEXT_HEAD)
    });
    assert!(asked);
    let files = changed(&rt.state, NEXT_HEAD, add_line);
    load_files(&mut rt, 188, WHOLE, files);
    let line = rt.presented("df0.n116/line").unwrap().0;
    let row = rt.presented(&row(&rt, 0)).unwrap().0;
    assert!((line[1] + line[3] - row[1]).abs() < 1.);
    click(&mut rt, "review-send");
    let commands = sent(&mut rx);
    assert!(
        matches!(&commands[..], [AppCommand::Intervene { action: InterveneKind::Steer(body), .. }]
            if body.contains("new lines 116-116 of #188 at `0c5d7e9fa1b2`")),
        "{commands:?}"
    );
}

/// Catches a line sent to a run that goes because one attempt didn't change it, or that stays
/// after the pull request lost its lines.
#[test]
fn a_sent_line_goes_only_when_the_whole_pull_request_lost_its_lines() {
    let (mut rt, _) = page(|s| {
        let attempt = &mut task(s).attempt_changes[0];
        attempt.head = NEXT_HEAD.into();
        comment(s, (REDUCER, 117, 117), run_144(), "Use a set.");
        mark_sent(s, 0);
    });
    click(&mut rt, "pr-compare-attempt-att-run-142-1");
    let mut files = changed(&rt.state, NEXT_HEAD, without_the_last_line);
    files.base = "9c12ab00".into();
    load_files(&mut rt, 188, FileChangesScope::CommitRangeFiles, files);
    assert_eq!(texts(&rt), ["Use a set."]);
    assert!(!shows(&rt, "Use a set."));
    click(&mut rt, "pr-compare-whole-188");
    assert!(shows(&rt, "Use a set."));

    load_task(&mut rt, 188, NEXT_HEAD);
    let files = changed(&rt.state, NEXT_HEAD, without_the_last_line);
    load_files(&mut rt, 188, WHOLE, files);
    assert!(comments(&rt).is_empty());
}

/// Catches an undo that would bring back, as a comment to send, a line that a run already has.
#[test]
fn a_sent_line_goes_away_for_good() {
    let (mut rt, _) = page(|s| {
        comment(s, (REDUCER, 117, 117), run_144(), "Use a set.");
        mark_sent(s, 0);
    });
    let delete = button(&rt, "delete", 0);
    click(&mut rt, &delete);
    assert!(comments(&rt).is_empty());
    assert!(rt.find("diff-undo-delete").is_none() && rt.find("review-show-comments").is_none());
}

/// Catches a comment, a sent line, or a note under the same lines of another pull request.
#[test]
fn a_pull_request_shows_only_what_is_about_it() {
    let (mut rt, _) = page(|s| {
        crate::ui::scenes::review::note(s);
        comment(s, (REDUCER, 115, 115), run_144(), "Why sort?");
    });
    add_neighbour(&mut rt);
    switch_to(&mut rt, 189);
    click(&mut rt, "df1.n6/gutter/plus");
    type_text(&mut rt, "Is this enough?");
    press(&mut rt, Key::Enter, false);
    let keys = |rt: &Runtime<AppState>, pull: u64| -> Vec<_> {
        let task = rt.state.active_task.as_ref().unwrap();
        let annotations = task.pr_diff_states[&pull].annotations().iter();
        annotations.map(|a| a.id.to_string()).collect()
    };
    assert_eq!(keys(&rt, 189), [row(&rt, 0)]);
    assert_eq!(texts(&rt), ["Is this enough?"]);
    switch_to(&mut rt, 188);
    assert_eq!(keys(&rt, 188), ["review-note-1-0".to_owned(), row(&rt, 0)]);
}

/// Catches a quote with lines that the diff doesn't show, and a limit that is off by one.
#[test]
fn a_comment_takes_up_to_200_lines_without_a_gap() {
    let (mut rt, _) = page(|_| ());
    let mut add = |patch: String, from: u32, to: u32| {
        push(&mut rt.state, |_| patch.clone());
        let before = comments_on(&rt.state);
        comment(&mut rt.state, (REDUCER, from, to), supervisor(), "Why?");
        let draft = rt.state.review_mut().unwrap().draft.take();
        let problem = draft.and_then(|draft| draft.problem());
        (comments_on(&rt.state) - before, problem)
    };
    let long = |lines: usize| format!("@@ -0,0 +1,{lines} @@\n{}", "+line\n".repeat(lines));
    assert_eq!(add(long(201), 1, 200), (1, None));
    let too_many = Some("Select 200 lines or fewer.");
    assert_eq!(add(long(201), 1, 201), (0, too_many));
    let hunks = "@@ -0,0 +1,2 @@\n+a\n+b\n@@ -0,0 +50,2 @@\n+c\n+d\n";
    let gap = Some("Select a range without gaps in the diff.");
    assert_eq!(add(hunks.into(), 2, 50), (0, gap));
}

fn comments_on(state: &AppState) -> usize {
    let review = state.comments_on_screen();
    review.map_or(0, |review| review.comments.len())
}

/// Goes from the open list to its first comment, or opens the box in the place of it.
fn go(rt: &mut Runtime<AppState>, edits: bool) {
    if edits {
        let edit = listed(rt, "edit", 0);
        click(rt, &edit);
    } else {
        press(rt, Key::Down, false);
        press(rt, Key::Enter, false);
    }
}

/// Catches a file that stays collapsed, or that collapses again at the next load of the files,
/// after the operator went to a comment in it.
#[test]
fn going_to_a_comment_opens_its_file_until_the_operator_closes_it() {
    for edits in [false, true] {
        let (mut rt, _) = page(|s| {
            comment(s, (TEST, 6, 6), run_144(), "Is this enough?");
        });
        click(&mut rt, "diff-collapse-all-188");
        let shown = if edits {
            "review-comment-box"
        } else {
            &row(&rt, 0)
        };
        assert!(rt.find(shown).is_none());
        click(&mut rt, "review-show-comments");
        go(&mut rt, edits);
        assert!(rt.find(shown).is_some(), "edits: {edits}");
        let files = changes(&rt.state);
        load_files(&mut rt, 188, WHOLE, files);
        assert!(rt.find(shown).is_some(), "edits: {edits}");
    }
}

/// Catches a list that opens the file of a comment, or a box in it, but doesn't scroll there.
#[test]
fn a_row_of_the_list_scrolls_to_lines_outside_the_viewport() {
    for edits in [false, true] {
        let (mut rt, _) = page(|s| {
            push(s, |_| {
                let lines = (1..=300).map(|line| format!("+line {line}\n"));
                format!("@@ -0,0 +1,300 @@\n{}", lines.collect::<String>())
            });
            comment(s, (REDUCER, 290, 290), run_144(), "Why?");
        });
        let shown = if edits {
            "review-comment-box"
        } else {
            &row(&rt, 0)
        };
        assert!(rt.presented(shown).is_none());
        click(&mut rt, "review-show-comments");
        go(&mut rt, edits);
        let row = rt.presented(shown).unwrap().0;
        let viewport = rt.presented("pr-diff-viewport-188").unwrap().0;
        assert!(row[1] >= viewport[1] && row[1] + row[3] <= viewport[1] + viewport[3]);
    }
}

/// Catches an outdated comment whose failure, reason, quote, or retry the page doesn't show.
#[test]
fn an_outdated_comment_keeps_its_state_its_quote_and_its_retry() {
    let states = [
        (
            CommentState::Failed("Posting denied".into()),
            &["Couldn't send", "Posting denied"][..],
        ),
        (
            CommentState::Unconfirmed(vec![quote_of(114, 118)]),
            &["Couldn't confirm that this was sent"],
        ),
    ];
    for (state, says) in states {
        let (mut rt, mut rx) = page(|s| {
            comment(s, (REDUCER, 114, 118), run_144(), "Use a set.");
            s.review_mut().unwrap().comments[0].state = state.clone();
            push(s, without_the_last_line);
        });
        click(&mut rt, "review-show-comments");
        for text in says.iter().chain(&["Outdated", "Use a set."]) {
            assert!(shows(&rt, text), "{text}");
        }
        let quote = comments(&rt)[0].quote.text.clone();
        let last = quote.lines().last().unwrap().trim();
        let mut shown = collect_visible_text(&rt).into_iter();
        assert!(shown.any(|text| text.lines().count() == 5 && text.ends_with(last)));
        let retry = listed(&rt, "send", 0);
        click(&mut rt, &retry);
        let commands = sent(&mut rx);
        assert!(
            matches!(&commands[..], [AppCommand::Intervene { action: InterveneKind::Steer(body), .. }]
                if body.contains(&quote)),
            "{commands:?}"
        );
    }
}

/// Catches a comment that doesn't say why it can't go out once its run stopped, or that then hides
/// what came of its last send.
#[test]
fn a_comment_says_that_its_run_stopped_beside_its_last_failure() {
    let states = [
        (CommentState::Pending, None),
        (
            CommentState::Failed("Posting denied".into()),
            Some("Posting denied"),
        ),
        (
            CommentState::Unconfirmed(vec![quote_of(117, 117)]),
            Some("Couldn't confirm that this was sent"),
        ),
    ];
    for (state, failure) in states {
        let (mut rt, mut rx) = page(|s| {
            comment(s, (REDUCER, 117, 117), run_144(), "Use a set.");
            s.review_mut().unwrap().comments[0].state = state.clone();
            task(s).runs[0] = sample_run_summary("run-144", "core/implement", "Succeeded");
        });
        let explained = |rt: &Runtime<AppState>| {
            shows(rt, "implement #142 is no longer running")
                && failure.is_none_or(|failure| shows(rt, failure))
        };
        assert!(explained(&rt), "{state:?}");
        push(&mut rt.state, without_the_last_line);
        settle(&mut rt);
        click(&mut rt, "review-show-comments");
        assert!(shows(&rt, "Outdated") && explained(&rt), "{state:?}");
        let send = listed(&rt, "send", 0);
        click(&mut rt, &send);
        assert!(sent(&mut rx).is_empty());
    }
}

/// The quote of a comment on these lines of the reducer.
fn quote_of(from: u32, to: u32) -> Quote {
    let (rt, _) = page(|s| comment(s, (REDUCER, from, to), run_144(), "Why?"));
    comments(&rt)[0].quote.clone()
}

/// Catches a **+** that leaves the box on lines that are gone, because other lines have their
/// numbers now, and a choice in the menu that moves the box to these.
#[test]
fn only_the_plus_moves_a_box_to_new_lines_with_the_same_numbers() {
    let (mut rt, _) = page(|_| ());
    click(&mut rt, "df0.n117/gutter/plus");
    type_text(&mut rt, "unfinished");
    let quoted = |rt: &Runtime<AppState>| {
        let review = rt.state.comments_on_screen().unwrap();
        match &review.draft.as_ref().unwrap().target {
            DraftTarget::Lines(Ok(quote)) => quote.text.clone(),
            target => panic!("{target:?}"),
        }
    };
    let before = quoted(&rt);
    push(&mut rt.state, without_the_last_line);
    settle(&mut rt);
    click(&mut rt, "review-show-comments");
    click(&mut rt, "review-destination-button");
    press(&mut rt, Key::Down, false);
    press(&mut rt, Key::Enter, false);
    assert_eq!(quoted(&rt), before);

    rt.state.show_comment_list(false);
    settle(&mut rt);
    click(&mut rt, "df0.n117/gutter/plus");
    assert!(rt.find("review-input").is_some());
    assert_eq!(input_text(&rt), Some("unfinished"));
    assert!(quoted(&rt).contains("dedup_by_key("));
}

/// Catches an outdated comment between those whose lines the diff has.
#[test]
fn the_list_shows_outdated_comments_after_the_others_of_their_file() {
    let (mut rt, _) = page(|s| {
        for (file, line) in [(REDUCER, 115), (REDUCER, 117), (TEST, 6)] {
            comment(s, (file, line, line), run_144(), "Why?");
        }
        push(s, |patch| patch.replace("extend(incoming)", "extend(more)"));
    });
    click(&mut rt, "review-show-comments");
    let top = |index: usize| {
        let row = format!("review-listed-{}", comments(&rt)[index].id);
        rt.presented(&row).unwrap().0[1]
    };
    assert!(top(1) < top(0) && top(0) < top(2));
}

/// Catches a comment that moves to lines with a gap between them.
#[test]
fn a_comment_does_not_move_to_lines_of_two_hunks() {
    let (rt, _) = page(|s| {
        push(s, |_| "@@ -0,0 +1,2 @@\n+first\n+second\n".into());
        comment(s, (REDUCER, 1, 2), run_144(), "Why?");
        push(s, |_| {
            "@@ -0,0 +5,1 @@\n+first\n@@ -0,0 +50,1 @@\n+second\n".into()
        });
    });
    let range = &comments(&rt)[0].quote.range;
    assert_eq!((range.from, range.to), (1, 2));
    assert!(rt.find(&row(&rt, 0)).is_none());
}

/// Catches a comment on a commit that no message can name, a save that leaves out a comment that it
/// can't write, so that the disk loses it, and a message that goes out without the save.
#[test]
fn a_head_that_is_no_commit_takes_no_comment_and_replaces_no_file() {
    const NO_COMMIT: &str = "abc1234";
    let (mut rt, mut rx) = page(|s| {
        comment(s, (REDUCER, 115, 115), run_144(), "Why sort?");
    });
    saved(&mut rx);
    load_task(&mut rt, 188, NO_COMMIT);
    let files = changed(&rt.state, NO_COMMIT, str::to_owned);
    load_files(&mut rt, 188, WHOLE, files);
    click(&mut rt, "df0.n117/gutter/plus");
    assert!(shows(&rt, "The commit for these lines is unavailable."));
    assert_eq!(saved(&mut rx), None);
    assert_eq!(rt.state.toast_count(), 1);
    assert_eq!(texts(&rt), ["Why sort?"]);
    press_send(&mut rt);
    let commands = sent(&mut rx);
    assert!(
        !commands
            .iter()
            .any(|command| matches!(command, AppCommand::Intervene { .. })),
        "{commands:?}"
    );
    assert!(matches!(comments(&rt)[0].state, CommentState::Failed(_)));
    assert!(shows(&rt, "Retry"));
}

/// Catches a diff that shows files it already had without the comments on their lines.
#[test]
fn comments_show_on_a_diff_that_fills_without_a_read() {
    for parked in [false, true] {
        let (mut rt, _) = page(|s| {
            comment(s, (REDUCER, 115, 115), run_144(), "Why sort?");
        });
        let first = loaded(142, task(&mut rt.state).clone());
        load_task(&mut rt, 188, NEXT_HEAD);
        let files = changed(&rt.state, NEXT_HEAD, add_line);
        load_files(&mut rt, 188, WHOLE, files);
        assert_eq!(comments(&rt)[0].quote.range.from, 116);
        if parked {
            show(&mut rt, Route::Overview);
        }
        apply(&mut rt, first);
        if parked {
            show(&mut rt, page_of(142));
        }
        assert_eq!(comments(&rt)[0].quote.range.from, 115, "parked: {parked}");
        let line = rt.presented("df0.n115/line").unwrap().0;
        let row = rt.presented(&row(&rt, 0)).unwrap().0;
        assert!((line[1] + line[3] - row[1]).abs() < 1.);
    }
}
