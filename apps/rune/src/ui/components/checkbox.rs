use rune::{Cursor, El, col, row, text};
use rune_kit::State;

use crate::state::AppState;
use crate::theme::UsineTheme;

/// The app's checkbox for an entry that is in a list of choices or not, with its name beside the
/// box. A click on either, Space, and Enter toggle it.
pub struct Checkbox {
    kit: rune_kit::Checkbox,
    name: String,
    code: String,
    detail: String,
    disabled: bool,
}

impl Checkbox {
    #[expect(
        clippy::disallowed_methods,
        reason = "every other checkbox in the app is this component"
    )]
    pub fn new(name: impl Into<String>, checked: bool) -> Self {
        let name = name.into();
        Self {
            kit: rune_kit::Checkbox::new(checked)
                .label(name.clone())
                .hide_label(),
            name,
            code: String::new(),
            detail: String::new(),
            disabled: false,
        }
    }

    /// Shows the identifier of the entry after its name.
    pub fn code(mut self, code: impl Into<String>) -> Self {
        self.code = code.into();
        self
    }

    /// Shows a line about the entry under its name.
    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = detail.into();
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

    pub fn build(self, theme: &UsineTheme) -> El {
        let more = [self.code.as_str(), self.detail.as_str()];
        let more: Vec<_> = more.into_iter().filter(|text| !text.is_empty()).collect();
        let more = more.join(", ");
        let name = text(self.name)
            .font(theme.kit.ty.ui)
            .color(theme.colors.text)
            .wrap_anywhere();
        let code = (!self.code.is_empty()).then(|| {
            text(self.code)
                .font(theme.mono_sm())
                .color(theme.colors.text_muted)
                .wrap_anywhere()
        });
        let detail = (!self.detail.is_empty()).then(|| {
            text(self.detail)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap()
        });
        let label = col()
            .shrink()
            .min_w(0.0)
            .gap(2.0)
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .flex_wrap()
                    .child(name)
                    .children(code),
            )
            .children(detail)
            .a11y_hidden();
        let kit = if self.disabled {
            self.kit.state(State::Disabled)
        } else {
            self.kit
        };
        let mut look = theme.kit.clone();
        look.c.border_weak = theme.colors.border_input;
        // Rune Kit puts an empty column between the box and the label, with a gap on each side.
        let checkbox = kit
            .build(&look)
            .gap(4.0)
            .child(theme.kit.disabled_dim(label, self.disabled));
        let checkbox = if more.is_empty() {
            checkbox
        } else {
            checkbox.description(more)
        };
        if self.disabled {
            checkbox
        } else {
            checkbox.cursor(Cursor::Pointer)
        }
    }
}
