//! A titled group of form fields, drawn as a card on a page or as a section of the inspector.

use rune::{El, col};

use super::{field_divider, settings_card};
use crate::theme::UsineTheme;
use crate::ui::shell::inspector;

pub(crate) struct FormSection {
    title: &'static str,
    note: Option<&'static str>,
    action: Option<El>,
    /// Fields that belong together. A card draws a line between groups.
    groups: Vec<El>,
}

impl FormSection {
    pub fn new(title: &'static str, groups: Vec<El>) -> Self {
        Self {
            title,
            note: None,
            action: None,
            groups,
        }
    }

    /// A line under the card's title. The inspector has none.
    pub fn note(mut self, note: &'static str) -> Self {
        self.note = Some(note);
        self
    }

    pub fn action(mut self, action: El) -> Self {
        self.action = Some(action);
        self
    }

    pub fn card(self, theme: &UsineTheme) -> El {
        let mut body = col().w_full().gap(12.0);
        for (i, group) in self.groups.into_iter().enumerate() {
            if i > 0 {
                body = body.child(field_divider(theme));
            }
            body = body.child(group);
        }
        settings_card(self.title, self.note, self.action, body, theme)
    }

    pub fn inspect(self, theme: &UsineTheme) -> El {
        let body = col().w_full().gap(12.0).children(self.groups);
        inspector::section(self.title, self.action, body, theme)
    }
}
