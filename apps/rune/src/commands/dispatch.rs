//! Runs commands: from a control by ID, and from a key through the keymap.

use rune::{El, KeyEvent, Tx};
use serde_json::Value;
use tracing::{debug, warn};

use super::{CommandCall, CommandId, Entry, SkippedBinding};
use crate::state::AppState;

impl AppState {
    /// Runs a command, for example `state.run_command(ids::PALETTE_OPEN, tx)`. Returns whether it
    /// was available.
    pub fn run_command(&mut self, call: impl Into<CommandCall>, tx: &mut Tx) -> bool {
        let call = call.into();
        let Some(run) = self.commands.handler(&call, self) else {
            debug!(command = %call, "Command unavailable");
            return false;
        };
        run(self, tx);
        true
    }

    /// Runs a row of the palette. A page's row keeps the handler of its own control.
    pub(crate) fn run_entry(&mut self, entry: &Entry, tx: &mut Tx) {
        if !entry.enabled {
            return;
        }
        match (&entry.page, &entry.call) {
            (Some(run), _) => run(self, tx),
            (None, Some(call)) => {
                self.run_command(call.clone(), tx);
            }
            (None, None) => {}
        }
    }

    /// Applies the `keymap` value of `config.json`, and names the entries that it left out. An
    /// unreadable file leaves the keys as they are.
    pub(crate) fn apply_keymap(&mut self, config: Result<Value, String>, tx: &mut Tx) {
        let notice = match config {
            Ok(config) => {
                let skipped = self.commands.set_keymap(&config);
                if skipped.is_empty() {
                    return;
                }
                let entries: Vec<String> = skipped.iter().map(SkippedBinding::to_string).collect();
                format!("Skipped in the config.json keymap: {}.", entries.join(", "))
            }
            Err(error) => format!("Can't read config.json: {error}."),
        };
        warn!(%notice, "Keymap not fully applied");
        self.push_toast_tx(notice, true, tx);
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

/// Runs the command bound to `ev`. Returns whether it ran.
pub(crate) fn dispatch(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx, press: Press) -> bool {
    let Some((chord, call)) = state.commands.resolve(ev, tx) else {
        return false;
    };
    let plain = super::keymap::is_plain(&chord);
    if plain != (press == Press::Plain) || plain && tx.text_focused() {
        return false;
    }
    let call = call.clone();
    let active = state
        .commands
        .get(&call.id)
        .is_some_and(|command| (command.when)(state, tx));
    active && state.run_command(call, tx)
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
