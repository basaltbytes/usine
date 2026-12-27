//! The command that copies the link to a page.

use std::rc::Rc;

use super::{Command, CommandCall, TargetForm, ids};
use crate::state::AppState;

/// Copies the link to the page that the command in its target opens.
pub(super) fn copies(others: &[Command]) -> Command {
    let mut command = Command::on_target(ids::LINK_COPY, |s, call, tx| {
        let Some(link) = s.page_link(&call.into()) else {
            return false;
        };
        tx.copy(link);
        s.push_toast_tx("Link copied", false, tx);
        true
    })
    .available(|s| s.web_url().is_some());
    command.target_form = Some(calls_one_of(others, |command| command.address.is_some()));
    command
}

/// Tells the call of one of the commands that `includes` chooses, with the target that it needs.
pub(super) fn calls_one_of(commands: &[Command], includes: fn(&Command) -> bool) -> TargetForm {
    let commands = commands.iter().filter(|command| includes(command));
    let commands: Vec<Command> = commands.cloned().collect();
    Rc::new(move |call| {
        let call = CommandCall::from(call);
        commands
            .iter()
            .filter(|command| command.id == call.id)
            .any(|command| command.check_target(call.target.as_deref()).is_ok())
    })
}

impl AppState {
    /// The link to the page that `call` opens, for a browser. Returns `None` for a page that the web
    /// UI doesn't have.
    pub(crate) fn page_link(&self, call: &CommandCall) -> Option<String> {
        let path = self.commands.address(call, self)?;
        Some(format!("{}{path}", self.web_url()?.trim_end_matches('/')))
    }
}
