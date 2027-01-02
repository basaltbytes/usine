//! The brain controls of the agent form and of the supervisor settings, as the operator uses them.

use rune::rune_a11y::Role;
use rune::{Key, Runtime};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    ConfigProblem, ConfigurationDraft, ConfigurationDraftView, ConfigurationEntityKey,
    ConfigurationReplacement, EntityConfigProblem, ModelCatalog, ModelOptionChoice,
};
use usine_rune_core::commands::{
    AppCommand, BackendEvent, ConfigurationEntityProbe, ConfigurationWriteError,
};

use super::BrainField;
use crate::state::AppState;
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
            // The cases have an unset effort as null.
            if brain["effort"].is_null() {
                let value = value.as_object_mut().expect("a brain");
                value.remove("effort");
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
            value["harness"] = json!("codex");
            value["model"] = json!("");
            value.as_object_mut().expect("an agent").remove("effort");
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
                        "name": name, "harness": "codex", "model": "", "persona": "Write.",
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
        self.frame();
    }

    fn brain(&self) -> &Value {
        let value = &self.rt.state.entity_editor.form_value;
        value.pointer(self.path).expect("a brain")
    }

    /// Returns the effort of the form, or null for an unset one. Its text field shows the same.
    fn effort(&self) -> Value {
        let effort = self.brain().get("effort").cloned().unwrap_or_default();
        let field = accessibility_node(&self.rt, self.effort);
        let input = &field["children"][0]["children"][0];
        assert_eq!(
            input["value"].as_str().unwrap_or_default(),
            effort.as_str().unwrap_or_default(),
            "{}: {input}",
            self.kind
        );
        effort
    }

    /// Returns whether the list shows the option with the name `name` as the picked one.
    fn picked(&self, name: &str) -> bool {
        let tree = self.rt.accessibility_tree();
        let mut options = tree.nodes.iter().map(|(_, node)| node);
        options.any(|node| {
            node.role() == Role::ListBoxOption
                && node.is_selected() == Some(true)
                && node.label() == Some(name)
        })
    }

    /// Picks the effort `value` in the list, or `Default` for a blank one.
    fn pick_effort(&mut self, value: &str) {
        self.click(&format!("{}-item-{value}", self.efforts));
    }

    /// Returns whether the text field `key` shows `text`.
    fn shows(&self, key: &str, text: &str) -> bool {
        let elements = self.rt.elements();
        let path = &keyed(&elements, key).path;
        let mut shown = elements.iter().filter(|e| e.path.starts_with(path));
        shown.any(|element| element.text.as_deref() == Some(text))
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

    /// Waits for the check that follows a change to the form, and answers it with `problems`.
    fn check(&mut self, problems: &[ConfigProblem]) {
        // The form checks a draft once it has been unchanged for 300 ms.
        self.frame();
        self.rt.frame(0.5);
        let (request, draft) = self.sent_draft();
        let ConfigurationDraft::Form { value } = draft else {
            panic!("the form sent {draft:?}");
        };
        assert_eq!(value.pointer(self.path), Some(self.brain()));
        // JSON is YAML too.
        let text = value.to_string();
        self.answer(request, value, &text, problems);
    }

    /// Returns the last draft that the editor sent to check, and the ID of its request.
    fn sent_draft(&mut self) -> (String, ConfigurationDraft) {
        let sent = std::iter::from_fn(|| self.rx.try_recv().ok());
        let drafts = sent.filter_map(|command| match command {
            AppCommand::CheckConfigurationDraft { request, draft, .. } => Some((request, draft)),
            _ => None,
        });
        drafts.last().expect("a draft")
    }

    /// Answers the check `request` with the form and the text of its draft, and `problems`.
    fn answer(&mut self, request: String, value: Value, text: &str, problems: &[ConfigProblem]) {
        let result = Ok(ConfigurationDraftView {
            key: ConfigurationEntityKey::new(self.kind, self.identifier),
            value,
            text: text.to_owned(),
            problems: problems.to_vec(),
        });
        self.apply(BackendEvent::ConfigurationDraftChecked { request, result });
    }

    /// Saves the form, and answers that the instance refuses it for `problems`.
    fn save_refused_for(&mut self, problems: &[ConfigProblem]) {
        self.replacement();
        let problems = problems.iter().map(|problem| EntityConfigProblem {
            entity: ConfigurationEntityKey::new(self.kind, self.identifier),
            path: problem.path.clone(),
            message: problem.message.clone(),
            expression: None,
            position: None,
        });
        let result = Err(ConfigurationWriteError::ConfigurationInvalid {
            message: "The configuration is invalid.".to_owned(),
            problems: problems.collect(),
        });
        self.apply(BackendEvent::ConfigurationEntitySaved {
            kind: self.kind.to_owned(),
            identifier: self.identifier.to_owned(),
            save: self.rt.state.entity_editor.save_id.clone(),
            result,
        });
    }

    /// Returns whether an element shows a text that contains `text`.
    fn says(&self, text: &str) -> bool {
        let elements = self.rt.elements();
        let mut texts = elements.iter().filter_map(|e| e.text.as_deref());
        texts.any(|shown| shown.contains(text))
    }

    /// Returns the alerts under the field with the label `label`.
    fn alerts(&self, label: &str) -> Vec<String> {
        let elements = self.rt.elements();
        let labels = elements
            .iter()
            .filter(|e| e.text.as_deref() == Some(label))
            .collect::<Vec<_>>();
        let [label] = labels[..] else {
            panic!("{} fields have the label {label}", labels.len());
        };
        let (block, _) = label.path.rsplit_once('/').expect("a block");
        let block = format!("{block}/");
        elements
            .iter()
            .filter(|e| e.role == "alert" && e.path.starts_with(&block))
            .filter_map(|e| e.text.clone())
            .collect()
    }

    /// Returns whether the summary of a refused save is on the page.
    fn shows_refusal(&self) -> bool {
        let card = format!("entity-invalid-card-{}-{}", self.kind, self.identifier);
        self.rt.find(&card).is_some()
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
}

const NONE: [&str; 0] = [];
const NO_HARNESS: &str = "Expected a kebab-case harness ID";
const NO_MODEL: &str = "Expected a non-blank model ID";

/// Returns the problem `message` at `field` of the settings.
fn settings_problem(field: &str, message: &str) -> ConfigProblem {
    let path = std::iter::once("settings").chain(field.split('.'));
    ConfigProblem {
        path: path.map(|name| json!(name)).collect(),
        message: message.to_owned(),
        ..ConfigProblem::default()
    }
}

/// Turns on the supervisor in `scene`, which offers `harnesses` for it.
fn new_supervisor(scene: &str, harnesses: &[&str]) -> Form {
    let mut form = Form::mount(scene, |state| {
        state.capabilities.supervisor_harnesses =
            harnesses.iter().copied().map(str::to_owned).collect();
        let settings = &mut state.entity_editor.form_value["settings"];
        let settings = settings.as_object_mut().expect("settings");
        settings.remove("supervisor");
    });
    form.click("instance-supervisor-enabled");
    form
}

/// Catches an empty harness or model that shows a problem before the save, one that shows none, the
/// schema's message or the other field's prompt after it, a prompt that goes away while its field is
/// still empty, and a chosen value whose problem doesn't show at its field.
#[test]
fn a_new_supervisor_asks_for_its_harness_and_model_only_after_a_save() {
    let empty = [
        settings_problem("supervisor.harness", NO_HARNESS),
        settings_problem("supervisor.model", NO_MODEL),
        settings_problem("max_children", "Expected fewer children"),
    ];
    // Without a harness to start with, the switch leaves both fields empty.
    let mut form = new_supervisor("instance-settings", &[]);
    assert_eq!(form.brain(), &json!({ "harness": "", "model": "" }));
    form.check(&empty);
    assert_eq!(form.alerts("Max children"), ["Expected fewer children"]);
    assert_eq!(form.alerts("Harness"), NONE);
    assert_eq!(form.alerts("Model"), NONE);
    assert!(!form.says(NO_HARNESS));
    assert!(!form.says(NO_MODEL));

    form.save_refused_for(&empty);
    assert_eq!(form.alerts("Harness"), ["Choose a harness."]);
    assert_eq!(form.alerts("Model"), ["Choose a model."]);

    form.set(BrainField::Model, "unlisted");
    assert_eq!(form.brain()["model"], "unlisted");
    assert_eq!(form.alerts("Harness"), ["Choose a harness."]);
    assert_eq!(form.alerts("Model"), NONE);
    assert_eq!(form.alerts("Max children"), ["Expected fewer children"]);
    form.check(&[settings_problem("supervisor.model", "Unknown model")]);
    assert_eq!(form.alerts("Model"), ["Unknown model"]);
}

/// Catches a prompt at an empty field that the refused save doesn't name, and a refusal that outlives
/// the supervisor that it was for, at the field or in the summary.
#[test]
fn a_supervisor_that_is_turned_on_again_has_no_problem_of_the_one_before() {
    let no_harness = settings_problem("supervisor.harness", NO_HARNESS);
    let no_model = settings_problem("supervisor.model", NO_MODEL);
    let (harness, model) = (["Choose a harness."], ["Choose a model."]);
    // Without a harness to start with, both fields are empty, and the save is refused for one.
    for (harnesses, refused, at_harness, at_model) in [
        (&HARNESSES[..], &no_model, &NONE[..], &model[..]),
        (&[], &no_model, &NONE, &model),
        (&[], &no_harness, &harness, &NONE),
    ] {
        let mut form = new_supervisor("instance-settings", harnesses);
        let first = harnesses.first().copied().unwrap_or_default();
        assert_eq!(form.brain(), &json!({ "harness": first, "model": "" }));
        form.check(std::slice::from_ref(&no_model));
        assert_eq!(form.alerts("Model"), NONE);
        form.save_refused_for(std::slice::from_ref(refused));
        assert_eq!(form.alerts("Harness"), at_harness);
        assert_eq!(form.alerts("Model"), at_model);
        assert!(form.shows_refusal());

        form.click("instance-supervisor-enabled");
        assert!(!form.shows_refusal());
        form.click("instance-supervisor-enabled");
        assert_eq!(form.alerts("Harness"), NONE);
        assert_eq!(form.alerts("Model"), NONE);
        assert!(!form.shows_refusal());
    }
}

/// Catches a text editor that hides the problem of an empty model as the form does, and one that
/// leaves a text for its form while the text has no form. The answers are those of the server.
#[test]
fn the_text_of_a_new_supervisor_shows_the_problem_of_its_empty_model() {
    const TEXT: &str = "version: 2
settings:
  supervisor:
    harness: codex
    model: \"\"
  web_pages: all
  upgrade_channel: latest
  upgrade_mode: propose
";
    let settings = |model: &str| {
        json!({
            "version": 2,
            "settings": {
                "supervisor": { "harness": "codex", "model": model },
                "web_pages": "all",
                "upgrade_channel": "latest",
                "upgrade_mode": "propose",
            },
        })
    };
    let source = |text: &str| ConfigurationDraft::Source {
        text: text.to_owned(),
    };
    let empty = [settings_problem("supervisor.model", NO_MODEL)];
    let mut form = Form::mount("instance-settings", |state| {
        state.entity_editor.form_value = json!({ "version": 2, "settings": {} });
    });
    form.click("instance-supervisor-enabled");

    form.toggle();
    let (request, draft) = form.sent_draft();
    let value = settings("");
    assert_eq!(draft, ConfigurationDraft::Form { value });
    form.answer(request, settings(""), TEXT, &empty);
    assert!(form.rt.state.entity_editor.text_mode);
    assert!(form.says(NO_MODEL));

    form.toggle();
    let (request, draft) = form.sent_draft();
    assert_eq!(draft, source(TEXT));
    form.answer(request, Value::Null, TEXT, &empty);
    assert!(form.rt.state.entity_editor.text_mode);
    assert!(form.says(NO_MODEL));

    let corrected = TEXT.replace("\"\"", "typed");
    form.type_in("entity-source-textarea-settings-instance", &corrected);
    form.toggle();
    let (request, draft) = form.sent_draft();
    assert_eq!(draft, source(&corrected));
    form.answer(request, settings("typed"), &corrected, &[]);
    assert!(!form.rt.state.entity_editor.text_mode);
    assert_eq!(form.brain()["model"], "typed");
    assert_eq!(form.alerts("Model"), NONE);
}

/// Catches a change to one field that drops the refusal of a field that kept its value, and one that
/// keeps the refusal of a model that the new harness replaced.
#[test]
fn a_change_drops_only_the_refusals_of_the_values_that_it_replaces() {
    const TOO_LONG: &str = "Expected an effort of at most 64 characters";
    let brain = json!({ "harness": "codex", "model": "a", "effort": "x".repeat(65) });
    let [_, mut form] = Form::stored(&brain);
    form.load_catalog(&json!({
        "codex": { "options": [], "models": [{ "id": "a", "label": "A", "options": [] }] },
        "pi": { "options": [], "models": [{ "id": "b", "label": "B", "options": [] }] },
    }));
    let refused = [
        settings_problem("supervisor.harness", "Unknown harness"),
        settings_problem("supervisor.model", "Unknown model"),
        settings_problem("supervisor.effort", TOO_LONG),
    ];
    form.save_refused_for(&refused);
    form.set(BrainField::Model, "a");
    assert_eq!(form.alerts("Model"), ["Unknown model"]);
    form.set(BrainField::Model, "another");
    assert_eq!(form.alerts("Harness"), ["Unknown harness"]);
    assert_eq!(form.alerts("Model"), NONE);
    assert_eq!(form.alerts("Effort"), [TOO_LONG]);

    // The catalog doesn't list this model, so it stays with another harness.
    form.save_refused_for(&refused);
    form.set(BrainField::Harness, "pi");
    assert_eq!(form.brain()["model"], "another");
    assert_eq!(form.alerts("Harness"), NONE);
    assert_eq!(form.alerts("Model"), ["Unknown model"]);

    form.set(BrainField::Harness, "codex");
    form.set(BrainField::Model, "a");
    form.save_refused_for(&refused);
    form.set(BrainField::Harness, "pi");
    assert_eq!(form.brain()["model"], "b");
    assert_eq!(form.alerts("Harness"), NONE);
    assert_eq!(form.alerts("Model"), NONE);
    assert_eq!(form.alerts("Effort"), [TOO_LONG]);
}

/// Catches a change of the harness that drops the refusal of an empty model, at the field or in the
/// summary, when the catalog has no model to put in its place.
#[test]
fn an_empty_model_keeps_its_refusal_when_a_new_harness_has_no_model() {
    let empty = [settings_problem("supervisor.model", NO_MODEL)];
    let mut form = new_supervisor("instance-settings", &HARNESSES);
    form.apply(BackendEvent::ModelCatalogLoadFailed);
    form.save_refused_for(&empty);
    form.set(BrainField::Harness, "pi");
    assert_eq!(form.brain(), &json!({ "harness": "pi", "model": "" }));
    form.check(&empty);
    assert_eq!(form.alerts("Model"), ["Choose a model."]);
    assert!(form.shows_refusal());
}

/// Catches **Supervisor setup** with the prompts of the instance settings, or with their rule that a
/// new value drops the refusal of the one before.
#[test]
fn supervisor_setup_shows_the_problem_of_an_empty_model_at_once() {
    let empty = [settings_problem("supervisor.model", NO_MODEL)];
    let mut form = new_supervisor("setup-supervisor-ready", &HARNESSES);
    form.check(&empty);
    assert_eq!(form.alerts("Model"), [NO_MODEL]);
    form.save_refused_for(&empty);
    assert_eq!(form.alerts("Model"), [NO_MODEL]);
    form.set(BrainField::Model, "another");
    assert_eq!(form.brain()["model"], "another");
    assert_eq!(form.alerts("Model"), [NO_MODEL]);
    assert!(form.shows_refusal());
}

/// Catches a form that suggests something else than the web app for the same catalog, that hides
/// what an effort is for, that doesn't show an unset effort as `Default`, and one that saves another
/// effort than the picked one or keeps the one that `Default` removes.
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
            let default = [case["default"].as_str().expect("a label")];
            let listed = choices.iter().map(|choice| {
                let words = [Some(choice.label.as_str()), choice.description.as_deref()];
                let words = words.into_iter().flatten().collect::<Vec<_>>();
                (choice.id.as_str(), words)
            });
            let effort = case["brain"]["effort"].as_str().unwrap_or_default();
            for (id, words) in std::iter::once(("", default.to_vec())).chain(listed) {
                let key = format!("{}-item-{id}", form.efforts);
                let item = accessibility_node(&form.rt, &key);
                let name = words.join(", ");
                assert_eq!(item["name"], name.as_str(), "{title}");
                assert_eq!(form.picked(&name), id == effort, "{title}: {name}");
                let elements = form.rt.elements();
                let path = format!("{}/", keyed(&elements, &key).path);
                let shown = elements.iter().filter(|e| e.path.starts_with(&path));
                let shown: Vec<_> = shown.filter_map(|e| e.text.as_deref()).collect();
                assert_eq!(shown, words, "{title}");
            }
            if let Some(last) = choices.last() {
                form.pick_effort(&last.id);
                assert_eq!(form.effort(), last.id.as_str(), "{title}");
            }
            form.pick_effort("");
            assert_eq!(form.effort(), Value::Null, "{title}");
            let saved = form.save();
            assert!(!saved.as_object().expect("a brain").contains_key("effort"));
        }
    }
}

/// Catches a form that changes the effort at another time than the web app does, such as one that
/// writes the default effort of a new model, and a saved effort that isn't the one of the form.
#[test]
fn a_change_leaves_the_effort_that_the_web_app_leaves() {
    let shared = shared_cases();
    for case in cases(&shared, "changes") {
        for mut form in Form::stored(&case["brain"]) {
            let title = format!("{}: {}", form.kind, case["name"]);
            form.load_catalog(&shared["catalog"]);
            assert_eq!(form.effort(), case["brain"]["effort"], "{title}");
            for (field, value) in case["change"].as_object().expect("a change") {
                match (field.as_str(), value.as_str()) {
                    ("harness", Some(harness)) => form.set(BrainField::Harness, harness),
                    ("model", Some(model)) => form.set(BrainField::Model, model),
                    ("effort", effort) => form.pick_effort(effort.unwrap_or_default()),
                    _ => panic!("{title}: an unknown change"),
                }
            }
            assert_eq!(form.effort(), case["effort"], "{title}");
            let saved = form.save().get("effort").cloned().unwrap_or_default();
            assert_eq!(saved, case["effort"], "{title}");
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
            let effort = brain.get("effort").cloned().unwrap_or_default();
            assert_eq!(effort, case["brain"]["effort"], "{title}");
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
    for (model, saves, shown) in [
        ("gpt-deep", "claude-large", "Claude Large"),
        (typed, typed, typed),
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

/// Catches a new brain that can't be saved before the app has the catalog, one that is saved with an
/// effort that nobody set, and a catalog that arrives later and changes the draft.
#[test]
fn a_new_brain_is_saved_without_an_effort_while_the_catalog_loads() {
    let shared = shared_cases();
    let new_forms = || Form::new().into_iter().chain([Form::create()]);
    for mut form in new_forms() {
        form.set(BrainField::Model, "gpt-deep");
        let draft = form.brain().clone();
        let saved = form.save();
        assert_eq!(saved["model"], "gpt-deep", "{}", form.kind);
        assert_eq!(saved.get("effort"), None, "{}", form.kind);
        form.refuse_save();
        form.load_catalog(&shared["catalog"]);
        assert_eq!(form.brain(), &draft, "{}", form.kind);
        assert_eq!(form.save().get("effort"), None, "{}", form.kind);
    }

    let mut form = Form::create();
    form.toggle();
    let text = form.replacement().text.expect("the text of the agent");
    assert_eq!(text, "---\nharness: codex\n---\nWrite.\n");
}

/// Catches an effort that stays in the brain after the operator clears its field: the instance
/// refuses a blank one.
#[test]
fn a_cleared_effort_field_is_an_unset_effort() {
    let shared = shared_cases();
    let brain = json!({ "harness": "codex", "model": "gpt-quick", "effort": "medium" });
    for mut form in Form::stored(&brain) {
        form.load_catalog(&shared["catalog"]);
        form.set(BrainField::Effort, "   ");
        assert_eq!(form.save().get("effort"), None, "{}", form.kind);
        form.refuse_save();
        form.set(BrainField::Effort, "  off  ");
        assert_eq!(form.save()["effort"], "off", "{}", form.kind);
    }
}
