//! Which calls the app accepts now, and the handler that runs each.

use std::rc::Rc;

use super::keys::Surface;
use super::page::{self, Supplied};
use super::{
    Command, CommandCall, CommandId, Commands, Handler, PageTarget, Run, ids, names_page_item,
    page_target,
};
use crate::state::AppState;

impl Commands {
    /// Whether `call` can run now.
    pub(crate) fn can_run(&self, call: &CommandCall, state: &AppState) -> bool {
        self.handler(call, state).is_some()
    }

    /// The handler of `call`, or `None` when it can't run now.
    pub(super) fn handler(&self, call: &CommandCall, state: &AppState) -> Option<Handler> {
        self.handler_on(Surface::Front, call, state)
    }

    /// The handler of `call` for a press on `surface`.
    pub(super) fn handler_on(
        &self,
        surface: Surface,
        call: &CommandCall,
        state: &AppState,
    ) -> Option<Handler> {
        let (command, call) = self.accepted(surface, call, state)?;
        match &command.run {
            Run::App(run) => Some(run.clone()),
            Run::On { run, .. } => {
                let (run, target) = (run.clone(), call.target.clone()?);
                Some(Rc::new(move |s, tx| run(s, &target, tx)))
            }
            Run::Page(_) => match self.supplied(surface, &call, state) {
                Supplied::Ready(run) => Some(run),
                Supplied::Blocked if state.draws_window() => None,
                Supplied::Blocked | Supplied::Missing => {
                    let (run, target) = (command.fallback.clone()?, call.target.clone()?);
                    Some(Rc::new(move |s, tx| run(s, &target, tx)))
                }
            },
        }
    }

    /// The command that `call` runs, and `call` with the target that it acts on. Returns `None` when
    /// the command can't run now or doesn't take the target.
    pub(super) fn accepted(
        &self,
        surface: Surface,
        call: &CommandCall,
        state: &AppState,
    ) -> Option<(&Command, CommandCall)> {
        let command = self.get(&call.id)?;
        if command.refusal(&self.experimental).is_some() {
            return None;
        }
        let call = self.with_target(call, state, |id| {
            page::first(&self.page.borrow(), id, dialog_in_front(surface, state)).cloned()
        })?;
        let accepts = command.accepts(names_page_item(&self.registered, &call), state);
        accepts(call.target.as_deref()).then_some((command, call))
    }

    /// What the page supplies for `call`.
    fn supplied(&self, surface: Surface, call: &CommandCall, state: &AppState) -> Supplied {
        page::supplied(&self.page.borrow(), call, dialog_in_front(surface, state))
    }

    /// Adds the target that a press on the key of `call` acts on now to a call that leaves it out.
    /// Returns `None` when there is no such item. `first` finds the first item of the page that
    /// allows a command.
    pub(super) fn with_target(
        &self,
        call: &CommandCall,
        state: &AppState,
        first: impl FnOnce(&CommandId) -> Option<CommandCall>,
    ) -> Option<CommandCall> {
        let command = self.get(&call.id)?;
        if call.target.is_some() || matches!(command.run, Run::App(_)) {
            return Some(call.clone());
        }
        if let Run::On {
            default: Some(find),
            ..
        } = &command.run
        {
            return Some(call.id.clone().on(find(state)?));
        }
        if page_target(&self.registered, &call.id) != Some(PageTarget::Optional) {
            return Some(call.clone());
        }
        let on_need = call.id.area() == ids::NEED_APPROVE.area();
        if on_need && crate::ui::overview_needs::asks_to_confirm(state) {
            return None;
        }
        first(&call.id)
    }
}

/// Whether a dialog holds back the page for a press on `surface`.
fn dialog_in_front(surface: Surface, state: &AppState) -> bool {
    surface == Surface::Front && crate::ui::shell::dialog_open(state)
}
