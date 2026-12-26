//! The text that the operator typed on a task or a run without a tab, and didn't send.

use usine_rune_core::api::types::{ConversationStatusView, ConversationView};
use usine_rune_core::commands::{ConversationCreateOrigin, TaskKey};

use super::run_forms::type_in_form;
use super::task_pages::type_prompt;
use super::*;
use crate::ui::scenes::detail::sample_run_detail;
use crate::ui::scenes::sample_run_summary;

const RUN: &str = "run-142";
const MESSAGE: &str = "run-drawer-steer-input";

fn open_off(scene: &str, mutate: impl FnOnce(&mut AppState)) -> Window {
    mount_scene(scene, (1360.0, 860.0), mutate)
}

/// The drawer of a run, with the field that messages the supervisor.
fn open_drawer() -> Window {
    open_off("run-drawer", |state| {
        state.conversation_status = Some(ConversationStatusView {
            state: "ready".to_owned(),
            reason: None,
            placement: Some("container".to_owned()),
            tools: Some("read-only".to_owned()),
            refusal: None,
        });
    })
}

/// Opens a run and gives it its detail.
fn open_run(rt: &mut Runtime<AppState>, id: &str) {
    run(rt, &format!("run.open:core/{id}"));
    let mut detail = sample_run_detail();
    detail.run.id = id.to_owned();
    let loaded = BackendEvent::RunLoaded {
        detail,
        append_tail: false,
        prepend_earlier: false,
        earlier_attempt_id: None,
    };
    apply(rt, loaded);
}

fn open_other_runs(rt: &mut Runtime<AppState>) {
    for at in 1..=5 {
        open_run(rt, &format!("run-other-{at}"));
    }
}

fn type_in(rt: &mut Runtime<AppState>, field: &str, text: &str) {
    click(rt, field);
    rt.paste(text);
    settle(rt);
}

fn message(rt: &Runtime<AppState>) -> (&str, bool) {
    let drawer = rt.state.run_drawer.as_ref().expect("the drawer");
    (&drawer.steer_input.text, drawer.steer_sending)
}

/// Catches a message that goes with its run once the app forgets that run, and a run without a
/// message that stays.
#[test]
fn a_message_to_a_run_is_there_after_five_other_runs() {
    let (mut rt, _rx) = open_off("run", |_| {});
    type_in(&mut rt, "session-composer-input", "Go on");
    open_other_runs(&mut rt);
    // The run on screen and the three before it.
    assert!(rt.state.loaded_run("run-other-2").is_some());
    assert!(rt.state.loaded_run("run-other-1").is_none());
    run(&mut rt, "run.open:core/run-142");
    let shown = rt.state.active_run.as_ref().expect("a run");
    assert_eq!(shown.composer_input.text, "Go on");
    assert!(on_screen(&rt, "Go on"));

    // Without the text, the run goes as any other does.
    press(&mut rt, Key::Escape.into());
    let shown = rt.state.active_run.as_mut().expect("a run");
    shown.composer_input = TextEdit::default();
    open_other_runs(&mut rt);
    assert!(rt.state.loaded_run(RUN).is_none());
}

/// Catches a message or a prompt that goes when the drawer closes or shows another run, and one
/// that shows on another run.
#[test]
fn the_text_in_the_drawer_of_a_run_is_there_after_five_other_runs() {
    for close_first in [false, true] {
        let (mut rt, _rx) = open_drawer();
        type_in(&mut rt, MESSAGE, "Why?");
        if close_first {
            press(&mut rt, Key::Escape.into());
            press(&mut rt, Key::Escape.into());
            assert!(rt.state.run_drawer.is_none());
        }
        open_run(&mut rt, "run-other-0");
        assert_eq!(message(&rt), ("", false));
        open_other_runs(&mut rt);
        run(&mut rt, "run.open:core/run-142");
        assert_eq!(message(&rt), ("Why?", false));
        assert!(on_screen(&rt, "Why?"));
    }

    let failed = |state: &mut AppState| {
        let shown = state.active_run.as_mut().expect("a run");
        let run = &mut shown.detail.as_mut().expect("a loaded run").run;
        run.state = "Failed".into();
        run.can = sample_run_summary(RUN, "core/implement", "Failed").can;
        run.can.cancel = usine_rune_core::api::types::Can::denied();
    };
    let (mut rt, _rx) = open_off("run-drawer", failed);
    type_in_form(&mut rt, "run-drawer", "edit-retry", "Mine");
    open_other_runs(&mut rt);
    let drawer = rt.state.run_drawer.as_ref().expect("the drawer");
    assert!(drawer.editing.is_none());
    run(&mut rt, "run.open:core/run-142");
    let drawer = rt.state.run_drawer.as_ref().expect("the drawer");
    let form = drawer.editing.as_ref().expect("the form");
    assert_eq!(form.task_edit.text, "Mine");
    assert!(rt.find("run-drawer-edit-form").is_some());
}

/// Catches an answer to the message of one run that clears, or puts its error on, the message of
/// another run.
#[test]
fn an_answer_to_a_message_goes_to_the_run_that_sent_it() {
    let messages = |rx: &mut UnboundedReceiver<AppCommand>| {
        let sent = sent(rx).into_iter();
        sent.filter(|command| matches!(command, AppCommand::CreateConversation { .. }))
            .count()
    };
    let start = || {
        let (mut rt, mut rx) = open_drawer();
        type_in(&mut rt, MESSAGE, "First");
        click(&mut rt, "run-drawer-steer-send");
        assert_eq!(messages(&mut rx), 1);
        open_run(&mut rt, "run-other-0");
        type_in(&mut rt, MESSAGE, "Second");
        // The answers name no run, so the second message waits for the first answer.
        click(&mut rt, "run-drawer-steer-send");
        assert_eq!(messages(&mut rx), 0);
        assert_eq!(message(&rt), ("Second", false));
        (rt, rx)
    };

    let (mut rt, mut rx) = start();
    let error = "The server is gone".to_owned();
    apply(&mut rt, BackendEvent::ConversationCreateFailed { error });
    let drawer = rt.state.run_drawer.as_ref().expect("the drawer");
    assert_eq!(drawer.action_error, None);
    run(&mut rt, "run.open:core/run-142");
    assert_eq!(message(&rt), ("First", false));
    let drawer = rt.state.run_drawer.as_ref().expect("the drawer");
    assert_eq!(drawer.action_error.as_deref(), Some("The server is gone"));
    run(&mut rt, "run.open:core/run-other-0");
    click(&mut rt, "run-drawer-steer-send");
    assert_eq!(messages(&mut rx), 1);

    let (mut rt, _rx) = start();
    let mut conversations = AppState::new("/tmp/usine-conversation-test".into(), None);
    scene("conversations", &mut conversations);
    let conversation: ConversationView = conversations.active_conversation.expect("one");
    apply(
        &mut rt,
        BackendEvent::ConversationCreated {
            conversation,
            origin: ConversationCreateOrigin::RunDrawer,
        },
    );
    assert_eq!(rt.state.route, Route::Conversations);
    run(&mut rt, "run.open:core/run-142");
    assert_eq!(message(&rt), ("", false));
    run(&mut rt, "run.open:core/run-other-0");
    assert_eq!(message(&rt), ("Second", false));
}

/// Catches a prompt or an open comment that goes with its task once the app forgets that task, and
/// a form that keeps its task without an edit.
#[test]
fn a_task_with_typed_text_stays_after_nine_other_tasks() {
    let key = TaskKey {
        repository: "acme/core".to_owned(),
        number: 142,
    };
    let open_other_tasks = |rt: &mut Runtime<AppState>| {
        let task = rt.state.loaded_task(&key).expect("a loaded task").clone();
        for number in 201..=209 {
            run(rt, &format!("task.open:core/acme/core#{number}"));
            let mut task = task.clone();
            task.number = number;
            task.items.clear();
            let loaded = BackendEvent::TaskLoaded {
                key: TaskKey {
                    repository: "acme/core".to_owned(),
                    number,
                },
                task,
                item: None,
                merge: None,
                etag: None,
            };
            apply(rt, loaded);
        }
    };
    let failed_run = |state: &mut AppState| {
        let page = state.active_task.as_mut().expect("a task");
        let task = page.task.as_mut().expect("a loaded task");
        task.runs = vec![sample_run_summary(RUN, "core/implement", "Failed")];
    };
    let stored = |rt: &mut Runtime<AppState>| {
        apply(
            rt,
            BackendEvent::RunTextLoaded {
                task: key.clone(),
                run_id: RUN.to_owned(),
                part: "task".to_owned(),
                result: Ok("Stored".to_owned()),
            },
        );
    };
    for (typed, stays) in [("Mine", true), ("", false)] {
        let (mut rt, _rx) = open_off("task", failed_run);
        type_prompt(&mut rt, typed);
        stored(&mut rt);
        open_other_tasks(&mut rt);
        assert_eq!(rt.state.loaded_task(&key).is_some(), stays, "{typed:?}");
        if stays {
            run(&mut rt, "task.open:core/acme/core#142");
            let page = rt.state.active_task.as_ref().expect("a task");
            let (_, form) = page.step_editing.as_ref().expect("the form");
            assert_eq!(form.task_edit.text, typed);
            assert!(rt.find("task-step-edit-prompt-run-142").is_some());
        }
    }

    for (typed, stays) in [("Mine", true), ("", false)] {
        let (mut rt, _rx) = open_off("task-files-comment-box", |_| {});
        let field = rt.state.comment_input().expect("a box");
        *field = TextEdit::new(typed);
        settle(&mut rt);
        open_other_tasks(&mut rt);
        assert_eq!(rt.state.loaded_task(&key).is_some(), stays, "{typed:?}");
    }
}
