//! The page that a command opens, which tells whether that page is on screen.

use std::rc::Rc;

use super::keys::Surface;
use super::{Command, CommandCall, Commands};
use crate::state::{AppState, Destination};

pub(super) type FindsPage = Rc<dyn Fn(&AppState, &str) -> Option<Destination>>;

impl Command {
    /// Tells which page the command opens for a target. A row of a script that runs the command is
    /// highlighted while that page is on screen.
    pub(super) fn destination(
        mut self,
        find: impl Fn(&AppState, &str) -> Option<Destination> + 'static,
    ) -> Self {
        self.destination = Some(Rc::new(find));
        self
    }
}

impl Commands {
    /// The page that `call` opens. Returns `None` for a call that the app refuses now, as a press on
    /// it does nothing.
    pub(super) fn destination(&self, call: &CommandCall, state: &AppState) -> Option<Destination> {
        let find = self.get(&call.id)?.destination.as_ref()?;
        let (_, call) = self.accepted(Surface::Front, call, state)?;
        find(state, call.target.as_deref().unwrap_or_default())
    }
}

impl AppState {
    /// Whether `call` opens the page on screen, in whatever form it names that page.
    pub(crate) fn opens_shown_page(&self, call: &CommandCall) -> bool {
        let page = self.commands.destination(call, self);
        page.is_some_and(|page| self.shows_destination(&page))
    }
}
