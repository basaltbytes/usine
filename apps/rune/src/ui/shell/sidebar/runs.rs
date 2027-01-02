//! The runs in the sidebar: what waits for the operator, then the attempts in flight.

mod card;

use rune::{Align, Color, El, Span, Tx, el, icon, row, text};
use usine_rune_core::api::types::{AgentBrain, CurrentCallView, NeedView, RunningAttemptView};
use usine_rune_core::commands::{DetailKey, TaskKey};

use super::row::{detail, line, pressable, slot};
use crate::commands::{CommandCall, OpensPage, ids, run_page_target, task_target};
use crate::state::{AppState, CardKind, PROJECTS, Route, RowItem, RunList, Subject, TaskList};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{HasRowMenu, item_state_icon, usine_mark_running_el};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::overview_needs::need_kind_label;
use crate::ui::run::parts::harness_brand_mark;

pub(super) use card::mount as mount_card;

enum Progress {
    Waits {
        word: &'static str,
        reason: Option<String>,
    },
    Since {
        started_at: String,
        call: Option<CurrentCallView>,
    },
}

enum Target {
    Run(String),
    Task { repository: String, number: u64 },
}

struct Item {
    project: Option<String>,
    target: Target,
    subject: Subject,
    progress: Progress,
    loop_name: Option<String>,
    /// Who works on it. A deleted agent has none.
    brain: Option<AgentBrain>,
    /// Where the newest attempt runs or ran, and since when.
    worker: Option<String>,
    started_at: Option<String>,
}

/// What waits for the operator, and the work in flight. Each project lists its own.
pub(super) struct Runs {
    items: Vec<Item>,
}

impl Runs {
    pub(super) fn collect(state: &AppState) -> Self {
        let mut items: Vec<Item> = Vec::new();
        if state.in_setup() {
            return Self { items };
        }
        let needs = state.overview.as_ref().map_or(&[][..], |o| o.needs_you());
        for item in needs.iter().filter_map(|need| need_item(state, need)) {
            push_unseen(&mut items, item);
        }
        for entry in &state.desk.running {
            push_unseen(&mut items, attempt_item(state, entry));
        }
        Self { items }
    }

    fn of<'a>(&'a self, project: Option<&'a str>) -> impl Iterator<Item = &'a Item> {
        let items = self.items.iter();
        items.filter(move |item| item.project.as_deref() == project)
    }

    /// The rows of the runs of `project`, or of those without a known project.
    pub(super) fn rows<'a>(
        &'a self,
        project: Option<&'a str>,
        state: &'a AppState,
    ) -> impl Iterator<Item = El> {
        self.of(project)
            .map(|item| item_row(item, state, &state.theme))
    }

    pub(super) fn any_without_project(&self) -> bool {
        self.of(None).next().is_some()
    }

    /// How many items of `project` wait for the operator, and how many are in flight.
    pub(super) fn count(&self, project: &str) -> (usize, usize) {
        let waits = |item: &&Item| matches!(item.progress, Progress::Waits { .. });
        let (waiting, running): (Vec<_>, Vec<_>) = self.of(Some(project)).partition(waits);
        (waiting.len(), running.len())
    }

    /// Whether the run of the open run page has its row.
    pub(super) fn lists_open_run(&self, state: &AppState) -> bool {
        self.listed(state).any(|item| is_open(item, state))
    }

    /// The items that have a row now: none while their project is folded or the sidebar has no
    /// projects.
    fn listed<'a>(&'a self, state: &'a AppState) -> impl Iterator<Item = &'a Item> {
        let shows = super::shows(state, PROJECTS);
        let items = self.items.iter().filter(move |_| shows);
        items.filter(|item| state.lists_runs_of(item.project.as_deref()))
    }
}

/// The row of a run in the sidebar.
pub(crate) struct RunRow {
    pub(crate) project: Option<String>,
}

pub(crate) fn run_row(state: &AppState, run: &str) -> Option<RunRow> {
    let runs = Runs::collect(state);
    let mut items = runs.listed(state);
    let item = items.find(|item| matches!(&item.target, Target::Run(id) if id == run))?;
    Some(RunRow {
        project: item.project.clone(),
    })
}

/// Whether the sidebar has a row for this task, which has no run.
pub(crate) fn lists_task(state: &AppState, item_key: &str) -> bool {
    Runs::collect(state).listed(state).any(|item| {
        matches!(&item.target, Target::Task { repository, number }
            if format!("{repository}#{number}") == item_key)
    })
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

/// The element that the card of the row `key` goes beside.
fn card_anchor(key: &str) -> String {
    format!("{key}-card-anchor")
}

/// The state of an item in the slot of an icon: the running mark while an agent works, else a dot.
fn state_mark(progress: &Progress, theme: &UsineTheme) -> El {
    let mark = match progress {
        Progress::Since { .. } => usine_mark_running_el(12.0, theme),
        Progress::Waits { word, .. } => waiting_dot(waiting_color(word, theme)),
    };
    slot(mark).a11y_hidden()
}

/// Marks what waits for the operator.
pub(super) fn waiting_dot(tone: Color) -> El {
    el().size(6.0, 6.0).radius(999.0).shrink_by(0.0).fill(tone)
}

fn waiting_color(word: &str, theme: &UsineTheme) -> Color {
    if word == FAILED {
        theme.colors.run_failed
    } else {
        theme.colors.needs_you
    }
}

const FAILED: &str = "Failed";

fn item_row(item: &Item, state: &AppState, theme: &UsineTheme) -> El {
    let key = target_key(&item.target);
    let selected = is_open(item, state);
    let muted = if selected {
        theme.row_detail_ink(true)
    } else {
        theme.colors.text_muted
    };
    let (word, end) = match &item.progress {
        Progress::Waits { word, .. } => {
            let ink = theme.ink(waiting_color(word, theme));
            (*word, detail(text(*word), ink, theme))
        }
        Progress::Since { started_at, .. } => {
            let now = state.deterministic_now_ms;
            let clocks = &state.live_clocks;
            let clock = clocks.bind_elapsed(key.clone(), started_at, 0, "", now);
            (
                "Running",
                detail(clock.el().align(Align::End), muted, theme),
            )
        }
    };
    let (command, of): (CommandCall, _) = match (&item.target, item.project.as_deref()) {
        (Target::Run(id), project) => {
            let of = RowItem::Run {
                id: id.clone(),
                list: RunList::Sidebar,
            };
            (run_page_target(project, id), Some(of))
        }
        (Target::Task { repository, number }, Some(project)) => {
            let of = RowItem::Task {
                project: project.to_owned(),
                item_key: format!("{repository}#{number}"),
                list: TaskList::Sidebar,
            };
            (task_target(project, repository, *number), Some(of))
        }
        // Only a project has task pages. Overview lists every need.
        (Target::Task { .. }, None) => (ids::NAV_OVERVIEW.into(), None),
    };
    let detail_key = match &item.target {
        Target::Run(id) => DetailKey::Run(id.clone()),
        Target::Task { repository, number } => DetailKey::Task(TaskKey {
            repository: repository.clone(),
            number: *number,
        }),
    };

    let label = item.subject.to_string();
    let number = item.subject.number().map(|number| format!("#{number}"));
    let number = Span::new(0, number.map_or(0, |number| number.len()))
        .color(muted)
        .weight(theme.kit.ty.ui.weight);
    let (font, ink) = if selected {
        (theme.kit.ty.ui_medium, theme.colors.text)
    } else {
        (theme.kit.ty.ui, theme.colors.text_secondary)
    };
    let title = text(label.clone())
        .font(font)
        .color(ink)
        .spans([number])
        .truncate()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .a11y_hidden();
    let state_end = row()
        .gap(4.0)
        .center_y()
        .shrink_by(0.0)
        .child(end)
        .child(state_mark(&item.progress, theme));

    let (entered, focused) = (key.clone(), key.clone());
    let shows_card = state.hover_cards.is_open(CardKind::RunningRow, &key);
    let anchor = shows_card.then(|| {
        el().key(card_anchor(&key))
            .pin(None, Some(-6.0), Some(0.0), None)
            .size(1.0, 1.0)
            .a11y_hidden()
    });
    let lit = of.as_ref().is_some_and(|of| state.row_menu_open(of));
    let page = command.clone();
    let row = pressable(line(key, label, theme), selected, lit, theme)
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(command.clone(), tx);
        })
        .opens_page(page);
    let row = match of {
        Some(of) => row.row_menu(of),
        None => row,
    };
    row.description(word)
        .on_hover_change(move |s: &mut AppState, inside, tx: &mut Tx| {
            // `HoverCards` calls `live_only` unless the open card changes.
            s.hover_detail(&detail_key, inside);
            if inside {
                s.hover_cards.enter(CardKind::RunningRow, &entered, tx);
            } else {
                s.hover_cards.leave(CardKind::RunningRow, &entered, tx);
            }
        })
        .on_focus_change(move |s: &mut AppState, inside, tx: &mut Tx| {
            if inside && tx.focus_visible() {
                s.hover_cards.enter(CardKind::RunningRow, &focused, tx);
            } else {
                s.hover_cards.leave(CardKind::RunningRow, &focused, tx);
            }
        })
        .child(lead_mark(item, state, theme))
        .child(title)
        .child(state_end)
        .children(anchor)
}

/// The mark of the harness that works on the item, or the icon of the item when it isn't known.
fn lead_mark(item: &Item, state: &AppState, theme: &UsineTheme) -> El {
    let harness = item.brain.as_ref().map(|brain| brain.harness.as_str());
    if let Some(mark) = harness.and_then(|harness| harness_brand_mark(state, harness)) {
        return mark;
    }
    let glyph = match &item.subject {
        Subject::Item(item) => item_state_icon(&item.kind, &item.state),
        Subject::Loop {
            number: Some(_), ..
        } => &icons::ISSUE,
        Subject::Source(_) | Subject::Loop { number: None, .. } => &icons::LOOPS,
    };
    slot(icon(glyph, 14.0).color(theme.colors.text_muted)).a11y_hidden()
}

fn attempt_item(state: &AppState, entry: &RunningAttemptView) -> Item {
    let run = &entry.run;
    let attempt = &entry.attempt;
    Item {
        project: state.project_of_run(run),
        target: Target::Run(run.id.clone()),
        subject: state.running_subject(entry),
        progress: Progress::Since {
            started_at: attempt.started_at.clone(),
            call: entry.current_call.clone(),
        },
        loop_name: Some(run.loop_name.clone()),
        brain: Some(attempt.brain.clone()),
        worker: Some(attempt.worker.clone()),
        started_at: Some(attempt.started_at.clone()),
    }
}

/// Returns `None` for a need about the instance, such as a failing worker: Overview lists it.
fn need_item(state: &AppState, need: &NeedView) -> Option<Item> {
    let run = need.run_id().and_then(|id| state.run_summary(id));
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
    let (word, reason) = waits(need);
    Some(Item {
        project,
        target,
        subject: state.need_subject(need),
        progress: Progress::Waits { word, reason },
        loop_name: loop_name.map(ToOwned::to_owned),
        brain: need.brain(),
        worker: need.worker_name().map(ToOwned::to_owned),
        started_at: need.started_at().map(ToOwned::to_owned),
    })
}

/// The word of a need in its row, and the reason in its card.
fn waits(need: &NeedView) -> (&'static str, Option<String>) {
    let sentence = || Some(need.summary()).filter(|line| !line.trim().is_empty());
    match need.tag() {
        "ApprovalNeed" => {
            // Without a decision, the server's sentence says nothing about the reason.
            let reason = need.approval_decision().and_then(|_| sentence());
            ("Approval", reason)
        }
        "RunFailureNeed" => {
            let Some(failure) = need.failure_view() else {
                return (FAILED, None);
            };
            if failure.is_question() {
                return ("Question", Some(failure.display_message(None)));
            }
            let memory = need.out_of_memory().is_some() && !failure.ended_by_agent();
            let reason = if memory {
                "Out of memory"
            } else {
                failure.short_reason()
            };
            (FAILED, Some(reason.to_owned()))
        }
        "CycleBudgetNeed" => {
            let runs = need.budget_used();
            let runs = runs.map(|(used, limit)| format!("{used} of {limit} runs"));
            ("Budget used", runs)
        }
        "BackgroundWaitNeed" => ("Waiting", sentence()),
        tag => (need_kind_label(tag), sentence()),
    }
}
