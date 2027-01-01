//! Instance Agents list (`Route::Agents`) and Agent detail (`Route::AgentDetail`).

mod form;
mod inspector;
mod list;

use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{Callout, brand_mark_el, compact_empty_state};
use crate::ui::markdown::{plain_markdown_el, sanitize_key_segment};
use crate::ui::settings::editor::{
    EntityDocument, dispatch_entity_save, document_editable, entity_document,
};
use crate::ui::statistics;
use form::{persona_document, persona_preview_toggle};
use rune::{El, col, row, text};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use usine_rune_core::api::types::{AgentConfigSummary, ConfigurationCapabilitiesView, Effort};

pub(crate) use inspector::{entries as inspector_entries, loop_project_target};
pub use list::list_view;

const STARTER_PERSONA: &str = "You are a careful coding agent working on this repository.\n";

// ---------------------------------------------------------------------------
// Dynamic harness, effort, and model helpers (zero hardcoded harness names)
// ---------------------------------------------------------------------------

fn available_harnesses(caps: &ConfigurationCapabilitiesView) -> Vec<(String, String)> {
    if !caps.harness_details.is_empty() {
        return caps
            .harness_details
            .iter()
            .map(|h| {
                let label = if h.label.trim().is_empty() {
                    h.id.clone()
                } else {
                    h.label.clone()
                };
                (h.id.clone(), label)
            })
            .collect();
    }
    caps.harnesses
        .iter()
        .map(|id| (id.clone(), id.clone()))
        .collect()
}

fn default_harness_id(caps: &ConfigurationCapabilitiesView) -> String {
    caps.harness_details
        .first()
        .map(|h| h.id.clone())
        .or_else(|| caps.harnesses.first().cloned())
        .unwrap_or_default()
}

fn harness_label<'a>(state: &'a AppState, harness_id: &'a str) -> &'a str {
    state
        .capabilities
        .harness(harness_id)
        .map(|h| h.label.as_str())
        .filter(|l| !l.trim().is_empty())
        .unwrap_or(harness_id)
}

fn harness_badge_el(state: &AppState, harness_id: &str, theme: &UsineTheme) -> El {
    let label = harness_label(state, harness_id);
    let mark = state
        .capabilities
        .harness(harness_id)
        .and_then(|h| h.mark.as_ref());
    let mut r = row().gap(6.0).center_y().shrink().min_w(0.0);
    if let Some(m) = mark {
        r = r.child(brand_mark_el(m, theme).shrink_by(0.0));
    }
    r.child(
        text(label.to_owned())
            .font(theme.kit.ty.ui)
            .color(theme.colors.text)
            .truncate()
            .shrink()
            .min_w(0.0)
            .help(label.to_owned()),
    )
}

/// The models of the configured agents that run `harness`.
fn configured_models(state: &AppState, harness: &str) -> Vec<String> {
    let Some(cfg) = state.configuration.as_ref() else {
        return Vec::new();
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for agent in &cfg.agents {
        if agent.harness == harness
            && !agent.model.trim().is_empty()
            && seen.insert(agent.model.clone())
        {
            out.push(agent.model.clone());
        }
    }
    out
}

fn ensure_agent_object<'a>(state: &'a mut AppState, name: &str) -> &'a mut Map<String, Value> {
    if !state.entity_editor.form_value.is_object() {
        let h = default_harness_id(&state.capabilities);
        let eff = state.model_catalog.default_effort(&h, "");
        state.entity_editor.form_value = json!({
            "name": name,
            "harness": h,
            "model": "",
            "effort": eff.as_str(),
            "persona": STARTER_PERSONA,
        });
    }
    match state.entity_editor.form_value.as_object_mut() {
        Some(obj) => obj,
        None => unreachable!("form_value was just initialized to a JSON object"),
    }
}

fn form_str<'a>(form: &'a Value, key: &str, fallback: &'a str) -> String {
    form.get(key)
        .and_then(Value::as_str)
        .unwrap_or(fallback)
        .to_owned()
}

pub(crate) fn build_agent_json(
    form: &Value,
    name: &str,
    caps: &ConfigurationCapabilitiesView,
) -> Value {
    let default_h = default_harness_id(caps);
    let default_e = Effort::default();

    let harness = form
        .get("harness")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::trim)
        .unwrap_or(default_h.as_str())
        .to_owned();
    let model = form
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    let effort = form
        .get("effort")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or(default_e.as_str())
        .to_owned();
    let persona = form
        .get("persona")
        .and_then(Value::as_str)
        .unwrap_or(STARTER_PERSONA)
        .to_owned();

    let mut out = form.as_object().cloned().unwrap_or_default();
    out.insert("name".to_owned(), Value::String(name.trim().to_owned()));
    out.insert("harness".to_owned(), Value::String(harness));
    out.insert("model".to_owned(), Value::String(model));
    out.insert("effort".to_owned(), Value::String(effort));
    if out.get("decision").is_some_and(Value::is_null) {
        out.remove("decision");
    }
    out.insert("persona".to_owned(), Value::String(persona));
    Value::Object(out)
}

/// The stored value of a field, from the configuration everyone can read, or from the entity that
/// only admins can.
fn stored_field<'a>(
    state: &'a AppState,
    summary: Option<&'a AgentConfigSummary>,
    read: fn(&AgentConfigSummary) -> &String,
    key: &str,
) -> &'a str {
    summary
        .map(|agent| read(agent).as_str())
        .or_else(|| state.entity_editor.form_value.get(key)?.as_str())
        .unwrap_or_default()
}

fn persona_reading(
    state: &AppState,
    agent_name: &str,
    summary: Option<&AgentConfigSummary>,
    theme: &UsineTheme,
) -> El {
    let persona = stored_field(state, summary, |a| &a.persona, "persona");
    if persona.trim().is_empty() {
        return compact_empty_state("No persona instructions.", theme);
    }
    plain_markdown_el(
        persona,
        &format!("agent-persona-ro-{}", sanitize_key_segment(agent_name)),
        false,
        false,
        theme,
    )
}

/// Renders `Route::AgentDetail`.
pub fn detail_view(
    state: &AppState,
    agent: &str,
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    let safe_agent = sanitize_key_segment(agent);
    let summary = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.agents.iter().find(|a| a.name == agent));
    let invalid = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.invalid_agents.iter().find(|a| a.name == agent));
    let config = inspector::config(state, agent);
    let editable = document_editable(state, &config);

    let mut notices = Vec::new();
    if let Some(inv) = invalid
        && summary.is_none()
    {
        notices.push(
            Callout::danger()
                .role("alert")
                .title(format!("Not loaded: {}", inv.file))
                .description(format!(
                    "{} Loops that use this agent are not loaded.",
                    inv.error.display_message()
                ))
                .build(&theme.kit)
                .key(format!("agent-invalid-banner-{safe_agent}")),
        );
    }

    let persona = if editable {
        Some(persona_document(state, agent, theme))
    } else {
        let loaded = !state.is_admin() || state.entity_editor.entity.is_some();
        loaded.then(|| persona_reading(state, agent, summary, theme))
    };
    let center = persona.map(|persona| {
        let outcomes = state.shows_statistics().then(|| {
            col()
                .w_full()
                .pt(20.0)
                .child(statistics::agent_models_section(state, agent, theme))
        });
        col().w_full().child(persona).children(outcomes)
    });

    let agent_for_save = agent.to_owned();
    entity_document(
        state,
        EntityDocument {
            config,
            editable,
            view_label: "Persona prompt",
            control: editable.then(|| persona_preview_toggle(state, agent, theme)),
            notices,
            center,
            inspector: &state.slots.agent_inspector,
        },
        move |s: &mut AppState| {
            let payload = build_agent_json(
                &s.entity_editor.form_value,
                &agent_for_save,
                &s.capabilities,
            );
            dispatch_entity_save(s, payload);
        },
        theme,
    )
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, col};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        AgentConfigSummary, BrandMark, ConfigFileError, ConfigurationCapabilitiesView,
        ConfigurationEntityKey, ConfigurationEntityView, ConfigurationView,
        HarnessPresentationView, InvalidAgentView, MarkDarkVariant, MarkDrawing, MarkFill,
        MarkPath,
    };
    use usine_rune_core::commands::AppCommand;

    use super::{build_agent_json, detail_view, list_view};
    use crate::state::{AppState, Route};
    use crate::ui::tests::open_page;

    fn collect_texts(rt: &Runtime<AppState>) -> Vec<String> {
        let mut out = Vec::new();
        for el in rt.elements() {
            if let Some(t) = el.text {
                out.push(t);
            }
            if let Some(l) = el.label {
                out.push(l);
            }
        }
        out
    }

    fn sample_capabilities() -> ConfigurationCapabilitiesView {
        let mark = BrandMark {
            light: MarkDrawing {
                view_box: [0.0, 0.0, 16.0, 16.0],
                paths: vec![MarkPath {
                    d: "M2 2H14V14H2Z".to_owned(),
                    fill: MarkFill::Color("#cba6f7".to_owned()),
                    opacity: 1.0,
                    fill_rule: "nonzero".to_owned(),
                }],
            },
            dark: MarkDarkVariant::Mode("inherit".to_owned()),
        };
        ConfigurationCapabilitiesView {
            harnesses: vec!["harness-alpha".to_owned(), "harness-beta".to_owned()],
            harness_details: vec![
                HarnessPresentationView {
                    id: "harness-alpha".to_owned(),
                    label: "Alpha CLI".to_owned(),
                    mark: Some(mark),
                    handoff: None,
                    own_tools: None,
                },
                HarnessPresentationView {
                    id: "harness-beta".to_owned(),
                    label: "Beta CLI".to_owned(),
                    mark: None,
                    handoff: None,
                    own_tools: None,
                },
            ],
            supervisor_harnesses: Vec::new(),
            pools: Vec::new(),
            form_kinds: Vec::new(),
            streams: Vec::new(),
            worker_kinds: Vec::new(),
            keyed_providers: Vec::new(),
        }
    }

    #[test]
    fn build_agent_json_omits_null_decision() {
        let caps = sample_capabilities();
        let no_decision = build_agent_json(
            &json!({
                "harness": "harness-alpha",
                "model": " model-x ",
                "effort": "high",
                "decision": null,
                "persona": "Be concise.",
                "unexpected": 123
            }),
            "builder",
            &caps,
        );
        let obj = no_decision.as_object().expect("agent json");
        assert_eq!(obj.len(), 6);
        assert!(obj.get("decision").is_none());
        assert_eq!(obj["unexpected"], 123);
        assert_eq!(obj["name"], json!("builder"));
        assert_eq!(obj["harness"], json!("harness-alpha"));
        assert_eq!(obj["model"], json!("model-x"));
        assert_eq!(obj["effort"], json!("high"));
        assert_eq!(obj["persona"], json!("Be concise."));

        let with_decision = build_agent_json(
            &json!({
                "harness": "harness-beta",
                "model": "model-y",
                "effort": "medium",
                "decision": { "model": "fast-model", "effort": "low" },
                "persona": "Ship cleanly."
            }),
            "reviewer",
            &caps,
        );
        let obj2 = with_decision.as_object().expect("agent json with decision");
        assert_eq!(obj2.len(), 6);
        assert_eq!(
            obj2["decision"],
            json!({ "model": "fast-model", "effort": "low" })
        );
    }

    #[test]
    fn agents_list_renders_dynamic_harness_and_invalid_agents() {
        let mut state = AppState::new(PathBuf::from("/tmp/usine-agents-test"), None);
        state.route = Route::Agents;
        state.capabilities = sample_capabilities();
        state.configuration = Some(ConfigurationView {
            agents: vec![AgentConfigSummary {
                name: "builder".to_owned(),
                file: "agents/builder.md".to_owned(),
                harness: "harness-alpha".to_owned(),
                model: "alpha-1".to_owned(),
                effort: "high".to_owned(),
                persona: "Build things.".to_owned(),
                loops: vec!["core/implement".to_owned()],
                workers: None,
                model_warnings: Vec::new(),
            }],
            invalid_agents: vec![InvalidAgentView {
                name: "broken".to_owned(),
                file: "agents/broken.md".to_owned(),
                error: ConfigFileError {
                    tag: "ConfigFileError".to_owned(),
                    file: "agents/broken.md".to_owned(),
                    stage: "parse".to_owned(),
                    expression: None,
                    message: "Missing model field".to_owned(),
                    details: Vec::new(),
                },
            }],
            ..ConfigurationView::default()
        });

        fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col()
                .w(1100.0)
                .h(800.0)
                .child(list_view(state, &state.theme, &mut overlays))
        }

        let mut rt = Runtime::new(state, view, (1100.0, 800.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        let texts = collect_texts(&rt);
        assert!(texts.iter().any(|t| t.contains("1 agent, 1 not loaded")));
        assert!(texts.iter().any(|t| t.contains("Alpha CLI")));
        assert!(texts.iter().any(|t| t.contains("alpha-1")));
        assert!(texts.iter().any(|t| t.contains("Missing model field")));
        assert!(rt.find("agents-invalid-alert").is_some());
        assert!(rt.find("agent-row-builder").is_some());
    }

    #[test]
    fn agent_detail_toggles_persona_preview_and_picks_dynamic_model_suggestion() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-agent-detail-test"), Some(tx));
        state.model_catalog_pending = false;
        state.route = Route::AgentDetail {
            agent: "builder".to_owned(),
        };
        state.capabilities = sample_capabilities();
        state.configuration = Some(ConfigurationView {
            agents: vec![
                AgentConfigSummary {
                    name: "builder".to_owned(),
                    file: "agents/builder.md".to_owned(),
                    harness: "harness-alpha".to_owned(),
                    model: "alpha-1".to_owned(),
                    effort: "medium".to_owned(),
                    persona: "# Builder\nWrite tests.".to_owned(),
                    loops: vec!["core/work".to_owned()],
                    workers: None,
                    model_warnings: Vec::new(),
                },
                AgentConfigSummary {
                    name: "specialist".to_owned(),
                    file: "agents/specialist.md".to_owned(),
                    harness: "harness-alpha".to_owned(),
                    model: "alpha-2".to_owned(),
                    effort: "high".to_owned(),
                    persona: "Specialized.".to_owned(),
                    loops: Vec::new(),
                    workers: None,
                    model_warnings: Vec::new(),
                },
            ],
            ..ConfigurationView::default()
        });
        state.entity_editor.kind = "agent".to_owned();
        state.entity_editor.identifier = "builder".to_owned();
        state.entity_editor.entity = Some(ConfigurationEntityView {
            key: ConfigurationEntityKey::new("agent", "builder"),
            value: json!({
                "name": "builder",
                "harness": "harness-alpha",
                "model": "alpha-1",
                "effort": "medium",
                "persona": "# Builder\nWrite tests.",
                "tools": ["review"],
                "decision": {"model": "fast", "effort": "low", "budget": 100}
            }),
            text: "---\nharness: harness-alpha\n---\n# Builder\n".to_owned(),
            number: 6,
            quarantine: None,
            can: None,
        });
        state.entity_editor.form_value = state
            .entity_editor
            .entity
            .as_ref()
            .expect("entity")
            .value
            .clone();

        fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col().w(1024.0).h(900.0).child(detail_view(
                state,
                "builder",
                &state.theme,
                &mut overlays,
            ))
        }

        let mut rt = Runtime::new(state, view, (1024.0, 900.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        assert!(rt.find("agent-persona-textarea-builder").is_some());
        rt.click("agent-persona-preview-toggle-builder");
        rt.frame(1.0 / 60.0);
        assert!(rt.state.entity_editor.persona_preview);
        assert!(rt.find("agent-persona-preview-builder").is_some());

        // Click second dynamic model suggestion ("alpha-2") and save
        rt.click("agent-model-sug-builder-1");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.entity_editor.form_value["model"], json!("alpha-2"));

        rt.click("entity-save-agent-builder");
        rt.frame(1.0 / 60.0);
        let cmd = rx.try_recv().expect("expected SaveConfigurationEntity");
        match cmd {
            AppCommand::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            } => {
                assert_eq!(kind, "agent");
                assert_eq!(identifier, "builder");
                let val = replacement.value.expect("agent json");
                assert_eq!(val["model"], json!("alpha-2"));
                assert_eq!(val["tools"], json!(["review"]));
                assert_eq!(val["decision"]["budget"], 100);
            }
            _ => panic!("expected SaveConfigurationEntity"),
        }
    }

    /// Types `effort` in the form of `coding-agent`, saves, and returns the agent that the save sends.
    fn save_with_effort(effort: &str) -> serde_json::Value {
        let (mut rt, mut rx) = crate::ui::tests::build_scene_runtime("agent-detail");
        while rx.try_recv().is_ok() {}
        rt.click("agent-effort-input-coding-agent");
        rt.key(crate::ui::tests::shortcut('a'));
        rt.paste(effort);
        rt.frame(0.1);
        rt.click("entity-save-agent-coding-agent");
        rt.frame(0.1);
        let AppCommand::SaveConfigurationEntity { replacement, .. } =
            rx.try_recv().expect("expected SaveConfigurationEntity")
        else {
            panic!("expected SaveConfigurationEntity");
        };
        replacement.value.expect("agent json")
    }

    /// The effort is text for the harness: the form accepts a value that no suggestion has, and the
    /// form and the agent's row show it after the save.
    #[test]
    fn an_effort_that_is_not_suggested_saves_and_shows_again() {
        use crate::ui::tests::build_scene_runtime;

        let saved = save_with_effort("persistent");
        assert_eq!(saved["effort"], json!("persistent"));

        let (mut rt, _rx) = build_scene_runtime("agent-detail");
        rt.update(|s, _| s.entity_editor.form_value = saved.clone());
        rt.frame(0.1);
        assert!(collect_texts(&rt).iter().any(|text| text == "persistent"));

        let (mut rt, _rx) = build_scene_runtime("agents");
        rt.update(|s, _| {
            let agents = &mut s.configuration.as_mut().expect("configuration").agents;
            for agent in agents {
                agent.effort = if saved["name"] == json!(agent.name) {
                    saved["effort"].as_str().expect("effort").to_owned()
                } else {
                    "medium".to_owned()
                };
            }
        });
        rt.frame(0.1);
        rt.settle_all();
        let elements = rt.elements();
        let row = crate::ui::tests_design::keyed(&elements, "agent-row-coding-agent");
        let texts: Vec<_> = elements
            .iter()
            .filter(|el| el.path.starts_with(&row.path))
            .filter_map(|el| el.text.as_deref())
            .collect();
        assert!(texts.contains(&"persistent"), "{texts:?}");
        assert!(!texts.contains(&"medium"), "{texts:?}");
    }

    /// The server rejects a blank effort, so the form must not replace it with the default one.
    #[test]
    fn a_blank_effort_is_sent_blank_and_a_padded_one_is_trimmed() {
        assert_eq!(save_with_effort("   ")["effort"], json!(""));
        assert_eq!(save_with_effort("  off  ")["effort"], json!("off"));
    }

    #[test]
    fn without_a_catalog_the_effort_is_a_text_field_alone() {
        use crate::ui::tests::build_scene_runtime;

        let (mut rt, _rx) = build_scene_runtime("agent-detail");
        rt.update(|s, _| s.model_catalog = Default::default());
        rt.frame(0.1);
        assert!(rt.find("agent-effort-coding-agent").is_none());
        assert!(rt.find("agent-effort-input-coding-agent").is_some());
    }

    #[test]
    fn agents_new_button_opens_the_server_template_after_the_name_check() {
        use usine_rune_core::api::types::ConfigurationDraftView;
        use usine_rune_core::commands::{BackendEvent, ConfigurationEntityProbe};

        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-agent-new-test"), Some(tx));
        state.route = Route::Agents;
        state.capabilities = sample_capabilities();
        state.configuration = Some(ConfigurationView::default());

        fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col()
                .w(1024.0)
                .h(1600.0)
                .child(list_view(state, &state.theme, &mut overlays))
        }

        let mut rt = Runtime::new(state, view, (1024.0, 1600.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();

        rt.click("agents-new-button");
        rt.frame(1.0 / 60.0);

        assert_eq!(rt.state.entity_editor.create_kind.as_deref(), Some("agent"));
        assert!(rt.find("create-entity-step-name-agent").is_some());
        rt.click("create-entity-name-agent");
        rt.paste("builder");
        rt.frame(1.0 / 60.0);
        rt.click("create-entity-continue-agent");

        let value = json!({
            "name": "builder", "harness": "harness-beta", "model": "server-model",
            "effort": "high", "persona": "Server instructions"
        });
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::ConfigurationEntityProbed {
                    kind: "agent".into(),
                    identifier: "builder".into(),
                    result: Ok(ConfigurationEntityProbe::Available {
                        head: 12,
                        template: Box::new(ConfigurationDraftView {
                            key: ConfigurationEntityKey::new("agent", "builder"),
                            value: value.clone(),
                            text: "---\nharness: harness-beta\n---\nServer instructions".into(),
                            problems: vec![],
                        }),
                    }),
                },
                tx,
            );
        });
        rt.frame(1.0 / 60.0);
        assert!(rt.find("agent-persona-textarea-builder").is_some());
        assert_eq!(rt.state.entity_editor.form_value, value);

        let mut create = |rt: &mut Runtime<AppState>| {
            rt.click("entity-save-agent-builder");
            rt.frame(1.0 / 60.0);
            std::iter::from_fn(|| rx.try_recv().ok()).find_map(|command| match command {
                AppCommand::SaveConfigurationEntity { replacement, .. } => replacement.value,
                _ => None,
            })
        };
        // The app doesn't know the default effort of a model before it has the catalog.
        assert_eq!(create(&mut rt), None);

        // Nobody set the effort of the new agent, so it's the default one of the model.
        let effort = json!({ "id": "effort", "label": "Effort", "kind": "select", "choices": [
            { "id": "low", "label": "Low", "default": true },
        ] });
        let model = json!({ "id": "beta-1", "label": "Beta 1", "options": [effort] });
        let catalog = json!({ "harness-beta": { "options": [], "models": [model] } });
        let catalog = serde_json::from_value(catalog).expect("a catalog");
        rt.update(|s, tx| s.apply_backend_event(BackendEvent::ModelCatalogLoaded(catalog), tx));
        rt.frame(1.0 / 60.0);
        rt.click("agent-model-sug-builder-0");
        assert_eq!(rt.state.entity_editor.form_value["model"], "beta-1");
        assert_eq!(rt.state.entity_editor.form_value["effort"], "low");
        rt.frame(1.0 / 60.0);
        assert_eq!(create(&mut rt).expect("a new agent")["effort"], "low");
    }

    /// Catches a form that changes the effort of a stored agent along with its model.
    #[test]
    fn a_stored_agent_keeps_its_effort_when_its_model_changes() {
        let (mut rt, _rx) = crate::ui::tests::build_scene_runtime("agent-detail-efforts");
        rt.click("agent-model-sug-coding-agent-6");
        let agent = &rt.state.entity_editor.form_value;
        assert_eq!(agent["model"], "gpt-6-sol");
        assert_eq!(agent["effort"], "persistent");
    }

    /// Catches a late reply that renames, unlocks, or refuses the agent that is being created.
    #[test]
    fn only_the_reply_for_the_submitted_name_changes_a_new_agent() {
        use usine_rune_core::api::types::ConfigurationDraftView;
        use usine_rune_core::commands::{
            BackendEvent, ConfigurationEntityProbe, ConfigurationWriteError,
        };

        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-agent-probe-test"), Some(tx));
        state.model_catalog_pending = false;
        state.route = Route::Agents;
        state.capabilities = sample_capabilities();
        state.configuration = Some(ConfigurationView::default());

        fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col()
                .w(1024.0)
                .h(1600.0)
                .child(list_view(state, &state.theme, &mut overlays))
        }

        let mut rt = Runtime::new(state, view, (1024.0, 1600.0), Env::new(true, 1.0));
        rt.frame(0.0);
        let submit = |rt: &mut Runtime<AppState>, name: &str| {
            rt.settle_all();
            rt.click("agents-new-button");
            rt.frame(0.1);
            rt.click("create-entity-name-agent");
            rt.paste(name);
            rt.frame(0.1);
            rt.click("create-entity-continue-agent");
            rt.frame(0.1);
        };
        let apply = |rt: &mut Runtime<AppState>, event| {
            rt.update(|s, tx| s.apply_backend_event(event, tx));
            rt.frame(0.1);
        };
        let probed = |kind: &str, name: &str, result| BackendEvent::ConfigurationEntityProbed {
            kind: kind.into(),
            identifier: name.into(),
            result,
        };
        let entity = |name: &str| ConfigurationEntityView {
            key: ConfigurationEntityKey::new("agent", name),
            value: json!({ "name": name, "persona": "Stored" }),
            text: "Stored".into(),
            number: 3,
            quarantine: None,
            can: None,
        };
        let available = |name: &str, head| {
            Ok(ConfigurationEntityProbe::Available {
                head,
                template: Box::new(ConfigurationDraftView {
                    key: ConfigurationEntityKey::new("agent", name),
                    value: json!({ "name": name, "harness": "harness-beta", "persona": "" }),
                    text: "---\nharness: harness-beta\n---\n".into(),
                    problems: vec![],
                }),
            })
        };
        let mut create = |rt: &mut Runtime<AppState>| {
            while rx.try_recv().is_ok() {}
            rt.click("entity-save-agent-beta");
            rt.frame(0.1);
            let Ok(AppCommand::SaveConfigurationEntity {
                kind,
                identifier,
                replacement,
            }) = rx.try_recv()
            else {
                panic!("expected the new agent");
            };
            assert_eq!((kind.as_str(), identifier.as_str()), ("agent", "beta"));
            assert_eq!(replacement.value.expect("agent json")["name"], "beta");
            (replacement.expected, replacement.save)
        };

        submit(&mut rt, "alpha");
        open_page(&mut rt.state, Route::Overview);
        rt.state.discard_and_leave();
        open_page(&mut rt.state, Route::Agents);
        rt.invalidate();
        rt.frame(0.1);
        submit(&mut rt, "beta");

        let exists = ConfigurationEntityProbe::Exists(Box::new(entity("alpha")));
        for late in [
            probed("agent", "alpha", Err("Connection reset".into())),
            probed("agent", "alpha", Ok(exists)),
            probed("worker", "beta", available("beta", 9)),
        ] {
            apply(&mut rt, late);
            assert!(rt.find("create-entity-step-name-agent").is_some());
            assert!(rt.state.entity_editor.create_probe_error.is_none());
            assert!(
                rt.elements()
                    .iter()
                    .any(|e| e.text.as_deref() == Some("Checking…"))
            );
        }

        apply(&mut rt, probed("agent", "beta", available("beta", 12)));
        apply(&mut rt, probed("agent", "alpha", available("alpha", 11)));
        let form = rt.state.entity_editor.form_value.clone();
        apply(
            &mut rt,
            BackendEvent::ConfigurationEntityLoaded {
                kind: "agent".into(),
                identifier: "beta".into(),
                result: Ok(entity("beta")),
            },
        );
        assert_eq!(rt.state.entity_editor.form_value, form);
        let (expected, save) = create(&mut rt);
        assert_eq!(expected, 12);

        apply(
            &mut rt,
            BackendEvent::ConfigurationEntitySaved {
                kind: "agent".into(),
                identifier: "beta".into(),
                save,
                result: Err(ConfigurationWriteError::StaleRevision {
                    expected: 12,
                    current: 14,
                    message: "Head moved".into(),
                }),
            },
        );
        rt.settle_all();
        rt.click("entity-create-conflict-refresh-agent-beta");
        rt.frame(0.1);
        apply(&mut rt, probed("agent", "alpha", available("alpha", 13)));
        assert!(rt.state.entity_editor.write_error.is_some());
        apply(&mut rt, probed("agent", "beta", available("beta", 15)));
        let (expected, save) = create(&mut rt);
        assert_eq!(expected, 15);

        // The check that a save overtakes can find the agent that the save created.
        apply(
            &mut rt,
            BackendEvent::ConfigurationEntitySaved {
                kind: "agent".into(),
                identifier: "beta".into(),
                save,
                result: Err(ConfigurationWriteError::StaleRevision {
                    expected: 15,
                    current: 16,
                    message: "Head moved".into(),
                }),
            },
        );
        rt.settle_all();
        rt.click("entity-create-conflict-refresh-agent-beta");
        rt.frame(0.1);
        create(&mut rt);
        let exists = ConfigurationEntityProbe::Exists(Box::new(entity("beta")));
        apply(&mut rt, probed("agent", "beta", Ok(exists)));
        assert!(rt.state.entity_editor.saving);
        assert!(rt.state.entity_editor.write_error.is_none());
    }

    /// Catches facts that hide a loop's restriction, or that call hidden workers unrestricted.
    #[test]
    fn a_reader_sees_the_workers_of_an_agent_only_with_the_workers() {
        use usine_rune_core::api::types::ConfigurationEntityCan;

        let (mut rt, _rx) = crate::ui::tests::build_scene_runtime("agent-detail");
        let entity = rt.state.entity_editor.entity.as_mut().expect("agent");
        entity.can = Some(ConfigurationEntityCan::default());
        let mut shown = |workers: Option<&str>, redacted: bool| {
            rt.update(|s, _| {
                let configuration = s.configuration.as_mut().expect("configuration");
                for agent in &mut configuration.agents {
                    agent.workers = workers.map(|name| vec![name.to_owned()]);
                }
                if redacted {
                    configuration.workers.clear();
                }
            });
            rt.frame(0.1);
            rt.settle_all();
            assert!(rt.find("entity-save-agent-coding-agent").is_none());
            collect_texts(&rt)
        };
        let has = |texts: &[String], expected: &str| texts.iter().any(|text| text == expected);

        assert!(has(&shown(None, false), "Any worker that the loop allows"));
        assert!(has(&shown(Some("gpu"), false), "gpu"));
        let redacted = shown(None, true);
        assert!(!has(&redacted, "Any worker that the loop allows"));
        assert!(has(&redacted, "Reasoning effort"));
    }

    #[test]
    fn agent_form_toggles_optional_worker_targets() {
        use usine_rune_core::api::types::WorkerConfigurationView;

        let mut state = AppState::new(PathBuf::from("/tmp/usine-agent-workers"), None);
        state.route = Route::AgentDetail {
            agent: "builder".to_owned(),
        };
        state.capabilities = sample_capabilities();
        state.configuration = Some(ConfigurationView {
            agents: vec![AgentConfigSummary {
                name: "builder".to_owned(),
                file: "agents/builder.md".to_owned(),
                harness: "harness-alpha".to_owned(),
                model: "alpha-1".to_owned(),
                effort: "medium".to_owned(),
                persona: "Work.".to_owned(),
                loops: Vec::new(),
                workers: None,
                model_warnings: Vec::new(),
            }],
            workers: vec![
                WorkerConfigurationView {
                    name: "worker-a".to_owned(),
                    kind: "local".to_owned(),
                    ..WorkerConfigurationView::default()
                },
                WorkerConfigurationView {
                    name: "worker-b".to_owned(),
                    kind: "local".to_owned(),
                    ..WorkerConfigurationView::default()
                },
            ],
            ..ConfigurationView::default()
        });
        state.entity_editor.kind = "agent".to_owned();
        state.entity_editor.identifier = "builder".to_owned();
        state.entity_editor.form_value = json!({
            "name": "builder",
            "harness": "harness-alpha",
            "model": "alpha-1",
            "effort": "medium",
            "persona": "Work."
        });

        let mut rt = Runtime::new(
            state,
            |s, _| {
                col()
                    .w(420.0)
                    .h(900.0)
                    .child(super::form::execution_section(s, "builder", &s.theme).card(&s.theme))
            },
            (440.0, 900.0),
            Env::new(true, 1.0),
        );
        rt.frame(0.0);
        rt.settle_all();

        rt.click("agent-worker-builder-worker-a");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.entity_editor.form_value["workers"],
            json!(["worker-a"])
        );

        rt.click("agent-worker-builder-worker-a");
        rt.frame(1.0 / 60.0);
        assert!(rt.state.entity_editor.form_value.get("workers").is_none());
    }
}
