//! The shortcuts that controls, menus, and the palette show for their commands.

use std::hash::{DefaultHasher, Hash, Hasher};

use rune::Chord;

use super::{CommandCall, CommandId, Commands, Run, page};
use crate::state::AppState;

impl AppState {
    /// The chord to show for a command, or `None` when no key runs it. A chord bound without a
    /// target shows on the item that the key acts on now.
    pub fn chord(&self, call: impl Into<CommandCall>) -> Option<Chord> {
        self.chords(&call.into()).next()
    }

    /// Like [`Self::chord`], for the control that has just supplied `call` to a page that is still
    /// being built. While one item of the command is [held](page::Takes::Held), the page must hold
    /// them all: this doesn't know the items after the control.
    pub(crate) fn chord_of_supplied(&self, call: &CommandCall) -> Option<Chord> {
        let mut chords = self.commands.hints(call, self, page::first_supplied);
        chords.next()
    }

    /// All the chords that do what the control of `call` does, with the one to show first: those
    /// that name the same call, then the others.
    pub(crate) fn chords(&self, call: &CommandCall) -> impl Iterator<Item = Chord> {
        let commands = &self.commands;
        commands.hints(call, self, |id| {
            page::first(&commands.page.borrow(), id, false).cloned()
        })
    }

    /// Changes when [`Self::chord`] can return something else, for content that is memoized. That
    /// content can't show a command that the page supplies.
    pub(crate) fn keys_revision(&self) -> u64 {
        let commands = &self.commands;
        let mut hasher = DefaultHasher::new();
        commands.keymap.revision.hash(&mut hasher);
        for (call, _) in commands.keymap.hints() {
            commands.effect(call, self, |_| None).hash(&mut hasher);
        }
        hasher.finish()
    }
}

impl Commands {
    fn hints(
        &self,
        call: &CommandCall,
        state: &AppState,
        first: impl Fn(&CommandId) -> Option<CommandCall>,
    ) -> impl Iterator<Item = Chord> {
        let effect = self.effect(call, state, &first);
        let mut others = Vec::new();
        for (bound, chord) in self.keymap.hints() {
            let same_command = bound.id == call.id && bound != call;
            if same_command && effect.is_some() && self.effect(bound, state, &first) == effect {
                others.push(chord);
            }
        }
        self.keymap.chords(call).chain(others)
    }

    /// The call with everything that decides what it does now. Two calls with the same effect do
    /// the same. A command without targets does the same for each one.
    fn effect(
        &self,
        call: &CommandCall,
        state: &AppState,
        first: impl FnOnce(&CommandId) -> Option<CommandCall>,
    ) -> Option<CommandCall> {
        if matches!(self.get(&call.id)?.run, Run::App(_)) {
            return Some(call.id.clone().into());
        }
        self.with_target(call, state, first)
    }
}
