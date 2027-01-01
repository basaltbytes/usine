//! The effort control, and the brain cases that the web app reads too.

use super::*;

/// Catches an effort that the catalog doesn't list and that the control hides or a reply on another
/// model loses, such as one that the member typed in `config.json`.
#[test]
fn a_reply_keeps_an_effort_that_the_catalog_does_not_list() {
    let (mut rt, mut rx) = mount_scene("conversations-usage-limit", SIZE, |state| {
        let conversation = state.active_conversation.as_mut().expect("conversation");
        let Place::Computer { brain, .. } = &mut conversation.conversation.place else {
            panic!("a conversation on a computer");
        };
        brain.options = vec![BrainOptionView::effort("ultra", "ultra")];
    });
    while rx.try_recv().is_ok() {}
    assert_eq!(name(&rt, "conv-effort"), "Effort: ultra");
    enter(&mut rt, "conv-model", "claude-sonnet-5-6");
    rt.state.composer_input.text = "Go on".to_owned();
    frame(&mut rt);
    click(&mut rt, "conv-send-btn");
    let place = sent(&mut rx).into_iter().find_map(|command| match command {
        AppCommand::SendConversationMessage { place, .. } => place,
        _ => None,
    });
    let expected = brain("claude", "claude-sonnet-5-6", "ultra");
    assert_eq!(place.as_ref().and_then(PlaceChoice::brain), Some(&expected));
}

/// Catches a composer that refuses an effort that the catalog doesn't list, one that suggests the
/// efforts of another model, and a change of the model that sets an effort or replaces a set one.
#[test]
fn the_effort_changes_only_when_the_member_changes_it() {
    let (mut rt, mut rx) = mount_scene("conversations-new", SIZE, |state| {
        let models = [("gpt-6.3-astra", "Astra"), ("gpt-6-sol", "Sol")];
        on_remote(state, true, vec![report("codex", &models)]);
    });
    assert_eq!(name(&rt, "conv-effort"), "Effort: Default (Low)");
    enter(&mut rt, "conv-model", "gpt-6-sol");
    assert_eq!(name(&rt, "conv-effort"), "Effort: Default (Medium)");

    // Only the other model lists "persistent", so this is an entry for the typed text.
    enter(&mut rt, "conv-effort", "persistent");
    assert_eq!(name(&rt, "conv-effort"), "Effort: persistent");
    enter(&mut rt, "conv-model", "gpt-6.3-astra");
    assert_eq!(name(&rt, "conv-effort"), "Effort: Persistent");
    enter(&mut rt, "conv-effort", "extra");
    assert_eq!(name(&rt, "conv-effort"), "Effort: Extra high");
    send(&mut rt, "What needs me?");
    let place = created(&mut rx).flatten().expect("a place");
    assert_eq!(
        place.brain(),
        Some(&brain("codex", "gpt-6.3-astra", "xhigh"))
    );
}

/// Catches a typed effort that picks `Default (Low)` because that label has the same text, one named
/// `default` that the app takes for no effort, and one that loses a part that reads as a prefix.
#[test]
fn a_typed_effort_is_sent_as_typed() {
    for typed in ["low", "default", "effort:low"] {
        let (mut rt, mut rx) = mount_scene("conversations-new", SIZE, |state| {
            let codex = report("codex", &[("gpt-6.3-astra", "Astra")]);
            on_remote(state, true, vec![codex]);
        });
        enter(&mut rt, "conv-effort", "high");
        assert_eq!(name(&rt, "conv-effort"), "Effort: High");
        if typed == "low" {
            enter(&mut rt, "conv-effort", typed);
        } else {
            // For `default`, the first entry is the choice without an effort.
            click(&mut rt, "conv-effort");
            rt.paste(typed);
            frame(&mut rt);
            click(&mut rt, "conv-effort-option-typed");
            assert_eq!(
                name(&rt, "conv-effort"),
                format!("Effort: {typed}").as_str()
            );
        }
        send(&mut rt, "What needs me?");
        let place = created(&mut rx).flatten().expect("a place");
        let expected = brain("codex", "gpt-6.3-astra", typed);
        assert_eq!(place.brain(), Some(&expected));
    }
}

/// Catches an effort that is too long for the instance and that the list drops without a word.
#[test]
fn the_list_says_why_it_refuses_a_long_effort() {
    let (mut rt, _rx) = mount_scene("conversations-new", SIZE, |state| {
        on_remote(state, true, vec![codex()]);
    });
    let before = name(&rt, "conv-effort");
    let refusal = "An effort can have at most 64 characters.";
    let shown = |rt: &Runtime<AppState>| {
        let mut elements = rt.elements().into_iter();
        elements.any(|element| element.text.as_deref() == Some(refusal))
    };
    let longest = "é".repeat(64);
    click(&mut rt, "conv-effort");
    rt.paste(format!("{longest}é"));
    frame(&mut rt);
    assert!(shown(&rt));
    assert!(rt.find("conv-effort-option-typed").is_none());
    assert_eq!(name(&rt, "conv-effort"), before);
    rt.key(KeyEvent::from(Key::Backspace));
    frame(&mut rt);
    assert!(!shown(&rt));
    rt.key(KeyEvent::from(Key::Enter));
    frame(&mut rt);
    let effort = format!("Effort: {longest}");
    assert_eq!(name(&rt, "conv-effort"), effort.as_str());
}

/// The brain cases that the web app reads too.
const CASES: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/core/test/fixtures/model-options.json"
));

/// The model that each agent of the shared cases reports, as one that can run does.
const REPORTED: (&str, &str) = ("reported", "Reported");

/// Shows a new conversation here with `brain`, and with every agent of the shared cases. The
/// catalog arrives last, as from an instance that answers late.
fn with_brain(cases: &Value, brain: &Value) -> (Runtime<AppState>, Sent) {
    let [harness, model] = ["harness", "model"].map(|field| text(&brain[field]).to_owned());
    let catalog = cases["catalog"].as_object().expect("a catalog");
    let mut agents: Vec<&str> = catalog.keys().map(String::as_str).collect();
    if !agents.contains(&harness.as_str()) {
        agents.push(&harness);
    }
    let (mut rt, mut rx) = mount_scene("conversations-new", SIZE, |state| {
        let reports = agents.iter().map(|agent| report(agent, &[REPORTED]));
        on_remote(state, true, reports.collect());
        let settings = &mut state.computers.this.settings;
        settings.agent = Some(harness.clone());
        settings.model = Some(model);
        settings.effort = brain["effort"].as_str().and_then(Effort::new);
        state.model_catalog = ModelCatalog::default();
    });
    load_catalog(&mut rt, &cases["catalog"]);
    sent(&mut rx);
    (rt, rx)
}

fn text(value: &Value) -> &str {
    value.as_str().expect("a text")
}

fn load_catalog(rt: &mut Runtime<AppState>, catalog: &Value) {
    let catalog = serde_json::from_value(catalog.clone()).expect("a catalog");
    rt.update(|state, tx| {
        state.apply_backend_event(BackendEvent::ModelCatalogLoaded(catalog), tx);
    });
    frame(rt);
}

/// Catches a list of the composer that offers something else than the web app for the same catalog,
/// without what an effort is for, and one that sends another effort than the picked one or the one
/// that `Default` removes.
#[test]
fn the_composer_offers_what_the_web_app_offers() {
    let cases: Value = serde_json::from_str(CASES).expect("the shared cases");
    let controls = cases["controls"].as_array().expect("controls");
    assert!(!controls.is_empty());
    for case in controls {
        let title = &case["name"];
        let (mut rt, mut rx) = with_brain(&cases, &case["brain"]);
        let shown = format!("Effort: {}", case["shown"].as_str().expect("a text"));
        assert_eq!(name(&rt, "conv-effort"), shown.as_str(), "{title}");

        let labels = |models: &Value| {
            let catalog = &cases["catalog"][case["brain"]["harness"].as_str().expect("a text")];
            let listed = catalog["models"].as_array().into_iter().flatten();
            let listed: Vec<_> = listed.map(|model| json!([model["label"]])).collect();
            assert_eq!(models.as_array().map(Vec::len), Some(listed.len()));
            [vec![json!([REPORTED.1])], listed].concat()
        };
        click(&mut rt, "conv-model");
        assert_eq!(
            offered(&rt, "conv-model"),
            labels(&case["models"]),
            "{title}"
        );
        rt.key(KeyEvent::from(Key::Escape));
        frame(&mut rt);

        let choices = case["choices"].as_array().expect("choices");
        let expected = choices.iter().map(|choice| {
            let texts = [&choice["label"], &choice["description"]].into_iter();
            let texts = texts.filter(|text| !text.is_null()).cloned();
            Value::Array(texts.collect())
        });
        click(&mut rt, "conv-effort");
        let expected = std::iter::once(json!([case["default"]])).chain(expected);
        let expected: Vec<_> = expected.collect();
        assert_eq!(offered(&rt, "conv-effort"), expected, "{title}");
        let [harness, model] = ["harness", "model"].map(|field| text(&case["brain"][field]));
        let mut sends = |rt: &mut Runtime<AppState>, effort: &str| {
            send(rt, "What needs me?");
            let place = created(&mut rx).flatten().expect("a place");
            assert_eq!(
                place.brain(),
                Some(&brain(harness, model, effort)),
                "{title}"
            );
            rt.state.conversation_ui.creating_pending = None;
            frame(rt);
            click(rt, "conv-effort");
        };
        if let Some(last) = choices.last() {
            click(&mut rt, &format!("conv-effort-option-{}", choices.len()));
            sends(&mut rt, text(&last["id"]));
        }
        click(&mut rt, "conv-effort-option-0");
        sends(&mut rt, "");
    }
}

/// Catches a composer that changes the effort at another time than the web app does.
#[test]
fn a_change_in_the_composer_leaves_the_effort_that_the_web_app_leaves() {
    let cases: Value = serde_json::from_str(CASES).expect("the shared cases");
    let changes = cases["changes"].as_array().expect("changes");
    assert!(!changes.is_empty());
    for case in changes {
        let title = &case["name"];
        let (mut rt, mut rx) = with_brain(&cases, &case["brain"]);
        let [mut harness, mut model] =
            ["harness", "model"].map(|field| text(&case["brain"][field]));
        for (field, value) in case["change"].as_object().expect("a change") {
            if value.is_null() {
                click(&mut rt, "conv-effort");
                click(&mut rt, "conv-effort-option-0");
                continue;
            }
            let value = text(value);
            if field == "harness" {
                click(&mut rt, "conv-agent");
                click(&mut rt, value);
                // Another agent starts with a model that it reports.
                (harness, model) = (value, REPORTED.0);
            } else {
                enter(&mut rt, &format!("conv-{field}"), value);
                if field == "model" {
                    model = value;
                }
            }
        }
        send(&mut rt, "What needs me?");
        let place = created(&mut rx).flatten().expect("a place");
        let expected = brain(harness, model, case["effort"].as_str().unwrap_or_default());
        assert_eq!(place.brain(), Some(&expected), "{title}");
    }
}

/// Catches a catalog that arrives after the member chose the model and that sets an effort, or that
/// replaces the one that they set.
#[test]
fn a_late_catalog_changes_no_effort() {
    let cases: Value = serde_json::from_str(CASES).expect("the shared cases");
    let brain_json = json!({ "harness": "codex", "model": "gpt-quick" });
    for typed in ["", "off"] {
        let (mut rt, mut rx) = with_brain(&cases, &brain_json);
        rt.state.model_catalog = ModelCatalog::default();
        enter(&mut rt, "conv-model", "gpt-deep");
        assert_eq!(name(&rt, "conv-effort"), "Effort: Default");
        if !typed.is_empty() {
            enter(&mut rt, "conv-effort", typed);
        }
        load_catalog(&mut rt, &cases["catalog"]);
        send(&mut rt, "What needs me?");
        let place = created(&mut rx).flatten().expect("a place");
        assert_eq!(place.brain(), Some(&brain("codex", "gpt-deep", typed)));
    }
}

/// Catches a command of the palette that can't go back to the default effort.
#[test]
fn a_command_removes_a_set_effort() {
    let (mut rt, mut rx) = mounted("conversations-usage-limit");
    assert_eq!(name(&rt, "conv-effort"), "Effort: High");
    rt.key(shortcut('k'));
    frame(&mut rt);
    rt.paste("Effort: Default");
    frame(&mut rt);
    click(&mut rt, "palette-item-page-conversation.set-effort:default");
    rt.state.composer_input.text = "Go on".to_owned();
    frame(&mut rt);
    click(&mut rt, "conv-send-btn");
    let place = sent(&mut rx).into_iter().find_map(|command| match command {
        AppCommand::SendConversationMessage { place, .. } => place,
        _ => None,
    });
    let expected = brain("claude", "claude-opus-5-6", "");
    assert_eq!(place.as_ref().and_then(PlaceChoice::brain), Some(&expected));
}
