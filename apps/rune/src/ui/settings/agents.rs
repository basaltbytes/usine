//! Instance Agents list (`Route::Agents`) and Agent detail (`Route::AgentDetail`).

mod form;
mod list;

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::brand_mark_el;
use crate::ui::markdown::{plain_markdown_el, sanitize_key_segment};
use crate::ui::settings::editor::{
    EditorLayout, EntityEditorConfig, PageKind, dispatch_entity_save, entity_editor_shell,
    fact_row, field_divider, settings_card, settings_page, status_pill,
};
use crate::ui::statistics;
use form::agent_form_body;
use rune::{Color, Cursor, El, col, icon, row, text};
use rune_kit::Callout;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use usine_rune_core::api::types::{AgentConfigSummary, ConfigurationCapabilitiesView};

pub use list::list_view;

const FALLBACK_EFFORTS: &[&str] = &["off", "minimal", "low", "medium", "high", "xhigh", "max"];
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

fn available_efforts(caps: &ConfigurationCapabilitiesView) -> Vec<(String, String)> {
    if !caps.efforts.is_empty() {
        return caps
            .efforts
            .iter()
            .map(|e| (e.clone(), e.clone()))
            .collect();
    }
    FALLBACK_EFFORTS
        .iter()
        .map(|&e| (e.to_owned(), e.to_owned()))
        .collect()
}

fn default_effort(caps: &ConfigurationCapabilitiesView) -> String {
    if caps.efforts.iter().any(|e| e == "medium") {
        return "medium".to_owned();
    }
    caps.efforts
        .first()
        .cloned()
        .unwrap_or_else(|| "medium".to_owned())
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
        r = r.child(brand_mark_el(m).shrink_by(0.0));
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

fn effort_tone(effort: &str, theme: &UsineTheme) -> Color {
    match effort {
        "off" | "minimal" => theme.colors.subtext0,
        "low" => theme.colors.sapphire,
        "medium" => theme.colors.run_active,
        "high" => theme.colors.mauve,
        "xhigh" | "max" => theme.colors.warning,
        _ => theme.colors.subtext1,
    }
}

fn suggested_models_for_harness(state: &AppState, harness: &str) -> Vec<String> {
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
        let eff = default_effort(&state.capabilities);
        state.entity_editor.form_value = json!({
            "name": name,
            "harness": h,
            "model": "",
            "effort": eff,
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

/// Builds the strict `AgentFile` JSON payload for `PUT /api/configuration/entities/agent/:name`.
///
/// Emits only `name`, `harness`, `model`, `effort`, `persona`, and optional `decision` (preserved
/// only when present and non-null in `form`, omitted otherwise so `onExcessProperty: "error"`
/// succeeds cleanly).
pub(crate) fn build_agent_json(
    form: &Value,
    name: &str,
    caps: &ConfigurationCapabilitiesView,
) -> Value {
    let default_h = default_harness_id(caps);
    let default_e = default_effort(caps);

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
        .filter(|s| !s.trim().is_empty())
        .map(str::trim)
        .unwrap_or(default_e.as_str())
        .to_owned();
    let persona = form
        .get("persona")
        .and_then(Value::as_str)
        .unwrap_or(STARTER_PERSONA)
        .to_owned();

    let mut out = Map::new();
    out.insert("name".to_owned(), Value::String(name.trim().to_owned()));
    out.insert("harness".to_owned(), Value::String(harness));
    out.insert("model".to_owned(), Value::String(model));
    out.insert("effort".to_owned(), Value::String(effort));
    if let Some(decision) = form.get("decision")
        && decision.is_object()
    {
        out.insert("decision".to_owned(), decision.clone());
    }
    out.insert("persona".to_owned(), Value::String(persona));
    Value::Object(out)
}

fn agent_loop_references(state: &AppState, agent: &str) -> Vec<String> {
    let Some(cfg) = state.configuration.as_ref() else {
        return Vec::new();
    };
    if let Some(summary) = cfg.agents.iter().find(|a| a.name == agent)
        && !summary.loops.is_empty()
    {
        return summary.loops.clone();
    }
    cfg.loops
        .iter()
        .filter(|lp| lp.agent == agent)
        .map(|lp| lp.name.clone())
        .collect()
}

fn loop_project_target(state: &AppState, loop_name: &str) -> Option<String> {
    if let Some((proj, _)) = loop_name.split_once('/')
        && !proj.is_empty()
    {
        return Some(proj.to_owned());
    }
    state
        .configuration
        .as_ref()
        .and_then(|c| c.projects.first().map(|p| p.id.clone()))
        .or_else(|| {
            state
                .ordered_projects()
                .first()
                .map(|p| p.project_id().into_owned())
        })
}

fn agent_read_body(
    state: &AppState,
    agent_name: &str,
    summary: Option<&AgentConfigSummary>,
    references: &[String],
    theme: &UsineTheme,
) -> El {
    let safe_agent = sanitize_key_segment(agent_name);
    let harness = summary
        .map(|a| a.harness.as_str())
        .or_else(|| {
            state
                .entity_editor
                .form_value
                .get("harness")
                .and_then(Value::as_str)
        })
        .unwrap_or("");
    let model = summary
        .map(|a| a.model.as_str())
        .or_else(|| {
            state
                .entity_editor
                .form_value
                .get("model")
                .and_then(Value::as_str)
        })
        .unwrap_or("");
    let effort = summary
        .map(|a| a.effort.as_str())
        .or_else(|| {
            state
                .entity_editor
                .form_value
                .get("effort")
                .and_then(Value::as_str)
        })
        .unwrap_or("");
    let persona = summary
        .map(|a| a.persona.as_str())
        .or_else(|| {
            state
                .entity_editor
                .form_value
                .get("persona")
                .and_then(Value::as_str)
        })
        .unwrap_or("");

    let facts_card = settings_card(
        "Agent configuration",
        None,
        None,
        col()
            .w_full()
            .gap(4.0)
            .child(fact_row(
                "Harness",
                harness_badge_el(state, harness, theme),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row(
                "Model",
                text(model.to_owned())
                    .font(theme.mono_sm())
                    .color(theme.colors.text)
                    .truncate()
                    .shrink()
                    .min_w(0.0)
                    .help(model.to_owned()),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row(
                "Effort",
                status_pill(effort, effort_tone(effort, theme), theme),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row(
                "Loops",
                loop_links_row(state, agent_name, references, theme),
                theme,
            )),
        theme,
    );

    let persona_body = if persona.trim().is_empty() {
        text("No persona instructions.")
            .font(theme.kit.ty.small)
            .color(theme.colors.overlay0)
    } else {
        plain_markdown_el(
            persona,
            &format!("agent-persona-ro-{safe_agent}"),
            false,
            false,
            theme,
        )
    };

    col()
        .w_full()
        .gap(16.0)
        .child(facts_card)
        .child(settings_card(
            "Persona",
            Some("Standing instructions sent to the agent with every task."),
            None,
            persona_body,
            theme,
        ))
}

fn loop_links_row(
    state: &AppState,
    agent_name: &str,
    references: &[String],
    theme: &UsineTheme,
) -> El {
    let safe_agent = sanitize_key_segment(agent_name);
    if references.is_empty() {
        return text("No loop uses this agent.")
            .font(theme.kit.ty.small)
            .color(theme.colors.overlay0);
    }

    let mut chips = row().gap(6.0).flex_wrap().center_y();
    for (idx, lp) in references.iter().enumerate() {
        if let Some(proj) = loop_project_target(state, lp) {
            let lp_name = lp.clone();
            chips = chips.child(
                row()
                    .key(format!("agent-ref-loop-{safe_agent}-{idx}"))
                    .role("link")
                    .h(22.0)
                    .px(8.0)
                    .gap(5.0)
                    .center_y()
                    .radius(999.0)
                    .fill(theme.colors.mauve.alpha(0.12))
                    .border(1.0, tone_border(theme.colors.mauve))
                    .cursor(Cursor::Pointer)
                    .focusable(true)
                    .hover_fill(theme.colors.mauve.alpha(0.20))
                    .on_press(move |s: &mut AppState| {
                        s.selected_loop = Some(lp_name.clone());
                        s.request_navigate(Route::Loops {
                            project: proj.clone(),
                        });
                    })
                    .child(
                        icon(&icons::LOOPS, 11.0)
                            .color(theme.colors.mauve)
                            .a11y_hidden(),
                    )
                    .child(
                        text(lp.clone())
                            .font(theme.mono_sm())
                            .color(theme.colors.mauve),
                    ),
            );
        } else {
            chips = chips.child(status_pill(lp, theme.colors.subtext1, theme));
        }
    }
    chips
}

/// Renders `Route::AgentDetail`.
pub fn detail_view(
    state: &AppState,
    agent: &str,
    theme: &UsineTheme,
    _overlays: &mut Vec<El>,
) -> El {
    let safe_agent = sanitize_key_segment(agent);
    let is_admin = state.is_admin();
    let summary = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.agents.iter().find(|a| a.name == agent));
    let invalid = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.invalid_agents.iter().find(|a| a.name == agent));
    let references = agent_loop_references(state, agent);

    let cfg = EntityEditorConfig {
        title: agent.to_owned(),
        subtitle: Some("Agent model configuration and standing persona".to_owned()),
        file_path: Some(format!("agents/{agent}.md")),
        kind: "agent".to_owned(),
        identifier: agent.to_owned(),
        can_edit: is_admin,
        can_delete: is_admin,
        direct_edit: true,
        history_route: is_admin.then_some(Route::InstanceHistory),
        references: references.clone(),
        allow_text_toggle: true,
    };

    let form_body = agent_form_body(state, agent, theme);
    let read_body = agent_read_body(state, agent, summary, &references, theme);
    let agent_for_save = agent.to_owned();

    let mut navigation = Vec::new();
    if let Some(inv) = invalid
        && summary.is_none()
    {
        navigation.push(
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

    let editor = entity_editor_shell(
        state,
        &cfg,
        EditorLayout::Page(navigation),
        Some(read_body),
        form_body,
        move |s: &mut AppState| {
            let payload = build_agent_json(
                &s.entity_editor.form_value,
                &agent_for_save,
                &s.capabilities,
            );
            dispatch_entity_save(s, "agent", &agent_for_save, Some(payload), None);
        },
        theme,
    );

    let mut body = col()
        .key(format!("agent-detail-content-{safe_agent}"))
        .w_full()
        .gap(20.0)
        .child(editor);

    if is_admin {
        body = body.child(settings_card(
            "Used by loops",
            Some("Loops configured to open runs with this agent."),
            Some(status_pill(
                &if references.len() == 1 {
                    "1 loop".to_owned()
                } else {
                    format!("{} loops", references.len())
                },
                theme.colors.subtext0,
                theme,
            )),
            loop_links_row(state, agent, &references, theme),
            theme,
        ));
    }

    if state.shows_statistics() {
        body = body.child(statistics::agent_models_section(state, agent, theme));
    }

    settings_page(
        &format!("agent-detail-scroll-{agent}"),
        PageKind::Form,
        body,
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
            efforts: vec!["low".to_owned(), "medium".to_owned(), "high".to_owned()],
            pools: Vec::new(),
            form_kinds: Vec::new(),
            streams: Vec::new(),
            worker_kinds: Vec::new(),
            keyed_providers: Vec::new(),
        }
    }

    #[test]
    fn build_agent_json_is_strict_and_omits_null_decision() {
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
        assert_eq!(obj.len(), 5);
        assert!(obj.get("decision").is_none());
        assert!(obj.get("unexpected").is_none());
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
        assert!(rt.find("agents-invalid-card").is_some());
        assert!(rt.find("agent-row-builder").is_some());
    }

    #[test]
    fn agent_detail_toggles_persona_preview_and_picks_dynamic_model_suggestion() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-agent-detail-test"), Some(tx));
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
                },
                AgentConfigSummary {
                    name: "specialist".to_owned(),
                    file: "agents/specialist.md".to_owned(),
                    harness: "harness-alpha".to_owned(),
                    model: "alpha-2".to_owned(),
                    effort: "high".to_owned(),
                    persona: "Specialized.".to_owned(),
                    loops: Vec::new(),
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
                "persona": "# Builder\nWrite tests."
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
                assert!(val.get("decision").is_none());
            }
            _ => panic!("expected SaveConfigurationEntity"),
        }
    }

    #[test]
    fn agents_new_button_opens_the_server_template_after_the_name_check() {
        use usine_rune_core::api::types::ConfigurationDraftView;
        use usine_rune_core::commands::{BackendEvent, ConfigurationEntityProbe};

        let mut state = AppState::new(PathBuf::from("/tmp/usine-agent-new-test"), None);
        state.route = Route::Agents;
        state.capabilities = sample_capabilities();
        state.configuration = Some(ConfigurationView::default());

        fn view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
            let mut overlays = Vec::new();
            col()
                .w(1024.0)
                .h(800.0)
                .child(list_view(state, &state.theme, &mut overlays))
        }

        let mut rt = Runtime::new(state, view, (1024.0, 800.0), Env::new(true, 1.0));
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
    }
}
