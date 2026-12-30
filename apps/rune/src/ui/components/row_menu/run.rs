//! The entries of a run, and the actions on it that its `⋯` button and the keys of its page share.

use std::rc::Rc;

use rune::Tx;
use usine_rune_core::api::types::{AttemptOutcomeView, FailureView, RunSummaryView, is_pr_kind};
use usine_rune_core::commands::{AppCommand, RunActionKind};

use super::{
    Act, Does, Entry, Groups, copy_link, copy_text, follow, open_in_drawer, open_in_new_tab,
};
use crate::commands::{CommandId, ids, page, run_page_target};
use crate::state::{
    AppState, CancelRunConfirm, Route, RowItem, RunEditFormState, RunEditIntent, RunList,
};
use crate::theme::icons;
use crate::ui::board::uncarded;
use crate::ui::overview;
use crate::ui::shell::sidebar;
use crate::ui::stall::retry_description;

/// Something that the operator can do with a run now.
pub(crate) struct RunAction {
    /// What the page of a task calls it for its newest run.
    pub(crate) command: CommandId,
    pub(crate) label: &'static str,
    pub(crate) act: Act,
    glyph: &'static rune::Icon,
    access: char,
    help: Option<String>,
}

impl RunAction {
    fn new(
        command: CommandId,
        label: &'static str,
        glyph: &'static rune::Icon,
        access: char,
        act: impl Fn(&mut AppState) + 'static,
    ) -> Self {
        Self {
            command,
            label,
            act: Rc::new(move |s: &mut AppState, _: &mut Tx| act(s)),
            glyph,
            access,
            help: None,
        }
    }

    pub(super) fn entry(self) -> Entry {
        let cancels = self.command == ids::RUN_CANCEL;
        let label = match cancels {
            // It asks first.
            true => format!("{}…", self.label),
            false => self.label.to_owned(),
        };
        let act = self.act;
        let does = Does::Act { act, command: None };
        Entry {
            danger: cancels,
            help: self.help,
            ..Entry::new(label, self.glyph, does).access(self.access)
        }
    }
}

/// Approves or retries `run`, or asks before it is canceled. `of` is the item with the menu, and
/// `subject` names the issue or pull request of the run, as in `issue #142`.
pub(super) fn plain_actions(
    state: &AppState,
    run: &RunSummaryView,
    of: RowItem,
    subject: Option<String>,
) -> Vec<RunAction> {
    let mut actions = Vec::new();
    if run.can.approve.allowed {
        let id = run.id.clone();
        let approve = move |s: &mut AppState| {
            s.start_run_action(&id, RunActionKind::Approve, "Approving…");
        };
        actions.push(RunAction::new(
            ids::RUN_APPROVE,
            "Approve",
            &icons::CHECK,
            'a',
            approve,
        ));
    }
    if run.can.retry.allowed {
        let id = run.id.clone();
        let retry = move |s: &mut AppState| {
            s.start_run_action(&id, RunActionKind::Retry, "Retrying…");
        };
        actions.push(RunAction {
            help: Some(retry_description(&run.agent_brain, state)),
            ..RunAction::new(ids::RUN_RETRY, "Retry", &icons::REFRESH, 'r', retry)
        });
    }
    if state.can_cancel(run) {
        let confirm = CancelRunConfirm {
            of,
            run_id: run.id.clone(),
            loop_name: run.loop_name.clone(),
            subject,
        };
        actions.push(RunAction::new(
            ids::RUN_CANCEL,
            "Cancel run",
            &icons::CLOSE,
            'x',
            move |s| s.cancel_run_confirm = Some(confirm.clone()),
        ));
    }
    actions
}

/// **Run again** for the ended `run`. `item_key` names the item whose card shows the progress.
pub(super) fn run_again(
    run: &RunSummaryView,
    project: Option<String>,
    item_key: Option<String>,
) -> Option<RunAction> {
    let id = run.id.clone();
    let again = move |s: &mut AppState| {
        s.run_again_unchanged(&id, project.as_deref(), item_key.clone());
    };
    let action = RunAction::new(ids::RUN_AGAIN, "Run again", &icons::PLAY, 'g', again);
    run.can.run_again.allowed.then_some(action)
}

/// What the operator can do with `run` now, from its row in `list`. Only the history of a task has
/// the forms that edit a run, and closes a failure.
pub(crate) fn run_actions(
    state: &AppState,
    run: &RunSummaryView,
    project: Option<&str>,
    list: &RunList,
) -> Vec<RunAction> {
    if state.run_busy(&run.id) {
        return Vec::new();
    }
    let of = RowItem::Run {
        id: run.id.clone(),
        list: list.clone(),
    };
    let mut actions = plain_actions(state, run, of, subject(state, run));
    let last = actions.pop_if(|action| action.command == ids::RUN_CANCEL);
    let in_history = *list == RunList::History;
    if in_history && run.can.edit_and_retry.allowed {
        actions.push(edit(
            run,
            RunEditIntent::Retry,
            ids::RUN_EDIT_AND_RETRY,
            "Edit and retry",
            'e',
        ));
    }
    actions.extend(run_again(run, project.map(str::to_owned), None));
    if in_history && run.can.run_again.allowed {
        actions.push(edit(
            run,
            RunEditIntent::RunAgain,
            ids::RUN_EDIT_AND_RUN_AGAIN,
            "Edit and run again",
            'w',
        ));
    }
    if in_history {
        actions.extend(resolve(run));
    }
    actions.extend(last);
    actions
}

/// Closes the failure of the last attempt without another one.
fn resolve(run: &RunSummaryView) -> Option<RunAction> {
    let attempt = run.attempts.last()?;
    let failure = attempt
        .outcome
        .as_ref()
        .and_then(AttemptOutcomeView::failure);
    let label = match failure.is_some_and(FailureView::is_question) {
        true => "Mark answered",
        false => "Mark resolved",
    };
    let (id, attempt_id) = (run.id.clone(), attempt.id.clone());
    let resolve = move |s: &mut AppState| {
        let attempt_id = attempt_id.clone();
        let action = RunActionKind::ResolveFailure { attempt_id };
        s.start_run_action(&id, action, "Marking resolved…");
    };
    let action = RunAction::new(ids::RUN_RESOLVE, label, &icons::ISSUE_CLOSED, 'm', resolve);
    run.can.resolve_failure.allowed.then_some(action)
}

/// Opens the form that changes the task and the agent of `run` first, and reads that task.
fn edit(
    run: &RunSummaryView,
    intent: RunEditIntent,
    command: CommandId,
    label: &'static str,
    access: char,
) -> RunAction {
    let id = run.id.clone();
    let agent = run.agent.clone();
    RunAction::new(command, label, &icons::EDIT, access, move |s| {
        let Some(active) = s.active_task.as_mut() else {
            return;
        };
        let form = RunEditFormState::new(intent, "", &agent);
        active.step_editing = Some((id.clone(), form));
        let task = active.key.clone();
        s.send(AppCommand::LoadRunText {
            task,
            run_id: id.clone(),
            part: "task".to_owned(),
        });
    })
}

/// Formats an item for sentences, e.g. `issue #142` or `pull request #188`.
pub(crate) fn item_subject(kind: &str, number: u64) -> String {
    let noun = if is_pr_kind(kind) {
        "pull request"
    } else {
        "issue"
    };
    format!("{noun} #{number}")
}

/// The issue or pull request of a run. A scheduled run has none.
fn subject(state: &AppState, run: &RunSummaryView) -> Option<String> {
    let (_, number) = run.item_key.rsplit_once('#')?;
    let number: u64 = number.parse().ok()?;
    let desk = &state.desk;
    let running = desk.running.iter().filter_map(|entry| entry.item.as_ref());
    let recent = desk.last_outcomes.iter();
    let recent = recent.filter_map(|entry| entry.item.as_ref());
    let linked = running
        .chain(recent)
        .map(|item| (&item.item_key, &item.kind));
    let task = state
        .active_task
        .iter()
        .filter_map(|page| page.task.as_ref());
    let of_task = task.flat_map(|task| &task.items);
    let mut items = linked.chain(of_task.map(|item| (&item.item_key, &item.kind)));
    let kind = items.find(|(key, _)| **key == run.item_key);
    Some(kind.map_or_else(
        || format!("#{number}"),
        |(_, kind)| item_subject(kind, number),
    ))
}

/// A run with a row in a list.
struct ListedRun<'a> {
    /// A run that only its ID is known of has none.
    summary: Option<&'a RunSummaryView>,
    project: Option<String>,
}

fn listed<'a>(state: &'a AppState, id: &str, list: &RunList) -> Option<ListedRun<'a>> {
    let of = |summary: &'a RunSummaryView| ListedRun {
        project: state.project_of_run(summary),
        summary: Some(summary),
    };
    let mut running = state.desk.running.iter();
    match list {
        RunList::Sidebar => {
            let row = sidebar::running::run_row(state, id)?;
            Some(ListedRun {
                summary: state.current_run(id),
                project: row.project,
            })
        }
        RunList::Running => {
            if !overview::shows_section(state, "running") {
                return None;
            }
            let entry = running.find(|entry| entry.run.id == id)?;
            Some(of(&entry.run))
        }
        RunList::Recent => {
            if !overview::shows_section(state, "recent-runs") {
                return None;
            }
            let mut outcomes = state.desk.last_outcomes.iter();
            let entry = outcomes.find(|entry| entry.run.id == id)?;
            Some(of(&entry.run))
        }
        RunList::History => {
            let task = state.active_task.as_ref()?.task.as_ref()?;
            let run = task.runs.iter().find(|run| run.id == id)?;
            let project = state.route.active_project().map(str::to_owned);
            Some(ListedRun {
                summary: Some(run),
                project: project.or_else(|| state.project_of_run(run)),
            })
        }
        RunList::Uncarded => {
            let Route::Board { project } = &state.route else {
                return None;
            };
            let runs = uncarded::runs_without_card(state.project_by_id(project)?);
            let summary = runs.into_iter().find(|shown| shown.run.id == id)?.run;
            Some(ListedRun {
                summary: Some(summary),
                project: Some(project.clone()),
            })
        }
        RunList::Attempts(worker) => {
            let mut attempts = running.filter(|entry| entry.attempt.worker == *worker);
            attempts
                .find(|entry| entry.run.id == id)
                .map(|entry| of(&entry.run))
        }
        RunList::Machines(worker) => {
            let data = state.workers_ui.data.as_ref();
            let mut workers = data.iter().flat_map(|data| &data.workers);
            let page = workers.find(|shown| shown.name == *worker)?;
            let mut runs = page
                .machines
                .iter()
                .map(|machine| machine.run_id.as_deref());
            runs.any(|run| run == Some(id))
                .then(|| match state.current_run(id) {
                    Some(run) => of(run),
                    None => ListedRun {
                        summary: None,
                        project: None,
                    },
                })
        }
    }
}

/// The run `id` as `list` has it.
pub(super) fn listed_run(state: &AppState, id: &str, list: &RunList) -> Option<RunSummaryView> {
    listed(state, id, list)?.summary.cloned()
}

/// Whether the history of the task on screen gives the actions of this run as commands of the page:
/// only for its newest run, and not while an action or a form of that run is on its way or the app
/// asks whether to cancel it.
pub(crate) fn supplies_page_commands(state: &AppState, id: &str) -> bool {
    let Some(active) = &state.active_task else {
        return false;
    };
    let newest = active.task.as_ref().and_then(|task| task.runs.first());
    let editing = active.step_editing.as_ref();
    newest.is_some_and(|run| run.id == id)
        && !state.run_busy(id)
        && state.cancel_run_confirm.is_none()
        && !editing.is_some_and(|(run, form)| run == id && form.submitting)
}

pub(super) fn entries(state: &AppState, id: &str, list: &RunList) -> Option<Groups> {
    let run = listed(state, id, list)?;
    let project = run.project.as_deref();
    let open_page = run_page_target(project, id);
    // A press on a row of the sidebar opens the page of its run, so **Open** does too.
    let on_sidebar = *list == RunList::Sidebar;
    let open = match on_sidebar {
        true => open_page.clone(),
        false => ids::RUN_OPEN.on(id),
    };
    let mut opens = vec![Entry::command("Open", &icons::PLAY, open.clone()).access('o')];
    if !on_sidebar && !state.can_add_tabs() {
        opens.push(Entry::command("Open run page", &icons::EXPAND, open_page).access('p'));
    }
    opens.push(open_in_new_tab(&open));
    opens.extend(open_in_drawer(state, &open));
    opens = opens
        .into_iter()
        .map(|entry| entry.run_with(follow(on_sidebar)))
        .collect();

    let history = *list == RunList::History;
    let mut actions = match run.summary {
        Some(summary) => run_actions(state, summary, project, list),
        None => Vec::new(),
    };
    let cancel = actions.pop_if(|action| action.command == ids::RUN_CANCEL);
    let supplied = history && supplies_page_commands(state, id);
    let entry = |action: RunAction| {
        if supplied {
            on_page(state, action)
        } else {
            Some(action.entry())
        }
    };
    let actions = actions.into_iter().filter_map(entry).collect();
    let mut last: Vec<Entry> = copy_link(state, &open).into_iter().collect();
    last.push(copy_text(
        "Copy run ID",
        'i',
        id.to_owned(),
        "Run ID copied",
    ));
    last.extend(cancel.and_then(entry));
    Some(vec![opens, actions, last])
}

/// The entry of an action that is also a command of the page. It runs the command that a script
/// puts in its place, and shows the key of the command.
fn on_page(state: &AppState, action: RunAction) -> Option<Entry> {
    let call = action.command.clone().into();
    if !page::runs(&call) {
        return None;
    }
    let mut entry = action.entry();
    if let Does::Act { act, command } = &mut entry.does {
        let own = act.clone();
        *act = Rc::new(page::press(
            call.clone(),
            move |s: &mut AppState, tx: &mut Tx| {
                own(s, tx);
            },
        ));
        // While the drawer is open, the keys mean its run.
        *command = state.run_drawer.is_none().then_some(call);
    }
    Some(entry)
}
