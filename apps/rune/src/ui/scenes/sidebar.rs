//! Scenes of the sidebar tree: several projects, conversations in both scopes, and work in flight.

use rune::PointerPress;
use serde_json::{Value, json};
use usine_rune_core::api::types::{
    BoardItemLink, ConversationListEntry, ConversationRecord, FactoryOverview, NeedView,
    ProjectView,
};

use super::full::scene_overview_stats;
use super::{sample_run_summary, scene_conversations};
use crate::state::{
    AppState, ConversationFilter, ConversationList, MenuAnchor, Route, RowItem, ScopeFilter,
};

fn project(id: &str, name: &str, repositories: &[&str], template: &ProjectView) -> ProjectView {
    let mut project = template.clone();
    project.id = Some(id.to_owned());
    project.name = Some(name.to_owned());
    project.repositories = repositories.iter().map(|r| (*r).to_owned()).collect();
    project.repository = repositories.first().copied().unwrap_or_default().to_owned();
    project.runs = None;
    project.board = Default::default();
    project
}

fn conversation(id: &str, title: &str, project: Option<&str>, at: &str) -> ConversationListEntry {
    ConversationListEntry {
        conversation: ConversationRecord {
            id: id.to_owned(),
            title: title.to_owned(),
            scope: match project {
                Some(project) => json!({ "_tag": "Project", "project": project }),
                None => json!({ "_tag": "Instance" }),
            },
            anchor: None,
            created_by: "operator".to_owned(),
            created_at: at.to_owned(),
            place: Default::default(),
        },
        last_turn: None,
        running: false,
        last_message: 1,
        last_activity: at.to_owned(),
        preview: String::new(),
        unread: Some(id == "conv-4"),
        archived: Some(false),
    }
}

/// A run of `number` in flight, like the first one on the desk.
fn run_in_flight(
    state: &mut AppState,
    repository: &str,
    loop_name: &str,
    number: u64,
    title: &str,
) {
    let Some(mut running) = state.desk.running.first().cloned() else {
        return;
    };
    let id = format!("run-{number}");
    running.attempt.id = format!("att-{number}");
    running.attempt.started_at = "2026-12-10T17:28:00Z".to_owned();
    running.run = sample_run_summary(&id, loop_name, "Running");
    running.run.repository = repository.to_owned();
    running.run.item_key = format!("{repository}#{number}");
    running.item = serde_json::from_value::<BoardItemLink>(issue(repository, number, title)).ok();
    state.desk.running.push(running);
}

fn issue(repository: &str, number: u64, title: &str) -> Value {
    json!({
        "itemKey": format!("{repository}#{number}"),
        "kind": "issue",
        "number": number,
        "title": title,
        "url": format!("https://github.com/{repository}/issues/{number}"),
        "state": "issue-open"
    })
}

/// An admin's sidebar with every section open.
pub(super) fn tree(state: &mut AppState) {
    scene_conversations(state);
    let conversations = std::mem::take(&mut state.conversations);
    scene_overview_stats(state);
    state.route = Route::Overview;
    state.server.member_login = Some("operator".to_owned());
    state.conversation_ui.selected_conversation_id = None;
    state.conversations = conversations;
    state.conversations.extend([
        conversation(
            "conv-3",
            "Which runs touched the invoice module this week?",
            Some("billing"),
            "2026-12-07T09:00:00Z",
        ),
        conversation(
            "conv-4",
            "Give me the next five tasks to queue",
            None,
            "2026-12-06T09:00:00Z",
        ),
    ]);

    let Some(FactoryOverview::Ready {
        projects,
        needs_you,
        ..
    }) = state.overview.as_mut()
    else {
        return;
    };
    let billing = project(
        "billing",
        "Billing",
        &["acme/invoices", "acme/payments"],
        &projects[0],
    );
    state.projects.insert("billing".to_owned(), billing.clone());
    projects.push(billing);
    needs_you.push(NeedView::from_raw(json!({
        "_tag": "ApprovalNeed",
        "id": "need-approval-2",
        "runId": "run-27",
        "repository": "acme/payments",
        "loop": "billing/implement",
        "item": issue("acme/payments", 27, "Refund a partially captured payment")
    })));
    let title = "Round invoice totals once";
    run_in_flight(state, "acme/payments", "billing/implement", 31, title);
}

fn fold(state: &mut AppState, keys: &[&str]) {
    for key in keys {
        state.set_sidebar_open(key, false);
    }
}

/// The same sidebar with sections and groups folded.
pub(super) fn folded(state: &mut AppState) {
    tree(state);
    fold(state, &["conversations", "project:core", "agents"]);
    state.route = Route::Board {
        project: "core".to_owned(),
    };
}

/// A project with runs that wait and one in flight, over the short Instance section of an operator
/// who folded the agents and the workers.
pub(super) fn mixed_runs(state: &mut AppState) {
    tree(state);
    let title = "Keep the cache warm between attempts";
    run_in_flight(state, "acme/core", "core/implement", 151, title);
    fold(state, &["agents", "workers"]);
}

/// Every project folded, so that its row counts its runs.
pub(super) fn projects_folded(state: &mut AppState) {
    mixed_runs(state);
    fold(state, &["project:core", "project:billing"]);
}

/// More projects than a short window has room for.
pub(super) fn six_projects(state: &mut AppState) {
    mixed_runs(state);
    let Some(FactoryOverview::Ready { projects, .. }) = state.overview.as_mut() else {
        return;
    };
    for (id, name) in [
        ("docs", "Docs"),
        ("mobile", "Mobile"),
        ("infra", "Infrastructure"),
        ("starter", "Starter"),
    ] {
        let repository = format!("acme/{id}");
        let project = project(id, name, &[&repository], &projects[0]);
        projects.push(project);
    }
}

pub(super) fn instance_folded(state: &mut AppState) {
    mixed_runs(state);
    fold(state, &["instance"]);
}

/// A run in a repository that no project has.
pub(super) fn run_without_project(state: &mut AppState) {
    mixed_runs(state);
    let title = "Pin the base image of the sandbox";
    run_in_flight(state, "acme/sandbox", "sandbox/implement", 8, title);
}

/// The sidebar, status bar, and Overview in an operator's own arrangement.
pub(super) fn arranged(state: &mut AppState) {
    tree(state);
    state.slots.set_layout(&json!({
        "sidebar": ["overview", "projects"],
        "status_bar": ["slots", "needs-you", "connection"],
        "overview": ["running", "needs-attention", "workers"],
    }));
}

pub(super) fn account_menu(state: &mut AppState) {
    tree(state);
    state.assume_app_badge();
    state.sidebar_ui.account_menu_open = true;
}

/// Opens the menu of a conversation, as a right click at `at` on its row `row` does.
fn right_click_conversation(state: &mut AppState, row: &str, at: PointerPress) {
    let anchor = MenuAnchor::Row {
        at,
        row: Some(row.to_owned()),
    };
    state.open_row_menu(RowItem::Conversation("conv-3".to_owned()), anchor);
}

/// A conversation's row with its menu open.
pub(super) fn conversation_menu(state: &mut AppState) {
    tree(state);
    let at = PointerPress { x: 160.0, y: 258.0 };
    right_click_conversation(state, "nav-conversation-conv-3", at);
}

/// The pointer on a conversation, whose row shows its archive button.
pub(super) fn conversation_hover(state: &mut AppState) {
    tree(state);
    rune::scene_hover("nav-conversation-conv-2");
}

/// The unread conversations of one project, with the filter menu open.
pub(super) fn conversations_filtered(state: &mut AppState) {
    tree(state);
    state.toggle_conversation_filter(ConversationFilter::UNREAD);
    state.filter_conversations_by(ScopeFilter::Project("core".to_owned()));
    state.conversation_ui.filter_menu = Some(ConversationList::Sidebar);
}

/// The panel that lists the conversations, over the page.
fn inbox(state: &mut AppState) {
    tree(state);
    state.toggle_conversation_panel();
}

/// The pointer on a row of the inbox, which shows its archive button as a row of the sidebar does.
pub(super) fn inbox_hover(state: &mut AppState) {
    inbox(state);
    rune::scene_hover("panel-conv-row-conv-2");
}

/// A row of the inbox with its menu open.
pub(super) fn inbox_menu(state: &mut AppState) {
    inbox(state);
    let at = PointerPress { x: 960.0, y: 290.0 };
    right_click_conversation(state, "panel-conv-row-conv-3", at);
}

/// The inbox under the filters of [`conversations_filtered`], with its filter menu open.
pub(super) fn inbox_filtered(state: &mut AppState) {
    conversations_filtered(state);
    state.toggle_conversation_panel();
    state.conversation_ui.filter_menu = Some(ConversationList::Inbox);
}

/// The composer for a new conversation, scoped to a project.
pub(super) fn new_conversation(state: &mut AppState) {
    scene_conversations(state);
    state.start_new_conversation_view(false);
}
