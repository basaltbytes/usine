use super::*;
use crate::state::PrFilesKey;
use crate::ui::scenes::review::conversation;
use rune_kit::diff::{LineRange, LineRef, Side};
use usine_rune_core::api::types::{FileChangesScope, FileChangesView};

/// The comparison of the whole pull request `number`.
fn whole(number: u64, changes: &FileChangesView) -> PrFilesKey {
    let scope = FileChangesScope::PullRequestFiles;
    (number, scope, changes.base.clone(), changes.head.clone())
}

fn settle(rt: &mut Runtime<AppState>) {
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

#[test]
fn question_is_below_last_selected_line_and_moves_without_losing_text() {
    let (mut rt, _) = build_scene_runtime("task-files-question-box");
    let line = rt.presented("df0.n117/line").unwrap().0;
    let input = rt.presented("review-question").unwrap().0;
    assert!((line[1] + line[3] - input[1]).abs() < 1.);
    click(&mut rt, "review-input");
    rt.key(Key::Text("Why?".into()).into());
    rt.key(Key::Escape.into());
    settle(&mut rt);
    click(&mut rt, "df0.o115/gutter/plus");
    let task = rt.state.active_task.as_ref().unwrap();
    assert_eq!(task.review.input().unwrap().text, "Why?");
    assert_eq!(
        task.review.selection().unwrap().unwrap().range.side,
        Side::Old
    );
    assert_eq!(
        rt.elements()
            .iter()
            .filter(|e| e.key.as_deref() == Some("review-question"))
            .count(),
        1
    );
    click(&mut rt, "review-cancel");
    assert!(rt.find("review-input").is_none());
    click(&mut rt, "df0.n115/gutter/plus");
    rt.key(Key::Escape.into());
    settle(&mut rt);
    assert!(rt.find("review-input").is_none());
}

#[test]
fn single_row_note_opens_answer_and_closes_on_escape_or_outside_press() {
    let (mut rt, _) = build_scene_runtime("task-files-note");
    let note = rt.presented("review-note-1").unwrap().0;
    assert_eq!(note[3], 34.);
    click(&mut rt, "review-note-1");
    assert!(
        collect_visible_text(&rt)
            .iter()
            .any(|t| t.contains("two batches can overlap"))
    );
    let answer = rt.presented("review-answer").unwrap().0;
    assert!(answer[3] > 0. && answer[3] <= 320.);
    rt.key(Key::Escape.into());
    settle(&mut rt);
    assert!(rt.find("review-open-conversation").is_none());
    click(&mut rt, "review-note-1");
    rt.pointer_down(20., 20.);
    rt.pointer_up(20., 20.);
    settle(&mut rt);
    assert!(rt.find("review-open-conversation").is_none());
}

#[test]
fn note_popover_opens_the_task_review_conversation() {
    let (mut rt, mut rx) = build_scene_runtime("task-files-note-popover");
    assert!(
        collect_visible_text(&rt)
            .iter()
            .any(|t| t == "Open conversation")
    );
    click(&mut rt, "review-open-conversation");
    assert!(
        std::iter::from_fn(|| rx.try_recv().ok())
            .any(|cmd| matches!(cmd, AppCommand::SelectConversation(id) if id == "review-142"))
    );
}

#[test]
fn plus_requires_both_project_posting_and_a_ready_supervisor() {
    let (mut rt, _) = build_scene_runtime("task-files-note");
    assert!(rt.find("plus").is_some());
    rt.state
        .projects
        .get_mut("core")
        .unwrap()
        .can
        .as_mut()
        .unwrap()
        .converse = Can::denied();
    settle(&mut rt);
    assert!(rt.find("plus").is_none());
    assert!(rt.find("review-note-1").is_some());
    rt.state
        .projects
        .get_mut("core")
        .unwrap()
        .can
        .as_mut()
        .unwrap()
        .converse = Can::allowed();
    rt.state.conversation_status = None;
    settle(&mut rt);
    assert!(rt.find("plus").is_none());
}

#[test]
fn range_of_201_lines_disables_send_even_with_a_question() {
    let (mut rt, mut rx) = build_scene_runtime("task-files-question-box");
    let task = rt.state.active_task.as_mut().unwrap();
    let range = LineRange {
        file: 0,
        start: LineRef::new(Side::New, 317),
        end: LineRef::new(Side::New, 117),
    };
    let diff = task.pr_diff_states.get_mut(&188).unwrap();
    let patch = format!(
        "--- a/file\n+++ b/file\n@@ -0,0 +117,201 @@\n{}",
        "+line\n".repeat(201)
    );
    diff.set_files(rune_kit::diff::parse(&patch));
    task.ask_about_lines(188, "123456789abc", range);
    *task.review.edit_input().unwrap() = TextEdit::new("Why?");
    rt.update(|s, tx| {
        s.active_task
            .as_mut()
            .unwrap()
            .pr_diff_states
            .get_mut(&188)
            .unwrap()
            .scroll_to_line(0, range.start, tx);
    });
    settle(&mut rt);
    assert!(
        collect_visible_text(&rt)
            .iter()
            .any(|t| t == "Select 200 lines or fewer.")
    );
    click(&mut rt, "review-send");
    assert!(rx.try_recv().is_err());
}

#[test]
fn questions_share_one_task_conversation_and_failed_replies_keep_the_draft() {
    let (mut rt, mut rx) = build_scene_runtime("task-files-question-box");
    click(&mut rt, "review-cancel");
    let (x, y) = rt.find("df0.n115/gutter/nn").unwrap();
    let (_, end) = rt.find("df0.n117/gutter/nn").unwrap();
    rt.pointer_down(x, y);
    rt.pointer_move(x, end);
    rt.pointer_up(x, end);
    settle(&mut rt);
    click(&mut rt, "df0.n116/gutter/plus");
    rt.key(Key::Text("Why?".into()).into());
    rt.key(KeyEvent {
        key: Key::Enter,
        mods: Mods {
            cmd: true,
            ..Default::default()
        },
    });
    settle(&mut rt);
    let AppCommand::CreateConversation {
        project,
        title,
        anchor: Some(anchor),
        origin,
        body,
        uploads,
    } = rx.try_recv().unwrap()
    else {
        panic!("expected first question")
    };
    assert!(uploads.is_empty());
    assert_eq!(project.as_deref(), Some("core"));
    assert_eq!(anchor.kind, "task-review");
    assert_eq!(anchor.reference, "acme/core#142");
    assert!(body.contains("new lines 115-117 of #188 at `a91f4c82d1b2`"));
    assert!(body.ends_with("\n\nWhy?"));
    let answered = conversation(&body);
    assert_eq!(title.as_ref(), Some(&answered.conversation.title));
    let mut queued = answered.clone();
    queued.turns[0].state = json!({"_tag":"Queued"});
    queued.messages.truncate(1);
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::ConversationCreated {
                conversation: queued.clone(),
                origin,
            },
            tx,
        )
    });
    settle(&mut rt);
    assert!(rt.find("task-detail-files-layout").is_some());
    assert!(rt.find("review-input").is_none());
    assert!(collect_visible_text(&rt).iter().any(|t| t == "Queued"));
    let AppCommand::LoadTaskReview {
        request,
        conversation_id,
        ..
    } = rx.try_recv().unwrap()
    else {
        panic!("refresh review")
    };
    assert_eq!(conversation_id.as_deref(), Some("review-142"));
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::TaskReviewLoaded {
                request,
                result: Ok(Some(queued)),
            },
            tx,
        )
    });
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::TaskReviewLoaded {
                request,
                result: Ok(Some(answered)),
            },
            tx,
        )
    });
    settle(&mut rt);
    assert!(collect_visible_text(&rt).iter().any(|t| t == "Answered"));
    click(&mut rt, "df0.o115/gutter/plus");
    rt.key(Key::Text("What changed?".into()).into());
    settle(&mut rt);
    click(&mut rt, "review-send");
    let AppCommand::SendConversationMessage {
        review_request: Some(request),
        conversation_id,
        body,
        ..
    } = rx.try_recv().unwrap()
    else {
        panic!("expected a reply")
    };
    assert_eq!(conversation_id, "review-142");
    assert!(body.contains("old lines 115-115"));
    assert!(body.ends_with("What changed?"));
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::TaskReviewSent {
                request,
                result: Err("Offline".into()),
            },
            tx,
        )
    });
    settle(&mut rt);
    assert_eq!(
        rt.state
            .active_task
            .as_ref()
            .unwrap()
            .review
            .input()
            .unwrap()
            .text,
        "What changed?"
    );
    assert!(collect_visible_text(&rt).iter().any(|t| t == "Offline"));
}

#[test]
fn files_restores_stacked_questions_and_hides_both_after_a_line_changes() {
    let (mut rt, mut rx) = build_scene_runtime("task-files");
    click(&mut rt, "task-tab-files");
    let AppCommand::LoadTaskReview {
        request, anchor, ..
    } = rx.try_recv().unwrap()
    else {
        panic!("expected review lookup")
    };
    assert_eq!(anchor.reference, "acme/core#142");
    let mut view = conversation(
        "Diff quote: `src/state/transcript_reducer.rs` new lines 115-116 of #188 at `0123456789ab`\n\n```rust\n        self.events.extend(incoming);\n        self.events.sort_by_key(|ev| (ev.sequence, ev.attempt_id.clone()));\n```\n\nWhy sort?",
    );
    let mut followup = view.messages[0].clone();
    followup.sequence = 3;
    followup.turn = "turn-2".into();
    let mut turn = view.turns[0].clone();
    turn.message = 3;
    turn.id = followup.turn.clone();
    turn.state = json!({"_tag":"Running"});
    view.messages.push(followup);
    view.turns.push(turn);
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::TaskReviewLoaded {
                request,
                result: Ok(Some(view)),
            },
            tx,
        )
    });
    settle(&mut rt);
    let first = rt.presented("review-note-1").unwrap().0;
    let second = rt.presented("review-note-3").unwrap().0;
    assert_eq!(first[1] + first[3], second[1]);
    assert!(collect_visible_text(&rt).iter().any(|t| t == "Answering"));
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::SetTaskReviewConversation(Some(id))) if id == "review-142")
    );
    let task = rt.state.active_task.as_mut().unwrap();
    let mut changes = task.pr_files.values().next().unwrap().data.clone().unwrap();
    if let usine_rune_core::api::types::FilePatchView::Text { text, .. } =
        &mut changes.files[0].patch
    {
        *text = text.replace("extend(incoming)", "extend(more)");
    }
    task.sync_pr_diff_state(whole(188, &changes), &changes);
    settle(&mut rt);
    assert!(rt.find("review-note-1").is_none());
    assert!(rt.find("review-note-3").is_none());
    click(&mut rt, "task-tab-issue");
    assert!(matches!(rx.try_recv(), Ok(AppCommand::CloseTaskReview)));
}

#[test]
fn identical_lines_in_another_pull_request_do_not_inherit_the_note() {
    let (mut rt, _) = build_scene_runtime("task-files-note");
    let task = rt.state.active_task.as_mut().unwrap();
    let changes = task.pr_files.values().next().unwrap().data.clone().unwrap();
    task.sync_pr_diff_state(whole(189, &changes), &changes);
    assert_eq!(task.pr_diff_states[&188].annotations().len(), 1);
    assert!(task.pr_diff_states[&189].annotations().is_empty());
}

#[test]
fn a_late_files_lookup_cannot_route_the_next_tasks_question_to_the_previous_thread() {
    let (mut rt, mut rx) = build_scene_runtime("task-files-question-box");
    click(&mut rt, "task-tab-files");
    let AppCommand::LoadTaskReview { request: first, .. } = rx.try_recv().unwrap() else {
        panic!("first lookup")
    };
    let previous = rt.state.active_task.as_ref().unwrap();
    let changes = previous
        .pr_files
        .values()
        .next()
        .unwrap()
        .data
        .clone()
        .unwrap();
    let mut next = previous.task.clone().unwrap();
    next.number = 143;
    next.current = "acme/core#143".into();
    next.items[0].number = 143;
    next.items[0].item_key.clone_from(&next.current);
    rt.update(|s, tx| {
        open_page(
            s,
            Route::TaskDetail {
                project: "core".into(),
                repository: next.repository.clone(),
                number: next.number,
            },
        );
        s.apply_backend_event(
            BackendEvent::TaskLoaded {
                key: s.active_task.as_ref().unwrap().key.clone(),
                task: next,
                item: None,
                merge: None,
                etag: None,
            },
            tx,
        );
    });
    settle(&mut rt);
    click(&mut rt, "task-tab-files");
    let second = std::iter::from_fn(|| rx.try_recv().ok())
        .find_map(|cmd| match cmd {
            AppCommand::LoadTaskReview {
                request, anchor, ..
            } if anchor.reference == "acme/core#143" => Some(request),
            _ => None,
        })
        .unwrap();
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::TaskReviewLoaded {
                request: first,
                result: Ok(Some(conversation("First task"))),
            },
            tx,
        );
    });
    let task = rt.state.active_task.as_mut().unwrap();
    task.sync_pr_diff_state(whole(188, &changes), &changes);
    let line = LineRef::new(Side::New, 115);
    task.ask_about_lines(
        188,
        &changes.head,
        LineRange {
            file: 0,
            start: line,
            end: line,
        },
    );
    *task.review.edit_input().unwrap() = TextEdit::new("Why?");
    rt.state.send_question();
    assert!(rx.try_recv().is_err());
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::TaskReviewLoaded {
                request: second,
                result: Ok(None),
            },
            tx,
        );
        s.send_question();
    });
    assert!(
        matches!(rx.try_recv(),Ok(AppCommand::CreateConversation {anchor:Some(anchor),..}) if anchor.reference == "acme/core#143")
    );
}

#[test]
fn an_interrupted_send_restores_the_question_and_ignores_late_success() {
    use usine_rune_core::commands::ServerPhase;

    let (mut rt, mut rx) = build_scene_runtime("task-files-question-box");
    click(&mut rt, "review-input");
    rt.key(Key::Text("Why?".into()).into());
    settle(&mut rt);
    click(&mut rt, "review-send");
    let AppCommand::CreateConversation {
        origin: origin @ ConversationCreateOrigin::TaskReview(request),
        body,
        ..
    } = rx.try_recv().unwrap()
    else {
        panic!("expected first question")
    };
    click(&mut rt, "df0.o115/gutter/plus");
    let task = rt.state.active_task.as_mut().unwrap();
    assert_eq!(task.review.sending(), Some(request));
    let quote = task.review.selection().unwrap().unwrap();
    assert_eq!(quote.message("Why?"), body);
    assert!(!task.cancel_question());
    rt.update(|s, tx| {
        let ready = s.server.clone();
        let mut restarting = ready.clone();
        restarting.phase = ServerPhase::Restarting;
        s.apply_backend_event(BackendEvent::ServerStatusChanged(restarting), tx);
        s.apply_backend_event(BackendEvent::ServerStatusChanged(ready), tx);
        s.apply_backend_event(
            BackendEvent::ConversationCreated {
                conversation: conversation(&body),
                origin,
            },
            tx,
        );
    });
    settle(&mut rt);
    assert!(
        collect_visible_text(&rt)
            .iter()
            .any(|text| text.contains("before the server confirmed"))
    );
    let task = rt.state.active_task.as_mut().unwrap();
    assert_eq!(task.review.edit_input().unwrap().text, "Why?");
}
