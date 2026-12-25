//! The box in which the operator writes a comment: what keeps its text, and what takes it.

use super::*;

const LAST_ADDED: &str = "dedup_by(";

/// Types `text` in a new box for one line, and takes the focus away from it.
fn draft(rt: &mut Runtime<AppState>, line: &str, text: &str) {
    click(rt, &format!("{line}/gutter/plus"));
    type_text(rt, text);
    rt.update(|_, tx| tx.focus("pr-diff-viewport-188", false));
    settle(rt);
}

/// Catches the send key in the box when it only adds the comment, or when the box keeps it.
#[test]
fn the_send_key_in_the_box_adds_its_comment_and_sends_it() {
    let (mut rt, mut rx) = page(|s| {
        s.conversation_status = None;
        comment(s, (REDUCER, 115, 115), run_144(), "Why sort?");
    });
    click(&mut rt, "df0.n117/gutter/plus");
    type_text(&mut rt, "Faster?");
    press(&mut rt, Key::Enter, true);
    let commands = sent(&mut rx);
    assert!(
        matches!(&commands[..], [AppCommand::Intervene { action: InterveneKind::Steer(body), .. }]
            if body.contains("Why sort?") && body.ends_with("Faster?")),
        "{commands:?}"
    );
    assert_eq!(input_text(&rt), None);
}

/// Catches text that goes out while the operator still writes it, and text that no control leads
/// back to because its lines are gone.
#[test]
fn the_send_key_outside_the_box_leaves_its_text_and_shows_it() {
    let (mut rt, mut rx) = page(|_| ());
    draft(&mut rt, "df0.n117", "unfinished");
    push(&mut rt.state, |patch| {
        patch.replace(LAST_ADDED, "dedup_by_key(")
    });
    settle(&mut rt);
    assert!(rt.find("review-input").is_none());
    assert!(rt.find("review-show-comments").is_some());

    press_send(&mut rt);
    assert!(sent(&mut rx).is_empty() && comments(&rt).is_empty());
    assert_eq!(input_text(&rt), Some("unfinished"));
    assert!(rt.find("review-comments-list").is_some() && shows(&rt, "Outdated"));
    type_text(&mut rt, " thought");
    assert_eq!(input_text(&rt), Some("unfinished thought"));

    rt.state.show_comment_list(false);
    comment_beside_the_box(&mut rt.state);
    settle(&mut rt);
    press_send(&mut rt);
    assert_eq!(sent(&mut rx).len(), 1);
    assert_eq!(input_text(&rt), Some("unfinished thought"));
}

/// Puts a comment on line 115 without the open box, which has text already.
fn comment_beside_the_box(state: &mut AppState) {
    let draft = state.review_mut().unwrap().draft.take();
    comment(state, (REDUCER, 115, 115), run_144(), "Why sort?");
    state.review_mut().unwrap().draft = draft;
    state.place_comments();
}

/// Catches a selection that can't have a comment, but can after a restart.
#[test]
fn a_restart_keeps_the_text_and_the_problem_of_refused_lines() {
    let long = |state: &mut AppState| {
        push(state, |_| {
            format!("@@ -0,0 +117,201 @@\n{}", "+line\n".repeat(201))
        });
    };
    let (mut rt, mut rx) = page(|_| ());
    long(&mut rt.state);
    select(&mut rt.state, REDUCER, 117, 317);
    rt.state.open_comment_box(supervisor());
    *rt.state.comment_input().unwrap() = TextEdit::new("Why?");
    rt.state.save_comments();

    let (mut rt, mut rx) = restarted(saved(&mut rx));
    long(&mut rt.state);
    settle(&mut rt);
    press_send(&mut rt);
    rt.update(|s, tx| {
        s.run_command(ids::DIFF_ADD_COMMENT, tx);
    });
    assert!(sent(&mut rx).is_empty() && comments(&rt).is_empty());
    assert_eq!(input_text(&rt), Some("Why?"));
    rt.update(|s, tx| assert!(s.reveal_box(tx)));
    settle(&mut rt);
    assert!(shows(&rt, "Select 200 lines or fewer."));

    select(&mut rt.state, REDUCER, 118, 317);
    assert!(rt.state.open_comment_box(supervisor()));
    assert!(rt.state.add_comment());
    assert_eq!(comments(&rt)[0].quote.text.lines().count(), 200);
}

/// Catches an edit or a new box on one pull request that takes the text of a box on another.
#[test]
fn each_pull_request_has_its_own_box() {
    let (mut rt, _) = page(|_| ());
    add_neighbour(&mut rt);
    switch_to(&mut rt, 189);
    click(&mut rt, "df0.n115/gutter/plus");
    type_text(&mut rt, "Why sort?");
    press(&mut rt, Key::Enter, false);

    switch_to(&mut rt, 188);
    draft(&mut rt, "df0.n117", "unfinished");
    switch_to(&mut rt, 189);
    let edit = button(&rt, "edit", 0);
    click(&mut rt, &edit);
    assert_eq!(input_text(&rt), Some("Why sort?"));
    click(&mut rt, "review-cancel");
    click(&mut rt, "df0.n116/gutter/plus");
    assert_eq!(input_text(&rt), Some(""));
    switch_to(&mut rt, 188);
    assert_eq!(input_text(&rt), Some("unfinished"));
}

/// Catches an edit that replaces what the operator typed, and a comment without text.
#[test]
fn a_box_with_text_stays_and_one_without_adds_nothing() {
    let (mut rt, _) = page(|s| {
        comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
    });
    draft(&mut rt, "df0.n117", "unfinished");
    let id = comments(&rt)[0].id;
    let edit = button(&rt, "edit", 0);
    click(&mut rt, &edit);
    rt.update(|s, tx| {
        s.run_command(ids::DIFF_EDIT_COMMENT.on(id), tx);
    });
    assert_eq!(input_text(&rt), Some("unfinished"));

    click(&mut rt, "review-cancel");
    click(&mut rt, "df0.n117/gutter/plus");
    type_text(&mut rt, "  ");
    press(&mut rt, Key::Enter, false);
    press(&mut rt, Key::Enter, true);
    assert_eq!(texts(&rt), ["Why sort?"]);
}

/// Catches a delete that takes along what the operator typed, which **Undo** doesn't bring back.
#[test]
fn a_comment_stays_while_the_box_holds_a_change_of_its_text() {
    let (mut rt, _) = page(|s| {
        comment(s, (REDUCER, 115, 115), supervisor(), "Original");
    });
    let edit = button(&rt, "edit", 0);
    click(&mut rt, &edit);
    type_text(&mut rt, " new text");
    click(&mut rt, "review-show-comments");
    let delete = listed(&rt, "delete", 0);
    click(&mut rt, &delete);
    let id = comments(&rt)[0].id;
    rt.update(|s, tx| {
        s.run_command(ids::DIFF_DELETE_COMMENT.on(id), tx);
    });
    assert_eq!(texts(&rt), ["Original"]);
    assert_eq!(input_text(&rt), Some("Original new text"));

    rt.state.show_comment_list(false);
    settle(&mut rt);
    click(&mut rt, "review-cancel");
    click(&mut rt, &edit);
    click(&mut rt, "review-show-comments");
    click(&mut rt, &delete);
    assert!(comments(&rt).is_empty() && input_text(&rt).is_none());
}

/// Catches a write to the disk for every key, and typed text that the disk gets too late.
#[test]
fn typed_text_is_saved_after_a_second_or_when_the_operator_leaves() {
    let (mut rt, mut rx) = page(|_| ());
    rt.poll = Some(crate::ui::live_clock::poll_live_timers);
    let typed = |rx: &mut Commands| {
        let review = saved(rx)?.0.pop()?;
        Some(review.draft?.text)
    };
    click(&mut rt, "df0.n117/gutter/plus");
    saved(&mut rx);
    type_text(&mut rt, "Half");
    rt.frame(0.5);
    assert_eq!(typed(&mut rx), None);
    rt.frame(0.6);
    assert_eq!(typed(&mut rx).as_deref(), Some("Half"));

    type_text(&mut rt, " a tho");
    assert_eq!(typed(&mut rx), None);
    click(&mut rt, "task-tab-issue");
    assert_eq!(typed(&mut rx).as_deref(), Some("Half a tho"));
}
