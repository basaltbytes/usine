//! The brain controls of the agent form and of the supervisor settings, as the operator uses them.

use rune::Runtime;
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    ConfigurationDraft, ConfigurationDraftView, ConfigurationEntityKey, ConfigurationReplacement,
    ModelCatalog, ModelOptionChoice,
};
use usine_rune_core::commands::{AppCommand, BackendEvent};

use super::BrainField;
use crate::state::{AppState, EditorSlot};
use crate::ui::tests::shortcut;
use crate::ui::tests_design::keyed;
use crate::ui::tests_layout::{accessibility_node, mount_scene};

/// The cases that the web app reads too.
const CASES: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/core/test/fixtures/model-options.json"
));

fn shared_cases() -> Value {
    serde_json::from_str(CASES).expect("the shared cases")
}

fn cases<'a>(shared: &'a Value, name: &str) -> &'a Vec<Value> {
    let cases = shared[name].as_array().expect("cases");
    assert!(!cases.is_empty());
    cases
}

/// A mounted form with a brain, and the keys of its controls.
struct Form {
    rt: Runtime<AppState>,
    rx: UnboundedReceiver<AppCommand>,
    kind: &'static str,
    identifier: &'static str,
    /// Where the value of the form has the brain.
    path: &'static str,
    harness: &'static str,
    model: &'static str,
    models: &'static str,
    effort: &'static str,
    efforts: &'static str,
}

const HARNESSES: [&str; 2] = ["codex", "pi"];

impl Form {
    fn mount(scene: &str, change: impl FnOnce(&mut AppState)) -> Self {
        let (rt, mut rx) = mount_scene(scene, (1360.0, 3000.0), |state| {
            let capabilities = &mut state.capabilities;
            capabilities.harness_details.clear();
            capabilities.harnesses = HARNESSES.map(str::to_owned).into();
            capabilities.supervisor_harnesses = HARNESSES.map(str::to_owned).into();
            state.model_catalog = ModelCatalog::default();
            state.entity_editor.form_inputs.clear();
            change(state);
        });
        while rx.try_recv().is_ok() {}
        if scene == "agent-detail" {
            Self {
                rt,
                rx,
                kind: "agent",
                identifier: "coding-agent",
                path: "",
                harness: "agent-harness-picker-coding-agent",
                model: "agent-model-input-coding-agent",
                models: "agent-model-sug-coding-agent",
                effort: "agent-effort-input-coding-agent",
                efforts: "agent-effort-coding-agent",
            }
        } else {
            Self {
                rt,
                rx,
                kind: "settings",
                identifier: "instance",
                path: "/settings/supervisor",
                harness: "instance-supervisor-harness",
                model: "instance-field-settings.supervisor.model",
                models: "instance-supervisor-model",
                effort: "instance-field-settings.supervisor.effort",
                efforts: "instance-supervisor-effort",
            }
        }
    }

    /// Shows an agent, and then a supervisor, that are stored with `brain`.
    fn stored(brain: &Value) -> [Self; 2] {
        let with_brain = |value: &mut Value| {
            for (field, text) in brain.as_object().expect("a brain") {
                value[field] = text.clone();
            }
        };
        [
            Self::mount("agent-detail", |state| {
                with_brain(&mut state.entity_editor.form_value);
            }),
            Self::mount("instance-settings", |state| {
                with_brain(&mut state.entity_editor.form_value["settings"]["supervisor"]);
            }),
        ]
    }

    /// Shows a new agent, and then a supervisor that the operator just turned on.
    fn new() -> [Self; 2] {
        let agent = Self::mount("agent-detail", |state| {
            let editor = &mut state.entity_editor;
            let mut value = editor.form_value.clone();
            for (field, text) in [("harness", "codex"), ("model", ""), ("effort", "medium")] {
                value[field] = json!(text);
            }
            editor.create_template = Some(Box::new(ConfigurationDraftView {
                key: ConfigurationEntityKey::new("agent", "coding-agent"),
                value,
                text: "---\nharness: codex\n---\n".to_owned(),
                problems: Vec::new(),
            }));
            editor.restore_template();
        });
        let mut supervisor = Self::mount("instance-settings", |state| {
            let settings = &mut state.entity_editor.form_value["settings"];
            settings
                .as_object_mut()
                .expect("settings")
                .remove("supervisor");
        });
        supervisor.click("instance-supervisor-enabled");
        [agent, supervisor]
    }

    fn frame(&mut self) {
        self.rt.invalidate();
        self.rt.settle_all();
        self.rt.frame(1.0 / 60.0);
    }

    fn click(&mut self, key: &str) {
        self.rt.click(key);
        self.frame();
    }

    fn apply(&mut self, event: BackendEvent) {
        self.rt
            .update(|state, tx| state.apply_backend_event(event, tx));
        self.frame();
    }

    fn load_catalog(&mut self, catalog: &Value) {
        let catalog = serde_json::from_value(catalog.clone()).expect("a catalog");
        self.apply(BackendEvent::ModelCatalogLoaded(catalog));
    }

    /// Replaces the text of a field, as the operator types it.
    fn type_in(&mut self, key: &str, text: &str) {
        self.click(key);
        self.rt.key(shortcut('a'));
        self.rt.paste(text);
        self.frame();
    }

    fn set(&mut self, field: BrainField, value: &str) {
        match field {
            BrainField::Harness => {
                let index = HARNESSES.iter().position(|harness| *harness == value);
                let index = index.expect("a harness of the form");
                self.click(&format!("{}/segment{index}", self.harness));
            }
            BrainField::Model => self.type_in(self.model, value),
            BrainField::Effort => self.type_in(self.effort, value),
        }
    }

    fn brain(&self) -> &Value {
        let value = &self.rt.state.entity_editor.form_value;
        value.pointer(self.path).expect("a brain")
    }

    /// Returns the effort of the form, which its text field shows too.
    fn effort(&self) -> &str {
        let effort = self.brain()["effort"].as_str().expect("an effort");
        let elements = self.rt.elements();
        let path = &keyed(&elements, self.effort).path;
        let mut shown = elements.iter().filter(|e| e.path.starts_with(path));
        assert!(
            shown.any(|element| element.text.as_deref() == Some(effort)),
            "{} doesn't show {effort}",
            self.kind
        );
        effort
    }

    /// Saves the draft, and returns what the instance gets.
    fn replacement(&mut self) -> ConfigurationReplacement {
        self.click(&format!("entity-save-{}-{}", self.kind, self.identifier));
        let mut sent = std::iter::from_fn(|| self.rx.try_recv().ok());
        let saved = sent.find_map(|command| match command {
            AppCommand::SaveConfigurationEntity { replacement, .. } => Some(replacement),
            _ => None,
        });
        saved.expect("a save")
    }

    /// Saves the form, and returns the brain that the instance gets.
    fn save(&mut self) -> Value {
        let saved = self.replacement().value.expect("a form");
        saved.pointer(self.path).expect("a brain").clone()
    }

    /// Clicks the switch between the form and its text.
    fn toggle(&mut self) {
        let safe_id = format!("{}-{}", self.kind, self.identifier);
        let toggle = format!("entity-mode-toggle-{safe_id}");
        if self.rt.find(&toggle).is_some() {
            self.click(&toggle);
        } else {
            let segment = usize::from(!self.rt.state.entity_editor.text_mode);
            self.click(&format!("entity-view-{safe_id}/segment{segment}"));
        }
    }

    /// Answers the last draft that the app sent with `value` and `text`, and returns that draft.
    fn answer(&mut self, value: &Value, text: &str) -> Option<ConfigurationDraft> {
        let sent = std::iter::from_fn(|| self.rx.try_recv().ok());
        let drafts = sent.filter_map(|command| match command {
            AppCommand::CheckConfigurationDraft { request, draft, .. } => Some((request, draft)),
            _ => None,
        });
        let (request, draft) = drafts.last()?;
        self.apply(BackendEvent::ConfigurationDraftChecked {
            request,
            result: Ok(ConfigurationDraftView {
                key: ConfigurationEntityKey::new(self.kind, self.identifier),
                value: value.clone(),
                text: text.to_owned(),
                problems: Vec::new(),
            }),
        });
        Some(draft)
    }

    /// Switches between the form and its text. The instance answers with the value of the form, and
    /// with `value` for a text. An unchanged form has its text already.
    fn switch(&mut self, value: &Value) {
        self.toggle();
        self.answer(value, "model: gpt-deep\n");
    }

    fn edit_source(&mut self, text: &str) {
        self.click(&format!(
            "entity-source-textarea-{}-{}",
            self.kind, self.identifier
        ));
        self.rt.paste(text);
        self.frame();
    }
}

/// Catches a form that suggests something else than the web app for the same catalog, that hides
/// what an effort is for or which one is the default, and one that saves another effort than the
/// picked one.
#[test]
fn both_forms_offer_what_the_web_app_offers() {
    let shared = shared_cases();
    for case in cases(&shared, "controls") {
        for mut form in Form::stored(&case["brain"]) {
            let title = format!("{}: {}", form.kind, case["name"]);
            form.load_catalog(&shared["catalog"]);
            assert_eq!(form.effort(), case["brain"]["effort"], "{title}");
            let models = case["models"].as_array().expect("models");
            for (index, model) in models.iter().enumerate() {
                let pill = accessibility_node(&form.rt, &format!("{}-{index}", form.models));
                let name = format!("Use model {}", model.as_str().expect("a text"));
                assert_eq!(pill["name"], name.as_str(), "{title}");
            }

            let choices: Vec<ModelOptionChoice> =
                serde_json::from_value(case["choices"].clone()).expect("choices");
            assert_eq!(form.rt.find(form.efforts).is_some(), !choices.is_empty());
            for choice in &choices {
                let key = format!("{}-item-{}", form.efforts, choice.id);
                let tag = choice.default.then_some("Default");
                let words = [
                    Some(choice.label.as_str()),
                    tag,
                    choice.description.as_deref(),
                ];
                let words: Vec<_> = words.into_iter().flatten().collect();
                let item = accessibility_node(&form.rt, &key);
                assert_eq!(item["name"], words.join(", ").as_str(), "{title}");
                let elements = form.rt.elements();
                let path = &keyed(&elements, &key).path;
                let shown = elements.iter().filter(|e| e.path.starts_with(path));
                let shown: Vec<_> = shown.filter_map(|e| e.text.as_deref()).collect();
                for word in words {
                    assert!(shown.contains(&word), "{title}: {word} in {shown:?}");
                }
            }
            if let Some(last) = choices.last() {
                form.click(&format!("{}-item-{}", form.efforts, last.id));
                assert_eq!(form.save()["effort"], last.id.as_str(), "{title}");
            }
        }
    }
}

/// Catches a form that changes the effort at another time than the web app does, such as one that
/// keeps the first effort of a supervisor that the operator just turned on.
#[test]
fn a_change_leaves_the_effort_that_the_web_app_leaves() {
    let shared = shared_cases();
    for case in cases(&shared, "changes") {
        let brain = &case["brain"];
        let forms = if case["effortSet"] == true {
            Form::stored(brain)
        } else {
            Form::new()
        };
        for mut form in forms {
            let title = format!("{}: {}", form.kind, case["name"]);
            form.load_catalog(&shared["catalog"]);
            if case["effortSet"] == false {
                form.set(BrainField::Model, brain["model"].as_str().expect("a text"));
            }
            assert_eq!(form.effort(), brain["effort"], "{title}");
            for field in [BrainField::Harness, BrainField::Model, BrainField::Effort] {
                if let Some(value) = case["change"][field.name()].as_str() {
                    form.set(field, value);
                }
            }
            assert_eq!(form.effort(), case["effort"], "{title}");
            assert_eq!(form.save()["effort"], case["effort"], "{title}");
        }
    }
}

/// Catches a new brain that keeps `medium` because the operator chose its model before the app had
/// the catalog, and a catalog that replaces an effort that the operator set or that is stored.
#[test]
fn a_late_catalog_changes_only_an_effort_that_nobody_set() {
    let shared = shared_cases();
    for (typed, saves) in [(None, "xhigh"), (Some("high"), "high")] {
        for mut form in Form::new() {
            form.set(BrainField::Model, "gpt-deep");
            assert_eq!(form.effort(), "medium", "{}", form.kind);
            if let Some(typed) = typed {
                form.set(BrainField::Effort, typed);
            }
            form.load_catalog(&shared["catalog"]);
            assert_eq!(form.effort(), saves, "{}", form.kind);
            assert_eq!(form.save()["effort"], saves, "{}", form.kind);
        }
    }
    let brain = json!({ "harness": "codex", "model": "gpt-deep", "effort": "medium" });
    for mut form in Form::stored(&brain) {
        form.load_catalog(&shared["catalog"]);
        assert_eq!(form.effort(), "medium", "{}", form.kind);
        assert!(!form.rt.state.entity_editor.dirty, "{}", form.kind);
    }
}

/// Catches a look at the text of a new brain that stops its effort from following the model, a
/// catalog that arrives meanwhile and changes nothing, and an effort of the text that the form
/// replaces.
#[test]
fn only_an_edit_of_the_text_sets_the_effort() {
    let shared = shared_cases();
    for (edits, saves) in [(false, "low"), (true, "medium")] {
        for mut form in Form::new() {
            form.set(BrainField::Model, "gpt-deep");
            let value = form.rt.state.entity_editor.form_value.clone();
            form.switch(&value);
            assert!(form.rt.state.entity_editor.text_mode, "{}", form.kind);
            form.load_catalog(&shared["catalog"]);
            if edits {
                form.edit_source("effort: medium\n");
            }
            form.switch(&value);
            assert!(!form.rt.state.entity_editor.text_mode, "{}", form.kind);
            let back = if edits { "medium" } else { "xhigh" };
            assert_eq!(form.effort(), back, "{}", form.kind);
            form.set(BrainField::Model, "gpt-quick");
            assert_eq!(form.effort(), saves, "{}", form.kind);
        }
    }
}

/// Catches a source that nobody edited and that shows or saves the effort from before the catalog,
/// whether the catalog arrives before or after the text of the switch.
#[test]
fn a_late_catalog_reaches_a_source_that_nobody_edited() {
    let shared = shared_cases();
    for (switched, rewritten) in [(true, true), (true, false), (false, true)] {
        for mut form in Form::new() {
            let title = format!("{}: {switched}, {rewritten}", form.kind);
            form.set(BrainField::Model, "gpt-deep");
            form.toggle();
            if switched {
                let value = form.rt.state.entity_editor.form_value.clone();
                form.answer(&value, "effort: medium\n");
                assert!(form.rt.state.entity_editor.text_mode, "{title}");
            }
            form.load_catalog(&shared["catalog"]);
            if rewritten {
                let value = form.rt.state.entity_editor.form_value.clone();
                let draft = form.answer(&value, "effort: xhigh\n");
                let Some(ConfigurationDraft::Form { value }) = draft else {
                    panic!("{title}: {draft:?}");
                };
                let brain = value.pointer(form.path).expect("a brain");
                assert_eq!(brain["effort"], "xhigh", "{title}");
                let editor = &form.rt.state.entity_editor;
                assert_eq!(editor.source_input.text, "effort: xhigh\n", "{title}");
            }
            assert!(form.rt.state.entity_editor.text_mode, "{title}");
            assert_eq!(form.save()["effort"], "xhigh", "{title}");
        }
    }
}

/// Catches a catalog that replaces the source that the operator edits.
#[test]
fn a_late_catalog_keeps_an_edited_source() {
    let shared = shared_cases();
    for mut form in Form::new() {
        form.set(BrainField::Model, "gpt-deep");
        let value = form.rt.state.entity_editor.form_value.clone();
        form.switch(&value);
        form.edit_source("effort: medium\n");
        form.load_catalog(&shared["catalog"]);
        let edited = form.rt.state.entity_editor.source_input.text.clone();
        assert!(edited.contains("effort: medium"), "{}", form.kind);
        let saved = form.replacement();
        assert_eq!(saved.text.as_ref(), Some(&edited), "{}", form.kind);
        assert_eq!(saved.value, None, "{}", form.kind);
    }
}

/// Catches an editor that is set aside during the setup and that keeps the effort from before the
/// catalog.
#[test]
fn a_late_catalog_reaches_a_form_that_is_set_aside() {
    let shared = shared_cases();
    // The setup does this when it opens, and again when it ends.
    let set_aside = |state: &mut AppState| {
        let editor = std::mem::take(&mut state.entity_editor);
        state.entity_editor = std::mem::replace(state.editor_mut(EditorSlot::SetAside), editor);
    };
    for mut form in Form::new() {
        form.set(BrainField::Model, "gpt-deep");
        set_aside(&mut form.rt.state);
        form.load_catalog(&shared["catalog"]);
        set_aside(&mut form.rt.state);
        form.frame();
        assert_eq!(form.effort(), "xhigh", "{}", form.kind);
    }
}
