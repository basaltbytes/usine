//! The brain controls of the agent form and of the supervisor settings, as the operator uses them.

use rune::{Key, Runtime};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    ConfigurationDraft, ConfigurationDraftView, ConfigurationEntityKey, ConfigurationReplacement,
    ModelCatalog, ModelOptionChoice,
};
use usine_rune_core::commands::{
    AppCommand, BackendEvent, ConfigurationEntityProbe, ConfigurationWriteError, ServerPhase,
};

use super::BrainField;
use crate::state::{AppState, EditorSlot};
use crate::ui::tests::{enter_value, shortcut};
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
    /// The last draft that the app sent, and the ID of its request, until the test answers it.
    draft: Option<(String, ConfigurationDraft)>,
    kind: &'static str,
    identifier: &'static str,
    /// Where the value of the form has the brain.
    path: &'static str,
    harness: &'static str,
    model: &'static str,
    effort: &'static str,
    efforts: &'static str,
}

const HARNESSES: [&str; 3] = ["codex", "pi", "claude"];

impl Form {
    fn mount(scene: &str, change: impl FnOnce(&mut AppState)) -> Self {
        let (rt, mut rx) = mount_scene(scene, (1360.0, 3000.0), |state| {
            let capabilities = &mut state.capabilities;
            capabilities.harness_details.clear();
            capabilities.harnesses = HARNESSES.map(str::to_owned).into();
            capabilities.supervisor_harnesses = HARNESSES.map(str::to_owned).into();
            state.model_catalog = ModelCatalog::default();
            state.model_catalog_pending = true;
            state.entity_editor.form_inputs.clear();
            change(state);
        });
        while rx.try_recv().is_ok() {}
        if scene == "agent-detail" {
            Self {
                rt,
                rx,
                draft: None,
                kind: "agent",
                identifier: "coding-agent",
                path: "",
                harness: "agent-harness-picker-coding-agent",
                model: "agent-model-coding-agent",
                effort: "agent-effort-input-coding-agent",
                efforts: "agent-effort-coding-agent",
            }
        } else {
            Self {
                rt,
                rx,
                draft: None,
                kind: "settings",
                identifier: "instance",
                path: "/settings/supervisor",
                harness: "instance-supervisor-harness",
                model: "instance-supervisor-model",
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

    /// Starts the agent `builder` with **New agent**.
    fn create() -> Self {
        let mut form = Self {
            kind: "agent",
            identifier: "builder",
            path: "",
            harness: "agent-harness-picker-builder",
            model: "agent-model-builder",
            effort: "agent-effort-input-builder",
            efforts: "agent-effort-builder",
            ..Self::mount("agents", |_| {})
        };
        form.click("agents-new-button");
        form.name("builder");
        form
    }

    /// Gives the new agent a free name.
    fn name(&mut self, name: &'static str) {
        self.type_in("create-entity-name-agent", name);
        self.click("create-entity-continue-agent");
        self.identifier = name;
        self.apply(BackendEvent::ConfigurationEntityProbed {
            kind: "agent".to_owned(),
            identifier: name.to_owned(),
            result: Ok(ConfigurationEntityProbe::Available {
                head: 1,
                template: Box::new(ConfigurationDraftView {
                    key: ConfigurationEntityKey::new("agent", name),
                    value: json!({
                        "name": name, "harness": "codex", "model": "", "effort": "medium",
                        "persona": "Write.",
                    }),
                    text: "---\nharness: codex\n---\nWrite.\n".to_owned(),
                    problems: Vec::new(),
                }),
            }),
        });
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
            BrainField::Model => enter_value(&mut self.rt, self.model, value),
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
        assert!(
            self.shows(self.effort, effort),
            "{} doesn't show {effort}",
            self.kind
        );
        effort
    }

    /// Returns whether the text field `key` shows `text`.
    fn shows(&self, key: &str, text: &str) -> bool {
        let elements = self.rt.elements();
        let path = &keyed(&elements, key).path;
        let mut shown = elements.iter().filter(|e| e.path.starts_with(path));
        shown.any(|element| element.text.as_deref() == Some(text))
    }

    /// Clicks **Save**, and returns what the instance gets, or `None` if the app sends nothing.
    fn try_save(&mut self) -> Option<ConfigurationReplacement> {
        self.click(&format!("entity-save-{}-{}", self.kind, self.identifier));
        self.sent()
    }

    /// Reads what the app sent: keeps the last draft, and returns the save, if any.
    fn sent(&mut self) -> Option<ConfigurationReplacement> {
        let mut saved = None;
        while let Ok(command) = self.rx.try_recv() {
            match command {
                AppCommand::SaveConfigurationEntity { replacement, .. } => {
                    saved = Some(replacement);
                }
                AppCommand::CheckConfigurationDraft { request, draft, .. } => {
                    self.draft = Some((request, draft));
                }
                _ => {}
            }
        }
        saved
    }

    /// Saves the draft, and returns what the instance gets.
    fn replacement(&mut self) -> ConfigurationReplacement {
        self.try_save().expect("a save")
    }

    /// Answers the pending save with a failure of the instance.
    fn refuse_save(&mut self) {
        self.apply(BackendEvent::ConfigurationEntitySaved {
            kind: self.kind.to_owned(),
            identifier: self.identifier.to_owned(),
            save: self.rt.state.entity_editor.save_id.clone(),
            result: Err(ConfigurationWriteError::Other {
                status: Some(503),
                code: None,
                message: "Unavailable".to_owned(),
            }),
        });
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
        self.reply(Ok(ConfigurationDraftView {
            key: ConfigurationEntityKey::new(self.kind, self.identifier),
            value: value.clone(),
            text: text.to_owned(),
            problems: Vec::new(),
        }))
    }

    /// Answers the last draft that the app sent with `result`, and returns that draft.
    fn reply(
        &mut self,
        result: Result<ConfigurationDraftView, String>,
    ) -> Option<ConfigurationDraft> {
        assert_eq!(self.sent(), None, "a save that the test doesn't expect");
        let (request, draft) = self.draft.take()?;
        self.apply(BackendEvent::ConfigurationDraftChecked { request, result });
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
            form.click(&format!("{}-trigger", form.model));
            let listed = &shared["catalog"][case["brain"]["harness"].as_str().expect("a text")];
            let listed = listed["models"].as_array().into_iter().flatten();
            let listed: Vec<_> = listed.map(|model| &model["label"]).collect();
            assert_eq!(case["models"].as_array().map(Vec::len), Some(listed.len()));
            for (index, label) in listed.into_iter().enumerate() {
                let option =
                    accessibility_node(&form.rt, &format!("{}-option-{index}", form.model));
                assert_eq!(option["name"], label.as_str().expect("a text"), "{title}");
            }
            form.rt.key(Key::Escape.into());
            form.frame();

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

/// Catches a form that keeps the model of the previous harness, in its value or in its text field, or
/// that replaces one that the operator typed.
#[test]
fn a_change_of_the_harness_leaves_the_model_that_the_web_app_leaves() {
    let shared = shared_cases();
    for case in cases(&shared, "harnessChanges") {
        for mut form in Form::stored(&case["brain"]) {
            let title = format!("{}: {}", form.kind, case["name"]);
            form.load_catalog(&shared["catalog"]);
            let harness = case["harness"].as_str().expect("a text");
            form.set(BrainField::Harness, harness);
            let brain = form.brain();
            assert_eq!(brain["harness"], harness, "{title}");
            assert_eq!(brain["model"], case["model"], "{title}");
            assert_eq!(brain["effort"], case["brain"]["effort"], "{title}");
            let model = case["model"].as_str().expect("a text").trim();
            let listed = form.rt.state.model_catalog.models(harness).iter();
            let listed = listed.map(|model| (model.id.as_str(), model.label.as_str()));
            let shown = listed.chain([("", "Choose…")]).find(|(id, _)| *id == model);
            let shown = shown.map_or(model, |(_, label)| label).to_owned();
            let select = format!("{}-trigger", form.model);
            assert!(form.shows(&select, &shown), "{title}: {shown}");
        }
    }
}

/// Catches a new agent that is saved with the model of the harness that its form started with, or
/// that loses the model that the operator typed.
#[test]
fn a_new_agent_gets_a_model_of_its_new_harness() {
    let shared = shared_cases();
    let typed = "my-gateway-model";
    for (model, saves, shown, effort) in [
        ("gpt-deep", "claude-large", "Claude Large", "high"),
        (typed, typed, typed, "medium"),
    ] {
        let mut form = Form::create();
        form.load_catalog(&shared["catalog"]);
        form.set(BrainField::Model, model);
        form.set(BrainField::Harness, "claude");
        let select = format!("{}-trigger", form.model);
        assert!(form.shows(&select, shown), "{model}");
        let saved = form.save();
        assert_eq!(saved["harness"], "claude", "{model}");
        assert_eq!(saved["model"], saves, "{model}");
        assert_eq!(saved["effort"], effort, "{model}");
    }
}

/// Catches a text field that still shows the typed model, and saves it, after a change to a harness
/// without models.
#[test]
fn a_harness_without_models_clears_the_typed_model() {
    let shared = shared_cases();
    let brain = json!({ "harness": "codex", "model": "gpt-quick", "effort": "medium" });
    for mut form in Form::stored(&brain) {
        form.load_catalog(&shared["catalog"]);
        form.set(BrainField::Model, "gpt-deep");
        let select = format!("{}-trigger", form.model);
        assert!(form.shows(&select, "GPT Deep"), "{}", form.kind);
        form.set(BrainField::Harness, "pi");
        assert!(form.shows(&select, "Choose…"), "{}", form.kind);
        let saved = form.save();
        assert_eq!(saved["harness"], "pi", "{}", form.kind);
        assert_eq!(saved["model"], "", "{}", form.kind);
    }
}

/// Catches a harness that changes, and its model with it, while the instance saves the form.
#[test]
fn the_harness_waits_for_the_end_of_a_save() {
    let shared = shared_cases();
    let brain = json!({ "harness": "codex", "model": "gpt-quick", "effort": "medium" });
    for mut form in Form::stored(&brain) {
        form.load_catalog(&shared["catalog"]);
        form.set(BrainField::Model, "gpt-deep");
        form.save();
        form.set(BrainField::Harness, "claude");
        assert_eq!(form.brain()["harness"], "codex", "{}", form.kind);
        assert_eq!(form.brain()["model"], "gpt-deep", "{}", form.kind);
        form.refuse_save();
        form.set(BrainField::Harness, "claude");
        assert_eq!(form.brain()["harness"], "claude", "{}", form.kind);
        assert_eq!(form.brain()["model"], "claude-large", "{}", form.kind);
    }
}

/// Catches a harness that changes before the app knows which models the previous one has, and one
/// that can't change without a catalog.
#[test]
fn the_harness_waits_for_the_read_of_the_catalog() {
    for mut form in Form::new() {
        form.set(BrainField::Harness, "claude");
        assert_eq!(form.brain()["harness"], "codex", "{}", form.kind);
        form.apply(BackendEvent::ModelCatalogLoadFailed);
        form.set(BrainField::Harness, "claude");
        assert_eq!(form.brain()["harness"], "claude", "{}", form.kind);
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
            form.answer(&value, "model: gpt-deep\n");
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
    for switched in [true, false] {
        for mut form in Form::new() {
            let title = format!("{}: {switched}", form.kind);
            form.set(BrainField::Model, "gpt-deep");
            form.toggle();
            if switched {
                let value = form.rt.state.entity_editor.form_value.clone();
                form.answer(&value, "effort: medium\n");
                assert!(form.rt.state.entity_editor.text_mode, "{title}");
            }
            form.load_catalog(&shared["catalog"]);
            if switched {
                assert_eq!(form.try_save(), None, "{title}");
            }
            let value = form.rt.state.entity_editor.form_value.clone();
            let draft = form.answer(&value, "effort: xhigh\n");
            let Some(ConfigurationDraft::Form { value }) = draft else {
                panic!("{title}: {draft:?}");
            };
            let brain = value.pointer(form.path).expect("a brain");
            assert_eq!(brain["effort"], "xhigh", "{title}");
            let editor = &form.rt.state.entity_editor;
            assert_eq!(editor.source_input.text, "effort: xhigh\n", "{title}");
            assert!(form.rt.state.entity_editor.text_mode, "{title}");
            assert_eq!(form.save()["effort"], "xhigh", "{title}");
        }
    }
}

/// Catches an agent that is saved with the effort of another model because the app doesn't have the
/// catalog yet, and one that can't be saved, or keeps the effort of the template, without a catalog.
#[test]
fn an_agent_waits_for_the_read_of_the_catalog() {
    let shared = shared_cases();
    for (loads, saves) in [(true, "xhigh"), (false, "medium")] {
        for text_mode in [false, true] {
            let [mut form, _] = Form::new();
            let title = format!("{loads}, {text_mode}");
            form.set(BrainField::Model, "gpt-deep");
            if text_mode {
                let value = form.rt.state.entity_editor.form_value.clone();
                form.switch(&value);
            }
            assert_eq!(form.try_save(), None, "{title}");
            if loads {
                form.load_catalog(&shared["catalog"]);
                let value = form.rt.state.entity_editor.form_value.clone();
                form.answer(&value, "effort: xhigh\n");
            } else {
                form.apply(BackendEvent::ModelCatalogLoadFailed);
            }
            assert_eq!(form.save()["effort"], saves, "{title}");
        }
    }

    let [mut form, _] = Form::new();
    form.rt.update(|state, _| {
        let editor = &mut state.entity_editor;
        let template = editor.create_template.as_mut().expect("a template");
        template.value["effort"] = json!("low");
        editor.restore_template();
    });
    form.apply(BackendEvent::ModelCatalogLoadFailed);
    assert_eq!(form.effort(), "medium");
    form.toggle();
    let value = form.rt.state.entity_editor.form_value.clone();
    let draft = form.answer(&value, "effort: medium\n");
    assert!(
        draft.is_some(),
        "the text of the template has another effort"
    );
}

/// Catches a retry that sends the effort from before the catalog, because a refused save left the
/// old source open and an edit of the prompt made it the draft.
#[test]
fn a_retry_sends_the_effort_of_the_form_after_a_refused_save() {
    let shared = shared_cases();
    for mut form in Form::new() {
        form.set(BrainField::Model, "gpt-deep");
        let value = form.rt.state.entity_editor.form_value.clone();
        form.switch(&value);
        form.load_catalog(&shared["catalog"]);
        form.answer(&value, "effort: xhigh\n");
        assert_eq!(form.save()["effort"], "xhigh", "{}", form.kind);
        form.refuse_save();
        form.edit_source("early\n");
        assert_eq!(form.try_save(), None, "{}", form.kind);
        form.answer(&value, "effort: xhigh\n");
        form.edit_source("better\n");
        let text = form.replacement().text.expect("a source");
        assert!(text.contains("effort: xhigh"), "{}: {text}", form.kind);
        assert!(text.contains("better"), "{}: {text}", form.kind);
        assert!(!text.contains("early"), "{}: {text}", form.kind);
    }
}

/// Catches a source that can be edited with the effort from before the catalog, because the
/// instance couldn't write its new text before or after a refused save.
#[test]
fn a_source_that_cant_be_written_again_gives_way_to_its_form() {
    let shared = shared_cases();
    for refused in [false, true] {
        for mut form in Form::new() {
            let title = format!("{}: {refused}", form.kind);
            form.set(BrainField::Model, "gpt-deep");
            let value = form.rt.state.entity_editor.form_value.clone();
            form.switch(&value);
            form.load_catalog(&shared["catalog"]);
            if refused {
                form.answer(&value, "effort: xhigh\n");
                assert_eq!(form.save()["effort"], "xhigh", "{title}");
                form.refuse_save();
            }
            form.reply(Err("Unavailable".to_owned()));
            let editor = &form.rt.state.entity_editor;
            assert!(!editor.text_mode, "{title}");
            assert_eq!(
                editor.draft_error.as_deref(),
                Some("Unavailable"),
                "{title}"
            );
            assert_eq!(form.effort(), "xhigh", "{title}");
            assert_eq!(form.save()["effort"], "xhigh", "{title}");
            form.refuse_save();
            assert_eq!(form.save()["effort"], "xhigh", "{title}");
        }
    }
}

/// Catches a switch to the form that unlocks the source with the effort from before the catalog,
/// whether the catalog arrives before or after the switch, and a later switch that shows that
/// source again.
#[test]
fn a_switch_to_the_form_leaves_no_old_source() {
    let shared = shared_cases();
    for loaded in [true, false] {
        for mut form in Form::new() {
            let title = format!("{}: {loaded}", form.kind);
            form.set(BrainField::Model, "gpt-deep");
            let value = form.rt.state.entity_editor.form_value.clone();
            form.switch(&value);
            if loaded {
                form.load_catalog(&shared["catalog"]);
            }
            form.toggle();
            if !loaded {
                form.load_catalog(&shared["catalog"]);
            }
            assert!(!form.rt.state.entity_editor.text_mode, "{title}");
            assert_eq!(form.effort(), "xhigh", "{title}");
            form.sent();
            form.draft = None;
            form.toggle();
            let draft = form.answer(&value, "effort: xhigh\n");
            let Some(ConfigurationDraft::Form { value }) = draft else {
                panic!("{title}: {draft:?}");
            };
            let brain = value.pointer(form.path).expect("a brain");
            assert_eq!(brain["effort"], "xhigh", "{title}");
            form.edit_source("better\n");
            let text = form.replacement().text.expect("a source");
            assert!(text.contains("effort: xhigh"), "{title}: {text}");
        }
    }
}

/// Catches a check of the name that unlocks the source with the effort from before the catalog, or
/// with the previous name.
#[test]
fn a_change_of_the_name_keeps_the_source_locked_until_its_new_text() {
    let shared = shared_cases();
    for name in ["builder", "planner"] {
        let mut form = Form::create();
        form.set(BrainField::Model, "gpt-deep");
        let value = form.rt.state.entity_editor.form_value.clone();
        form.switch(&value);
        form.load_catalog(&shared["catalog"]);
        form.click("create-entity-back-agent");
        form.name(name);
        form.edit_source("early\n");
        assert_eq!(form.try_save(), None, "{name}");
        let draft = form.answer(&value, "effort: xhigh\n");
        let Some(ConfigurationDraft::Form { value }) = draft else {
            panic!("{name}: {draft:?}");
        };
        assert_eq!(value["name"], name);
        assert_eq!(value["effort"], "xhigh", "{name}");
        form.edit_source("better\n");
        let text = form.replacement().text.expect("a source");
        assert!(text.contains("effort: xhigh"), "{name}: {text}");
        assert!(!text.contains("early"), "{name}: {text}");
    }
}

/// Catches a source that stays read-only, and that can't be saved, after the connection ended
/// before its new text arrived.
#[test]
fn a_source_gets_its_new_text_after_a_reconnect() {
    let shared = shared_cases();
    let [mut form, _] = Form::new();
    form.set(BrainField::Model, "gpt-deep");
    let value = form.rt.state.entity_editor.form_value.clone();
    form.switch(&value);
    form.load_catalog(&shared["catalog"]);
    form.sent();
    form.draft = None;
    for phase in [ServerPhase::Starting, ServerPhase::Ready] {
        let mut server = form.rt.state.server.clone();
        server.phase = phase;
        form.apply(BackendEvent::ServerStatusChanged(server));
    }
    assert!(form.answer(&value, "effort: xhigh\n").is_some());
    assert_eq!(form.save()["effort"], "xhigh");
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
