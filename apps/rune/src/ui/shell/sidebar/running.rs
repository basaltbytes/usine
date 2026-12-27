//! The Running section: items that wait for the operator, then the attempts in flight.

use rune::{Align, El, text};
use usine_rune_core::api::types::{BoardItemLink, FailureView, NeedView, RunningAttemptView};

use super::row::{Section, TreeRow, detail, sub_label};
use crate::commands::{ids, run_target, task_target};
use crate::state::{AppState, RUNNING, Route, RowItem, RunList, TaskList};
use crate::theme::UsineTheme;
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::state_dot;
use crate::ui::live_clock::LiveClockKind;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::overview_needs::need_kind_label;
use crate::ui::run::parts::short_loop_name;

enum Progress {
    Waits(&'static str),
    Since(String),
}

enum Target {
    Run(String),
    Task { repository: String, number: u64 },
}

struct Item {
    project: Option<String>,
    target: Target,
    title: String,
    progress: Progress,
}

/// Work in flight.
struct Running {
    items: Vec<Item>,
}

impl Running {
    fn collect(state: &AppState) -> Self {
        let needs = state.overview.as_ref().map_or(&[][..], |o| o.needs_you());
        let mut items: Vec<Item> = Vec::new();
        for item in needs.iter().filter_map(|need| need_item(state, need)) {
            push_unseen(&mut items, item);
        }
        for entry in &state.desk.running {
            push_unseen(&mut items, attempt_item(state, entry));
        }
        Self { items }
    }

    fn section(&self, state: &AppState, theme: &UsineTheme) -> El {
        Section::new(RUNNING, "Running")
            .count(self.items.len())
            .build(state, theme, || {
                // Items of no known project come first, where no project's heading claims them.
                let mut rows: Vec<El> = self.group(None, state, theme).collect();
                for project in state.ordered_projects() {
                    let pid = project.project_id();
                    let mut items = self.group(Some(pid.as_ref()), state, theme).peekable();
                    if items.peek().is_some() {
                        rows.push(sub_label(project.display_name(), theme));
                        rows.extend(items);
                    }
                }
                rows
            })
    }

    fn group<'a>(
        &'a self,
        project: Option<&'a str>,
        state: &'a AppState,
        theme: &'a UsineTheme,
    ) -> impl Iterator<Item = El> + 'a {
        self.items
            .iter()
            .filter(move |item| item.project.as_deref() == project)
            .map(move |item| item_row(item, state, theme))
    }
}

pub(super) fn section(state: &AppState) -> El {
    Running::collect(state).section(state, &state.theme)
}

/// The items that have a row now: none while the section is folded or left out of the sidebar.
fn listed_items(state: &AppState) -> Vec<Item> {
    if !super::shows(state, RUNNING) || !state.sidebar_open(RUNNING) {
        return Vec::new();
    }
    Running::collect(state).items
}

/// The row of a run in the section.
pub(crate) struct RunRow {
    pub(crate) project: Option<String>,
}

pub(crate) fn run_row(state: &AppState, run: &str) -> Option<RunRow> {
    let mut items = listed_items(state).into_iter();
    let item = items.find(|item| matches!(&item.target, Target::Run(id) if id == run))?;
    Some(RunRow {
        project: item.project,
    })
}

/// Whether the section has a row for this task, which has no run.
pub(crate) fn lists_task(state: &AppState, item_key: &str) -> bool {
    listed_items(state).iter().any(|item| {
        matches!(&item.target, Target::Task { repository, number }
            if format!("{repository}#{number}") == item_key)
    })
}

/// Returns whether the section shows the run of the open run page.
pub(super) fn lists_open_run(state: &AppState) -> bool {
    matches!(state.route, Route::RunDetail { .. })
        && listed_items(state).iter().any(|item| is_open(item, state))
}

fn push_unseen(items: &mut Vec<Item>, item: Item) {
    if !items
        .iter()
        .any(|seen| target_key(&seen.target) == target_key(&item.target))
    {
        items.push(item);
    }
}

fn target_key(target: &Target) -> String {
    match target {
        Target::Run(id) => format!("nav-run-{}", sanitize_key_segment(id)),
        Target::Task { repository, number } => {
            format!("nav-task-{}-{number}", sanitize_key_segment(repository))
        }
    }
}

fn is_open(item: &Item, state: &AppState) -> bool {
    matches!(
        (&item.target, &state.route),
        (Target::Run(id), Route::RunDetail { run_id, .. }) if id == run_id
    )
}

fn item_row(item: &Item, state: &AppState, theme: &UsineTheme) -> El {
    let key = target_key(&item.target);
    let row = TreeRow::new(item.title.clone())
        .nested(1)
        .selected(is_open(item, state));
    let row = match &item.progress {
        Progress::Waits(reason) => row
            .mark(state_dot("needs-you", theme))
            .trailing(detail(
                text(*reason),
                theme.ink(theme.colors.needs_you),
                theme,
            ))
            .description(*reason),
        Progress::Since(started) => {
            let clock = state.live_clocks.bind(
                key.clone(),
                started,
                LiveClockKind::BoardElapsed,
                state.deterministic_now_ms,
            );
            row.mark(state_dot("Running", theme))
                .detail(clock.el().align(Align::End))
                .description("Running")
        }
    };
    let row = match (&item.target, item.project.as_deref()) {
        (Target::Run(id), project) => {
            let of = RowItem::Run {
                id: id.clone(),
                list: RunList::Sidebar,
            };
            row.build_item(key, state, run_target(project, id), of)
        }
        (Target::Task { repository, number }, Some(project)) => {
            let of = RowItem::Task {
                project: project.to_owned(),
                item_key: format!("{repository}#{number}"),
                list: TaskList::Sidebar,
            };
            let command = task_target(project, repository, *number);
            row.build_item(key, state, command, of)
        }
        // Only a project has task pages. Overview lists every need.
        (Target::Task { .. }, None) => row.build(key, theme, ids::NAV_OVERVIEW),
    };
    match &item.target {
        Target::Run(id) => row.prefetch_run(id),
        Target::Task { repository, number } => row.prefetch_task(repository, *number),
    }
}

fn attempt_item(state: &AppState, entry: &RunningAttemptView) -> Item {
    let run = &entry.run;
    Item {
        project: state.project_of_run(run),
        target: Target::Run(run.id.clone()),
        title: title(
            state,
            entry.item.as_ref(),
            Some(&run.item_key),
            &run.loop_name,
        ),
        progress: Progress::Since(entry.attempt.started_at.clone()),
    }
}

/// Returns `None` for a need about the instance, such as a failing worker: Overview lists it.
fn need_item(state: &AppState, need: &NeedView) -> Option<Item> {
    let run = need.run_id().and_then(|id| state.run_summary(id));
    let item_key = need
        .item_key()
        .or_else(|| run.map(|run| run.item_key.as_str()));
    let target = match need.run_id() {
        Some(id) => Target::Run(id.to_owned()),
        None => {
            let (repository, number) = need.ask_item()?;
            Target::Task {
                repository: repository.to_owned(),
                number,
            }
        }
    };
    let loop_name = need
        .loop_name()
        .or_else(|| run.map(|run| run.loop_name.as_str()));
    let repository = need.repository();
    let project = need
        .projects()
        .into_iter()
        .find(|id| state.lists_project(id))
        .or_else(|| state.project_of(loop_name, repository.as_deref()));
    let reason = match need.tag() {
        "ApprovalNeed" => "Approval",
        "RunFailureNeed"
            if need
                .failure_view()
                .as_ref()
                .is_some_and(FailureView::is_question) =>
        {
            "Question"
        }
        "RunFailureNeed" => "Failed",
        "CycleBudgetNeed" => "Budget used",
        "BackgroundWaitNeed" => "Waiting",
        tag => need_kind_label(tag),
    };
    Some(Item {
        project,
        target,
        title: title(
            state,
            need.item_link().as_ref(),
            item_key,
            loop_name.unwrap_or_default(),
        ),
        progress: Progress::Waits(reason),
    })
}

/// Titles an item by the issue it started from, as Overview does. A scheduled run has no item,
/// so its loop names it.
fn title(
    state: &AppState,
    item: Option<&BoardItemLink>,
    item_key: Option<&str>,
    loop_name: &str,
) -> String {
    let origin = item_key.and_then(|key| origin_item(state, key));
    if let Some(item) = origin.or(item) {
        return format!("#{} {}", item.number, item.title);
    }
    let loop_name = short_loop_name(loop_name);
    match item_key
        .and_then(|key| key.rsplit_once('#'))
        .and_then(|(_, number)| number.parse::<u64>().ok())
    {
        Some(number) => format!("#{number} {loop_name}"),
        None => loop_name.to_owned(),
    }
}

fn origin_item<'a>(state: &'a AppState, item_key: &str) -> Option<&'a BoardItemLink> {
    let identity = state
        .overview
        .iter()
        .flat_map(|overview| overview.identities())
        .find(|identity| {
            identity.item_key == item_key || identity.items.iter().any(|i| i.item_key == item_key)
        });
    if let Some(identity) = identity {
        let issues = identity.items.iter().filter(|item| item.kind == "issue");
        return issues
            .min_by_key(|item| item.number)
            .or_else(|| identity.items.iter().min_by_key(|item| item.number));
    }
    state
        .ordered_projects()
        .into_iter()
        .flat_map(|project| &project.board.lanes)
        .flat_map(|lane| lane.items())
        .find(|card| card.item_key == item_key || card.items.iter().any(|i| i.item_key == item_key))
        .and_then(|card| card.origin_item())
}
