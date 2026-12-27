//! The name of this computer, and its field in Settings.

use rune::TextEdit;
use usine_rune_core::commands::ComputerCommand;

use super::ComputersState;
use crate::state::AppState;

impl ComputersState {
    /// Returns the name of this computer: the one that the instance lists, which a member can change
    /// in another app, or else the one in `config.json`.
    pub(super) fn name(&self) -> &str {
        let registered = self.registered();
        registered.map_or_else(|| self.this.name(), |computer| &computer.name)
    }

    /// Whether the name in Settings isn't the one that this computer has.
    pub(crate) fn has_new_name(&self) -> bool {
        let typed = self.name_input.text.trim();
        !typed.is_empty() && typed != self.name()
    }

    /// Makes `change`, and shows the name that this computer has then, except while the member
    /// types another one.
    pub(super) fn follow_name(&mut self, change: impl FnOnce(&mut Self)) {
        let untouched = self.name_input.text == self.name();
        change(self);
        if untouched || !self.name_input.focused {
            self.show_name(self.name().to_owned());
        }
    }

    fn show_name(&mut self, name: String) {
        if self.name_input.text != name {
            let focused = self.name_input.focused;
            self.name_input = TextEdit::new(name);
            self.name_input.focused = focused;
        }
    }
}

impl AppState {
    pub(crate) fn save_computer_name(&mut self) -> bool {
        if !self.computers.has_new_name() {
            // An emptied field shows the name again.
            self.computers.show_name(self.computers.name().to_owned());
            return false;
        }
        let name = self.computers.name_input.text.trim().to_owned();
        // The field keeps the focus after Enter, and other text in it counts as an edit.
        self.computers.show_name(name.clone());
        let id = &self.computers.this.id;
        let mut listed = self.computers.listed.iter_mut();
        if let Some(computer) = listed.find(|computer| computer.id == *id) {
            // The next list has the name that the instance took.
            computer.name.clone_from(&name);
        }
        self.send_computer(ComputerCommand::SetName(name));
        true
    }
}
