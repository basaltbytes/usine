//! The page that a command opens, which tells whether that page is on screen.

use std::rc::Rc;

use super::{Command, CommandCall, ids};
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

impl AppState {
    /// Whether `call` opens the page on screen, in whatever form it names that page.
    pub(crate) fn opens_shown_page(&self, call: &CommandCall) -> bool {
        let target = call.target.as_deref().unwrap_or_default();
        if call.id == ids::TAB_OPEN {
            return self.opens_shown_page(&target.into());
        }
        let command = self.commands.get(&call.id);
        let find = command.and_then(|command| command.destination.as_ref());
        find.and_then(|find| find(self, target))
            .is_some_and(|page| self.shows_destination(&page))
    }
}
