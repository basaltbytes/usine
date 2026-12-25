//! The effort control that the agent form, the supervisor settings and the setup page share.

use rune::{El, TextEdit, col};
use rune_kit::TextInput;

use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{Pill, choice_pills};

pub(super) const EFFORT_HINT: &str =
    "The harness gets this text as written, so any value that it supports works.";

/// An effort in one neutral tone. usine doesn't rank efforts, and one can have 64 characters, so
/// the pill truncates its text at `max_w`.
pub(super) fn effort_pill(effort: &str, max_w: f32, theme: &UsineTheme) -> El {
    Pill::new(effort)
        .tone(theme.colors.text_secondary)
        .max_w(max_w)
        .build(theme)
}

pub(super) struct EffortControl<'a> {
    pub pills_key: &'a str,
    pub field_key: &'a str,
    /// The key of the draft in `entity_editor.form_inputs`.
    pub input_key: &'static str,
    pub label: &'static str,
    pub current: &'a str,
    pub invalid: bool,
    pub disabled: bool,
}

/// The efforts that the server suggests as pills, and a text field for any value. Without
/// suggestions, the text field is alone.
pub(super) fn effort_control(
    state: &AppState,
    control: EffortControl<'_>,
    set: impl Fn(&mut AppState, String) + Clone + 'static,
    theme: &UsineTheme,
) -> El {
    let EffortControl {
        pills_key,
        field_key,
        input_key,
        label,
        current,
        invalid,
        disabled,
    } = control;
    let draft = state
        .entity_editor
        .form_inputs
        .get(input_key)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(current));
    let seed = current.to_owned();
    let set_typed = set.clone();
    let field = TextInput::new(&draft)
        .label(label)
        .placeholder("Effort accepted by this harness")
        .width(None)
        .invalid(invalid)
        .read_only(disabled)
        .on_edit(move |s: &mut AppState| {
            s.entity_editor
                .form_inputs
                .entry(input_key.to_owned())
                .or_insert_with(|| TextEdit::new(seed.clone()))
        })
        .on_change(move |s: &mut AppState, _| {
            let typed = s.entity_editor.form_input(input_key).text.clone();
            set_typed(s, typed);
            s.entity_editor.changed();
        })
        .build(&theme.kit)
        .key(field_key.to_owned());

    let suggestions: Vec<(String, String)> = state
        .capabilities
        .efforts
        .iter()
        .map(|effort| (effort.clone(), effort.clone()))
        .collect();
    let pills = (!suggestions.is_empty()).then(|| {
        choice_pills(
            pills_key,
            &suggestions,
            current.trim(),
            disabled,
            move |s: &mut AppState, chosen: String| {
                s.entity_editor
                    .form_inputs
                    .insert(input_key.to_owned(), TextEdit::new(chosen.clone()));
                set(s, chosen);
                s.entity_editor.changed();
            },
            theme,
        )
    });
    col().w_full().gap(8.0).children(pills).child(field)
}
