//! The entries of a conversation, of what opens a page, and of a project.

use usine_rune_core::api::types::is_pr_kind;

use super::{Entry, Groups, RunCommand, copy_link, open_in_drawer, open_in_new_tab};
use crate::commands::{CommandCall, ids, task_route};
use crate::state::{AppState, PageList, Route, project_fold_key};
use crate::theme::icons;
use crate::ui::components::{is_http_or_https_url, open_external_url};
use crate::ui::conversations::menu::archive_action;
use crate::ui::shell::{breadcrumbs, sidebar};

pub(super) fn conversation(state: &AppState, id: &str) -> Option<Groups> {
    let mut listed = state.conversations.iter();
    let entry = listed.find(|entry| entry.conversation.id == id)?;
    if !state.shows_conversations() {
        return None;
    }
    let open = ids::CONVERSATION_OPEN.on(id);
    let copy = ids::CONVERSATION_COPY_LINK.on(id);
    Some(vec![
        vec![
            Entry::command("Open", &icons::CONVERSATIONS, open.clone()).access('o'),
            open_in_new_tab(&open),
            Entry::command("Copy link", &icons::LINK, copy).access('c'),
        ],
        archive_action(entry)
            .map(|archive| {
                Entry::command(archive.label, archive.glyph, archive.call).access(archive.access)
            })
            .into_iter()
            .collect(),
    ])
}

/// The icon of the page that `call` opens, as its tab has it.
fn glyph(state: &AppState, call: &CommandCall) -> &'static rune::Icon {
    let glyphs = [
        (ids::NAV_OVERVIEW, &icons::OVERVIEW),
        (ids::NAV_BOARD, &icons::BOARD),
        (ids::NAV_TASKS, &icons::TASKS),
        (ids::NAV_LOOPS, &icons::LOOPS),
        (ids::LOOP_OPEN, &icons::LOOPS),
        (ids::NAV_CONVERSATIONS, &icons::CONVERSATIONS),
        (ids::CONVERSATION_OPEN, &icons::CONVERSATIONS),
        (ids::NAV_SETUP, &icons::SPARKLES),
        (ids::NAV_AGENTS, &icons::ROBOT),
        (ids::AGENT_OPEN, &icons::ROBOT),
        (ids::NAV_WORKERS, &icons::SERVER),
        (ids::WORKER_OPEN, &icons::SERVER),
        (ids::NAV_PLUGINS, &icons::PLUG),
        (ids::PLUGIN_OPEN, &icons::PLUG),
        (ids::NAV_MEMBERS, &icons::USERS),
        (ids::RUN_OPEN, &icons::PLAY),
        (ids::RUN_OPEN_PAGE, &icons::PLAY),
    ];
    if call.id == ids::TASK_OPEN
        && let Some(Route::TaskDetail {
            project,
            repository,
            number,
        }) = call.target.as_deref().and_then(task_route)
    {
        let kind = state.task_kind(&project, &repository, number);
        return match kind.is_some_and(|kind| is_pr_kind(&kind)) {
            true => &icons::PULL_REQUEST,
            false => &icons::ISSUE,
        };
    }
    let mut glyphs = glyphs.into_iter();
    let glyph = glyphs.find(|(id, _)| *id == call.id);
    glyph.map_or(&icons::GEAR, |(_, glyph)| glyph)
}

fn opens(state: &AppState, call: &CommandCall) -> Vec<Entry> {
    let mut entries = vec![
        Entry::command("Open", glyph(state, call), call.clone()).access('o'),
        open_in_new_tab(call),
    ];
    entries.extend(open_in_drawer(state, call));
    entries
}

pub(super) fn page(state: &AppState, call: &CommandCall, list: PageList) -> Option<Groups> {
    let listed = match list {
        PageList::Sidebar => sidebar::lists_page(state, call),
        PageList::Breadcrumbs => breadcrumbs::links_to(state, call),
    };
    if !listed {
        return None;
    }
    let mut group = opens(state, call);
    if list == PageList::Breadcrumbs {
        let link: RunCommand = |s, call, tx| s.follow_link_at_once(call, tx);
        group = group
            .into_iter()
            .map(|entry| entry.run_with(link))
            .collect();
    }
    group.extend(copy_link(state, call));
    Some(vec![group])
}

/// A link in text can be in the panel or the drawer over the page, which make room for its page.
pub(super) fn link(state: &AppState, call: &CommandCall) -> Groups {
    let link: RunCommand = |s, call, tx| s.follow_from_cover(call, tx);
    let opens = opens(state, call).into_iter();
    let mut group: Vec<_> = opens.map(|entry| entry.run_with(link)).collect();
    group.extend(copy_link(state, call));
    vec![group]
}

pub(super) fn address(url: &str) -> Groups {
    let href = url.to_owned();
    let open = Entry::act("Open", &icons::EXTERNAL, move |s, tx| {
        open_external_url(s, &href, tx);
    });
    let copied = url.to_owned();
    let copy = Entry::act("Copy link", &icons::LINK, move |s, tx| {
        tx.copy(copied.clone());
        s.push_toast_tx("Link copied", false, tx);
    });
    let mut group = Vec::new();
    if is_http_or_https_url(url) {
        group.push(open.access('o'));
    }
    group.push(copy.access('c'));
    vec![group]
}

/// **Fold** or **Unfold** for what the sidebar keeps under `key`.
fn fold(state: &AppState, key: &str) -> Entry {
    if state.sidebar_open(key) {
        let fold = ids::SIDEBAR_FOLD.on(key);
        Entry::command("Fold", &icons::CHEVRON_RIGHT, fold).access('f')
    } else {
        let unfold = ids::SIDEBAR_UNFOLD.on(key);
        Entry::command("Unfold", &icons::CHEVRON_DOWN, unfold).access('u')
    }
}

pub(super) fn project(state: &AppState, id: &str) -> Option<Groups> {
    if !sidebar::lists_project(state, id) {
        return None;
    }
    Some(vec![vec![
        Entry::command("Board", &icons::BOARD, ids::NAV_BOARD.on(id)).access('b'),
        Entry::command(Route::ALL_TASKS, &icons::TASKS, ids::NAV_TASKS.on(id)).access('t'),
        Entry::command("Loops", &icons::LOOPS, ids::NAV_LOOPS.on(id)).access('l'),
        Entry::command("Settings", &icons::GEAR, ids::NAV_PROJECT_SETTINGS.on(id)).access('s'),
        fold(state, &project_fold_key(id)),
    ]])
}

pub(super) fn group(state: &AppState, fold_key: &str, page: &CommandCall) -> Option<Groups> {
    if !sidebar::lists_groups(state) {
        return None;
    }
    let mut group = opens(state, page);
    group.push(fold(state, fold_key));
    Some(vec![group])
}
