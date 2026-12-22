//! A titled group of form fields, drawn as a card on a page or as a section of the inspector.

use rune::{El, col, text};

use super::{field_divider, settings_card};
use crate::slots::InspectorSection;
use crate::theme::UsineTheme;

pub(crate) struct FormSection {
    title: &'static str,
    note: Option<&'static str>,
    constraint: Option<&'static str>,
    empty_card: Option<&'static str>,
    action: Option<El>,
    /// Fields that belong together. A card draws a line between groups.
    groups: Vec<El>,
}

impl FormSection {
    pub fn new(title: &'static str, groups: Vec<El>) -> Self {
        Self {
            title,
            note: None,
            constraint: None,
            empty_card: None,
            action: None,
            groups,
        }
    }

    /// A line under the card's title. The inspector has none.
    pub fn note(mut self, note: &'static str) -> Self {
        self.note = Some(note);
        self
    }

    /// A limit on what the fields do, shown under the title of the card and in the inspector.
    pub fn constraint(mut self, constraint: &'static str) -> Self {
        self.constraint = Some(constraint);
        self
    }

    /// What the card says while it has no fields. The inspector shows only the title and action.
    pub fn empty_card(mut self, text: &'static str) -> Self {
        self.empty_card = Some(text);
        self
    }

    pub fn action(mut self, action: El) -> Self {
        self.action = Some(action);
        self
    }

    pub fn card(self, theme: &UsineTheme) -> El {
        let mut body = col().w_full().gap(12.0);
        if let Some(empty) = self.empty_card.filter(|_| self.groups.is_empty()) {
            body = body.child(
                text(empty)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_faint),
            );
        }
        for (i, group) in self.groups.into_iter().enumerate() {
            if i > 0 {
                body = body.child(field_divider(theme));
            }
            body = body.child(group);
        }
        let note = self.constraint.or(self.note);
        settings_card(self.title, note, self.action, body, theme)
    }

    pub fn inspect(self, theme: &UsineTheme) -> InspectorSection {
        let constraint = self.constraint.map(|constraint| {
            text(constraint)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap()
        });
        let body = col()
            .w_full()
            .gap(12.0)
            .children(constraint)
            .children(self.groups);
        InspectorSection::new(body)
            .title(self.title)
            .action(self.action)
    }
}
