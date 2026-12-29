//! The experimental features that are on, and what the window does when one changes.

use rune::Provided;
use serde_json::Value;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::config::{Experimental, Flag, TABS};

use super::{AppState, Destination, OpenIn, PendingLeave, SwitchedIn};

impl AppState {
    pub fn is_on(&self, flag: Flag) -> bool {
        self.experimental.is_on(flag)
    }

    /// Whether pages have tabs. Without them, the window shows one page.
    pub(crate) fn tabs_on(&self) -> bool {
        self.is_on(TABS)
    }

    /// Applies `flags`, for the first frame or after a change, and names the key bindings that
    /// stop working.
    pub fn load_experimental(&mut self, flags: Experimental) {
        let stopped = self.commands.set_experimental(flags.clone());
        // The keys that a control shows and what a middle press on it does follow the flags.
        self.experimental = Provided::new(flags);
        self.desktop_plugins.data_changed();
        self.report_stopped(&stopped);
    }

    /// Turns tabs on for a scene or a test, which has no `config.json`.
    pub(crate) fn show_tabs(&mut self) {
        let mut flags = Experimental::clone(&self.experimental);
        flags.set(TABS, true);
        self.load_experimental(flags);
    }

    /// Takes over an edit of `config.json`, with the `keymap` of the same read. Tabs with unsaved
    /// edits stay until the operator discards those.
    pub(super) fn on_experimental_loaded(&mut self, flags: Experimental, keymap: &Value) {
        // Before the flags, so that a key which the edit gives another command doesn't count as
        // stopped. `apply_operator_config` names the entries that this leaves out.
        self.commands.set_keymap(keymap);
        let closes_tabs = self.tabs_on() && !flags.is_on(TABS);
        let mut now = flags;
        if closes_tabs {
            now.set(TABS, true);
        } else if let Some(PendingLeave::To(Destination::TabsOff(_))) = self.leave_guard {
            // The file doesn't ask for it any more.
            self.leave_guard = None;
        }
        if now != *self.experimental {
            self.load_experimental(now);
        }
        if closes_tabs {
            self.request_destination(
                Destination::TabsOff(SwitchedIn::ConfigFile),
                OpenIn::Temporary,
            );
        }
    }

    /// Turns a feature on or off, and saves that. Tabs with unsaved edits ask first.
    pub(crate) fn toggle_experimental(&mut self, flag: Flag) {
        let on = !self.is_on(flag);
        if flag == TABS && !on {
            self.request_destination(
                Destination::TabsOff(SwitchedIn::Settings),
                OpenIn::Temporary,
            );
        } else {
            self.switch_experimental(flag, on);
            self.save_experimental(flag, on);
        }
    }

    /// Closes every tab but the one that [stays](AppState::stays_without_tabs), and forgets the
    /// closed ones.
    pub(super) fn turn_tabs_off(&mut self, place: SwitchedIn) {
        self.keep_one_tab();
        self.switch_experimental(TABS, false);
        match place {
            SwitchedIn::Settings => self.save_experimental(TABS, false),
            SwitchedIn::ConfigFile => {}
        }
    }

    /// Makes `config.json` say again that tabs are on, after an edit turned them off and the
    /// operator kept them.
    pub(super) fn keep_tabs_on(&self) {
        self.save_experimental(TABS, true);
    }

    fn switch_experimental(&mut self, flag: Flag, on: bool) {
        tracing::info!(flag = flag.name(), on, "Switched an experimental feature");
        let mut flags = Experimental::clone(&self.experimental);
        flags.set(flag, on);
        self.load_experimental(flags);
    }

    fn save_experimental(&self, flag: Flag, on: bool) {
        self.send(AppCommand::SetExperimental { flag, on });
    }
}
