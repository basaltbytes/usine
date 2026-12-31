//! The menu of the icon as plain data, and its lines as the system draws them.

use std::collections::HashSet;

use chrono::DateTime;
use rune::{Shortcut, TrayItem};
use usine_rune_core::api::types::{NeedView, RunningAttemptView};
use usine_rune_core::transcript::elapsed_ms_label;

use crate::commands::{CommandCall, ids, run_target};
use crate::slots::Entry;
use crate::state::{AppState, Route, Subject, may_approve, need_key, need_number};
use crate::ui::shell::status_bar;

const MAX_NEEDS: usize = 8;
const MAX_FAILED: usize = 5;
const MAX_RUNNING: usize = 5;
/// The characters of the longest line. A menu grows as wide as its longest one.
const MAX_LINE: usize = 60;

/// One line of the menu. An entry of the `menu_bar` slot gives the lines of one group.
#[derive(Clone, Debug, PartialEq)]
pub enum MenuLine {
    /// Names the lines below it. Not a command.
    Heading(String),
    /// Tells something. Not a command.
    Note(String),
    Item {
        label: String,
        call: CommandCall,
        enabled: bool,
        /// In milliseconds since 1970. The label ends with the time since then.
        running_since: Option<i64>,
        shortcut: Option<Shortcut>,
    },
    Separator,
}

impl MenuLine {
    /// A line that runs `call`.
    pub fn item(label: impl Into<String>, call: impl Into<CommandCall>) -> Self {
        Self::Item {
            label: label.into(),
            call: call.into(),
            enabled: true,
            running_since: None,
            shortcut: None,
        }
    }
}

/// The groups of the menu, which `layout.menu_bar` in `config.json` orders and hides.
pub(crate) fn entries() -> Vec<Entry<Vec<MenuLine>>> {
    let on_overview = |state: &AppState| status_bar::can_open(state, &Route::Overview);
    vec![
        Entry::new("needs-attention", needs_attention)
            .at(10)
            .visible(on_overview),
        Entry::new("failed", failed).at(20).visible(on_overview),
        Entry::new("running", running).at(30).visible(on_overview),
    ]
}

/// The whole menu. Its last three items are in no slot, so that nobody can lose them.
pub(super) fn menu(state: &AppState) -> Vec<MenuLine> {
    let mut lines = Vec::new();
    if state.signed_out {
        lines.push(MenuLine::Note("Signed out".to_owned()));
    } else if !state.follows_instance() {
        let (status, _) = status_bar::connection_status(state);
        lines.push(MenuLine::Note(status.to_owned()));
    } else {
        let groups = state.slots.menu_bar.contents(state);
        for (_, group) in groups.filter(|(_, group)| !group.is_empty()) {
            if !lines.is_empty() {
                lines.push(MenuLine::Separator);
            }
            lines.extend(group);
        }
        // Not while the operator's layout hides a group, or before the first answer.
        if lines.is_empty() && state.knows_nothing_runs() {
            lines.push(MenuLine::Note("Nothing running".to_owned()));
        }
    }
    if !lines.is_empty() {
        lines.push(MenuLine::Separator);
    }
    lines.extend([
        app_item(state, "Open usine", ids::WINDOW_SHOW.into()),
        app_item(state, "Settings…", ids::SETTINGS_OPEN.into()),
        app_item(state, "Quit usine", ids::APP_QUIT.into()),
    ]);
    lines
}

fn app_item(state: &AppState, label: &str, call: CommandCall) -> MenuLine {
    // Both types write a chord as text in the same way. A chord that only Rune's keymap can hold
    // has no hint.
    let chord = state.chord(call.clone());
    MenuLine::Item {
        label: label.to_owned(),
        enabled: state.commands.can_run(&call, state),
        call,
        running_since: None,
        shortcut: chord.and_then(|chord| chord.to_string().parse().ok()),
    }
}

/// The active entries: the failed runs, then all others.
fn failed_and_others(state: &AppState) -> (Vec<&NeedView>, Vec<&NeedView>) {
    let needs = state.overview.as_ref().map_or(&[][..], |o| o.needs_you());
    needs
        .iter()
        .partition(|need| need.tag() == "RunFailureNeed")
}

fn needs_attention(state: &AppState) -> Vec<MenuLine> {
    let (_, mut needs) = failed_and_others(state);
    needs.sort_by_key(|need| need.tag() != "ApprovalNeed");
    group("Needs attention", &needs, MAX_NEEDS, |need| {
        let subject = state.need_subject(need);
        let mut lines = vec![need_line(state, need, &subject)];
        if need.tag() == "ApprovalNeed" {
            let refusal = state.approval_refusal(&need_key(need));
            lines.extend(refusal.map(|why| MenuLine::Note(format!("Couldn't approve: {why}"))));
            lines.push(approve_line(state, need, &subject));
        }
        lines
    })
}

fn failed(state: &AppState) -> Vec<MenuLine> {
    let (failed, _) = failed_and_others(state);
    group("Failed", &failed, MAX_FAILED, |need| {
        vec![need_line(state, need, &state.need_subject(need))]
    })
}

fn running(state: &AppState) -> Vec<MenuLine> {
    group("Running", &state.desk.running, MAX_RUNNING, |entry| {
        vec![running_line(state, entry)]
    })
}

/// The lines of the first `max` entries under a heading, and none for an empty group.
fn group<T>(
    heading: &str,
    entries: &[T],
    max: usize,
    lines: impl Fn(&T) -> Vec<MenuLine>,
) -> Vec<MenuLine> {
    if entries.is_empty() {
        return Vec::new();
    }
    let mut group = vec![MenuLine::Heading(heading.to_owned())];
    group.extend(entries.iter().take(max).flat_map(lines));
    if entries.len() > max {
        let label = format!("Show all {}", entries.len());
        group.push(MenuLine::item(label, ids::NAV_OVERVIEW));
    }
    group
}

fn need_line(state: &AppState, need: &NeedView, subject: &Subject) -> MenuLine {
    let label = match subject {
        Subject::Item(_) => subject_label(state, need.repository().as_deref(), subject),
        // The item of a plugin's stream, or else the title of the entry, says more than the name of
        // its loop.
        Subject::Loop { .. } => need
            .item_source()
            .map_or_else(|| need.title(), |item| item.label),
    };
    MenuLine::item(label, ids::NEED_OPEN.on(need_key(need)))
}

fn approve_line(state: &AppState, need: &NeedView, subject: &Subject) -> MenuLine {
    // The number on the line above it.
    let number = match subject {
        Subject::Item(item) => Some(item.number),
        Subject::Loop { .. } => need_number(need),
    };
    let label = match number {
        _ if need.run_id().is_some_and(|run| state.approving(run)) => "Approving…".to_owned(),
        Some(number) => format!("Approve #{number}"),
        None => "Approve".to_owned(),
    };
    MenuLine::Item {
        label,
        call: ids::NEED_APPROVE.on(need_key(need)),
        enabled: may_approve(need) && !state.need_status(need).busy(),
        running_since: None,
        shortcut: None,
    }
}

fn running_line(state: &AppState, entry: &RunningAttemptView) -> MenuLine {
    let run = &entry.run;
    let subject = state.running_subject(entry);
    let label = subject_label(state, Some(&run.repository), &subject);
    let project = state.project_for_repository(&run.repository);
    let started = DateTime::parse_from_rfc3339(&entry.attempt.started_at);
    MenuLine::Item {
        label,
        call: run_target(project.as_deref(), &run.id),
        enabled: true,
        running_since: started.ok().map(|at| at.timestamp_millis()),
        shortcut: None,
    }
}

/// A subject, as in `#142 Fix the login redirect`. The repository of an issue or pull request comes
/// first when the instance has several.
fn subject_label(state: &AppState, repository: Option<&str>, subject: &Subject) -> String {
    if matches!(subject, Subject::Loop { number: None, .. }) {
        return subject.to_string();
    }
    let mut repositories = HashSet::new();
    for project in state.ordered_projects() {
        let names = std::iter::once(&project.repository).chain(&project.repositories);
        repositories.extend(names.map(|name| name.to_ascii_lowercase()));
    }
    let repository = repository.filter(|_| repositories.len() > 1);
    format!("{}{subject}", repository.unwrap_or_default())
}

/// The menu as the system draws it at `now`, in milliseconds since 1970. The ID of an item is its
/// command as text.
pub(super) fn tray_items(lines: &[MenuLine], now: i64) -> Vec<TrayItem> {
    let still = |text: &String| TrayItem::action("", one_line(text, "")).enabled(false);
    let item = |line: &MenuLine| match line {
        MenuLine::Heading(text) | MenuLine::Note(text) => still(text),
        MenuLine::Separator => TrayItem::Separator,
        MenuLine::Item {
            label,
            call,
            enabled,
            running_since,
            shortcut,
        } => {
            let elapsed =
                running_since.map(|since| format!(" · {}", elapsed_ms_label(now - since)));
            let label = one_line(label, &elapsed.unwrap_or_default());
            let item = TrayItem::action(call.to_string(), label).enabled(*enabled);
            match shortcut {
                Some(shortcut) => item.key_equivalent(shortcut.clone()),
                None => item,
            }
        }
    };
    lines.iter().map(item).collect()
}

/// `text` and `end` on one line of at most [`MAX_LINE`] characters. Only `text` is cut.
fn one_line(text: &str, end: &str) -> String {
    let words = text.split(|c: char| c.is_whitespace() || c.is_control());
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    let text = words.join(" ");
    let room = MAX_LINE.saturating_sub(end.chars().count());
    if text.chars().count() <= room {
        return format!("{text}{end}");
    }
    let cut: String = text.chars().take(room.saturating_sub(1)).collect();
    format!("{}…{end}", cut.trim_end())
}
