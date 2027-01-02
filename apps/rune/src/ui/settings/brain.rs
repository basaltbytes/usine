//! The model and effort controls that the agent form, the supervisor settings and the setup page
//! share. They suggest what the model catalog lists, and accept any other text.

use std::rc::Rc;

use rune::{El, TextEdit, col};
use rune_kit::{Combobox, TextInput};
use serde_json::Value;
use usine_rune_core::api::types::default_label;
use usine_rune_core::commands::ConfigurationWriteError;

use crate::state::{AppState, EntityEditorState};
use crate::theme::{ThemedOverlay, UsineTheme};
use crate::ui::components::{
    ListOption, OptionList, Pill, TYPED_MODEL, UNSET, ValueChoice, ValueSelect,
};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::settings::editor::{ensure_nested_object, field_problem, refused_field_problem};

/// The value of an option in one neutral tone. usine doesn't rank efforts, and one can have 64
/// characters, so the pill truncates its text at `max_w`.
pub(super) fn option_pill(value: &str, max_w: f32, theme: &UsineTheme) -> El {
    Pill::new(value)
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

/// The page that shows the supervisor's fields.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum SupervisorPage {
    /// **Settings > Instance**. An empty harness or model shows no problem until a save is refused
    /// for it.
    Settings,
    /// **Supervisor setup**. Every problem shows at once.
    Setup,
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
    /// The supervisor of the instance.
    Supervisor(SupervisorPage),
}

impl Owner {
    /// Returns the names of the objects around the fields.
    const fn path(&self) -> &'static [&'static str] {
        match self {
            Self::Agent(_) => &[],
            Self::Supervisor(_) => &["settings", "supervisor"],
        }
    }

    /// Returns the key of the draft of `field` in [`EntityEditorState::form_inputs`].
    fn input_key(&self, field: BrainField) -> String {
        match self {
            Self::Agent(_) => format!("agent.{}", field.name()),
            Self::Supervisor(_) => format!("settings.supervisor.{}", field.name()),
        }
    }

    fn read<'a>(&self, editor: &'a EntityEditorState, field: BrainField) -> &'a str {
        let names = self.path().iter().copied().chain([field.name()]);
        let mut value = Some(&editor.form_value);
        for name in names {
            value = value.and_then(|value| value.get(name));
        }
        value.and_then(Value::as_str).unwrap_or_default()
    }

    fn write(&self, editor: &mut EntityEditorState, field: BrainField, value: String) {
        if let Some(root) = editor.form_value.as_object_mut() {
            let path = self.path().iter();
            let brain = path.fold(root, |parent, name| ensure_nested_object(parent, name));
            // Without an effort, the harness uses its own default.
            if field == BrainField::Effort && value.trim() == UNSET {
                brain.remove(field.name());
            } else {
                brain.insert(field.name().to_owned(), Value::String(value));
            }
        }
    }

    fn show(&self, editor: &mut EntityEditorState, field: BrainField, value: &str) {
        let inputs = &mut editor.form_inputs;
        inputs.insert(self.input_key(field), TextEdit::new(value));
    }
}

impl BrainForm {
    pub fn agent(name: &str, start: impl Fn(&mut AppState) + 'static) -> Self {
        Self {
            owner: Owner::Agent(sanitize_key_segment(name)),
            start: Rc::new(start),
        }
    }

    pub fn supervisor(page: SupervisorPage, start: impl Fn(&mut AppState) + 'static) -> Self {
        Self {
            owner: Owner::Supervisor(page),
            start: Rc::new(start),
        }
    }

    /// Returns what a refused save asks for at `field` while it is empty, or `None` for a field that
    /// shows the problem itself. An empty effort is the harness's default.
    const fn prompt(&self, field: BrainField) -> Option<&'static str> {
        match (&self.owner, field) {
            (Owner::Supervisor(SupervisorPage::Settings), BrainField::Harness) => {
                Some("Choose a harness.")
            }
            (Owner::Supervisor(SupervisorPage::Settings), BrainField::Model) => {
                Some("Choose a model.")
            }
            _ => None,
        }
    }

    /// Returns the prompt of `field` while the form has no value for it.
    fn open_prompt(&self, editor: &EntityEditorState, field: BrainField) -> Option<&'static str> {
        self.prompt(field)
            .filter(|_| self.owner.read(editor, field).is_empty())
    }

    /// Returns the paths of the empty fields whose problems in the draft the form doesn't show. The
    /// text of the entity shows them all.
    pub fn hidden_draft_paths(&self, editor: &EntityEditorState) -> Vec<String> {
        if editor.text_mode {
            return Vec::new();
        }
        [BrainField::Harness, BrainField::Model]
            .into_iter()
            .filter(|field| self.open_prompt(editor, *field).is_some())
            .map(|field| self.input_key(field))
            .collect()
    }

    /// Returns the problem to show under `field`.
    pub fn problem<'a>(&self, state: &'a AppState, field: BrainField) -> Option<&'a str> {
        let path = match self.owner {
            Owner::Agent(_) => field.name().to_owned(),
            Owner::Supervisor(_) => self.input_key(field),
        };
        match self.open_prompt(&state.entity_editor, field) {
            Some(prompt) => refused_field_problem(state, &path).map(|_| prompt),
            None => field_problem(state, &path),
        }
    }

    /// Drops the problems of a refused save at those of `fields` that have a prompt. The problems of
    /// every other field stay until the next save.
    pub fn drop_refusals(&self, editor: &mut EntityEditorState, fields: &[BrainField]) {
        let Some(ConfigurationWriteError::ConfigurationInvalid { problems, .. }) =
            &mut editor.write_error
        else {
            return;
        };
        let prompting = fields.iter().filter(|field| self.prompt(**field).is_some());
        let paths: Vec<_> = prompting.map(|field| self.input_key(*field)).collect();
        let before = problems.len();
        problems.retain(|problem| !paths.contains(&problem.path_strings().join(".")));
        if problems.is_empty() && before > 0 {
            editor.write_error = None;
        }
    }

    /// Returns the key of the draft of `field` in `entity_editor.form_inputs`.
    pub fn input_key(&self, field: BrainField) -> String {
        self.owner.input_key(field)
    }

    /// Returns the key of the text field of `field`.
    fn text_key(&self, field: BrainField) -> String {
        match &self.owner {
            Owner::Agent(agent) => format!("agent-{}-input-{agent}", field.name()),
            Owner::Supervisor(_) => format!("instance-field-{}", self.input_key(field)),
        }
    }

    /// Returns the key of what the app suggests for `field`.
    fn suggestions_key(&self, field: BrainField) -> String {
        match &self.owner {
            Owner::Agent(agent) => format!("agent-{}-{agent}", field.name()),
            Owner::Supervisor(_) => format!("instance-supervisor-{}", field.name()),
        }
    }

    fn read(&self, state: &AppState, field: BrainField) -> String {
        self.owner.read(&state.entity_editor, field).to_owned()
    }

    /// Writes `value` to `field`. A refusal is for the value that the save sent, so it stays at a
    /// field that already has `value`.
    fn replace(&self, editor: &mut EntityEditorState, field: BrainField, value: String) {
        if self.owner.read(editor, field) != value {
            self.drop_refusals(editor, &[field]);
        }
        self.owner.write(editor, field, value);
    }

    /// Changes `field` as the operator typed it. A blank effort is an unset one.
    fn typed(&self, state: &mut AppState, field: BrainField, value: String) {
        (self.start)(state);
        self.replace(&mut state.entity_editor, field, value);
        state.entity_editor.changed();
    }

    /// Changes `field` to a value that the operator picked, and shows it in its text field.
    fn pick(&self, state: &mut AppState, field: BrainField, value: &str) {
        self.owner.show(&mut state.entity_editor, field, value);
        self.typed(state, field, value.to_owned());
    }

    /// Changes the harness, and with it a model that the catalog lists for the previous one.
    pub fn pick_harness(&self, state: &mut AppState, harness: String) {
        (self.start)(state);
        let editor = &mut state.entity_editor;
        let previous = self.owner.read(editor, BrainField::Harness);
        let model = self.owner.read(editor, BrainField::Model);
        let catalog = &state.model_catalog;
        if let Some(model) = catalog.replacement_model(previous, &harness, model) {
            self.replace(editor, BrainField::Model, model.to_owned());
        }
        self.typed(state, BrainField::Harness, harness);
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

    /// A select of the models of the catalog for `harness` and then `others`, or any other model.
    fn model_select(
        &self,
        state: &AppState,
        harness: &str,
        others: &[String],
        disabled: bool,
    ) -> Combobox<AppState> {
        let listed = state.model_catalog.models(harness);
        let unlisted = others
            .iter()
            .filter(|other| listed.iter().all(|model| model.id != **other));
        let choices = listed
            .iter()
            .map(|model| ValueChoice::new(&model.id, &model.label))
            .chain(unlisted.map(|other| ValueChoice::new(other, other)));
        let form = self.clone();
        ValueSelect::new(
            self.suggestions_key(BrainField::Model),
            "Model",
            &TYPED_MODEL,
        )
        .choices(choices)
        .chosen(self.read(state, BrainField::Model).trim())
        .build_in_form(state, move |s, model, _| {
            form.typed(s, BrainField::Model, model.to_owned());
        })
        .placeholder("Choose…")
        .invalid(self.problem(state, BrainField::Model).is_some())
        .disabled(disabled)
        .fill()
        .match_trigger_width()
    }

    /// The select of the model. [`Self::mount_models`] shows its list.
    pub fn model_control(
        &self,
        state: &AppState,
        harness: &str,
        others: &[String],
        disabled: bool,
        theme: &UsineTheme,
    ) -> El {
        self.model_select(state, harness, others, disabled)
            .build_trigger(&theme.kit)
    }

    /// Shows the list of [`Self::model_control`] while it is open.
    pub fn mount_models(
        &self,
        state: &AppState,
        harness: &str,
        others: &[String],
        overlays: &mut Vec<El>,
    ) {
        let disabled = state.entity_editor.is_writing();
        self.model_select(state, harness, others, disabled)
            .mount(&state.theme, overlays);
    }

    /// The default effort, the ones that the catalog lists for the model, each with what it's for,
    /// and a text field for any other.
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
        let option =
            |id: &str, label: &str| ListOption::new(id, label).selected(id == current.trim());
        let list = OptionList::new(self.suggestions_key(BrainField::Effort), label)
            .full_height()
            .disabled(disabled)
            .option(option(UNSET, &default_label(choices)));
        let list = choices.iter().fold(list, |list, choice| {
            let option = option(&choice.id, &choice.label);
            list.option(match &choice.description {
                Some(description) => option.description(description),
                None => option,
            })
        });
        let form = self.clone();
        let list = list
            .on_pick(move |s, effort| form.pick(s, BrainField::Effort, effort))
            .build(theme);
        let placeholder = "Effort accepted by this harness";
        let field = self.text_field(
            state,
            BrainField::Effort,
            label,
            placeholder,
            disabled,
            theme,
        );
        col().w_full().gap(8.0).child(list).child(field)
    }
}

#[cfg(test)]
mod tests;
