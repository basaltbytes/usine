//! The model and effort controls that the agent form, the supervisor settings and the setup page
//! share. They suggest what the model catalog lists, and accept any other text.

use std::rc::Rc;

use rune::{Cursor, El, TextEdit, col, row};
use rune_kit::TextInput;
use serde_json::Value;

use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{INSPECTOR_PILL_MAX_W, ListOption, OptionList, Pill};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{ensure_nested_object, field_problem};

/// An effort in one neutral tone. usine doesn't rank efforts, and one can have 64 characters, so
/// the pill truncates its text at `max_w`.
pub(super) fn effort_pill(effort: &str, max_w: f32, theme: &UsineTheme) -> El {
    Pill::new(effort)
        .tone(theme.colors.text_secondary)
        .max_w(max_w)
        .build(theme)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum BrainField {
    Harness,
    Model,
    Effort,
}

impl BrainField {
    const fn name(self) -> &'static str {
        match self {
            Self::Harness => "harness",
            Self::Model => "model",
            Self::Effort => "effort",
        }
    }
}

/// The harness, model, and effort in the value of the entity editor's form.
#[derive(Clone)]
pub(super) struct BrainForm {
    owner: Owner,
    /// Gives a form without a value the one that it starts from.
    start: Rc<dyn Fn(&mut AppState)>,
}

#[derive(Clone)]
enum Owner {
    /// An agent, by its name as the keys of elements have it.
    Agent(String),
    /// The supervisor in the instance settings.
    Supervisor,
}

impl BrainForm {
    pub fn agent(name: &str, start: impl Fn(&mut AppState) + 'static) -> Self {
        Self {
            owner: Owner::Agent(sanitize_key_segment(name)),
            start: Rc::new(start),
        }
    }

    pub fn supervisor(start: impl Fn(&mut AppState) + 'static) -> Self {
        Self {
            owner: Owner::Supervisor,
            start: Rc::new(start),
        }
    }

    /// Returns the names of the objects around the fields.
    const fn path(&self) -> &'static [&'static str] {
        match self.owner {
            Owner::Agent(_) => &[],
            Owner::Supervisor => &["settings", "supervisor"],
        }
    }

    pub fn problem<'a>(&self, state: &'a AppState, field: BrainField) -> Option<&'a str> {
        match self.owner {
            Owner::Agent(_) => field_problem(state, field.name()),
            Owner::Supervisor => field_problem(state, &self.input_key(field)),
        }
    }

    /// Returns the key of the draft of `field` in `entity_editor.form_inputs`.
    pub fn input_key(&self, field: BrainField) -> String {
        match self.owner {
            Owner::Agent(_) => format!("agent.{}", field.name()),
            Owner::Supervisor => format!("settings.supervisor.{}", field.name()),
        }
    }

    /// Returns the key of the text field of `field`.
    fn text_key(&self, field: BrainField) -> String {
        match &self.owner {
            Owner::Agent(agent) => format!("agent-{}-input-{agent}", field.name()),
            Owner::Supervisor => format!("instance-field-{}", self.input_key(field)),
        }
    }

    /// Returns the key of what the app suggests for `field`.
    fn suggestions_key(&self, field: BrainField) -> String {
        match (&self.owner, field) {
            (Owner::Agent(agent), BrainField::Model) => format!("agent-model-sug-{agent}"),
            (Owner::Agent(agent), _) => format!("agent-{}-{agent}", field.name()),
            (Owner::Supervisor, _) => format!("instance-supervisor-{}", field.name()),
        }
    }

    fn read(&self, state: &AppState, field: BrainField) -> String {
        let names = self.path().iter().copied().chain([field.name()]);
        let mut value = Some(&state.entity_editor.form_value);
        for name in names {
            value = value.and_then(|value| value.get(name));
        }
        let text = value.and_then(Value::as_str);
        text.unwrap_or_default().to_owned()
    }

    fn write(&self, state: &mut AppState, field: BrainField, value: String) {
        (self.start)(state);
        if let Some(root) = state.entity_editor.form_value.as_object_mut() {
            let brain = self
                .path()
                .iter()
                .fold(root, |parent, name| ensure_nested_object(parent, name));
            brain.insert(field.name().to_owned(), Value::String(value));
        }
    }

    /// Changes `field` as the operator typed it. Until they set an effort, a new brain has the
    /// default one of its model.
    fn typed(&self, state: &mut AppState, field: BrainField, value: String) {
        self.write(state, field, value);
        if field == BrainField::Effort {
            state.entity_editor.effort_follows_model = false;
        } else if state.entity_editor.effort_follows_model {
            let harness = self.read(state, BrainField::Harness);
            let model = self.read(state, BrainField::Model);
            let effort = state.model_catalog.default_effort(&harness, &model);
            self.show(state, BrainField::Effort, effort.as_str());
            self.write(state, BrainField::Effort, effort.as_str().to_owned());
        }
        state.entity_editor.changed();
    }

    /// Changes `field` to a value that the operator picked, and shows it in the text field, if any.
    pub fn pick(&self, state: &mut AppState, field: BrainField, value: &str) {
        if field != BrainField::Harness {
            self.show(state, field, value);
        }
        self.typed(state, field, value.to_owned());
    }

    fn show(&self, state: &mut AppState, field: BrainField, value: &str) {
        let inputs = &mut state.entity_editor.form_inputs;
        inputs.insert(self.input_key(field), TextEdit::new(value));
    }

    fn text_field(
        &self,
        state: &AppState,
        field: BrainField,
        label: &'static str,
        placeholder: &'static str,
        disabled: bool,
        theme: &UsineTheme,
    ) -> El {
        let input_key = self.input_key(field);
        let current = self.read(state, field);
        let inputs = &state.entity_editor.form_inputs;
        let draft = inputs.get(&input_key).cloned();
        let draft = draft.unwrap_or_else(|| TextEdit::new(&current));
        let edited = input_key.clone();
        let form = self.clone();
        TextInput::new(&draft)
            .label(label)
            .placeholder(placeholder)
            .width(None)
            .invalid(self.problem(state, field).is_some())
            .read_only(disabled)
            .on_edit(move |s: &mut AppState| {
                let inputs = &mut s.entity_editor.form_inputs;
                inputs
                    .entry(edited.clone())
                    .or_insert_with(|| TextEdit::new(&current))
            })
            .on_change(move |s: &mut AppState, _| {
                let value = s.entity_editor.form_input(&input_key).text.clone();
                form.typed(s, field, value);
            })
            .build(&theme.kit)
            .key(self.text_key(field))
    }

    /// A text field for any model, above the models of the catalog for `harness` and then
    /// `others`, as pills.
    pub fn model_control(
        &self,
        state: &AppState,
        harness: &str,
        others: &[String],
        disabled: bool,
        theme: &UsineTheme,
    ) -> El {
        let current = self.read(state, BrainField::Model);
        let listed = state.model_catalog.models(harness).iter();
        let mut models: Vec<&str> = listed.map(|model| model.id.as_str()).collect();
        for other in others {
            if !models.contains(&other.as_str()) {
                models.push(other);
            }
        }
        let key = self.suggestions_key(BrainField::Model);
        let pills = models.iter().enumerate().map(|(index, model)| {
            let pill = Pill::choice(*model, *model == current.trim(), theme)
                .max_w(INSPECTOR_PILL_MAX_W)
                .build(theme)
                .key(format!("{key}-{index}"))
                .role("button")
                .label(format!("Use model {model}"));
            if disabled {
                return pill.opacity(0.5);
            }
            let form = self.clone();
            let model = (*model).to_owned();
            pill.cursor(Cursor::Pointer)
                .focusable(true)
                .on_press(move |s: &mut AppState| form.pick(s, BrainField::Model, &model))
        });
        let pills = (!models.is_empty()).then(|| {
            row()
                .w_full()
                .gap(6.0)
                .flex_wrap()
                .center_y()
                .children(pills)
        });
        let placeholder = "Model identifier accepted by this harness";
        let field = self.text_field(
            state,
            BrainField::Model,
            "Model",
            placeholder,
            disabled,
            theme,
        );
        col().w_full().gap(8.0).child(field).children(pills)
    }

    /// The efforts that the catalog lists for the model, each with what it's for, and a text field
    /// for any other. Without a list, the text field is alone.
    pub fn effort_control(
        &self,
        state: &AppState,
        harness: &str,
        label: &'static str,
        disabled: bool,
        theme: &UsineTheme,
    ) -> El {
        let model = self.read(state, BrainField::Model);
        let current = self.read(state, BrainField::Effort);
        let choices = state.model_catalog.effort_choices(harness, &model);
        let list = (!choices.is_empty()).then(|| {
            let key = self.suggestions_key(BrainField::Effort);
            let list = choices.iter().fold(
                OptionList::new(key, label).full_height().disabled(disabled),
                |list, choice| {
                    let mut option = ListOption::new(&choice.id, &choice.label)
                        .selected(choice.id == current.trim());
                    if let Some(description) = &choice.description {
                        option = option.description(description);
                    }
                    list.option(if choice.default {
                        option.tag("Default")
                    } else {
                        option
                    })
                },
            );
            let form = self.clone();
            list.on_pick(move |s, effort| form.pick(s, BrainField::Effort, effort))
                .build(theme)
        });
        let placeholder = "Effort accepted by this harness";
        let field = self.text_field(
            state,
            BrainField::Effort,
            label,
            placeholder,
            disabled,
            theme,
        );
        col().w_full().gap(8.0).children(list).child(field)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::{BrainField, BrainForm};
    use crate::state::AppState;

    const CASES: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../packages/core/test/fixtures/model-options.json"
    ));

    /// Catches a form that changes the effort at another time than the web app does.
    #[test]
    fn a_change_leaves_the_effort_that_the_web_app_leaves() {
        let cases: Value = serde_json::from_str(CASES).expect("the shared cases");
        let changes = cases["changes"].as_array().expect("changes");
        assert!(!changes.is_empty());
        for case in changes {
            let mut state = AppState::new("/tmp/usine-brain-test".into(), None);
            state.model_catalog =
                serde_json::from_value(cases["catalog"].clone()).expect("a catalog");
            state.entity_editor.form_value = case["brain"].clone();
            state.entity_editor.effort_follows_model = case["effortSet"] == false;
            let form = BrainForm::agent("builder", |_| {});
            for field in [BrainField::Harness, BrainField::Model, BrainField::Effort] {
                if let Some(value) = case["change"][field.name()].as_str() {
                    form.pick(&mut state, field, value);
                }
            }
            let brain = &state.entity_editor.form_value;
            assert_eq!(brain["effort"], case["effort"], "{}", case["name"]);
        }
    }
}
