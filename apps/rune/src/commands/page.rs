//! Commands that a page or a drawer supplies while it builds its controls.
//!
//! They last until the next render, so a hidden control can't leave a handler behind.

use std::cell::RefCell;
use std::rc::Rc;

use rune::{Cx, Provided, Tx, provided};
use rune_kit::Button;
use usine_rune_core::api::types::Can;

use super::{CommandCall, Entry, Handler, Section};
use crate::state::AppState;

pub(crate) struct PageCommand {
    /// `None` for a refusal that covers several commands.
    call: Option<CommandCall>,
    title: String,
    /// The handler, or why the command is refused.
    run: Result<Handler, String>,
    /// Belongs to a form or dialog over the page, and runs only while one is open.
    in_dialog: bool,
}

impl PageCommand {
    /// The handler, when this is what `call` names. A dialog holds back the page under it.
    pub(super) fn handler(&self, call: &CommandCall, dialog_open: bool) -> Option<Handler> {
        let own = self.call.as_ref()?;
        let named = own.id == call.id && (call.target.is_none() || call.target == own.target);
        let run = self.run.as_ref().ok()?;
        (named && self.in_dialog == dialog_open).then(|| run.clone())
    }

    pub(super) fn entry(&self) -> Entry {
        Entry {
            call: self.call.clone(),
            title: self.title.clone(),
            subtitle: self.run.as_ref().err().cloned().unwrap_or_default(),
            section: Section::Page,
            enabled: self.run.is_ok(),
        }
    }
}

type Collector = RefCell<Vec<PageCommand>>;

/// Runs `build` and makes the commands that its controls supply the ones that can run.
pub(crate) fn collect<T>(
    state: &AppState,
    cx: &mut Cx<AppState>,
    build: impl FnOnce(&mut Cx<AppState>) -> T,
) -> T {
    let commands: Provided<Collector> = Provided::new(RefCell::default());
    let view = cx.provide(&commands, build);
    state.commands.set_page(commands.take());
    view
}

/// Whether the controls being built supply commands. Those of a panel over the page don't.
pub(crate) fn collecting() -> bool {
    provided::<Collector>().is_some()
}

fn supply(command: PageCommand) {
    if let Some(commands) = provided::<Collector>() {
        commands.borrow_mut().push(command);
    }
}

pub(crate) fn denied(call: impl Into<CommandCall>, title: impl Into<String>, can: &Can) {
    let denied = can.reason.as_ref();
    if denied.is_some_and(|reason| reason.code == "access.denied")
        && let Some(reason) = can.reason_plain()
    {
        supply(PageCommand {
            call: Some(call.into()),
            title: title.into(),
            run: Err(reason),
            in_dialog: false,
        });
    }
}

/// Lists one refusal for a group of commands.
pub(crate) fn refusal(title: &str, reason: String) {
    supply(PageCommand {
        call: None,
        title: title.to_owned(),
        run: Err(reason),
        in_dialog: false,
    });
}

fn command_tx(
    call: impl Into<CommandCall>,
    title: impl Into<String>,
    in_dialog: bool,
    handler: impl Fn(&mut AppState, &mut Tx) + 'static,
) {
    supply(PageCommand {
        call: Some(call.into()),
        title: title.into(),
        run: Ok(Rc::new(handler)),
        in_dialog,
    });
}

/// Supplies a command that has no control of its own on screen, such as an item of a closed menu.
pub(crate) fn command(
    call: impl Into<CommandCall>,
    title: impl Into<String>,
    handler: impl Fn(&mut AppState) + 'static,
) {
    command_tx(call, title, false, move |s, _| handler(s));
}

/// Supplies the command of a form or dialog that is open over the page.
pub(crate) fn dialog_command(
    call: impl Into<CommandCall>,
    title: impl Into<String>,
    handler: impl Fn(&mut AppState) + 'static,
) {
    command_tx(call, title, true, move |s, _| handler(s));
}

/// Supplies the command of a control, and returns the handler for the control's press.
pub(crate) fn action_tx<F: Fn(&mut AppState, &mut Tx) + Clone + 'static>(
    call: impl Into<CommandCall>,
    title: impl Into<String>,
    handler: F,
) -> F {
    command_tx(call, title, false, handler.clone());
    handler
}

/// [`action_tx`] for a handler without a `Tx`.
pub(crate) fn action<F: Fn(&mut AppState) + Clone + 'static>(
    call: impl Into<CommandCall>,
    title: impl Into<String>,
    handler: F,
) -> F {
    command(call, title, handler.clone());
    handler
}

/// Supplies a disabled command for a permission refusal. Older responses omit the capability.
pub(crate) fn permitted(
    call: impl Into<CommandCall>,
    title: impl Into<String>,
    can: Option<&Can>,
) -> bool {
    can.is_none_or(|can| {
        denied(call, title, can);
        can.allowed
    })
}

pub(crate) trait PageButton {
    /// Runs `handler` on a press, and supplies it as the command `call` while `enabled`.
    fn page_action(
        self,
        call: impl Into<CommandCall>,
        title: impl Into<String>,
        enabled: bool,
        handler: impl Fn(&mut AppState) + 'static,
    ) -> Self;
}

impl PageButton for Button {
    fn page_action(
        self,
        call: impl Into<CommandCall>,
        title: impl Into<String>,
        enabled: bool,
        handler: impl Fn(&mut AppState) + 'static,
    ) -> Self {
        if !enabled {
            return self.disabled(true);
        }
        let handler = Rc::new(handler);
        self.on_press(action(call, title, move |s: &mut AppState| handler(s)))
    }
}
