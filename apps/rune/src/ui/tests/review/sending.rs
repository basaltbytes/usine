//! What a send of comments takes along, and what each answer does.

use super::*;
use crate::state::TaskTab;
use crate::ui::scenes::computers::{claude, on_remote};
use usine_rune_core::commands::{ConversationCreateOrigin, LinkState, ThisComputer};
use usine_rune_core::config::CommentState as SavedState;

const IN_DOUBT: &str = "Couldn't confirm that this was sent";

/// A message with comments that the app doesn't know the fate of.
fn in_doubt(comment: &DiffComment) -> bool {
    matches!(comment.state, CommentState::Unconfirmed(_))
}

/// Answers a message with comments.
fn answer(rt: &mut Runtime<AppState>, request: u64, outcome: ReviewOutcome) {
    apply(rt, BackendEvent::TaskReviewSent { request, outcome });
}

fn lost() -> ReviewOutcome {
    ReviewOutcome::Unconfirmed("The connection closed.".into())
}

pub(super) fn load_review(
    rt: &mut Runtime<AppState>,
    request: u64,
    view: Option<ConversationView>,
) {
    let result = Ok(view);
    apply(rt, BackendEvent::TaskReviewLoaded { request, result });
}

/// The page of a task whose review has a conversation already.
fn page_in_conversation(setup: impl Fn(&mut AppState)) -> (Runtime<AppState>, Commands) {
    page(|s| {
        let view = conversation("Not a comment");
        s.active_task.as_mut().unwrap().set_review(0, Some(&view));
        setup(s);
    })
}

/// The messages with comments that went out: whether to the supervisor, the request, and the body.
fn messages(rx: &mut Commands) -> Vec<(bool, u64, String)> {
    let message = |command| match command {
        AppCommand::SendConversationMessage {
            review_request: Some(request),
            body,
            ..
        } => Some((true, request, body)),
        AppCommand::Intervene {
            review_request: Some(request),
            action: InterveneKind::Steer(body),
            ..
        } => Some((false, request, body)),
        _ => None,
    };
    sent(rx).into_iter().filter_map(message).collect()
}

/// The request for the conversation of the review.
pub(super) fn lookup(rx: &mut Commands) -> Option<u64> {
    let mut requests = sent(rx).into_iter().filter_map(|command| match command {
        AppCommand::LoadTaskReview { request, .. } => Some(request),
        _ => None,
    });
    requests.next_back()
}

/// Catches a message with a comment that the operator deleted, or with the old text of one that
/// the operator is changing.
#[test]
fn a_send_leaves_out_deleted_comments_and_the_one_under_edit() {
    let (mut rt, mut rx) = page_in_conversation(|s| {
        for (line, text) in [(115, "Deleted"), (116, "Edited"), (117, "Kept")] {
            comment(s, (REDUCER, line, line), supervisor(), text);
        }
    });
    let edit = button(&rt, "edit", 1);
    click(&mut rt, &edit);
    let delete = button(&rt, "delete", 0);
    click(&mut rt, &delete);
    press_send(&mut rt);
    let bodies: Vec<_> = messages(&mut rx).into_iter().map(|m| m.2).collect();
    assert_eq!(bodies.len(), 1);
    assert!(bodies[0].ends_with("\n\nKept") && !bodies[0].contains("ed\n"));
    assert_eq!(input_text(&rt), Some("Edited"));
    assert!(rt.find("diff-undo-delete").is_none());
    rt.update(|s, tx| {
        s.run_command(ids::DIFF_UNDO_DELETE, tx);
    });
    assert_eq!(texts(&rt), ["Edited", "Kept"]);
}

/// The states of the comments in each file that the app asked the disk to keep.
fn saved_states(rx: &mut Commands) -> Vec<Vec<SavedState>> {
    let commands = std::iter::from_fn(|| rx.try_recv().ok());
    let files = commands.filter_map(|command| match command {
        AppCommand::SaveReviewComments(saved) => Some(saved),
        AppCommand::SendReview(send) => Some(send.comments),
        _ => None,
    });
    let states = files.map(|file| file.0[0].comments.iter().map(|c| c.state.clone()).collect());
    states.collect()
}

/// Leaves **Files** and opens it again, which reads the conversation of the review again.
fn reopen_files(rt: &mut Runtime<AppState>) {
    click(rt, "task-tab-issue");
    click(rt, "task-tab-files");
}

/// Closes the connection to the server, and opens it again for the same member.
fn reconnect(rt: &mut Runtime<AppState>) {
    let ready = rt.state.server.clone();
    let mut restarting = ready.clone();
    restarting.phase = ServerPhase::Restarting;
    apply(rt, BackendEvent::ServerStatusChanged(restarting));
    apply(rt, BackendEvent::ServerStatusChanged(ready));
    sign_in(rt, MEMBER);
}

/// Catches a message without the save that keeps the app from sending it again after a crash, and
/// one whose save says that the next message is on its way too.
#[test]
fn a_message_takes_along_that_its_comments_are_on_their_way() {
    let (mut rt, mut rx) = page_in_conversation(|s| {
        comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
        comment(s, (REDUCER, 117, 117), run_144(), "Use a set.");
    });
    saved_states(&mut rx);
    click(&mut rt, "review-send");
    assert_eq!(
        saved_states(&mut rx),
        [
            [SavedState::Sending(vec![]), SavedState::Pending],
            [SavedState::Sending(vec![]), SavedState::Sending(vec![])]
        ]
    );
}

/// Catches a comment that the app never sent but that is in doubt, and so left out of the next
/// send, after a restart or a closed connection during the lookup of the conversation.
#[test]
fn a_comment_that_waits_for_the_conversation_is_still_unsent() {
    for restarts in [true, false] {
        let (mut rt, mut rx) = page(|s| {
            comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
            comment(s, (REDUCER, 117, 117), run_144(), "Use a set.");
        });
        reopen_files(&mut rt);
        saved(&mut rx);
        click(&mut rt, "review-send");
        let mut commands: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        let Some(AppCommand::SendReview(guidance)) = commands.pop() else {
            panic!("expected the message to the run")
        };
        assert!(commands.is_empty());
        let states = guidance.comments.0[0].comments.iter().map(|c| &c.state);
        assert!(states.eq([&SavedState::Pending, &SavedState::Sending(vec![])]));
        let going = collect_visible_text(&rt);
        assert_eq!(going.iter().filter(|text| *text == "Sending…").count(), 2);

        answer(&mut rt, guidance.request, ReviewOutcome::Accepted);
        let file = saved(&mut rx).unwrap();
        if restarts {
            (rt, rx) = restarted(Some(file));
            reopen_files(&mut rt);
        } else {
            reconnect(&mut rt);
            rt.state.active_task.as_mut().unwrap().active_tab = Some(TaskTab::Files);
            reopen_files(&mut rt);
        }
        assert_eq!(comments(&rt)[0].state, CommentState::Pending);
        let request = lookup(&mut rx).unwrap();
        load_review(&mut rt, request, None);
        press_send(&mut rt);
        let commands = sent(&mut rx);
        let [AppCommand::CreateConversation { body, .. }] = &commands[..] else {
            panic!("expected one message, to the supervisor: {commands:?}")
        };
        assert!(body.ends_with("Why sort?") && !body.contains("Use a set."));
    }
}

/// Catches a **Retry** that makes the app forget that the first message can have arrived: the
/// comment would go out again in bulk, or although the conversation has it.
#[test]
fn a_retry_that_waits_for_the_conversation_stays_in_doubt() {
    /// The page after a lost message, a failed lookup, and **Retry**. Returns the request of the
    /// new lookup and the body of the lost message too.
    fn retried() -> (Runtime<AppState>, Commands, u64, String) {
        let (mut rt, mut rx) = page(|s| {
            comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
        });
        click(&mut rt, "review-send");
        let commands = sent(&mut rx);
        let [AppCommand::CreateConversation { body, origin, .. }] = &commands[..] else {
            panic!("{commands:?}")
        };
        let ConversationCreateOrigin::TaskReview(request) = origin else {
            panic!("{origin:?}")
        };
        answer(&mut rt, *request, lost());
        let request = lookup(&mut rx).unwrap();
        fail_lookup(&mut rt, request);
        let retry = button(&rt, "send", 0);
        click(&mut rt, &retry);
        assert!(shows(&rt, "Sending…"));
        let file = rt.state.diff_comments.saved().unwrap();
        let state = &file.0[0].comments[0].state;
        assert!(matches!(state, SavedState::Unconfirmed(_)), "{state:?}");
        let request = lookup(&mut rx).unwrap();
        (rt, rx, request, body.clone())
    }
    fn fail_lookup(rt: &mut Runtime<AppState>, request: u64) {
        let result = Err("Busy".into());
        apply(rt, BackendEvent::TaskReviewLoaded { request, result });
    }

    let (mut rt, mut rx, request, body) = retried();
    load_review(&mut rt, request, Some(conversation(&body)));
    assert!(comments(&rt).is_empty() && sent(&mut rx).iter().all(|c| !is_message(c)));
    assert!(!rt.state.review_plan().sending);

    let (mut rt, mut rx, request, _) = retried();
    load_review(&mut rt, request, None);
    assert_eq!(sent(&mut rx).iter().filter(|c| is_message(c)).count(), 1);

    let (mut rt, mut rx, request, _) = retried();
    fail_lookup(&mut rt, request);
    assert!(in_doubt(&comments(&rt)[0]));
    assert_eq!(rt.state.toast_count(), 1);
    press_send(&mut rt);
    assert!(sent(&mut rx).is_empty());

    let (mut rt, ..) = retried();
    reconnect(&mut rt);
    assert!(in_doubt(&comments(&rt)[0]));
}

fn is_message(command: &AppCommand) -> bool {
    matches!(
        command,
        AppCommand::CreateConversation { .. } | AppCommand::SendConversationMessage { .. }
    )
}

/// Catches a refused **Retry** that makes a comment in doubt go out again in bulk, or that says
/// nothing.
#[test]
fn a_refused_retry_leaves_a_comment_in_doubt() {
    let (mut rt, mut rx) = page(|s| {
        comment(s, (REDUCER, 117, 117), run_144(), "Use a set.");
    });
    click(&mut rt, "review-send");
    let request = messages(&mut rx)[0].1;
    answer(&mut rt, request, lost());
    let retry = button(&rt, "send", 0);
    click(&mut rt, &retry);
    let request = messages(&mut rx)[0].1;
    answer(&mut rt, request, ReviewOutcome::Refused("Denied".into()));
    assert!(in_doubt(&comments(&rt)[0]));
    assert_eq!(rt.state.toast_count(), 1);
    press_send(&mut rt);
    assert_eq!(messages(&mut rx), []);
}

/// Catches two messages on their way to the same reader, which can arrive out of order, and a
/// reader that waits for a message to another one.
#[test]
fn each_reader_gets_one_message_at_a_time() {
    let (mut rt, mut rx) = page_in_conversation(|s| {
        comment(s, (REDUCER, 115, 115), supervisor(), "First");
    });
    click(&mut rt, "review-send");
    let first = messages(&mut rx)[0].1;
    comment(&mut rt.state, (REDUCER, 116, 116), supervisor(), "Second");
    comment(&mut rt.state, (REDUCER, 117, 117), run_144(), "Third");
    settle(&mut rt);
    press_send(&mut rt);
    click(&mut rt, "review-send");
    let second = button(&rt, "send", 1);
    click(&mut rt, &second);
    rt.update(|state, tx| {
        let task = state.active_task.as_mut().unwrap();
        let diff = task.pr_diff_states.get_mut(&188).unwrap();
        diff.scroll_to_line(TEST, LineRef::new(Side::New, 6), tx);
    });
    settle(&mut rt);
    click(&mut rt, "df1.n6/gutter/plus");
    type_text(&mut rt, "Sixth");
    press(&mut rt, Key::Enter, true);
    assert_eq!(messages(&mut rx), []);
    assert_eq!(texts(&rt), ["First", "Second", "Third", "Sixth"]);

    add_neighbour(&mut rt);
    switch_to(&mut rt, 189);
    select_on(&mut rt.state, 189, 115);
    for (to, text) in [(supervisor(), "Fourth"), (run_144(), "Fifth")] {
        assert!(rt.state.open_comment_box(to));
        *rt.state.comment_input().unwrap() = TextEdit::new(text);
        assert!(rt.state.add_comment());
    }
    settle(&mut rt);
    assert!(shows(&rt, "Send to implement #142 (1)"));
    click(&mut rt, "review-send");
    let [(false, _, body)] = &messages(&mut rx)[..] else {
        panic!("expected one message, to the run")
    };
    assert!(body.ends_with("Fifth"));

    answer(&mut rt, first, ReviewOutcome::Refused("Busy".into()));
    let fourth = button(&rt, "send", 0);
    click(&mut rt, &fourth);
    let [(true, _, body)] = &messages(&mut rx)[..] else {
        panic!("expected one message, to the supervisor")
    };
    assert!(body.ends_with("Fourth"));
}

fn select_on(state: &mut AppState, pull: u64, line: u32) {
    let task = state.active_task.as_mut().unwrap();
    let diff = task.pr_diff_states.get_mut(&pull).unwrap();
    diff.set_selection(Some(rune_kit::diff::LineRange {
        file: REDUCER,
        start: LineRef::new(Side::New, line),
        end: LineRef::new(Side::New, line),
    }));
}

/// Catches an answer that settles another message, and a row that goes before its note is there.
#[test]
fn an_answer_settles_its_own_message_and_a_row_waits_for_its_note() {
    let (mut rt, mut rx) = page_in_conversation(|s| {
        comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
        comment(s, (REDUCER, 117, 117), run_144(), "Use a set.");
    });
    click(&mut rt, "review-send");
    let [(true, question, body), (false, guidance, _)] = &messages(&mut rx)[..] else {
        panic!("expected two messages")
    };
    answer(
        &mut rt,
        guidance + 100,
        ReviewOutcome::Refused("Late".into()),
    );
    answer(&mut rt, *guidance, ReviewOutcome::Refused("Stopped".into()));
    let state = |rt: &Runtime<AppState>, index: usize| comments(rt)[index].state.clone();
    assert_eq!(state(&rt, 0), CommentState::Sending(vec![]));
    assert_eq!(state(&rt, 1), CommentState::Failed("Stopped".into()));

    answer(&mut rt, *question, ReviewOutcome::Accepted);
    assert_eq!(texts(&rt), ["Why sort?", "Use a set."]);
    let request = lookup(&mut rx).unwrap();
    load_review(&mut rt, request, Some(conversation(body)));
    assert_eq!(texts(&rt), ["Use a set."]);
    assert!(rt.find("review-note-1-0").is_some());
}

/// Catches a failure that nobody sees because the operator went to another tab.
#[test]
fn a_failure_after_the_operator_left_the_page_shows_a_toast() {
    let denied = ReviewOutcome::Refused("Denied".into());
    for (outcome, refused) in [(denied, true), (lost(), false)] {
        let (mut rt, mut rx) = page_in_conversation(|s| {
            comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
        });
        click(&mut rt, "review-send");
        let request = messages(&mut rx)[0].1;
        click(&mut rt, "task-tab-issue");
        answer(&mut rt, request, outcome);
        assert_eq!(rt.state.toast_count(), 1);
        click(&mut rt, "task-tab-files");
        let comment = &comments(&rt)[0];
        if refused {
            assert_eq!(comment.state, CommentState::Failed("Denied".into()));
        } else {
            assert!(in_doubt(comment));
        }
    }
}

/// Catches a comment that the app sends a second time on its own after a lost answer, and one that
/// the operator can send twice while the app still reads whether it arrived.
#[test]
fn after_a_lost_answer_only_the_operator_sends_a_comment_again() {
    let (mut rt, mut rx) = page_in_conversation(|s| {
        comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
        comment(s, (REDUCER, 117, 117), run_144(), "Use a set.");
    });
    click(&mut rt, "review-send");
    let going = messages(&mut rx);
    answer(&mut rt, going[1].1, lost());
    answer(&mut rt, going[0].1, lost());
    let request = lookup(&mut rx).unwrap();
    let doubts = collect_visible_text(&rt);
    let doubts = doubts.iter().filter(|text| *text == IN_DOUBT);
    assert_eq!(doubts.count(), 2);
    press_send(&mut rt);
    let [question, guidance] = [0, 1].map(|index| button(&rt, "send", index));
    click(&mut rt, &question);
    assert_eq!(messages(&mut rx), []);
    click(&mut rt, &guidance);
    assert_eq!(messages(&mut rx).len(), 1);

    load_review(&mut rt, request, Some(conversation("Something else")));
    assert_eq!(texts(&rt), ["Why sort?", "Use a set."]);
    click(&mut rt, &question);
    assert_eq!(messages(&mut rx)[0].2, going[0].2);
}

/// Catches an edit that changes nothing but makes a comment in doubt go out again in bulk.
#[test]
fn saving_an_edit_without_a_change_leaves_a_comment_in_doubt() {
    for sends in [false, true] {
        let (mut rt, mut rx) = page_in_conversation(|s| {
            comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
        });
        click(&mut rt, "review-send");
        let request = messages(&mut rx)[0].1;
        answer(&mut rt, request, lost());
        let edit = button(&rt, "edit", 0);
        for typed in ["", " "] {
            click(&mut rt, &edit);
            type_text(&mut rt, typed);
            press(&mut rt, Key::Enter, sends);
            press_send(&mut rt);
            assert_eq!(messages(&mut rx), []);
            assert!(in_doubt(&comments(&rt)[0]) && input_text(&rt).is_none());
        }
        click(&mut rt, &edit);
        type_text(&mut rt, " Really?");
        press(&mut rt, Key::Enter, sends);
        press_send(&mut rt);
        let [(true, _, body)] = &messages(&mut rx)[..] else {
            panic!("expected the changed comment")
        };
        assert!(body.ends_with("Why sort? Really?"));
    }
}

/// Catches a comment that goes because the conversation has the same words, although it still waits
/// or was for a run.
#[test]
fn a_note_confirms_no_comment_that_waits_or_that_a_run_got() {
    let (mut rt, mut rx) = page_in_conversation(|s| {
        comment(s, (REDUCER, 117, 117), run_144(), "Faster?");
    });
    click(&mut rt, "review-send");
    let (_, request, body) = messages(&mut rx).remove(0);
    answer(&mut rt, request, lost());
    comment(&mut rt.state, (REDUCER, 117, 117), supervisor(), "Faster?");
    load_review(&mut rt, 0, Some(conversation(&body)));
    assert!(rt.find("review-note-1-0").is_some());
    assert_eq!(texts(&rt), ["Faster?", "Faster?"]);
}

/// Catches a comment that no later read of the conversation confirms, because a push moved its
/// lines after the message went out, and one that goes without a note in its place.
#[test]
fn a_comment_that_moved_goes_once_the_conversation_has_the_original() {
    let (mut rt, mut rx) = page_in_conversation(|s| {
        comment(s, (REDUCER, 117, 117), supervisor(), "Faster?");
    });
    click(&mut rt, "review-send");
    let (_, request, body) = messages(&mut rx).remove(0);
    answer(&mut rt, request, lost());
    let request = lookup(&mut rx).unwrap();
    load_review(&mut rt, request, Some(conversation("Something else")));
    push(&mut rt.state, add_line);
    let written = rt.state.diff_comments.saved().unwrap();
    assert_eq!(comments(&rt)[0].quote.range.from, 118);

    let (mut restarted, _) = restarted(Some(written));
    push(&mut restarted.state, add_line);
    for (rt, request) in [(&mut rt, request), (&mut restarted, 0)] {
        assert_eq!(texts(rt), ["Faster?"]);
        load_review(rt, request, Some(conversation(&body)));
        assert!(comments(rt).is_empty());
        let line = rt.presented("df0.n118/line").unwrap().0;
        let note = rt.presented("review-note-1-0").unwrap().0;
        assert!((line[1] + line[3] - note[1]).abs() < 1.);
        click(rt, "review-note-1-0");
        assert!(rt.find("review-answer").is_some());
        let place = "src/state/transcript_reducer.rs · new lines 118–118";
        assert!(shows(rt, place));
    }
}

/// The page after a lost message, a push that moves its lines, and **Retry**. Returns the body of
/// the lost message, and the request and the body of the new one.
fn retried_after_a_push() -> (Runtime<AppState>, Commands, String, u64, String) {
    let (mut rt, mut rx) = page_in_conversation(|s| {
        comment(s, (REDUCER, 117, 117), supervisor(), "Faster?");
    });
    click(&mut rt, "review-send");
    let (_, request, first) = messages(&mut rx).remove(0);
    answer(&mut rt, request, lost());
    let request = lookup(&mut rx).unwrap();
    load_review(&mut rt, request, Some(conversation("Something else")));
    push(&mut rt.state, add_line);
    settle(&mut rt);
    let retry = button(&rt, "send", 0);
    click(&mut rt, &retry);
    let (_, request, second) = messages(&mut rx).remove(0);
    assert!(first.contains("new lines 117-117") && second.contains("new lines 118-118"));
    (rt, rx, first, request, second)
}

/// Catches a **Retry** after a push that makes the app forget the quote of one of the messages: the
/// comment would stay beside its note, and could go out again.
#[test]
fn the_note_of_either_message_replaces_a_comment_that_was_sent_again() {
    #[derive(Clone, Copy, Debug)]
    enum End {
        Lost,
        LostThenRestarted,
        Disconnected,
        Restarted,
    }
    for end in [
        End::Lost,
        End::LostThenRestarted,
        End::Disconnected,
        End::Restarted,
    ] {
        for second_arrived in [false, true] {
            let (mut rt, mut rx, first, request, second) = retried_after_a_push();
            match end {
                End::Lost | End::LostThenRestarted => answer(&mut rt, request, lost()),
                End::Disconnected => {
                    reconnect(&mut rt);
                    rt.state.active_task.as_mut().unwrap().active_tab = Some(TaskTab::Files);
                    reopen_files(&mut rt);
                }
                End::Restarted => {}
            }
            if matches!(end, End::LostThenRestarted | End::Restarted) {
                let mut file = rt.state.diff_comments.saved().unwrap();
                let state = &mut file.0[0].comments[0];
                // The actor does this when it reads the file at the start.
                if matches!(state.state, SavedState::Sending(_)) {
                    state.state = state.state.unconfirmed(&state.quote);
                }
                (rt, rx) = restarted(Some(file));
                push(&mut rt.state, add_line);
                reopen_files(&mut rt);
            }
            assert!(in_doubt(&comments(&rt)[0]), "{end:?}");
            let request = lookup(&mut rx).unwrap();
            let arrived = if second_arrived { &second } else { &first };
            load_review(&mut rt, request, Some(conversation(arrived)));
            let left = comments(&rt).len();
            assert_eq!(left, 0, "{end:?}, second arrived: {second_arrived}");
            assert!(rt.find("review-note-1-0").is_some());
        }
    }
}

/// Catches a refused **Retry** that puts a comment back beside its note, because the conversation
/// loaded while the retry was on its way.
#[test]
fn a_refused_retry_leaves_no_comment_that_the_conversation_has() {
    let (mut rt, mut rx, first, retry, _) = retried_after_a_push();
    reopen_files(&mut rt);
    let request = lookup(&mut rx).unwrap();
    load_review(&mut rt, request, Some(conversation(&first)));
    assert_eq!(texts(&rt), ["Faster?"]);
    answer(&mut rt, retry, ReviewOutcome::Refused("Denied".into()));
    assert!(comments(&rt).is_empty());
    assert!(rt.find("review-note-1-0").is_some());
}

/// Catches an **Undo** that puts a comment back beside its note, where **Retry** would send it again,
/// because the conversation loaded while the comment was deleted.
#[test]
fn undo_brings_back_no_comment_that_the_conversation_has() {
    /// What is saved after **Delete**, the conversation `view`, and **Undo**.
    fn left(
        (mut rt, mut rx): (Runtime<AppState>, Commands),
        request: u64,
        view: ConversationView,
    ) -> usize {
        answer(&mut rt, request, lost());
        let delete = button(&rt, "delete", 0);
        click(&mut rt, &delete);
        let request = lookup(&mut rx).unwrap();
        load_review(&mut rt, request, Some(view));
        assert!(comments(&rt).is_empty() && rt.find("review-note-1-0").is_some());
        rt.update(|s, tx| assert!(s.run_command(ids::DIFF_UNDO_DELETE, tx)));
        let file = saved(&mut rx).unwrap();
        let written = file.0.iter().map(|review| review.comments.len()).sum();
        assert_eq!(comments(&rt).len(), written);
        written
    }
    let sent_once = || {
        let (mut rt, mut rx) = page_in_conversation(|s| {
            comment(s, (REDUCER, 117, 117), supervisor(), "Faster?");
        });
        click(&mut rt, "review-send");
        let (_, request, body) = messages(&mut rx).remove(0);
        ((rt, rx), request, body)
    };
    let (page, request, body) = sent_once();
    assert_eq!(left(page, request, conversation(&body)), 0);

    for second_arrived in [false, true] {
        let (rt, rx, first, request, second) = retried_after_a_push();
        let arrived = if second_arrived { second } else { first };
        assert_eq!(left((rt, rx), request, conversation(&arrived)), 0);
    }

    let (page, request, body) = sent_once();
    let mut from_somebody_else = conversation(&body);
    from_somebody_else.turns[0].member.id = MEMBER + 1;
    assert_eq!(left(page, request, from_somebody_else), 1);
}

/// Catches a comment in doubt that goes because the conversation has a similar one, and one that
/// stays because its lines moved while the message was on its way.
#[test]
fn only_its_own_note_confirms_a_comment() {
    /// What is left after the conversation arrives that `held` makes of the lost message.
    fn left(held: impl Fn(&str) -> ConversationView) -> usize {
        let (mut rt, mut rx) = page_in_conversation(|s| {
            comment(s, (REDUCER, 117, 117), supervisor(), "Faster?");
        });
        click(&mut rt, "review-send");
        let (_, request, body) = messages(&mut rx).remove(0);
        push(&mut rt.state, add_line);
        settle(&mut rt);
        answer(&mut rt, request, lost());
        let request = lookup(&mut rx).unwrap();
        assert_eq!(comments(&rt)[0].quote.range.from, 118);
        load_review(&mut rt, request, Some(held(&body)));
        comments(&rt).len()
    }
    assert_eq!(left(conversation), 0);
    for (part, other) in [
        ("Faster?", "Slower?"),
        ("dedup_by", "dedup_by_key"),
        ("lines 117-117", "lines 116-116"),
        ("#188", "#189"),
        ("a91f4c82d1b2", "0123456789ab"),
    ] {
        let kept = left(|body| {
            assert!(body.contains(part));
            conversation(&body.replace(part, other))
        });
        assert_eq!(kept, 1, "{other}");
    }
    let from_somebody_else = |body: &str| {
        let mut view = conversation(body);
        view.turns[0].member.id = MEMBER + 1;
        view
    };
    assert_eq!(left(from_somebody_else), 1);
}

/// Catches a box that closes, or that edits a comment that is gone, when the original arrives.
#[test]
fn changed_text_stays_in_the_box_once_the_original_arrived() {
    for (typed, left) in [(" Really?", Some("Why sort? Really?")), ("", None)] {
        let (mut rt, mut rx) = page_in_conversation(|s| {
            comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
        });
        click(&mut rt, "review-send");
        let (_, request, body) = messages(&mut rx).remove(0);
        answer(&mut rt, request, lost());
        let request = lookup(&mut rx).unwrap();
        let edit = button(&rt, "edit", 0);
        click(&mut rt, &edit);
        type_text(&mut rt, typed);
        load_review(&mut rt, request, Some(conversation(&body)));
        assert!(comments(&rt).is_empty());
        assert_eq!(input_text(&rt), left);
        assert_eq!(rt.find("review-input").is_some(), left.is_some());
        if let Some(text) = left {
            press(&mut rt, Key::Enter, false);
            assert_eq!(texts(&rt), [text]);
            assert_eq!(comments(&rt)[0].quote.range.from, 115);
        }
    }
}

/// Catches a comment that can't go to a review's conversation on the instance while this computer,
/// where only new conversations start, waits for its first connection.
#[test]
fn a_reply_to_a_review_does_not_wait_for_this_computer() {
    let await_connection = |s: &mut AppState| {
        on_remote(s, true, vec![claude()]);
        s.server.url = Some("https://usine.example.com".into());
        s.identify_author(Some(MEMBER));
        s.on_computers_loaded(Ok(Vec::new()));
        let mut this = s.computers.this.clone();
        this.link = LinkState::Disconnected;
        s.on_this_computer_changed(this);
        assert!(s.awaits_first_connection());
        comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
    };
    let (mut rt, mut rx) = page_in_conversation(await_connection);
    press_send(&mut rt);
    let sent_to_supervisor: Vec<_> = messages(&mut rx).into_iter().map(|m| m.0).collect();
    assert_eq!(sent_to_supervisor, [true]);

    // The app finds the conversation only when it looks for it.
    let (mut rt, mut rx) = page(await_connection);
    reopen_files(&mut rt);
    press_send(&mut rt);
    let request = lookup(&mut rx).unwrap();
    load_review(&mut rt, request, Some(conversation("Not a comment")));
    assert_eq!(messages(&mut rx).len(), 1);

    // A review without one would start it.
    let (mut rt, _rx) = page(await_connection);
    rt.state.active_task.as_mut().unwrap().set_review(0, None);
    assert!(!rt.state.diff_destinations().contains(&supervisor()));
}

/// Catches a review that starts on the instance although the member runs conversations on this
/// computer, also when the computer changes while the app looks for the conversation of the review.
#[test]
fn a_review_starts_on_this_computer_once_that_can_take_it() {
    let (mut rt, mut rx) = page(|s| {
        on_remote(s, true, vec![claude()]);
        s.server.url = Some("https://usine.example.com".into());
        s.identify_author(Some(MEMBER));
        comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
    });
    let checked = rt.state.computers.this.clone();
    let mut unchecked = checked.clone();
    unchecked.check.reports = None;

    let mut look_up = |rt: &mut Runtime<AppState>, this: ThisComputer| {
        reopen_files(rt);
        press_send(rt);
        let request = lookup(&mut rx).unwrap();
        apply(rt, BackendEvent::ThisComputerChanged(this));
        load_review(rt, request, None);
        let started = sent(&mut rx).into_iter().find_map(|command| match command {
            AppCommand::CreateConversation { place, .. } => Some(place),
            _ => None,
        });
        apply(rt, BackendEvent::ThisComputerChanged(checked.clone()));
        started
    };
    assert_eq!(look_up(&mut rt, unchecked), None);
    assert!(shows(&rt, "This computer can't take the message yet."));
    let place = look_up(&mut rt, checked.clone()).unwrap().unwrap();
    assert_eq!(place.computer(), Some("laptop"));
}
