//! Runs commands: from a control by ID, and from a key through the keymap.

use rune::{El, Key, KeyEvent, Mods, PointerButton, Tx, provided};
use tracing::{debug, info};
use usine_rune_core::config::{Experimental, TABS};

use super::keys::Focus;
use super::{CommandCall, CommandId, Entry, KeyContext, ids};
use crate::state::{AppState, OpenIn, Route};
use crate::ui::components::row_menu::close_without_row;
use crate::ui::shell::PAGE;

/// The commands that change a setting on the page **App settings**. While the page is on screen, its
/// temporary tab then becomes a normal one. The switch of the tabs isn't here: turning them off makes
/// every tab a normal one.
const APP_SETTINGS: [CommandId; 8] = [
    ids::LOGIN_ITEM_TOGGLE,
    ids::MENU_BAR_TOGGLE,
    ids::APP_BADGE_TOGGLE,
    ids::THEME_SELECT,
    ids::COMPUTER_TOGGLE,
    ids::COMPUTER_SET_AGENT,
    ids::COMPUTER_SET_MODEL,
    ids::COMPUTER_SET_EFFORT,
];

impl AppState {
    /// Runs a command, for example `state.run_command(ids::PALETTE_OPEN, tx)`. Returns whether it
    /// was available and did something.
    pub fn run_command(&mut self, call: impl Into<CommandCall>, tx: &mut Tx) -> bool {
        // The command can open a dialog, which takes the focus before the next poll.
        self.note_focus(tx);
        let call = call.into();
        // Without a pointer, the modifiers belong to a shortcut.
        let pressed = tx.press_point().is_some();
        let call = match self.asked_tab(tx) {
            Some(open) if pressed && self.can_open_tab(&call) => open.on(call.to_string()),
            _ => call,
        };
        let Some(run) = self.commands.handler(&call, self) else {
            match self.commands.refusal(&call.id) {
                Some(reason) => info!(command = %call, reason, "Refused a command"),
                None => debug!(command = %call, "Command unavailable"),
            }
            return false;
        };
        let sets_here = self.route == Route::AppSettings && APP_SETTINGS.contains(&call.id);
        let acted = run(self, tx);
        if acted && sets_here {
            self.keep_tab_on_screen();
        }
        self.desktop_plugins.data_changed();
        if !acted {
            debug!(command = %call, "Command did nothing");
        }
        self.sync_workspace(tx);
        close_without_row(self);
        acted
    }

    /// Whether a press asks for a normal tab for its page. Without tabs, none does.
    pub(crate) fn asks_for_tab(&self, tx: &Tx) -> bool {
        self.asked_tab(tx).is_some()
    }

    /// The command that opens the page of a press in a normal tab. A middle click selects that tab,
    /// and a click with Command leaves it behind the current one.
    fn asked_tab(&self, tx: &Tx) -> Option<CommandId> {
        if !self.tabs_on() {
            None
        } else if tx.button() == PointerButton::Middle {
            Some(ids::TAB_OPEN)
        } else {
            tx.mods().cmd.then_some(ids::TAB_OPEN_BEHIND)
        }
    }

    fn can_open_tab(&self, call: &CommandCall) -> bool {
        self.workspace.open_in.is_none()
            && self.can_read_overview()
            && self.can_add_tabs()
            && self.commands.opens_page(call)
    }

    /// Like [`AppState::follow_link`], for a link in text and for a drag that ends as a press. Rune
    /// gives them no press point, so [`AppState::run_command`] would take them for a key.
    pub(crate) fn follow_pressed(&mut self, link: impl Into<CommandCall>, tx: &mut Tx) -> bool {
        let call = link.into();
        match self.asked_tab(tx) {
            Some(open) if self.can_open_tab(&call) => {
                self.run_command(open.on(call.to_string()), tx)
            }
            _ => self.follow_link(call, tx),
        }
    }

    /// Opens the page of a link in place of the panel and the drawer that cover the page. The panel
    /// stays when the page opens in a normal tab. Returns whether the command was available.
    pub(crate) fn follow_from_cover(&mut self, link: impl Into<CommandCall>, tx: &mut Tx) -> bool {
        if !self.asks_for_tab(tx) {
            self.close_conversation_panel();
            self.close_run_drawer();
        }
        self.follow_pressed(link, tx)
    }

    /// Runs `run`, whose commands open their pages where `open_in` says.
    pub(crate) fn opening_in<R>(&mut self, open_in: OpenIn, run: impl FnOnce(&mut Self) -> R) -> R {
        let before = self.workspace.open_in.replace(open_in);
        let ran = run(self);
        self.workspace.open_in = before;
        ran
    }

    /// Runs a row of the palette. A page's row keeps the handler of its own control.
    pub(crate) fn run_entry(&mut self, entry: &Entry, tx: &mut Tx) {
        if !entry.enabled {
            return;
        }
        match (&entry.page, &entry.call) {
            (Some(run), _) => {
                run(self, tx);
                self.desktop_plugins.data_changed();
            }
            (None, Some(call)) => {
                self.run_command(call.clone(), tx);
            }
            (None, None) => {}
        }
    }
}

/// The presses that a call of [`dispatch`] looks at.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Press {
    /// With Command, Ctrl, or Alt held.
    Shortcut,
    /// With at most Shift held. A focused text field keeps these.
    Plain,
}

/// Runs the command bound to `ev`: of several, the first whose `when` holds and that can run now.
/// Returns whether it took the key.
///
/// While a key is held, its repeats run only a command that [repeats](super::Command::repeats).
/// The repeats of a press that ran another command are taken and do nothing.
pub(crate) fn dispatch(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx, press: Press) -> bool {
    run_key(state, ev, tx, press, None)
}

/// Lets the chords of `ids` through before a text field inside `el` takes them, as a text area takes
/// ⌘Enter for a new line. The field keeps a chord while it runs another command. An element holds
/// one such list: a second call replaces the first.
pub(crate) fn before_fields<const N: usize>(el: El, ids: [CommandId; N]) -> El {
    el.on_key_preview(move |state: &mut AppState, ev, tx| {
        run_key(state, ev, tx, Press::Shortcut, Some(&ids))
    })
}

/// Does the work of [`dispatch`]. With `only`, leaves the key alone when it belongs to a
/// command that isn't in the list.
fn run_key(
    state: &mut AppState,
    ev: &KeyEvent,
    tx: &mut Tx,
    press: Press,
    only: Option<&[CommandId]>,
) -> bool {
    let Some((chord, calls)) = state.commands.resolve(ev, tx) else {
        return false;
    };
    let plain = super::keymap::is_plain(&chord);
    if plain != (press == Press::Plain) || plain && tx.text_focused() {
        return false;
    }
    let focus = Focus::of(tx);
    let keys = KeyContext::front(&focus);
    let applies = |call: &&CommandCall| state.commands.takes_key(call, state, &keys);
    let keeps = |call: &&CommandCall| {
        let command = state.commands.get(&call.id);
        command.is_some_and(|command| (command.keeps_key)(state))
    };
    let picked = calls.iter().find(applies).cloned();
    let keeper = calls.iter().find(keeps).cloned();
    if !tx.key_repeat() {
        state.commands.ran = None;
    }
    let ran = state.commands.ran.as_ref();
    let held = ran.and_then(|(held, call)| (*held == chord).then_some(call));
    let owner = held.or(picked.as_ref()).or(keeper.as_ref());
    if only.is_some_and(|ids| owner.is_some_and(|call| !ids.contains(&call.id))) {
        return false;
    }
    if tx.key_repeat() {
        let repeats = |call: &CommandCall| {
            let command = state.commands.get(&call.id);
            command.is_some_and(|command| command.repeats)
        };
        let goes_on = owner == picked.as_ref() && owner.is_some_and(repeats);
        if !goes_on {
            return held.is_some_and(|call| picked.is_some() || !repeats(call));
        }
    }
    if picked.is_none() {
        debug!(chord = %chord.label(), "No command of the key can run");
    }
    let tab = state.workspace.selected();
    let ran = picked.filter(|call| state.run_command(call.clone(), tx));
    if state.workspace.selected() != tab {
        leave_page_focus(tx);
    }
    let taken_by = ran.or(keeper);
    let taken = taken_by.is_some();
    if let Some(call) = taken_by {
        state.commands.ran = Some((chord, call));
    }
    taken
}

/// Takes the focus from a control on the page that a key left, or on the tab of that page.
pub(crate) fn leave_page_focus(tx: &mut Tx) {
    let in_field_beside_page = tx.text_focused() && !tx.focus_within(PAGE);
    if !in_field_beside_page {
        tx.blur();
    }
}

/// A control that opens a page on a press.
pub(crate) trait OpensPage {
    /// Lets a middle press and Enter open the page of `call` in a normal tab. A press with Command
    /// opens one behind the current tab through [`AppState::run_command`]. Without tabs, a middle
    /// press does what a press does.
    fn opens_page(self, call: impl Into<CommandCall>) -> El;
}

impl OpensPage for El {
    fn opens_page(self, call: impl Into<CommandCall>) -> El {
        if !provided::<Experimental>().is_some_and(|flags| flags.is_on(TABS)) {
            return self.pointer_buttons([PointerButton::Middle]);
        }
        let call = ids::TAB_OPEN.on(call.into().to_string());
        let entered = call.clone();
        self.on_middle_press(move |state: &mut AppState, tx: &mut Tx| {
            state.run_command(call.clone(), tx);
        })
        .chain_on_key(move |state: &mut AppState, ev: &KeyEvent, tx: &mut Tx| {
            let enters = ev.key == Key::Enter && ev.mods == Mods::default();
            // A control inside this one has its own Enter.
            enters
                && tx.key_on_focused()
                && (tx.key_repeat() || state.run_command(entered.clone(), tx))
        })
    }
}
