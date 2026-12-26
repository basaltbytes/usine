use rune::{Cursor, El, Tx};

use crate::state::AppState;
use crate::theme::UsineTheme;

/// The app's switch for a setting that is on or off. A click, Space, and Enter move it.
pub struct Switch {
    kit: rune_kit::Switch,
    label_shown: bool,
    disabled: bool,
}

impl Switch {
    /// `name` is what a screen reader calls the switch: the text of the label beside it.
    #[expect(
        clippy::disallowed_methods,
        reason = "every other switch in the app is this component"
    )]
    pub fn new(name: impl Into<String>, checked: bool) -> Self {
        Self {
            kit: rune_kit::Switch::new(checked).label(name).flat(),
            label_shown: false,
            disabled: false,
        }
    }

    /// Shows the name to the left of the switch, as part of the control.
    pub fn show_label(mut self) -> Self {
        self.label_shown = true;
        self
    }

    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }

    pub fn on_toggle(mut self, f: impl Fn(&mut AppState) + 'static) -> Self {
        self.kit = self.kit.on_toggle(f);
        self
    }

    pub fn on_toggle_tx(mut self, f: impl Fn(&mut AppState, &mut Tx) + 'static) -> Self {
        self.kit = self.kit.on_toggle_tx(f);
        self
    }

    pub fn build(self, theme: &UsineTheme) -> El {
        let kit = self.kit.disabled(self.disabled);
        let switch = if self.label_shown {
            kit.build(&theme.detail_kit())
        } else {
            kit.hide_label().build(&theme.kit).shrink_by(0.0)
        };
        if self.disabled {
            switch
        } else {
            switch.cursor(Cursor::Pointer)
        }
    }
}
