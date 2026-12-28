//! The shortcuts that controls, menus, and the palette show for their commands.

use std::hash::{DefaultHasher, Hash, Hasher};

use rune::Chord;

use super::keymap::Hint;
use super::{CommandCall, CommandId, Commands, Run, page};
use crate::state::AppState;

impl AppState {
    /// The title of the command that `chord` runs on this page, or its ID when it has no title.
    pub(crate) fn command_on(&self, chord: &Chord) -> Option<String> {
        let commands = &self.commands;
        let calls = commands.keymap.on(chord);
        let runs = calls.iter().find(|call| commands.takes_key(call, self));
        let call = runs.or(calls.first())?;
        Some(commands.title(call, self))
    }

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
        for hint in commands.keymap.hints() {
            let effect = commands.effect(&hint.call, self, |_| None);
            (effect, commands.is_free(hint, self)).hash(&mut hasher);
        }
        let revision = hasher.finish();
        commands.keys_revision.set(Some(revision));
        revision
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
        let does_the_same = move |bound: &CommandCall| {
            bound == call
                || bound.id == call.id
                    && effect.is_some()
                    && self.effect(bound, state, &first) == effect
        };
        let hints = self.keymap.hints().iter();
        hints
            .filter(move |hint| does_the_same(&hint.call) && self.is_free(hint, state))
            .map(|hint| hint.chord)
    }

    /// Whether the chord of `hint` runs its command on this page, and not one that goes before it.
    fn is_free(&self, hint: &Hint, state: &AppState) -> bool {
        !hint.after.iter().any(|call| self.takes_key(call, state))
    }

    /// Whether a press on the key of `call` runs it on this page once no dialog covers that. Hints
    /// show in a dialog too, and they are about the page behind it.
    fn takes_key(&self, call: &CommandCall, state: &AppState) -> bool {
        self.handler_under(call, state, false).is_some()
    }

    fn title(&self, call: &CommandCall, state: &AppState) -> String {
        let of_page = page::title(&self.page.borrow(), call);
        let registered = || {
            let command = self.get(&call.id)?;
            let mut rows = Vec::new();
            command.list(state, &mut rows);
            let row = rows.into_iter().find(|row| row.call.as_ref() == Some(call));
            Some(row.map_or_else(|| (command.title)(state).into_owned(), |row| row.title))
        };
        let title = of_page.or_else(registered);
        let title = title.filter(|title| !title.is_empty());
        title.unwrap_or_else(|| call.to_string())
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
