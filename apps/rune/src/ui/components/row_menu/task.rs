//! The entries of a task, with the submenus **Run history** and **Move to**.

use std::rc::Rc;

use rune::{El, Tx, el, icon, row};
use rune_kit::{MenuEntry, MenuItem};
use usine_rune_core::api::types::{BoardTaskView, RunSummaryView, is_pr_kind};
use usine_rune_core::commands::AppCommand;

use super::run::{item_subject, plain_actions, run_again};
use super::{Does, Entry, Groups, Mark, close, copy_link, copy_text, follow, open_in_new_tab};
use crate::commands::{CommandCall, ids, task_target};
use crate::state::{
    AppState, RowItem, RowSubmenu, TaskList, TaskRunHistoryCache, age_label, full_time_label,
};
use crate::theme::icons;
use crate::ui::board::card::{current_run, origin_number};
use crate::ui::board::{self, commit_board_move};
use crate::ui::components::{
    MenuItemExt, item_state_icon, open_external_url, usine_mark_running_el,
};
use crate::ui::shell::sidebar;
use crate::ui::tasks;

/// The keys of the entries with a submenu.
pub(super) const RUN_HISTORY: &str = "run-history";
pub(super) const MOVE_TO: &str = "move-to";

/// Finds the task by the key of its item in the list with the row. The sidebar can list one that no
/// read has shown yet: then there is no card.
fn listed(
    state: &AppState,
    project: &str,
    item_key: &str,
    list: TaskList,
) -> Option<Option<BoardTaskView>> {
    match list {
        TaskList::Board => board::card_of(state, project, item_key).map(Some),
        TaskList::Tasks => {
            tasks::listed_task(state, project, item_key).map(|task| Some(task.clone()))
        }
        TaskList::Sidebar => sidebar::running::lists_task(state, item_key)
            .then(|| board::card_of(state, project, item_key)),
    }
}

/// The run `id` of the task as `list` has it.
pub(super) fn listed_run(
    state: &AppState,
    project: &str,
    item_key: &str,
    list: TaskList,
    id: &str,
) -> Option<RunSummaryView> {
    let item = listed(state, project, item_key, list)??;
    let mut runs = current_run(&item).into_iter().chain(&item.run);
    runs.find(|run| run.id == id).cloned()
}

pub(super) fn entries(
    state: &AppState,
    project: &str,
    item_key: &str,
    list: TaskList,
) -> Option<Groups> {
    let listed = listed(state, project, item_key, list)?;
    let (repository, number) = item_key.rsplit_once('#')?;
    let (repository, number) = match &listed {
        Some(item) => (item.repository.as_str(), origin_number(item)),
        None => (repository, number.parse().ok()?),
    };
    let open = task_target(project, repository, number);
    let kind = listed.as_ref().and_then(|item| item.origin_item());
    let glyph = match kind.is_some_and(|item| is_pr_kind(&item.kind)) {
        true => &icons::PULL_REQUEST,
        false => &icons::ISSUE,
    };
    let mut opens = vec![
        Entry::command("Open", glyph, open.clone()).access('o'),
        open_in_new_tab(&open),
    ];
    let mut actions = Vec::new();
    let mut last = Vec::new();
    let mut cancel = None;
    if let Some(item) = &listed {
        let run = current_run(item);
        if let Some(run) = run {
            let run = ids::RUN_OPEN.on(run.id.as_str());
            opens.push(Entry::command("Open run", &icons::PLAY, run).access('u'));
        }
        if item.run_count > u64::from(run.is_some()) {
            opens.push(run_history(state, item));
        }
        let changes = !state.in_setup();
        if changes && !sending(state, item) {
            let subject = Some(item_subject(&item.kind, item.number));
            let of = RowItem::Task {
                project: project.to_owned(),
                item_key: item_key.to_owned(),
                list,
            };
            // The actions of a run that opened the task's issue are on the task of its own item.
            let mut offered = run
                .filter(|run| item.is_item_run(run))
                .map_or_else(Vec::new, |run| plain_actions(state, run, of, subject));
            cancel = offered.pop_if(|action| action.command == ids::RUN_CANCEL);
            actions.extend(offered.into_iter().map(|action| action.entry()));
            let ended = item.run.as_ref().filter(|run| item.is_item_run(run));
            actions.extend(ended.and_then(|ended| {
                let item_key = Some(item.item_key.clone());
                let again = run_again(ended, Some(project.to_owned()), item_key)?;
                Some(Entry {
                    badge: Some(ended.loop_name.clone()),
                    ..again.entry()
                })
            }));
        }
        actions.extend(
            changes
                .then(|| move_to(project, state, item, list))
                .flatten(),
        );
        last.extend(github_links(state, item));
    }
    opens = opens
        .into_iter()
        .map(|entry| entry.run_with(follow(list == TaskList::Sidebar)))
        .collect();
    last.extend(copy_link(state, &open));
    last.push(copy_text(
        "Copy number",
        'n',
        format!("#{number}"),
        "Number copied",
    ));
    last.extend(cancel.map(|action| action.entry()));
    Some(vec![opens, actions, last])
}

/// Whether an action on a run of the task is on its way to the server.
fn sending(state: &AppState, item: &BoardTaskView) -> bool {
    let runs = current_run(item).into_iter().chain(&item.run);
    let actions = &state.board_ui.pending_run_actions;
    runs.into_iter().any(|run| state.run_busy(&run.id)) || actions.contains_key(&item.item_key)
}

/// A link for every issue and pull request of the task.
fn github_links(state: &AppState, item: &BoardTaskView) -> Vec<Entry> {
    let link = |key: &str, kind: &str, item_state: &str, number: u64, url: &str| {
        let href = url.to_owned();
        let glyph = icon(item_state_icon(kind, item_state), 14.0);
        let open = Entry::act(
            format!("Open #{number} on GitHub"),
            &icons::EXTERNAL,
            move |s, tx| open_external_url(s, &href, tx),
        );
        Entry {
            key: format!("github-{key}"),
            mark: Mark::Lead(glyph.color(state.theme.colors.item_state_tone(item_state))),
            ..open
        }
    };
    if item.items.is_empty() {
        return vec![link(
            &item.item_key,
            &item.kind,
            &item.state,
            item.number,
            &item.url,
        )];
    }
    let members = item.items.iter();
    members
        .map(|m| link(&m.item_key, &m.kind, &m.state, m.number, &m.url))
        .collect()
}

/// Sends for the earlier runs of a task.
fn load_history(state: &mut AppState, repository: &str, number: u64) {
    let history = &mut state.board_ui.run_history;
    let entry = history.entry((repository.to_owned(), number)).or_default();
    entry.loading = true;
    entry.error = None;
    state.send(AppCommand::LoadTaskRunHistory {
        repository: repository.to_owned(),
        number,
    });
}

/// The submenu of the runs before the one that the task shows. They load as it opens.
fn run_history(state: &AppState, item: &BoardTaskView) -> Entry {
    let shown = current_run(item).map(|run| run.id.as_str());
    let cached = cached_history(state, item);
    let past = || {
        let runs = cached.iter().flat_map(|cache| cache.runs.iter().flatten());
        runs.filter(move |run| Some(run.id.as_str()) != shown)
    };
    let pages = past()
        .map(|run| (past_run_key(run), ids::RUN_OPEN.on(run.id.as_str())))
        .collect();
    let entries = if state.row_submenu_open(RowSubmenu::RunHistory) {
        let runs = past().map(|run| past_run(state, run)).collect();
        history_entries(state, item, runs)
    } else {
        Vec::new()
    };
    let repository = item.repository.clone();
    let number = origin_number(item);
    let opened = move |s: &mut AppState| {
        let cache = s.board_ui.run_history.get(&(repository.clone(), number));
        if cache.is_none_or(|c| !c.loading && c.runs.is_none()) {
            load_history(s, &repository, number);
        }
    };
    let does = Does::Submenu {
        submenu: RowSubmenu::RunHistory,
        entries,
        pages,
        opened: Rc::new(opened),
    };
    Entry::new("Run history", &icons::HISTORY, does)
}

fn cached_history<'a>(
    state: &'a AppState,
    item: &BoardTaskView,
) -> Option<&'a TaskRunHistoryCache> {
    let task = (item.repository.clone(), origin_number(item));
    state.board_ui.run_history.get(&task)
}

/// `runs`, or what stands in their place while there are none.
fn history_entries(state: &AppState, item: &BoardTaskView, runs: Vec<MenuEntry>) -> Vec<MenuEntry> {
    let number = origin_number(item);
    let Some(cache) = cached_history(state, item).filter(|cache| !cache.loading) else {
        return vec![note("Loading runs…")];
    };
    if cache.error.is_some() {
        let repository = item.repository.clone();
        let retry = MenuItem::new("Could not load runs. Retry")
            .key("history-retry")
            .danger(true)
            .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                // Picking an item closes the submenu, which shows what comes back.
                s.set_row_submenu(Some(RowSubmenu::RunHistory));
                load_history(s, &repository, number);
                tx.focus_when_shown(format!("{RUN_HISTORY}-sub-menu"), tx.by_keys());
            });
        // The retry goes away as the runs load. Until they arrive, the focus is on **Run history**,
        // as it is while they load for the first time. Without a size, the element returns the focus
        // of the entries around it.
        let focus_return = el()
            .key("focus-return")
            .size(0.0, 0.0)
            .focus_return(RUN_HISTORY);
        return vec![MenuEntry::item(retry), MenuEntry::Custom(focus_return)];
    }
    if runs.is_empty() {
        return vec![note("No earlier runs")];
    }
    runs
}

/// An entry that only says something.
fn note(label: &str) -> MenuEntry {
    MenuEntry::item(MenuItem::new(label).disabled(true))
}

fn past_run_key(run: &RunSummaryView) -> String {
    format!("history-run-{}", run.id)
}

fn past_run(state: &AppState, run: &RunSummaryView) -> MenuEntry {
    let theme = &state.theme;
    let open_run: CommandCall = ids::RUN_OPEN.on(run.id.as_str());
    let mark: El = if run.state == "Running" {
        usine_mark_running_el(12.0, theme)
    } else {
        el().size(6.0, 6.0)
            .radius(999.0)
            .fill(theme.colors.state_tone(run.state.as_str()))
    };
    let item = MenuItem::new(run.loop_name.clone())
        .key(past_run_key(run))
        .lead(row().size(14.0, 14.0).center().child(mark))
        .description(format!(
            "{} · {}",
            run.state.label_text(),
            age_label(&run.opened_at)
        ))
        .tip(
            format!("Opened {}", full_time_label(&run.opened_at)),
            state.chord(open_run.clone()),
        )
        .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
            close(s);
            s.follow_link(open_run.clone(), tx);
        });
    MenuEntry::item(item)
}

/// The submenu of the lanes that the task can move to.
fn move_to(project: &str, state: &AppState, item: &BoardTaskView, list: TaskList) -> Option<Entry> {
    let lanes = board::move_targets(state, project, item, list);
    if lanes.is_empty() {
        return None;
    }
    let lanes = lanes.into_iter().map(|lane| {
        let project = project.to_owned();
        let item = item.clone();
        let to_lane = lane.id().to_owned();
        let move_item = MenuItem::new(lane.name())
            .key(format!("move-lane-{}", lane.id()))
            .on_select(move |s: &mut AppState| {
                close(s);
                commit_board_move(s, &project, &item, &to_lane, list);
            });
        MenuEntry::item(move_item)
    });
    let does = Does::Submenu {
        submenu: RowSubmenu::MoveTo,
        entries: lanes.collect(),
        pages: Vec::new(),
        opened: Rc::new(|_: &mut AppState| {}),
    };
    Some(Entry::new("Move to", &icons::BOARD, does))
}
