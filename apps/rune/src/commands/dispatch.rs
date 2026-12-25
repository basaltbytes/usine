//! Runs commands: from a control by ID, and from a key through the keymap.

use rune::{El, KeyEvent, Tx};
use tracing::debug;

use super::{CommandCall, CommandId, Entry};
use crate::state::AppState;

impl AppState {
    /// Runs a command, for example `state.run_command(ids::PALETTE_OPEN, tx)`. Returns whether it
    /// was available and did something.
    pub fn run_command(&mut self, call: impl Into<CommandCall>, tx: &mut Tx) -> bool {
        let call = call.into();
        let Some(run) = self.commands.handler(&call, self) else {
            debug!(command = %call, "Command unavailable");
            return false;
        };
        let acted = run(self, tx);
        self.desktop_plugins.data_changed();
        if !acted {
            debug!(command = %call, "Command did nothing");
        }
        acted
    }

    /// Runs a row of the palette. A page's row keeps the handler of its own control.
    pub(crate) fn run_entry(&mut self, entry: &Entry, tx: &mut Tx) {
        if !entry.enabled {
            return;
        }
        match (&entry.page, &entry.call) {
            (Some(run), _) => {
                run(self, tx);
                self.desktop_plugins.data_changed();
            }
            (None, Some(call)) => {
                self.run_command(call.clone(), tx);
            }
            (None, None) => {}
        }
    }
}

/// The presses that a call of [`dispatch`] looks at.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Press {
    /// With Command, Ctrl, or Alt held.
    Shortcut,
    /// With at most Shift held. A focused text field keeps these.
    Plain,
}

/// Runs the command bound to `ev`: of several, the first whose `when` holds and that can run now.
/// Returns whether it took the key.
///
/// While a key is held, its repeats run only a command that [repeats](super::Command::repeats).
/// The repeats of a press that ran another command are taken and do nothing.
pub(crate) fn dispatch(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx, press: Press) -> bool {
    run_key(state, ev, tx, press, None)
}

/// Lets the chord of `id` through before a text field inside `el` takes it, as a text area takes
/// ⌘Enter for a new line. The field keeps the chord while it runs another command.
pub(crate) fn before_fields(el: El, id: CommandId) -> El {
    el.on_key_preview(move |state: &mut AppState, ev, tx| {
        run_key(state, ev, tx, Press::Shortcut, Some(&id))
    })
}

/// Does the work of [`dispatch`]. With `only`, leaves the key alone when it belongs to another
/// command.
fn run_key(
    state: &mut AppState,
    ev: &KeyEvent,
    tx: &mut Tx,
    press: Press,
    only: Option<&CommandId>,
) -> bool {
    let Some((chord, calls)) = state.commands.resolve(ev, tx) else {
        return false;
    };
    let plain = super::keymap::is_plain(&chord);
    if plain != (press == Press::Plain) || plain && tx.text_focused() {
        return false;
    }
    let applies = |call: &&CommandCall| {
        let command = state.commands.get(&call.id);
        command.is_some_and(|command| (command.when)(state, tx))
            && state.commands.can_run(call, state)
    };
    let picked = calls.iter().find(applies).cloned();
    if !tx.key_repeat() {
        state.commands.ran = None;
    }
    let ran = state.commands.ran.as_ref();
    let held = ran.and_then(|(held, call)| (*held == chord).then_some(call));
    let owner = held.or(picked.as_ref());
    if only.is_some_and(|id| owner.is_some_and(|call| call.id != *id)) {
        return false;
    }
    if tx.key_repeat() {
        let repeats = |call: &CommandCall| {
            let command = state.commands.get(&call.id);
            command.is_some_and(|command| command.repeats)
        };
        let goes_on = owner == picked.as_ref() && owner.is_some_and(repeats);
        if !goes_on {
            return held.is_some_and(|call| picked.is_some() || !repeats(call));
        }
    }
    let Some(call) = picked else {
        debug!(chord = %chord.label(), "No command of the key can run");
        return false;
    };
    let ran = state.run_command(call.clone(), tx);
    if ran {
        state.commands.ran = Some((chord, call));
    }
    ran
}
