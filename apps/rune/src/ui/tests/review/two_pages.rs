//! Comments on two pages that show the same task: the one of the task, and the one of its pull
//! request.

use super::sending::{load_review, lookup};
use super::*;
use crate::state::Route;
use usine_rune_core::commands::{ConversationCreateOrigin, TaskKey};

fn key(number: u64) -> TaskKey {
    TaskKey {
        repository: "acme/core".into(),
        number,
    }
}

pub(super) fn page_of(number: u64) -> Route {
    Route::TaskDetail {
        project: "core".into(),
        repository: "acme/core".into(),
        number,
    }
}

pub(super) fn show(rt: &mut Runtime<AppState>, route: Route) {
    rt.update(|state, _| open_page(state, route));
    settle(rt);
}

/// The answer to a read of the page under the number `page`.
pub(super) fn loaded(page: u64, task: TaskView) -> BackendEvent {
    BackendEvent::TaskLoaded {
        key: key(page),
        task,
        item: None,
        merge: None,
        etag: None,
    }
}

/// The message to the supervisor that the app sent: the request, the review that it starts or the
/// conversation that it goes to, and the body.
fn message(rx: &mut Commands) -> (u64, String, String) {
    let commands = sent(rx);
    let messages = commands.iter().filter_map(|command| match command {
        AppCommand::CreateConversation {
            origin: ConversationCreateOrigin::TaskReview(request),
            anchor: Some(anchor),
            body,
            ..
        } => {
            let anchor = serde_json::to_value(anchor).unwrap();
            let review = anchor["reference"].as_str().unwrap().to_owned();
            Some((*request, review, body.clone()))
        }
        AppCommand::SendConversationMessage {
            review_request: Some(request),
            conversation_id,
            body,
            ..
        } => Some((*request, conversation_id.clone(), body.clone())),
        _ => None,
    });
    let [message] = &messages.collect::<Vec<_>>()[..] else {
        panic!("one message to the supervisor: {commands:?}")
    };
    message.clone()
}

/// The conversation `id`, which started with `body`.
fn conversation_with(id: &str, body: &str) -> ConversationView {
    let mut view = conversation(body);
    view.conversation.id = id.into();
    view
}

/// Opens task 142 on **Files** in two tabs, under its own number and under the one of its pull
/// request, which opened before it linked the task. Selects a third tab.
fn both_pages(rt: &mut Runtime<AppState>) {
    let linked = task(&mut rt.state).clone();
    let files = changes(&rt.state);
    let mut alone = linked.clone();
    alone.items.retain(|item| item.number == 142);
    apply(rt, loaded(142, alone));
    rt.update(|state, _| run(state, "tab.open:task.open:core/acme/core#188"));
    for page in [142, 188] {
        apply(rt, loaded(page, linked.clone()));
    }
    click(rt, "task-tab-files");
    load_files(rt, 188, FileChangesScope::PullRequestFiles, files);
    rt.update(|state, _| run(state, "tab.open:nav.overview"));
}

/// Shows the page under the number `page`, whose review has the conversation `view`.
fn visit(rt: &mut Runtime<AppState>, rx: &mut Commands, page: u64, view: Option<ConversationView>) {
    // A press on this page isn't the second one of a double click on the page before.
    rt.frame(1.0);
    show(rt, page_of(page));
    assert_eq!(rt.state.active_task.as_ref().unwrap().key, key(page));
    let request = lookup(rx).expect("a lookup of the review");
    load_review(rt, request, view);
}

/// Sends a comment to the supervisor from the page on screen.
fn send(rt: &mut Runtime<AppState>, rx: &mut Commands, text: &str) -> (u64, String, String) {
    comment(&mut rt.state, (REDUCER, 115, 115), supervisor(), text);
    settle(rt);
    assert_eq!(texts(rt), [text]);
    click(rt, "review-send");
    let message = message(rx);
    assert!(message.2.ends_with(text), "{message:?}");
    message
}

/// Catches a comment that goes to the conversation of the other page, which the server created
/// after the operator had left that page.
#[test]
fn each_page_of_a_task_has_its_own_conversation() {
    for (left, shown) in [(188, 142), (142, 188)] {
        let (mut rt, mut rx) = page(AppState::show_tabs);
        both_pages(&mut rt);
        visit(&mut rt, &mut rx, left, None);
        let (request, review, body) = send(&mut rt, &mut rx, "Why sort?");
        assert_eq!(review, format!("acme/core#{left}"));

        visit(&mut rt, &mut rx, shown, None);
        let first = conversation_with("review-left", &body);
        let origin = ConversationCreateOrigin::TaskReview(request);
        let created = BackendEvent::ConversationCreated {
            conversation: first.clone(),
            origin,
        };
        apply(&mut rt, created);
        let (_, review, _) = send(&mut rt, &mut rx, "Use a set.");
        assert_eq!(review, format!("acme/core#{shown}"));

        visit(&mut rt, &mut rx, left, Some(first));
        let (_, conversation, _) = send(&mut rt, &mut rx, "Faster?");
        assert_eq!(conversation, "review-left");
    }
}
