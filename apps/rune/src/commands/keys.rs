//! Where a key press goes: what has the focus, and what covers the page.

use std::time::Duration;

use rune::{Tx, WakeKey};

use super::{CommandCall, Commands, no_surface_over_page};
use crate::state::AppState;

const FOCUS_WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_464F);

/// The element that has the keys.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Focus {
    /// The keys of the element and of those around it, separated by `/`. `None` while nothing has
    /// the focus.
    path: Option<String>,
    takes_text: bool,
}

impl Focus {
    pub(super) fn of(tx: &Tx) -> Self {
        let path = tx.focused().and(tx.focused_path());
        Self {
            path: path.map(str::to_owned),
            takes_text: tx.text_focused(),
        }
    }
}

/// The focus on the page, also while a dialog or the palette has the keys.
#[derive(Default)]
pub(super) struct PageFocus {
    /// What had the focus when nothing covered the page.
    focus: Focus,
    covered: bool,
    /// Whether `focus` changed since the last call of [`AppState::hints_follow_focus`].
    moved: bool,
}

/// What a key press is meant for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Surface {
    /// Whatever is in front now, which can be a dialog or the palette.
    Front,
    /// The page, once no dialog and no palette covers it.
    Page,
}

/// What decides whether the key of a command works. See [`Command::when`](super::Command::when).
pub struct KeyContext<'a> {
    focus: &'a Focus,
    pub(super) surface: Surface,
}

impl<'a> KeyContext<'a> {
    pub(super) fn front(focus: &'a Focus) -> Self {
        Self {
            focus,
            surface: Surface::Front,
        }
    }

    /// Whether a dialog or the palette, which is `open`, gets the key in place of the page.
    pub(crate) fn held_by(&self, open: bool) -> bool {
        open && self.surface == Surface::Front
    }

    pub(crate) fn has_focus(&self) -> bool {
        self.focus.path.is_some()
    }

    /// Whether the focus is on the element `key` or inside it.
    pub(crate) fn focus_within(&self, key: &str) -> bool {
        let path = self.focus.path.as_deref();
        path.is_some_and(|path| path.split('/').any(|part| part == key))
    }

    /// Whether the focus is in a field that takes text.
    pub(crate) fn text_focused(&self) -> bool {
        self.focus.takes_text
    }
}

impl Commands {
    /// The context of a key press on the page once nothing covers it. Hints show in a dialog too,
    /// and they are about the page behind it.
    pub(super) fn on_page(&self) -> KeyContext<'_> {
        KeyContext {
            focus: &self.page_focus.focus,
            surface: Surface::Page,
        }
    }

    /// Whether a press on the key of `call` can run it. Of several commands with one key, the
    /// first that takes it runs.
    pub(super) fn takes_key(
        &self,
        call: &CommandCall,
        state: &AppState,
        keys: &KeyContext<'_>,
    ) -> bool {
        let command = self.get(&call.id);
        command.is_some_and(|command| (command.when)(state, keys))
            && self.handler_on(keys.surface, call, state).is_some()
    }
}

impl AppState {
    /// Remembers which part of the page has the focus, for the hints. A dialog or the palette takes
    /// the focus, so the page keeps the one from before.
    pub(crate) fn note_focus(&mut self, tx: &mut Tx) {
        let focus = Focus::of(tx);
        let covered = !no_surface_over_page(self, &KeyContext::front(&focus));
        let page = &mut self.commands.page_focus;
        let was_covered = std::mem::replace(&mut page.covered, covered);
        if covered {
            return;
        }
        if was_covered {
            // What covered the page still has the focus. The next frame gives it back.
            tx.wake_after_key(FOCUS_WAKE, Duration::ZERO);
            return;
        }
        if page.focus != focus {
            page.focus = focus;
            page.moved = true;
        }
    }

    /// Whether a hint can differ since the last call because the focus moved.
    pub(crate) fn hints_follow_focus(&mut self) -> bool {
        std::mem::take(&mut self.commands.page_focus.moved)
            && self.commands.keymap.has_conditional_hints()
    }
}
