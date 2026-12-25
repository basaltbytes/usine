//! The shortcuts that controls, menus, and the palette show for their commands.

use std::hash::{DefaultHasher, Hash, Hasher};

use rune::{Chord, KeyEvent, Tx};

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

    /// All the chords that do what the control of `call` does, in the order of the keymap. The
    /// first one is the one to show.
    pub(crate) fn chords(&self, call: &CommandCall) -> impl Iterator<Item = Chord> {
        let commands = &self.commands;
        commands.hints(call, self, |id| {
            page::first(&commands.page.borrow(), id, false).cloned()
        })
    }

    /// Changes when [`Self::chord`] can return something else, for content that is memoized. That
    /// content can't show a command that the page supplies. The value stays the same until the next
    /// [`Commands::begin_view`].
    pub(crate) fn keys_revision(&self) -> u64 {
        let commands = &self.commands;
        if let Some(revision) = commands.keys_revision.get() {
            return revision;
        }
        let mut hasher = DefaultHasher::new();
        commands.keymap.revision.hash(&mut hasher);
        // The call of a control can name a run of the project on screen.
        self.route.active_project().hash(&mut hasher);
        for (call, _) in commands.keymap.hints() {
            commands.effect(call, self, |_| None).hash(&mut hasher);
        }
        let revision = hasher.finish();
        commands.keys_revision.set(Some(revision));
        revision
    }
}

impl Commands {
    /// Remembers what a press types. See [`Self::typed_by`].
    pub(crate) fn learn(&mut self, ev: &KeyEvent, tx: &Tx) {
        self.keymap.learn(ev, tx);
    }

    /// The character that a chord without modifiers other than Shift types, on a US keyboard until
    /// a press of the chord shows another one.
    pub(crate) fn typed_by(&self, chord: &Chord) -> Option<char> {
        self.keymap.typed_by(chord)
    }

    fn hints(
        &self,
        call: &CommandCall,
        state: &AppState,
        first: impl Fn(&CommandId) -> Option<CommandCall>,
    ) -> impl Iterator<Item = Chord> {
        let effect = self.effect(call, state, &first);
        let does_the_same = move |bound: &CommandCall| {
            bound == call
                || bound.id == call.id
                    && effect.is_some()
                    && self.effect(bound, state, &first) == effect
        };
        let hints = self.keymap.hints();
        hints.filter_map(move |(bound, chord)| does_the_same(bound).then_some(chord))
    }

    /// The call with everything that decides what it does now. Two calls with the same effect do
    /// the same. A command without targets does the same for each one.
    fn effect(
        &self,
        call: &CommandCall,
        state: &AppState,
        first: impl FnOnce(&CommandId) -> Option<CommandCall>,
    ) -> Option<CommandCall> {
        let command = self.get(&call.id)?;
        if matches!(command.run, Run::App(_)) {
            return Some(call.id.clone().into());
        }
        let mut effect = self.with_target(call, state, first)?;
        if let (Some(full), Some(target)) = (&command.full_target, &mut effect.target) {
            *target = full(state, target);
        }
        Some(effect)
    }
}
