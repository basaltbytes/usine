mod destinations;
mod editor;
mod following;
mod identity;
mod sending;
mod two_pages;

use super::*;
use crate::state::PrFilesKey;
use crate::state::review::comments::{CommentState, Destination, DiffComment};
use crate::state::review::{DraftTarget, Quote};
use crate::ui::scenes::review::{
    MEMBER, comment, conversation, files, files_before_session, push, select,
};
use crate::ui::scenes::sample_run_summary;
use rune_kit::diff::{LineRef, Side};
use usine_rune_core::api::types::{
    FileChangesScope, FileChangesView, InterventionTarget, RunStateView, RunSummaryView,
    TaskItemView, TaskView,
};
use usine_rune_core::commands::{FileComparison, InterveneKind, ReviewOutcome, ServerPhase};
use usine_rune_core::config::ReviewComments;

type Commands = mpsc::UnboundedReceiver<AppCommand>;

const REDUCER: usize = 0;
const TEST: usize = 1;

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

fn type_text(rt: &mut Runtime<AppState>, text: &str) {
    rt.key(Key::Text(text.into()).into());
    settle(rt);
}

fn press(rt: &mut Runtime<AppState>, key: Key, cmd: bool) {
    let mods = Mods {
        cmd,
        ..Default::default()
    };
    rt.key(KeyEvent { key, mods });
    settle(rt);
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|s, tx| s.apply_backend_event(event, tx));
    settle(rt);
}

fn shows(rt: &Runtime<AppState>, text: &str) -> bool {
    collect_visible_text(rt).iter().any(|t| t == text)
}

/// Says who is signed in to the instance on screen.
fn sign_in(rt: &mut Runtime<AppState>, member: u64) {
    let session = AuthSessionResponse {
        member: Some(AuthMember {
            id: member,
            login: "operator".into(),
        }),
        permissions: vec![PermissionGrant {
            permission: "admin".into(),
            scope: PermissionScope::Instance,
        }],
        operations: None,
        plugin_operations: Vec::new(),
        csrf: None,
        refusal: None,
        can: None,
        grantable: Vec::new(),
    };
    apply(rt, BackendEvent::SessionLoaded(session));
}

/// What the app sent, without the saves of the comments.
fn sent(rx: &mut Commands) -> Vec<AppCommand> {
    std::iter::from_fn(|| rx.try_recv().ok())
        .filter_map(|command| match command {
            AppCommand::SaveReviewComments(_) => None,
            AppCommand::SendReview(send) => Some(send.message),
            command => Some(command),
        })
        .collect()
}

fn supervisor() -> Destination {
    Destination::Supervisor
}

fn run_144() -> Destination {
    Destination::Run {
        id: "run-144".into(),
        name: "implement #142".into(),
    }
}

/// The last comments that the app asked the disk to keep.
fn saved(rx: &mut Commands) -> Option<ReviewComments> {
    let commands = std::iter::from_fn(|| rx.try_recv().ok());
    let saves = commands.filter_map(|command| match command {
        AppCommand::SaveReviewComments(saved) => Some(saved),
        AppCommand::SendReview(send) => Some(send.comments),
        _ => None,
    });
    saves.last()
}

/// The page after a restart of the app that read `saved` from the disk.
fn restarted(saved: Option<ReviewComments>) -> (Runtime<AppState>, Commands) {
    let (mut rt, mut rx) = page(|_| ());
    apply(
        &mut rt,
        BackendEvent::PreferencesLoaded {
            folded_lanes: Default::default(),
            folded_sidebar: Default::default(),
            reader: Default::default(),
            workspace: Default::default(),
            review_comments: saved,
        },
    );
    sent(&mut rx);
    (rt, rx)
}

fn task(state: &mut AppState) -> &mut TaskView {
    state.active_task.as_mut().unwrap().task.as_mut().unwrap()
}

fn pull(state: &mut AppState, number: u64) -> &mut TaskItemView {
    let mut items = task(state).items.iter_mut();
    items.find(|item| item.number == number).unwrap()
}

/// The changes of the pull request in the scene.
fn changes(state: &AppState) -> FileChangesView {
    let files = &state.active_task.as_ref().unwrap().pr_files;
    let whole = |scope: &FileChangesScope| *scope == FileChangesScope::PullRequestFiles;
    let mut loaded = files
        .iter()
        .filter(|((pull, scope, ..), _)| *pull == 188 && whole(scope));
    loaded.find_map(|(_, cache)| cache.data.clone()).unwrap()
}

/// Delivers the task again, with the new `head` of one of its pull requests.
fn load_task(rt: &mut Runtime<AppState>, number: u64, head: &str) {
    let key = rt.state.active_task.as_ref().unwrap().key.clone();
    let mut next = task(&mut rt.state).clone();
    let mut items = next.items.iter_mut();
    let item = items.find(|item| item.number == number).unwrap();
    item.pull_request.as_mut().unwrap().head = head.into();
    let loaded = BackendEvent::TaskLoaded {
        key,
        task: next,
        item: None,
        merge: None,
        etag: None,
    };
    apply(rt, loaded);
}

/// Answers the request for the files of a pull request.
fn load_files(
    rt: &mut Runtime<AppState>,
    pull_number: u64,
    scope: FileChangesScope,
    files: FileChangesView,
) {
    let loaded = BackendEvent::PullRequestFilesLoaded {
        comparison: FileComparison {
            task: rt.state.active_task.as_ref().unwrap().key.clone(),
            repository: "acme/core".into(),
            pull_number,
            scope,
            base: files.base.clone(),
            head: files.head.clone(),
        },
        result: Ok(files),
        stale_head: false,
    };
    apply(rt, loaded);
}

/// Adds #189 with the same changes as #188, and shows #188.
fn add_neighbour(rt: &mut Runtime<AppState>) {
    let mut item = pull(&mut rt.state, 188).clone();
    item.number = 189;
    item.item_key = "acme/core#189".into();
    task(&mut rt.state).items.push(item);
    let files = changes(&rt.state);
    load_files(rt, 189, FileChangesScope::PullRequestFiles, files);
}

fn switch_to(rt: &mut Runtime<AppState>, pull: u64) {
    click(rt, &format!("pr-files-switch-{pull}"));
}

/// The page after `setup` of its comments, with nothing sent yet.
fn page(setup: impl Fn(&mut AppState)) -> (Runtime<AppState>, Commands) {
    let (mut rt, mut rx) = build_scene_runtime("task-files");
    files(&mut rt.state);
    setup(&mut rt.state);
    settle(&mut rt);
    sent(&mut rx);
    (rt, rx)
}

fn comments(rt: &Runtime<AppState>) -> &[DiffComment] {
    &rt.state.comments_on_screen().unwrap().comments
}

fn texts(rt: &Runtime<AppState>) -> Vec<&str> {
    comments(rt).iter().map(|c| &c.text[..]).collect()
}

/// Presses the send key while the focus is in the diff, outside the box.
fn press_send(rt: &mut Runtime<AppState>) {
    rt.update(|_, tx| tx.focus("pr-diff-viewport-188", false));
    settle(rt);
    press(rt, Key::Enter, true);
}

/// The patch of the reducer with one more line before the added ones.
fn add_line(patch: &str) -> String {
    let patch = patch.replace("-114,7 +114,13", "-114,7 +114,14");
    let first = "+        self.events.extend";
    patch.replace(first, &format!("+        // Merge.\n{first}"))
}

fn row(rt: &Runtime<AppState>, index: usize) -> String {
    format!("diff-comment-{}", comments(rt)[index].id)
}

fn button(rt: &Runtime<AppState>, verb: &str, index: usize) -> String {
    format!("diff-{verb}-comment-{}", comments(rt)[index].id)
}

/// The key of a control in a row of the open list.
fn listed(rt: &Runtime<AppState>, control: &str, index: usize) -> String {
    let id = comments(rt)[index].id;
    format!("review-listed-{id}/{}", button(rt, control, index))
}

fn input_text(rt: &Runtime<AppState>) -> Option<&str> {
    let draft = rt.state.comments_on_screen()?.draft.as_ref()?;
    Some(&draft.input.text)
}

#[test]
fn the_box_is_under_the_last_line_and_moves_without_losing_text() {
    let (mut rt, _) = page(|s| select(s, REDUCER, 115, 117));
    click(&mut rt, "df0.n116/gutter/plus");
    let line = rt.presented("df0.n117/line").unwrap().0;
    let input = rt.presented("review-comment-box").unwrap().0;
    assert!((line[1] + line[3] - input[1]).abs() < 1.);

    type_text(&mut rt, "Why?");
    press(&mut rt, Key::Escape, false);
    assert_eq!(input_text(&rt), Some("Why?"));
    click(&mut rt, "df0.o115/gutter/plus");
    assert_eq!(input_text(&rt), Some("Why?"));
    let boxes = rt.elements().into_iter();
    let boxes = boxes.filter(|e| e.key.as_deref() == Some("review-comment-box"));
    assert_eq!(boxes.count(), 1);
    press(&mut rt, Key::Enter, false);
    assert_eq!(comments(&rt)[0].quote.range.side, Side::Old);

    click(&mut rt, "df0.n115/gutter/plus");
    type_text(&mut rt, "No");
    click(&mut rt, "review-cancel");
    assert!(rt.find("review-input").is_none());
    click(&mut rt, "df0.n115/gutter/plus");
    press(&mut rt, Key::Escape, false);
    assert!(rt.find("review-input").is_none());
}

#[test]
fn single_row_note_opens_answer_and_closes_on_escape_or_outside_press() {
    let (mut rt, _) = build_scene_runtime("task-files-note");
    let note = rt.presented("review-note-1-0").unwrap().0;
    assert_eq!(note[3], 34.);
    click(&mut rt, "review-note-1-0");
    assert!(
        collect_visible_text(&rt)
            .iter()
            .any(|t| t.contains("two batches can overlap"))
    );
    let answer = rt.presented("review-answer").unwrap().0;
    assert!(answer[3] > 0. && answer[3] <= 320.);
    press(&mut rt, Key::Escape, false);
    assert!(rt.find("review-open-conversation").is_none());
    click(&mut rt, "review-note-1-0");
    rt.pointer_down(20., 20.);
    rt.pointer_up(20., 20.);
    settle(&mut rt);
    assert!(rt.find("review-open-conversation").is_none());
}

#[test]
fn note_popover_opens_the_task_review_conversation() {
    let (mut rt, mut rx) = build_scene_runtime("task-files-note-popover");
    assert!(shows(&rt, "Open conversation"));
    click(&mut rt, "review-open-conversation");
    assert!(
        sent(&mut rx)
            .iter()
            .any(|cmd| matches!(cmd, AppCommand::SelectConversation(id) if id == "review-142"))
    );
}

/// Catches a **+** that opens a box nobody can receive, or that needs the supervisor to reach a
/// run.
#[test]
fn plus_needs_a_supervisor_or_a_run_that_takes_messages() {
    let (mut rt, _) = page(|_| ());
    rt.state.conversation_status = None;
    settle(&mut rt);
    assert!(rt.find("plus").is_some());
    let task = rt.state.active_task.as_mut().unwrap();
    task.task.as_mut().unwrap().runs[0].can.intervene = Can::denied();
    settle(&mut rt);
    assert!(rt.find("plus").is_none());
    files(&mut rt.state);
    let task = rt.state.active_task.as_mut().unwrap();
    task.task.as_mut().unwrap().runs.clear();
    settle(&mut rt);
    assert!(rt.find("plus").is_some());
}

#[test]
fn a_range_of_201_lines_shows_why_it_takes_no_comment() {
    let (mut rt, mut rx) = page(|s| {
        push(s, |_| {
            format!("@@ -0,0 +117,201 @@\n{}", "+line\n".repeat(201))
        });
        select(s, REDUCER, 117, 317);
        s.open_comment_box(supervisor());
        *s.comment_input().unwrap() = TextEdit::new("Why?");
        s.place_comments();
    });
    rt.update(|s, tx| {
        let task = s.active_task.as_mut().unwrap();
        let diff = task.pr_diff_states.get_mut(&188).unwrap();
        diff.scroll_to_line(0, LineRef::new(Side::New, 317), tx);
    });
    settle(&mut rt);
    assert!(shows(&rt, "Select 200 lines or fewer."));
    click(&mut rt, "review-add");
    assert_eq!(input_text(&rt), Some("Why?"));
    assert!(comments(&rt).is_empty() && sent(&mut rx).is_empty());
}

/// Catches comments that go out one by one, or out of order.
#[test]
fn enter_collects_comments_and_the_send_key_sends_them_in_one_message() {
    let (mut rt, mut rx) = page(|s| s.conversation_status = None);
    for (line, text) in [
        ("df1.n6", "Cover attempts"),
        ("df0.n117", "Faster?"),
        ("df0.n115", "Why sort?"),
    ] {
        click(&mut rt, &format!("{line}/gutter/nn"));
        press(&mut rt, Key::Text("c".into()), false);
        type_text(&mut rt, text);
        press(&mut rt, Key::Enter, false);
    }
    assert_eq!(comments(&rt).len(), 3);
    assert!(sent(&mut rx).is_empty());
    assert!(shows(&rt, "Send to implement #142 (3)"));

    press(&mut rt, Key::Enter, true);
    let commands = sent(&mut rx);
    let [
        AppCommand::Intervene {
            action: InterveneKind::Steer(body),
            ..
        },
    ] = &commands[..]
    else {
        panic!("{commands:?}")
    };
    let positions = [
        "new lines 115-115 of #188 at `a91f4c82d1b2`",
        "Why sort?",
        "new lines 117-117 of #188",
        "Faster?",
        "new lines 6-6 of #188",
        "Cover attempts",
    ]
    .map(|part| body.find(part).unwrap());
    assert!(positions.is_sorted(), "{body}");
    assert!(shows(&rt, "Sending…"));
}

/// Catches a comment that reaches the wrong reader, or a message that holds the run.
#[test]
fn each_destination_gets_one_message_and_the_rows_follow_its_answer() {
    let (mut rt, mut rx) = page(|s| {
        comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
        comment(
            s,
            (REDUCER, 117, 117),
            run_144(),
            "Use a set.\nIt's faster.",
        );
        comment(s, (TEST, 6, 6), supervisor(), "Is this enough?");
    });
    assert!(shows(&rt, "Send all (3)"));
    click(&mut rt, "review-send");
    let commands = sent(&mut rx);
    let [
        AppCommand::CreateConversation {
            project,
            title,
            anchor: Some(anchor),
            body: question,
            origin,
            ..
        },
        AppCommand::Intervene {
            run_id,
            attempt_id,
            target: Some(InterventionTarget::Parent),
            action: InterveneKind::Steer(guidance),
            review_request: Some(request),
        },
    ] = &commands[..]
    else {
        panic!("{commands:?}")
    };
    assert_eq!(project.as_deref(), Some("core"));
    assert_eq!(anchor.reference, "acme/core#142");
    let mut queued = conversation(question);
    assert_eq!(title.as_ref(), Some(&queued.conversation.title));
    assert!(question.contains("Why sort?") && question.contains("Is this enough?"));
    assert!(!question.contains("Use a set."));
    assert_eq!((&run_id[..], &attempt_id[..]), ("run-144", "att-run-144-1"));
    assert!(guidance.ends_with("Use a set.\nIt's faster."));

    queued.turns[0].state = json!({"_tag":"Queued"});
    queued.messages.truncate(1);
    apply(
        &mut rt,
        BackendEvent::ConversationCreated {
            conversation: queued,
            origin: *origin,
        },
    );
    apply(
        &mut rt,
        BackendEvent::TaskReviewSent {
            request: *request,
            outcome: ReviewOutcome::Accepted,
        },
    );
    assert!(rt.find("review-note-1-0").is_some() && rt.find("review-note-1-1").is_some());
    assert!(shows(&rt, "Sent to implement #142") && shows(&rt, "Use a set."));
    assert!(rt.find("review-send").is_none());

    sent(&mut rx);
    let line = row(&rt, 0);
    click(&mut rt, &line);
    assert!(
        rt.state
            .run_drawer
            .as_ref()
            .is_some_and(|d| d.run_id == "run-144")
    );
}

/// Catches a failure that loses comments, and one that a send of all comments leaves out.
#[test]
fn a_refused_send_keeps_the_text_and_retry_sends_it_again() {
    let (mut rt, mut rx) = page(|s| {
        let view = conversation("Not a comment");
        let task = s.active_task.as_mut().unwrap();
        task.set_review(0, Some(&view));
        comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
    });
    let mut bodies = Vec::new();
    let all = "review-send".to_owned();
    for control in [all.clone(), button(&rt, "send", 0), all] {
        click(&mut rt, &control);
        let commands = sent(&mut rx);
        let [
            AppCommand::SendConversationMessage {
                review_request: Some(request),
                conversation_id,
                body,
                ..
            },
        ] = &commands[..]
        else {
            panic!("{commands:?}")
        };
        assert_eq!(conversation_id, "review-142");
        bodies.push(body.clone());
        apply(
            &mut rt,
            BackendEvent::TaskReviewSent {
                request: *request,
                outcome: ReviewOutcome::Refused("Posting denied".into()),
            },
        );
        assert!(shows(&rt, "Couldn't send") && shows(&rt, "Posting denied"));
        assert!(shows(&rt, "Retry") && shows(&rt, "Why sort?"));
        assert_eq!(rt.state.toast_count(), 0);
    }
    assert!(bodies.iter().all(|body| *body == bodies[0]));
}

/// Catches guidance for a run that goes to the supervisor, and one dead run that blocks the rest.
#[test]
fn a_stopped_run_keeps_its_comments_while_the_others_go_out() {
    let (mut rt, mut rx) = page(|s| {
        comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
        comment(s, (REDUCER, 117, 117), run_144(), "Use a set.");
        let task = s.active_task.as_mut().unwrap();
        let runs = &mut task.task.as_mut().unwrap().runs;
        runs[0] = sample_run_summary("run-144", "core/implement", "Succeeded");
    });
    assert!(shows(&rt, "implement #142 is no longer running"));
    assert!(shows(&rt, "Send to Supervisor (1)"));
    click(&mut rt, "review-send");
    let commands = sent(&mut rx);
    assert!(
        matches!(&commands[..], [AppCommand::CreateConversation { body, .. }] if !body.contains("Use a set.")),
        "{commands:?}"
    );
    let stopped = &comments(&rt)[1];
    assert_eq!(stopped.state, CommentState::Pending);
    assert_eq!(stopped.destination, run_144());
}

/// Catches typed work that is lost, and comments that the app sends twice on its own.
#[test]
fn a_closed_connection_leaves_comments_in_doubt_until_the_conversation_shows_them() {
    let (mut rt, mut rx) = page(|s| {
        comment(s, (REDUCER, 115, 115), supervisor(), "Why sort?");
        comment(s, (REDUCER, 117, 117), supervisor(), "Faster?");
    });
    let first = button(&rt, "send", 0);
    click(&mut rt, &first);
    let Some(AppCommand::CreateConversation { body, .. }) = sent(&mut rx).pop() else {
        panic!("expected a message")
    };
    let ready = rt.state.server.clone();
    let mut restarting = ready.clone();
    restarting.phase = ServerPhase::Restarting;
    apply(&mut rt, BackendEvent::ServerStatusChanged(restarting));
    assert!(shows(&rt, "Couldn't confirm that this was sent"));
    rt.state.active_task.as_mut().unwrap().active_tab = Some(crate::state::TaskTab::Files);
    apply(&mut rt, BackendEvent::ServerStatusChanged(ready));
    sign_in(&mut rt, MEMBER);
    let commands = sent(&mut rx);
    assert!(!commands.iter().any(|command| matches!(
        command,
        AppCommand::CreateConversation { .. } | AppCommand::SendConversationMessage { .. }
    )));
    let request = commands.iter().find_map(|command| match command {
        AppCommand::LoadTaskReview { request, .. } => Some(*request),
        _ => None,
    });
    assert_eq!(rt.state.review_plan().outgoing[0].comments.len(), 1);
    apply(
        &mut rt,
        BackendEvent::TaskReviewLoaded {
            request: request.unwrap(),
            result: Ok(Some(conversation(&body))),
        },
    );
    assert!(rt.find("review-note-1-0").is_some());
    assert_eq!(texts(&rt), ["Faster?"]);
}

/// Catches a restart that loses what the operator typed.
#[test]
fn comments_and_the_open_box_come_back_from_what_was_saved() {
    let (mut rt, mut rx) = page(|s| {
        comment(s, (REDUCER, 115, 115), run_144(), "Why sort?");
        comment(s, (TEST, 6, 6), run_144(), "Is this enough?");
    });
    rt.poll = Some(crate::ui::live_clock::poll_live_timers);
    click(&mut rt, "df0.n117/gutter/plus");
    type_text(&mut rt, "Half a tho");
    rt.frame(2.0);
    rt.frame(2.0);
    let (restarted, _) = restarted(saved(&mut rx));
    assert!(shows(&restarted, "Why sort?") && shows(&restarted, "Is this enough?"));
    assert_eq!(input_text(&restarted), Some("Half a tho"));
    assert!(restarted.find("review-input").is_some());
}

/// Catches a comment that points at the wrong lines, or that disappears, after a push.
#[test]
fn comments_follow_their_lines_and_stay_in_the_list_once_these_are_gone() {
    let (mut rt, _) = page(|s| {
        comment(s, (REDUCER, 115, 115), run_144(), "Why sort?");
        comment(s, (REDUCER, 117, 117), run_144(), "Faster?");
        push(s, |patch| {
            add_line(patch).replace("dedup_by(", "dedup_by_key(")
        });
    });
    assert_eq!(comments(&rt)[0].quote.range.from, 116);
    let line = rt.presented("df0.n116/line").unwrap().0;
    let moved = rt.presented(&row(&rt, 0)).unwrap().0;
    assert!((line[1] + line[3] - moved[1]).abs() < 1.);

    let outdated = row(&rt, 1);
    assert!(rt.find(&outdated).is_none());
    click(&mut rt, "review-show-comments");
    assert!(shows(&rt, "Outdated") && shows(&rt, "Faster?"));
    let edit = listed(&rt, "edit", 1);
    click(&mut rt, &edit);
    assert_eq!(input_text(&rt), Some("Faster?"));
    click(&mut rt, "review-destination-button");
    press(&mut rt, Key::Up, false);
    press(&mut rt, Key::Up, false);
    press(&mut rt, Key::Enter, false);
    type_text(&mut rt, " Yes");
    press(&mut rt, Key::Enter, false);
    let edited = &comments(&rt)[1];
    assert_eq!(edited.text, "Faster? Yes");
    assert_eq!(edited.destination, supervisor());
    assert!(rt.find("review-comments-list").is_some());
}

/// Catches a list that opens on the wrong place, or leaves the focus on nothing when it closes.
#[test]
fn a_row_of_the_list_opens_its_file_and_escape_goes_back_to_the_button() {
    let (mut rt, _) = page(|s| {
        comment(s, (REDUCER, 115, 115), run_144(), "Why sort?");
        comment(s, (TEST, 6, 6), run_144(), "Is this enough?");
    });
    click(&mut rt, "diff-collapse-all-188");
    let second = row(&rt, 1);
    assert!(rt.find(&second).is_none());
    let button = "review-show-comments";
    rt.update(|_, tx| tx.focus(button, true));
    settle(&mut rt);
    press(&mut rt, Key::Text(" ".into()), false);
    assert!(rt.find("review-comments-list").is_some());
    press(&mut rt, Key::Escape, false);
    assert!(rt.find("review-comments-list").is_none());
    assert_eq!(rt.presented_focus_key(), Some(button));
    press(&mut rt, Key::Text(" ".into()), false);
    press(&mut rt, Key::Down, false);
    press(&mut rt, Key::Enter, false);
    assert!(rt.find("review-comments-list").is_none());
    assert!(rt.find(&second).is_some());
}

#[test]
fn undo_puts_a_deleted_comment_back_in_its_place() {
    let (mut rt, _) = page(|s| {
        for text in ["First", "Second"] {
            comment(s, (REDUCER, 115, 115), run_144(), text);
        }
    });
    let top = |rt: &Runtime<AppState>, key: &str| rt.presented(key).unwrap().0[1];
    let before = top(&rt, &row(&rt, 0));
    let delete = button(&rt, "delete", 0);
    click(&mut rt, &delete);
    assert!(shows(&rt, "Comment deleted") && shows(&rt, "Send to implement #142 (1)"));
    assert_eq!(top(&rt, "review-comment-deleted"), before);
    click(&mut rt, "diff-undo-delete");
    assert_eq!(texts(&rt), ["First", "Second"]);

    let delete = button(&rt, "delete", 1);
    click(&mut rt, &delete);
    let delete = button(&rt, "delete", 0);
    click(&mut rt, &delete);
    click(&mut rt, "diff-undo-delete");
    assert_eq!(texts(&rt), ["First"]);
}

/// Catches a box that starts with the wrong reader, or that takes the keyboard away.
#[test]
fn the_menu_changes_the_destination_and_the_next_box_keeps_it() {
    let (mut rt, _) = page(|s| select(s, REDUCER, 115, 115));
    let destination = |rt: &Runtime<AppState>| {
        let review = rt.state.comments_on_screen().unwrap();
        review.draft.as_ref().unwrap().destination.clone()
    };
    press(&mut rt, Key::Text("c".into()), false);
    assert_eq!(destination(&rt), supervisor());
    click(&mut rt, "review-destination-button");
    press(&mut rt, Key::Down, false);
    press(&mut rt, Key::Down, false);
    press(&mut rt, Key::Enter, false);
    assert_eq!(destination(&rt), run_144());
    type_text(&mut rt, "c is text here");
    assert_eq!(input_text(&rt), Some("c is text here"));
    press(&mut rt, Key::Enter, false);
    press(&mut rt, Key::Text("c".into()), false);
    assert_eq!(destination(&rt), run_144());
}

#[test]
fn a_disk_that_refuses_comments_shows_one_toast_until_a_save_works() {
    let (mut rt, _) = build_scene_runtime("overview");
    let mut save = |result: Result<(), &str>| {
        let result = result.map_err(str::to_owned);
        apply(&mut rt, BackendEvent::ReviewCommentsSaved(result));
        rt.state.toast_count()
    };
    assert_eq!(save(Err("Disk full")), 1);
    assert_eq!(save(Err("Read-only disk")), 1);
    assert_eq!(save(Ok(())), 1);
    assert_eq!(save(Err("Read-only disk")), 2);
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
    let first = rt.presented("review-note-1-0").unwrap().0;
    let second = rt.presented("review-note-3-0").unwrap().0;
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
    rt.state.place_comments();
    settle(&mut rt);
    assert!(rt.find("review-note-1-0").is_none());
    assert!(rt.find("review-note-3-0").is_none());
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
    let (mut rt, mut rx) = build_scene_runtime("task-files");
    files(&mut rt.state);
    settle(&mut rt);
    click(&mut rt, "task-tab-files");
    let AppCommand::LoadTaskReview { request: first, .. } = rx.try_recv().unwrap() else {
        panic!("first lookup")
    };
    // The next press on the same tab isn't a double click.
    rt.frame(1.0);
    let previous = rt.state.active_task.as_ref().unwrap();
    let files = changes(&rt.state);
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
    load_files(&mut rt, 188, FileChangesScope::PullRequestFiles, files);
    comment(&mut rt.state, (REDUCER, 115, 115), supervisor(), "Why?");
    assert!(rt.state.send_comments());
    assert!(sent(&mut rx).is_empty());
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::TaskReviewLoaded {
                request: second,
                result: Ok(None),
            },
            tx,
        );
    });
    assert!(
        matches!(&sent(&mut rx)[..], [AppCommand::CreateConversation {anchor:Some(anchor),..}, ..] if anchor.reference == "acme/core#143")
    );
}
