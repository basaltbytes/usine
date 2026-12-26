//! The commands on tabs. A tab goes by its place in the strip, from 1.

use rune::{Chord, ChordKey, ChordMod, Tx};
use usine_rune_core::config::TABS;

use super::first_party::{no_surface_over_page, primary, shows_toolbar};
use super::{Command, CommandCall, CommandId, Outcome, Section, Target, TargetForm, ids};
use crate::state::{AppState, OpenIn, Side, TabId};
use crate::ui::{palette, shell};

/// The target of the last tab.
const LAST: &str = "last";

/// Why the commands are refused while tabs are off.
const OFF: &str = "Tabs are off";

pub(super) fn commands(others: &[Command]) -> Vec<Command> {
    let shifted = |key| {
        Chord::new(key)
            .with(ChordMod::Primary)
            .with(ChordMod::Shift)
    };
    let arrow = |key| Chord::new(key).with(ChordMod::Primary).with(ChordMod::Alt);
    let commands = vec![
        selects(),
        tab_command(ids::TAB_NEW, "New tab", |s, _| {
            palette::toggle_for_new_tab(s);
        })
        .open_to_plugins()
        .chord(primary('t'))
        .available(opens_tabs)
        .when(|s, _| s.palette_open || !shell::dialog_blocks_palette(s)),
        on_tab(ids::TAB_CLOSE, "Close tab", |s, tab, _| close(s, vec![tab]))
            .available(|s| shows_toolbar(s) && s.workspace.len() > 1)
            .chord(primary('w'))
            // The window has the same key. It has to survive a press that finds a dialog open.
            .keeps_key(|s| shows_toolbar(s) && s.workspace.len() > 1),
        on_tab(ids::TAB_CLOSE_OTHERS, "Close other tabs", |s, tab, _| {
            close(s, others_of(s, tab))
        })
        .available(|s| shows_toolbar(s) && s.workspace.len() > 1),
        on_tab(
            ids::TAB_CLOSE_RIGHT,
            "Close tabs to the right",
            |s, tab, _| close(s, right_of(s, tab)),
        )
        .default_target(|s| {
            selected(s).filter(|_| !right_of(s, s.workspace.selected()).is_empty())
        }),
        tab_command(ids::TAB_REOPEN, "Reopen closed tab", |s, tx| {
            s.reopen_tab();
            tx.instant();
        })
        .open_to_plugins()
        .chord(shifted(ChordKey::Char('t')))
        .available(|s| opens_tabs(s) && s.workspace.has_closed()),
        tab_command(ids::TAB_NEXT, "Next tab", |s, tx| step(s, Side::Right, tx))
            .open_to_plugins()
            .chord(shifted(ChordKey::Char(']')))
            .chord(arrow(ChordKey::Right))
            .available(|s| shows_toolbar(s) && s.workspace.len() > 1)
            .repeats(),
        tab_command(ids::TAB_PREVIOUS, "Previous tab", |s, tx| {
            step(s, Side::Left, tx)
        })
        .open_to_plugins()
        .chord(shifted(ChordKey::Char('[')))
        .chord(arrow(ChordKey::Left))
        .available(|s| shows_toolbar(s) && s.workspace.len() > 1)
        .repeats(),
        on_tab(ids::TAB_MOVE_LEFT, "Move tab left", |s, tab, _| {
            let at = s.workspace.position(tab);
            at.is_some_and(|at| s.workspace.move_tab(at, Side::Left))
        })
        .open_to_plugins()
        .default_target(|s| selected(s).filter(|_| s.workspace.selected_position() > 0)),
        on_tab(ids::TAB_MOVE_RIGHT, "Move tab right", |s, tab, _| {
            let at = s.workspace.position(tab);
            at.is_some_and(|at| s.workspace.move_tab(at, Side::Right))
        })
        .open_to_plugins()
        .default_target(|s| {
            selected(s).filter(|_| s.workspace.selected_position() + 1 < s.workspace.len())
        }),
        opens_in(ids::TAB_OPEN, OpenIn::NewTab, page_commands(others)),
        opens_in(ids::TAB_OPEN_BEHIND, OpenIn::Behind, page_commands(others)),
    ];
    let commands = commands.into_iter();
    commands.map(|c| c.experimental(TABS, OFF)).collect()
}

fn opens_tabs(state: &AppState) -> bool {
    shows_toolbar(state) && state.can_add_tabs()
}

fn tab_command<R: Outcome>(
    id: CommandId,
    title: &'static str,
    run: impl Fn(&mut AppState, &mut Tx) -> R + 'static,
) -> Command {
    Command::new(id, title, run)
        .section(Section::Tabs)
        .available(shows_toolbar)
        .when(no_surface_over_page)
}

/// A command on the tab at the place that the target names, or on the selected one.
fn on_tab<R: Outcome>(
    id: CommandId,
    title: &'static str,
    run: impl Fn(&mut AppState, TabId, &mut Tx) -> R + 'static,
) -> Command {
    Command::on_target(id, move |s, target, tx| {
        let tab = place(target).and_then(|at| s.workspace.tab_at(at));
        tab.is_some_and(|tab| run(s, tab, tx).acted())
    })
    .target_form(|target| place(target).is_some())
    .default_target(selected)
    .titled(move |_| title.into())
    .section(Section::Tabs)
    .available(shows_toolbar)
    .when(no_surface_over_page)
}

fn selects() -> Command {
    let command = Command::on_target(ids::TAB_SELECT, |s, target, tx| {
        let at = match target {
            LAST => s.workspace.len().checked_sub(1),
            _ => place(target),
        };
        let Some(tab) = at.and_then(|at| s.workspace.tab_at(at)) else {
            return false;
        };
        s.select_tab(tab);
        tx.instant();
        true
    })
    .target_form(|target| target == LAST || place(target).is_some())
    .rows(|s| {
        let tabs = s.workspace.tabs().iter().enumerate();
        tabs.map(|(at, tab)| Target {
            id: tab_target(at),
            title: s.tab_title(tab.id),
        })
        .collect()
    })
    .section(Section::Tabs)
    .available(shows_toolbar)
    .when(no_surface_over_page)
    .open_to_plugins()
    .chord_on(primary('9'), LAST);
    ('1'..='8').fold(command, |command, digit| {
        command.chord_on(primary(digit), digit)
    })
}

/// Reads a place from 1. The first tab is at 0 in the strip.
fn place(target: &str) -> Option<usize> {
    target.parse::<usize>().ok()?.checked_sub(1)
}

fn selected(state: &AppState) -> Option<String> {
    Some(tab_target(state.workspace.selected_position()))
}

/// Names the tab at `at`, from 0, for a command on a tab.
pub(crate) fn tab_target(at: usize) -> String {
    (at + 1).to_string()
}

fn others_of(state: &AppState, tab: TabId) -> Vec<TabId> {
    let tabs = state.workspace.tabs().iter().map(|tab| tab.id);
    tabs.filter(|id| *id != tab).collect()
}

fn right_of(state: &AppState, tab: TabId) -> Vec<TabId> {
    let tabs = state.workspace.tabs().iter().map(|tab| tab.id);
    tabs.skip_while(|id| *id != tab).skip(1).collect()
}

fn close(state: &mut AppState, tabs: Vec<TabId>) -> bool {
    if tabs.is_empty() || tabs.len() >= state.workspace.len() {
        return false;
    }
    state.request_close(tabs);
    true
}

fn step(state: &mut AppState, side: Side, tx: &mut Tx) {
    let (at, count) = (state.workspace.selected_position(), state.workspace.len());
    let next = match side {
        Side::Left => at + count - 1,
        Side::Right => at + 1,
    } % count;
    if let Some(tab) = state.workspace.tab_at(next) {
        state.select_tab(tab);
        tx.instant();
    }
}

/// Runs the command in its target, whose page opens in a tab.
fn opens_in(id: CommandId, open_in: OpenIn, page_command: TargetForm) -> Command {
    let mut command = Command::on_target(id, move |s, call, tx| {
        let before = s.workspace.open_in.replace(open_in);
        let ran = s.run_command(call, tx);
        s.workspace.open_in = before;
        ran
    })
    .open_to_plugins()
    .available(opens_tabs)
    .when(no_surface_over_page);
    command.target_form = Some(page_command);
    command
}

/// Tells the call of a command that opens a page, with the target that it needs.
fn page_commands(commands: &[Command]) -> TargetForm {
    let openers = commands.iter().filter(|command| command.opens_page);
    let openers: Vec<Command> = openers.cloned().collect();
    std::rc::Rc::new(move |call| {
        let call = CommandCall::from(call);
        openers
            .iter()
            .filter(|command| command.id == call.id)
            .any(|command| command.check_target(call.target.as_deref()).is_ok())
    })
}
