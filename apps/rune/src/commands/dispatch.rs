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

/// Runs the command bound to `ev`. Returns whether it took the key.
///
/// While a key is held, its repeats run only a command that [repeats](super::Command::repeats).
/// The repeats of a press that ran another command are taken and do nothing.
pub(crate) fn dispatch(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx, press: Press) -> bool {
    let Some((chord, call)) = state.commands.resolve(ev, tx) else {
        return false;
    };
    let plain = super::keymap::is_plain(&chord);
    if plain != (press == Press::Plain) || plain && tx.text_focused() {
        return false;
    }
    let call = call.clone();
    let command = state.commands.get(&call.id);
    let active = command.is_some_and(|command| (command.when)(state, tx));
    if tx.key_repeat() && !command.is_some_and(|command| command.repeats) {
        return state.commands.ran == Some(chord);
    }
    let ran = active && state.run_command(call, tx);
    state.commands.ran = ran.then_some(chord);
    ran
}

/// Lets the chord of `id` through before a text field inside `el` takes it, as a text area takes
/// ⌘Enter for a new line.
pub(crate) fn before_fields(el: El, id: CommandId) -> El {
    el.on_key_preview(move |state: &mut AppState, ev, tx| {
        let bound = state
            .commands
            .resolve(ev, tx)
            .is_some_and(|(_, call)| call.id == id);
        bound && dispatch(state, ev, tx, Press::Shortcut)
    })
}
