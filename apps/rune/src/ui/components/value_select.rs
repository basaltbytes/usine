//! The app's select whose list also takes another value that the operator types.

use rune::{Color, Tx};
use rune_kit::{Combobox, ComboboxOption, ComboboxState};

use super::Pill;
use super::pill::dot_mark;
use crate::state::AppState;
use crate::theme::UsineTheme;

const LIST_MAX_H: f32 = 280.0;
/// The ID of the entry for the text that the operator types. The others have their position.
const TYPED: &str = "typed";

/// What a select accepts beside its choices.
pub struct TypedValue {
    /// Says what the operator can type.
    pub placeholder: &'static str,
    /// What the operator reads about a text that `read` refuses.
    pub refusal: &'static str,
    /// Returns the text as the value that it stands for, or `None` if it can't be one.
    pub read: fn(&str) -> Option<String>,
}

pub const TYPED_MODEL: TypedValue = TypedValue {
    placeholder: "Search or enter a model",
    refusal: "",
    read: not_blank,
};

pub const TYPED_LABEL: TypedValue = TypedValue {
    placeholder: "Search or enter a label",
    refusal: "",
    read: not_blank,
};

fn not_blank(text: &str) -> Option<String> {
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

/// A value that a [`ValueSelect`] offers.
pub struct ValueChoice {
    id: String,
    label: String,
    detail: String,
    default: bool,
    dot: Option<Color>,
}

impl ValueChoice {
    pub fn new(id: impl Into<String>, label: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            detail: String::new(),
            default: false,
            dot: None,
        }
    }

    /// Adds a line below the label.
    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = detail.into();
        self
    }

    /// Tags the value that applies without a choice.
    pub fn default(mut self, default: bool) -> Self {
        self.default = default;
        self
    }

    /// Puts a dot before the label.
    pub fn dot(mut self, color: Color) -> Self {
        self.dot = Some(color);
        self
    }
}

pub struct ValueSelect {
    key: String,
    name: String,
    typed: &'static TypedValue,
    choices: Vec<ValueChoice>,
    chosen: String,
}

impl ValueSelect {
    /// `name` is what a screen reader calls the select.
    pub fn new(
        key: impl Into<String>,
        name: impl Into<String>,
        typed: &'static TypedValue,
    ) -> Self {
        Self {
            key: key.into(),
            name: name.into(),
            typed,
            choices: Vec::new(),
            chosen: String::new(),
        }
    }

    pub fn choices(mut self, choices: impl IntoIterator<Item = ValueChoice>) -> Self {
        self.choices = choices.into_iter().collect();
        self
    }

    /// Checks the choice with the ID `value`. Without one, the select shows `value` itself.
    pub fn chosen(mut self, value: impl Into<String>) -> Self {
        self.chosen = value.into();
        self
    }

    /// [`Self::build`] for a field of the form in [`AppState::entity_editor`].
    pub fn build_in_form(
        self,
        state: &AppState,
        pick: impl Fn(&mut AppState, &str, &mut Tx) + 'static,
    ) -> Combobox<AppState> {
        let list = state.entity_editor.value_lists.get(&self.key);
        let key = self.key.clone();
        self.build(
            list,
            move |s: &mut AppState| {
                let lists = &mut s.entity_editor.value_lists;
                lists.entry(key.clone()).or_default()
            },
            pick,
            &state.theme,
        )
    }

    /// Builds the select over `list`, the state that `of` returns. `pick` gets the ID of a choice,
    /// or the typed value. Mount what this returns with [`crate::theme::ThemedOverlay::mount`].
    #[expect(
        clippy::disallowed_methods,
        reason = "every other select that takes a typed value is this component"
    )]
    pub fn build(
        self,
        list: Option<&ComboboxState>,
        of: impl for<'a> Fn(&'a mut AppState) -> &'a mut ComboboxState + 'static,
        pick: impl Fn(&mut AppState, &str, &mut Tx) + 'static,
        theme: &UsineTheme,
    ) -> Combobox<AppState> {
        let list = list.cloned().unwrap_or_default();
        let choices = self.choices;
        let other = (self.typed.read)(&list.search().text);
        let query = list.search().text.trim().to_lowercase();
        let named = |choice: &ValueChoice, matches: fn(&str, &str) -> bool| {
            let names = [&choice.id, &choice.label];
            names
                .iter()
                .any(|name| matches(&name.to_lowercase(), &query))
        };
        let found = choices.iter().enumerate();
        let mut found: Vec<_> = found
            .filter(|(_, choice)| named(choice, |name, query| name.contains(query)))
            .collect();
        // Enter takes the first entry: the whole name of a choice goes before a part of another.
        found.sort_by_key(|(_, choice)| !named(choice, |name, query| name == query));
        let mut options: Vec<_> = found
            .into_iter()
            .map(|(index, choice)| {
                ComboboxOption::new(index.to_string(), &choice.label).detail(&choice.detail)
            })
            .collect();
        let refused = other.is_none() && !query.is_empty();
        let other = other.filter(|other| choices.iter().all(|choice| choice.id != *other));
        if let Some(other) = &other {
            options.push(ComboboxOption::new(TYPED, format!("Use \"{other}\"")));
        }
        let empty = if refused {
            self.typed.refusal
        } else {
            "No suggestions"
        };

        let current = choices.iter().position(|choice| choice.id == self.chosen);
        let shown = current.map_or(self.chosen.as_str(), |index| &choices[index].label);
        let shown = (!shown.is_empty()).then_some(shown);
        let default = choices.iter().position(|choice| choice.default);
        let default = default.map(|index| index.to_string());
        let tag = Pill::new("Default")
            .tone(theme.colors.text_secondary)
            .compact()
            .build(theme);
        let dots: Vec<_> = choices.iter().map(|choice| choice.dot).collect();
        let select = Combobox::new(self.key, &list, &options, of)
            .label(self.name)
            .search_placeholder(self.typed.placeholder)
            .external_filter(true)
            .empty_message(empty)
            .current(current.map(|index| index.to_string()).as_deref())
            .current_label(shown)
            .max_height(LIST_MAX_H)
            .option_trailing(move |option, _| {
                (Some(&option.id) == default.as_ref()).then(|| tag.clone())
            })
            .on_choose(move |s, id, tx| {
                let listed = id.parse().ok().and_then(|index: usize| choices.get(index));
                if let Some(value) = listed.map(|choice| &choice.id).or(other.as_ref()) {
                    pick(s, value, tx);
                }
            });
        if dots.iter().all(Option::is_none) {
            return select;
        }
        select.option_leading(move |option| {
            let index: usize = option.id.parse().ok()?;
            dots.get(index).copied().flatten().map(dot_mark)
        })
    }
}
