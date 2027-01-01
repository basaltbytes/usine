//! Commands that a page or a drawer supplies while it builds its controls.
//!
//! They last until the next render, so a hidden control can't leave a handler behind. A control in
//! memoized content or in a virtual row therefore supplies none: it isn't built in every render.

use std::cell::RefCell;
use std::rc::Rc;

use rune::{Cursor, Cx, El, Provided, Tx, provided};
use rune_kit::{Button, IconButton, MenuItem};
use tracing::warn;
use usine_rune_core::api::types::Can;

use super::{Accepts, CommandCall, CommandId, Entry, Handler, Section, ids};
use crate::state::AppState;

pub(crate) struct PageCommand {
    /// `None` for a refusal that covers several commands.
    call: Option<CommandCall>,
    title: String,
    offer: Offer,
    /// Belongs to a form or dialog over the page, and runs only while one is open.
    in_dialog: bool,
}

enum Offer {
    Ready(Handler),
    /// Why the command is refused.
    Refused(String),
    /// See [`Takes::Held`].
    Held,
}

/// Whether an item takes a command now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Takes {
    Yes,
    /// Not until the item is done with an earlier command, or the operator answered what it asks.
    /// Without a target, the command then acts on no other item either.
    Held,
    No,
}

impl Takes {
    pub(crate) fn when(allowed: bool) -> Self {
        if allowed { Self::Yes } else { Self::No }
    }

    /// [`Self::Held`] while `held`, whatever the item allows then.
    pub(crate) fn unless(held: bool, allowed: bool) -> Self {
        if held {
            Self::Held
        } else {
            Self::when(allowed)
        }
    }
}

impl PageCommand {
    pub(super) fn entry(&self) -> Option<Entry> {
        let (page, subtitle) = match &self.offer {
            Offer::Ready(run) => (Some(run.clone()), String::new()),
            Offer::Refused(reason) => (None, reason.clone()),
            Offer::Held => return None,
        };
        Some(Entry {
            call: self.call.clone(),
            enabled: page.is_some(),
            page,
            title: self.title.clone(),
            subtitle,
            icon: None,
            section: Section::Page,
        })
    }

    fn is_for(&self, id: &CommandId) -> bool {
        self.call.as_ref().is_some_and(|call| call.id == *id)
    }
}

/// What the page does with a call that names its target.
pub(super) enum Supplied {
    Ready(Handler),
    /// The page has the command and doesn't let it run: it is refused, [held](Takes::Held), or
    /// two controls supply it.
    Blocked,
    Missing,
}

/// Finds the one command that `call` names. Two that share an ID and a target can't be told apart,
/// so neither runs. A dialog holds back the page under it.
pub(super) fn supplied(
    commands: &[PageCommand],
    call: &CommandCall,
    dialog_open: bool,
) -> Supplied {
    let shown = commands.iter().filter(|c| c.in_dialog == dialog_open);
    let mut named = shown.filter(|c| c.call.as_ref() == Some(call));
    let Some(command) = named.next() else {
        return Supplied::Missing;
    };
    if named.next().is_some() {
        warn!(command = %call, "Two controls supply this command; running neither");
        return Supplied::Blocked;
    }
    match &command.offer {
        Offer::Ready(run) => Supplied::Ready(run.clone()),
        Offer::Refused(_) | Offer::Held => Supplied::Blocked,
    }
}

/// The item that `id` acts on without a target. While one item is [held](Takes::Held) there is
/// none: the operator who presses a key twice doesn't mean the next item.
pub(super) fn first<'a>(
    commands: &'a [PageCommand],
    id: &CommandId,
    dialog_open: bool,
) -> Option<&'a CommandCall> {
    let items = || {
        let shown = commands.iter().filter(|c| c.in_dialog == dialog_open);
        shown.filter(|c| c.is_for(id))
    };
    if items().any(|c| matches!(c.offer, Offer::Held)) {
        return None;
    }
    let mut ready = items().filter(|c| matches!(c.offer, Offer::Ready(_)));
    ready.next()?.call.as_ref()
}

/// What the control of `call` says. Without a target, that of the first item.
pub(super) fn title(commands: &[PageCommand], call: &CommandCall) -> Option<String> {
    let named = |c: &&PageCommand| match &call.target {
        Some(_) => c.call.as_ref() == Some(call),
        None => c.is_for(&call.id),
    };
    Some(commands.iter().find(named)?.title.clone())
}

/// [`first`] among the commands that the page being built has supplied so far.
pub(super) fn first_supplied(id: &CommandId) -> Option<CommandCall> {
    first(&provided::<Collector>()?.borrow(), id, false).cloned()
}

/// Puts the commands of a drawer before those of the page beside it.
///
/// Of a command that both supply, the drawer's is the only one. The page keeps no command on a
/// run or its session either: with a run open in the drawer, those mean that run, also while it
/// doesn't offer them.
pub(super) fn cover(page: &mut Vec<PageCommand>, drawer: Vec<PageCommand>) {
    let run_areas = [ids::RUN_CANCEL, ids::SESSION_SEND];
    page.retain(|command| {
        // A refusal without a call covers the actions of a run.
        command.call.as_ref().is_some_and(|call| {
            let on_run = run_areas.iter().any(|id| id.area() == call.id.area());
            !on_run && !drawer.iter().any(|c| c.is_for(&call.id))
        })
    });
    page.splice(0..0, drawer);
}

type Collector = RefCell<Vec<PageCommand>>;

/// The commands that cover one of a page, and what each accepts now.
type Covers = RefCell<Vec<(CommandId, Accepts)>>;

/// What the controls of a page read and add to while they are built. Memoized content builds again
/// for each new `Provided`, so these stay the same from one render to the next.
pub(super) struct Scope {
    commands: Provided<Collector>,
    covers: Provided<Covers>,
}

impl Default for Scope {
    fn default() -> Self {
        Self {
            commands: Provided::new(RefCell::default()),
            covers: Provided::new(RefCell::default()),
        }
    }
}

/// Runs `build` and makes the commands that its controls supply the ones that can run.
pub(crate) fn collect<T>(
    state: &AppState,
    cx: &mut Cx<AppState>,
    build: impl FnOnce(&mut Cx<AppState>) -> T,
) -> T {
    let (view, commands) = gather(state, cx, build);
    state.commands.set_page(commands);
    view
}

/// Runs `build` for the run drawer, after [`collect`] for the page. The page stays in reach
/// beside the drawer, so its commands do too, except those that the drawer [`cover`]s.
pub(crate) fn collect_drawer<T>(
    state: &AppState,
    cx: &mut Cx<AppState>,
    build: impl FnOnce(&mut Cx<AppState>) -> T,
) -> T {
    let (view, commands) = gather(state, cx, build);
    state.commands.add_drawer(commands);
    view
}

fn gather<T>(
    state: &AppState,
    cx: &mut Cx<AppState>,
    build: impl FnOnce(&mut Cx<AppState>) -> T,
) -> (T, Vec<PageCommand>) {
    let commands = &state.commands.scope.commands;
    // Virtual rows are built after the page, and can leave some behind.
    commands.take();
    let view = cx.provide(commands, build);
    (view, commands.take())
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
            offer: Offer::Refused(reason),
            in_dialog: false,
        });
    }
}

/// Supplies the command of an item that is [held](Takes::Held) and shows no button for it.
pub(crate) fn held(call: impl Into<CommandCall>) {
    supply(PageCommand {
        call: Some(call.into()),
        title: String::new(),
        offer: Offer::Held,
        in_dialog: false,
    });
}

/// Lists one refusal for a group of commands.
pub(crate) fn refusal(title: &str, reason: String) {
    supply(PageCommand {
        call: None,
        title: title.to_owned(),
        offer: Offer::Refused(reason),
        in_dialog: false,
    });
}

fn supply_ready(
    call: impl Into<CommandCall>,
    title: impl Into<String>,
    in_dialog: bool,
    handler: impl Fn(&mut AppState, &mut Tx) + 'static,
) {
    supply(PageCommand {
        call: Some(call.into()),
        title: title.into(),
        offer: Offer::Ready(Rc::new(move |state, tx| {
            handler(state, tx);
            true
        })),
        in_dialog,
    });
}

/// Supplies a command that has no control of its own on screen, such as an item of a closed menu.
pub(crate) fn command(
    call: impl Into<CommandCall>,
    title: impl Into<String>,
    handler: impl Fn(&mut AppState, &mut Tx) + 'static,
) {
    supply_ready(call, title, false, handler);
}

/// Supplies the command of a form or dialog that is open over the page.
pub(crate) fn dialog_command(
    call: impl Into<CommandCall>,
    title: impl Into<String>,
    handler: impl Fn(&mut AppState) + 'static,
) {
    supply_ready(call, title, true, move |s, _| handler(s));
}

/// Runs `build`, in which [`runs`] knows the commands that cover one of a page.
pub(crate) fn with_covers<T>(
    state: &AppState,
    cx: &mut Cx<AppState>,
    build: impl FnOnce(&mut Cx<AppState>) -> T,
) -> T {
    let covers = &state.commands.scope.covers;
    covers.replace(state.commands.covers(state));
    cx.provide(covers, build)
}

/// Whether a press on the control of `call` runs a command: the page's own, or the one that covers
/// it, if that can run for this control now.
pub(crate) fn runs(call: &CommandCall) -> bool {
    provided::<Covers>().is_none_or(|covers| {
        let covers = covers.borrow();
        let cover = covers.iter().find(|(id, _)| *id == call.id);
        cover.is_none_or(|(_, accepts)| accepts(call.target.as_deref()))
    })
}

/// The handler for a press on the control of `call`. It runs the command that covers the page's
/// own, if there is one, and `handler` otherwise.
pub(crate) fn press<F: Fn(&mut AppState, &mut Tx) + Clone + 'static>(
    call: impl Into<CommandCall>,
    handler: F,
) -> impl Fn(&mut AppState, &mut Tx) + Clone + 'static {
    let call = call.into();
    move |state: &mut AppState, tx: &mut Tx| {
        if state.commands.cover_of_page(&call.id).is_some() {
            state.run_command(call.clone(), tx);
        } else {
            handler(state, tx);
        }
    }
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

/// Like [`Takes::unless`], for a capability of the server. Also supplies a permission refusal.
pub(crate) fn takes(
    call: impl Into<CommandCall>,
    title: impl Into<String>,
    held: bool,
    can: Option<&Can>,
) -> Takes {
    if held {
        Takes::Held
    } else {
        Takes::when(permitted(call, title, can))
    }
}

/// A control that runs a command of the page.
pub(crate) trait PageControl: Sized {
    fn on_command(self, run: impl Fn(&mut AppState, &mut Tx) + 'static) -> Self;

    /// Shows that a press does nothing.
    fn refused(self) -> Self;

    /// Runs `handler` on a press, and supplies it as the command `call`. The control is disabled
    /// unless a press [runs] something.
    fn page_press(
        self,
        call: impl Into<CommandCall>,
        title: impl Into<String>,
        handler: impl Fn(&mut AppState, &mut Tx) + Clone + 'static,
    ) -> Self {
        let call = call.into();
        command(call.clone(), title, handler.clone());
        if runs(&call) {
            self.on_command(press(call, handler))
        } else {
            self.refused()
        }
    }
}

impl PageControl for Button {
    fn on_command(self, run: impl Fn(&mut AppState, &mut Tx) + 'static) -> Self {
        self.on_press(run)
    }

    fn refused(self) -> Self {
        self.disabled(true)
    }
}

impl PageControl for IconButton {
    fn on_command(self, run: impl Fn(&mut AppState, &mut Tx) + 'static) -> Self {
        self.on_press(run)
    }

    fn refused(self) -> Self {
        self.disabled(true)
    }
}

impl PageControl for MenuItem {
    fn on_command(self, run: impl Fn(&mut AppState, &mut Tx) + 'static) -> Self {
        self.on_select_tx(run)
    }

    fn refused(self) -> Self {
        self.disabled(true)
    }
}

impl PageControl for El {
    fn on_command(self, run: impl Fn(&mut AppState, &mut Tx) + 'static) -> Self {
        self.on_press(run)
    }

    fn refused(self) -> Self {
        self.disabled(true).cursor(Cursor::Default)
    }
}

pub(crate) trait PageButton {
    /// [`PageControl::page_press`] for a button that is also disabled unless the item takes the
    /// command.
    fn page_action(
        self,
        call: impl Into<CommandCall>,
        title: impl Into<String>,
        takes: Takes,
        handler: impl Fn(&mut AppState) + 'static,
    ) -> Self;
}

impl PageButton for Button {
    fn page_action(
        self,
        call: impl Into<CommandCall>,
        title: impl Into<String>,
        takes: Takes,
        handler: impl Fn(&mut AppState) + 'static,
    ) -> Self {
        match takes {
            Takes::Yes => {
                let handler = Rc::new(handler);
                self.page_press(call, title, move |s: &mut AppState, _: &mut Tx| handler(s))
            }
            Takes::Held => {
                held(call);
                self.disabled(true)
            }
            Takes::No => self.disabled(true),
        }
    }
}
