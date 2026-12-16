//! Instance Agents list (`Route::Agents`) and Agent detail (`Route::AgentDetail`).

use std::collections::HashSet;

use rune::{Color, Cursor, El, TextEdit, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextArea, TextInput};
use serde_json::{Map, Value, json};
use usine_rune_core::api::types::{
    AgentConfigSummary, ConfigurationCapabilitiesView, InvalidAgentView,
};

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{brand_mark_el, empty_state};
use crate::ui::markdown::{plain_markdown_el, sanitize_key_segment};
use crate::ui::settings::editor::{
    EntityEditorConfig, choice_pills, create_entity_panel, dispatch_entity_save,
    entity_editor_shell, fact_row, field_block, field_divider, field_problem, settings_card,
    settings_page, settings_page_header, status_pill,
};
use crate::ui::statistics;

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

fn seed_new_agent_value(caps: &ConfigurationCapabilitiesView) -> Value {
    json!({
        "harness": default_harness_id(caps),
        "model": "",
        "effort": default_effort(caps),
        "persona": STARTER_PERSONA,
    })
}

fn ensure_agent_object<'a>(
    state: &'a mut AppState,
    name: &str,
) -> &'a mut Map<String, Value> {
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

// ---------------------------------------------------------------------------
// List View Components
// ---------------------------------------------------------------------------

fn agent_counts_subtitle(valid: usize, invalid: usize) -> String {
    let base = if valid == 1 {
        "1 agent".to_owned()
    } else {
        format!("{valid} agents")
    };
    if invalid > 0 {
        format!("{base}, {invalid} not loaded")
    } else {
        base
    }
}

fn invalid_agents_alert_card(invalid: &[InvalidAgentView], theme: &UsineTheme) -> El {
    let mut list = col()
        .key("agents-invalid-card")
        .role("alert")
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.run_failed.alpha(0.08))
        .border(1.0, theme.colors.run_failed.alpha(0.38))
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(icon(&icons::ALERT, 15.0).color(theme.colors.run_failed))
                .child(
                    text(if invalid.len() == 1 {
                        "1 agent file failed to load".to_owned()
                    } else {
                        format!("{} agent files failed to load", invalid.len())
                    })
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.run_failed),
                ),
        );

    for (idx, inv) in invalid.iter().enumerate() {
        let target_name = inv.name.clone();
        let safe_name = sanitize_key_segment(&inv.name);
        let row_el = row()
            .key(format!("invalid-agent-row-{safe_name}-{idx}"))
            .role("button")
            .label(format!("Inspect invalid agent {}", inv.name))
            .w_full()
            .px(10.0)
            .py(8.0)
            .gap(10.0)
            .center_y()
            .flex_wrap()
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.crust.alpha(0.55))
            .border(1.0, theme.colors.run_failed.alpha(0.28))
            .cursor(Cursor::Pointer)
            .focusable(true)
            .hover_fill(theme.colors.run_failed.alpha(0.14))
            .on_press(move |s: &mut AppState| {
                s.request_navigate(Route::AgentDetail {
                    agent: target_name.clone(),
                });
                s.entity_editor.text_mode = true;
            })
            .child(status_pill("Not loaded", theme.colors.run_failed, theme))
            .child(
                text(inv.name.clone())
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.text),
            )
            .child(
                text(inv.file.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext0),
            )
            .child(
                text(inv.error.display_message().to_owned())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.run_failed)
                    .grow(1.0)
                    .shrink()
                    .min_w(160.0)
                    .wrap(),
            );
        list = list.child(row_el);
    }

    list
}

fn agents_table_card(state: &AppState, agents: &[AgentConfigSummary], theme: &UsineTheme) -> El {
    let header = row()
        .w_full()
        .px(16.0)
        .py(9.0)
        .gap(12.0)
        .center_y()
        .fill(theme.colors.surface0.alpha(0.32))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            row().w(160.0).shrink_by(0.0).child(
                text("Agent")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            row().w(150.0).shrink_by(0.0).child(
                text("Harness")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            row().grow(1.2).min_w(160.0).child(
                text("Model")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            row().w(92.0).shrink_by(0.0).child(
                text("Effort")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            row().grow(1.0).min_w(120.0).child(
                text("Loops")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        );

    let mut table_inner = col().w_full().min_w(760.0).child(header);

    for (idx, agent) in agents.iter().enumerate() {
        let safe_name = sanitize_key_segment(&agent.name);
        let target = agent.name.clone();
        let loops_text = if agent.loops.is_empty() {
            "No loops".to_owned()
        } else {
            agent.loops.join(", ")
        };
        let loops_color = if agent.loops.is_empty() {
            theme.colors.overlay0
        } else {
            theme.colors.subtext0
        };

        let mut row_el = row()
            .key(format!("agent-row-{safe_name}"))
            .role("button")
            .label(format!("Open agent {}", agent.name))
            .w_full()
            .px(16.0)
            .py(11.0)
            .gap(12.0)
            .center_y()
            .cursor(Cursor::Pointer)
            .focusable(true)
            .hover_fill(Color::WHITE.alpha(0.04))
            .on_press(move |s: &mut AppState| {
                s.request_navigate(Route::AgentDetail {
                    agent: target.clone(),
                });
            })
            .child(
                row().w(160.0).shrink_by(0.0).child(
                    text(agent.name.clone())
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text)
                        .truncate()
                        .shrink()
                        .min_w(0.0),
                ),
            )
            .child(
                row()
                    .w(150.0)
                    .shrink_by(0.0)
                    .center_y()
                    .child(harness_badge_el(state, &agent.harness, theme)),
            )
            .child(
                row().grow(1.2).shrink().min_w(160.0).child(
                    text(agent.model.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext1)
                        .truncate()
                        .shrink()
                        .min_w(0.0),
                ),
            )
            .child(
                row().w(92.0).shrink_by(0.0).center_y().child(status_pill(
                    &agent.effort,
                    effort_tone(&agent.effort, theme),
                    theme,
                )),
            )
            .child(
                row().grow(1.0).shrink().min_w(120.0).child(
                    text(loops_text)
                        .font(theme.kit.ty.small)
                        .color(loops_color)
                        .truncate()
                        .shrink()
                        .min_w(0.0),
                ),
            );

        if idx + 1 < agents.len() {
            row_el = row_el.border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
        }
        table_inner = table_inner.child(row_el);
    }

    col()
        .key("agents-list-table")
        .w_full()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .clip_soft(0.0)
        .child(col().w_full().scroll_x().child(table_inner))
}

// ---------------------------------------------------------------------------
// Detail Form & Read Views
// ---------------------------------------------------------------------------

fn harness_selector(
    state: &AppState,
    agent_name: &str,
    selected: &str,
    disabled: bool,
    theme: &UsineTheme,
) -> El {
    let safe_agent = sanitize_key_segment(agent_name);
    let mut options = available_harnesses(&state.capabilities);
    if !selected.trim().is_empty() && !options.iter().any(|(id, _)| id == selected) {
        options.push((selected.to_owned(), selected.to_owned()));
    }

    if options.is_empty() {
        return text("No harnesses reported by server capabilities yet.")
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0);
    }

    let mut group = row()
        .key(format!("agent-harness-picker-{safe_agent}"))
        .role("radiogroup")
        .shrink_by(0.0)
        .padding(3.0)
        .gap(3.0)
        .center_y()
        .flex_wrap()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.crust.alpha(0.65))
        .border(1.0, theme.colors.border_subtle);

    for (id, label) in options {
        let active = id == selected;
        let opt_key = format!(
            "agent-harness-opt-{safe_agent}-{}",
            sanitize_key_segment(&id)
        );
        let mark = state
            .capabilities
            .harness(&id)
            .and_then(|h| h.mark.as_ref());

        let mut pill = row()
            .key(opt_key)
            .role("radio")
            .label(label.clone())
            .h(28.0)
            .px(10.0)
            .gap(6.0)
            .center_y()
            .radius(theme.kit.radius.xs);

        if let Some(m) = mark {
            pill = pill.child(brand_mark_el(m));
        }
        pill = pill.child(
            text(label)
                .font(if active {
                    theme.kit.ty.small_medium
                } else {
                    theme.kit.ty.small
                })
                .color(if active {
                    theme.colors.text
                } else {
                    theme.colors.subtext0
                })
                .single_line(),
        );

        if active {
            pill = pill
                .fill(theme.colors.surface0)
                .border(1.0, theme.colors.mauve.alpha(0.45));
        } else {
            pill = pill.border(1.0, Color::TRANSPARENT);
            if !disabled {
                pill = pill.hover_fill(Color::WHITE.alpha(0.05));
            }
        }

        if disabled {
            pill = pill.opacity(0.5);
        } else {
            let next_id = id.clone();
            let name_owned = agent_name.to_owned();
            pill = pill
                .cursor(Cursor::Pointer)
                .focusable(true)
                .on_press(move |s: &mut AppState| {
                    let obj = ensure_agent_object(s, &name_owned);
                    obj.insert("harness".to_owned(), Value::String(next_id.clone()));
                    s.entity_editor.dirty = true;
                });
        }

        group = group.child(pill);
    }

    group
}

fn agent_form_body(state: &AppState, agent_name: &str, theme: &UsineTheme) -> El {
    let ed = &state.entity_editor;
    let safe_agent = sanitize_key_segment(agent_name);
    let busy = ed.saving;

    let def_harness = default_harness_id(&state.capabilities);
    let def_effort = default_effort(&state.capabilities);
    let current_harness = form_str(&ed.form_value, "harness", &def_harness);
    let current_model = form_str(&ed.form_value, "model", "");
    let current_effort = form_str(&ed.form_value, "effort", &def_effort);
    let current_persona = form_str(&ed.form_value, "persona", STARTER_PERSONA);

    // Model input + dynamic suggestions from configured agents using the same harness
    let model_key = "agent.model".to_owned();
    let model_edit = ed
        .form_inputs
        .get(&model_key)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(current_model.clone()));
    let model_key_edit = model_key.clone();
    let model_key_change = model_key.clone();
    let name_for_model = agent_name.to_owned();

    let model_input = TextInput::new(&model_edit)
        .placeholder("Model identifier accepted by this harness")
        .width(None)
        .invalid(field_problem(state, "model").is_some())
        .read_only(busy)
        .on_edit(move |s: &mut AppState| {
            let cur = form_str(&s.entity_editor.form_value, "model", "");
            s.entity_editor
                .form_inputs
                .entry(model_key_edit.clone())
                .or_insert_with(|| TextEdit::new(cur))
        })
        .on_change(move |s: &mut AppState, _| {
            let val = s.entity_editor.form_input(&model_key_change).text.clone();
            let obj = ensure_agent_object(s, &name_for_model);
            obj.insert("model".to_owned(), Value::String(val));
            s.entity_editor.dirty = true;
        })
        .build(&theme.kit)
        .key(format!("agent-model-input-{safe_agent}"));

    let suggestions = suggested_models_for_harness(state, &current_harness);
    let mut model_control = col().w_full().gap(8.0).child(model_input);
    if !suggestions.is_empty() {
        let mut sug_row = row().w_full().gap(6.0).flex_wrap().center_y().child(
            text("Configured for this harness:")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0),
        );
        for (idx, model_id) in suggestions.into_iter().enumerate() {
            let active = model_id == current_model;
            let chosen = model_id.clone();
            let key_for_click = model_key.clone();
            let name_for_click = agent_name.to_owned();
            let mut chip = row()
                .key(format!("agent-model-sug-{safe_agent}-{idx}"))
                .role("button")
                .label(format!("Use model {model_id}"))
                .h(22.0)
                .px(8.0)
                .center_y()
                .radius(999.0)
                .fill(if active {
                    theme.colors.mauve.alpha(0.18)
                } else {
                    theme.colors.surface0.alpha(0.55)
                })
                .border(
                    1.0,
                    if active {
                        theme.colors.mauve.alpha(0.45)
                    } else {
                        theme.colors.border_subtle
                    },
                )
                .child(
                    text(model_id)
                        .font(theme.mono_sm())
                        .color(if active {
                            theme.colors.mauve
                        } else {
                            theme.colors.subtext1
                        }),
                );
            if busy {
                chip = chip.opacity(0.5);
            } else {
                chip = chip
                    .cursor(Cursor::Pointer)
                    .focusable(true)
                    .hover_fill(theme.colors.mauve.alpha(0.15))
                    .on_press(move |s: &mut AppState| {
                        let obj = ensure_agent_object(s, &name_for_click);
                        obj.insert("model".to_owned(), Value::String(chosen.clone()));
                        s.entity_editor
                            .form_inputs
                            .insert(key_for_click.clone(), TextEdit::new(chosen.clone()));
                        s.entity_editor.dirty = true;
                    });
            }
            sug_row = sug_row.child(chip);
        }
        model_control = model_control.child(sug_row);
    }

    // Effort pills
    let mut effort_opts = available_efforts(&state.capabilities);
    if !current_effort.is_empty() && !effort_opts.iter().any(|(v, _)| v == &current_effort) {
        effort_opts.push((current_effort.clone(), current_effort.clone()));
    }
    let name_for_effort = agent_name.to_owned();
    let effort_pills = choice_pills(
        &format!("agent-effort-{safe_agent}"),
        &effort_opts,
        &current_effort,
        busy,
        move |s: &mut AppState, val: String| {
            let obj = ensure_agent_object(s, &name_for_effort);
            obj.insert("effort".to_owned(), Value::String(val));
            s.entity_editor.dirty = true;
        },
        theme,
    );

    let execution_card = settings_card(
        "Model & execution",
        Some("Choose the harness CLI, model identifier, and reasoning effort for child sessions."),
        None,
        col()
            .w_full()
            .gap(14.0)
            .child(field_block(
                "Harness",
                Some("Coding-agent CLI used to run attempts."),
                field_problem(state, "harness"),
                harness_selector(state, agent_name, &current_harness, busy, theme),
                theme,
            ))
            .child(field_divider(theme))
            .child(field_block(
                "Model",
                Some("Suggestions come from agents already configured for this harness. Any model ID is accepted."),
                field_problem(state, "model"),
                model_control,
                theme,
            ))
            .child(field_divider(theme))
            .child(field_block(
                "Reasoning effort",
                None,
                field_problem(state, "effort"),
                effort_pills,
                theme,
            )),
        theme,
    );

    // Card 2 — Persona Prompt with Preview / Edit Markdown toggle
    let previewing = ed.persona_preview;
    let preview_toggle = Button::new(if previewing {
        "Edit Markdown"
    } else {
        "Preview persona"
    })
    .icon(if previewing {
        &icons::EDIT
    } else {
        &icons::EYE
    })
    .variant(ButtonVariant::Outline)
    .control_size(ControlSize::Small)
    .on_press(|s: &mut AppState| {
        s.entity_editor.persona_preview = !s.entity_editor.persona_preview;
    })
    .build(&theme.kit)
    .key(format!("agent-persona-preview-toggle-{safe_agent}"));

    let persona_key = "agent.persona".to_owned();
    let persona_edit = ed
        .form_inputs
        .get(&persona_key)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(current_persona.clone()));
    let persona_key_edit = persona_key.clone();
    let persona_key_change = persona_key.clone();
    let name_for_persona = agent_name.to_owned();

    let persona_content = if previewing {
        let rendered = if persona_edit.text.trim().is_empty() {
            text("Persona prompt is empty.")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
        } else {
            plain_markdown_el(
                &persona_edit.text,
                &format!("agent-persona-md-{safe_agent}"),
                false,
                false,
                theme,
            )
        };
        col()
            .key(format!("agent-persona-preview-{safe_agent}"))
            .w_full()
            .padding(14.0)
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.crust.alpha(0.55))
            .border(1.0, theme.colors.border_subtle)
            .child(rendered)
    } else {
        let mut persona_col = col().w_full().gap(6.0).child(
            TextArea::new(&persona_edit)
                .placeholder("Standing instructions sent to the agent with every task…")
                .width(None)
                .rows(12)
                .max_height(420.0)
                .return_inserts_newline(true)
                .scroll_bar(true)
                .read_only(busy)
                .on_edit(move |s: &mut AppState| {
                    let cur = form_str(&s.entity_editor.form_value, "persona", STARTER_PERSONA);
                    s.entity_editor
                        .form_inputs
                        .entry(persona_key_edit.clone())
                        .or_insert_with(|| TextEdit::new(cur))
                })
                .on_change(move |s: &mut AppState, _| {
                    let val = s.entity_editor.form_input(&persona_key_change).text.clone();
                    let obj = ensure_agent_object(s, &name_for_persona);
                    obj.insert("persona".to_owned(), Value::String(val));
                    s.entity_editor.dirty = true;
                })
                .build(&theme.kit)
                .key(format!("agent-persona-textarea-{safe_agent}")),
        );
        if let Some(err) = field_problem(state, "persona") {
            persona_col = persona_col.child(
                text(err.to_owned())
                    .role("alert")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.run_failed)
                    .wrap(),
            );
        }
        persona_col
    };

    let persona_card = settings_card(
        "Persona prompt",
        Some("Standing Markdown instructions sent to the agent with every task."),
        Some(preview_toggle),
        persona_content,
        theme,
    );

    col()
        .key(format!("agent-form-body-{safe_agent}"))
        .w_full()
        .gap(16.0)
        .child(execution_card)
        .child(persona_card)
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
        .or_else(|| state.entity_editor.form_value.get("harness").and_then(Value::as_str))
        .unwrap_or("");
    let model = summary
        .map(|a| a.model.as_str())
        .or_else(|| state.entity_editor.form_value.get("model").and_then(Value::as_str))
        .unwrap_or("");
    let effort = summary
        .map(|a| a.effort.as_str())
        .or_else(|| state.entity_editor.form_value.get("effort").and_then(Value::as_str))
        .unwrap_or("");
    let persona = summary
        .map(|a| a.persona.as_str())
        .or_else(|| state.entity_editor.form_value.get("persona").and_then(Value::as_str))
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
                    .border(1.0, theme.colors.mauve.alpha(0.32))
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

// ---------------------------------------------------------------------------
// Public Entrypoints
// ---------------------------------------------------------------------------

/// Renders `Route::Agents`.
pub fn list_view(state: &AppState, theme: &UsineTheme, _overlays: &mut Vec<El>) -> El {
    if state.entity_editor.create_kind.as_deref() == Some("agent") {
        let id = state.entity_editor.identifier.clone();
        let form_body = agent_form_body(state, &id, theme);
        let panel = create_entity_panel(
            state,
            "agent",
            "New agent",
            "Agent name",
            "developer",
            "Lowercase letters, numbers, and hyphens. Stored at agents/<name>.md.",
            form_body,
            |s: &mut AppState| {
                let agent_id = s.entity_editor.identifier.clone();
                let payload =
                    build_agent_json(&s.entity_editor.form_value, &agent_id, &s.capabilities);
                dispatch_entity_save(s, "agent", &agent_id, Some(payload), None);
            },
            |s: &mut AppState| {
                s.entity_editor.reset();
            },
            theme,
        );
        return settings_page("agents-create-scroll", 920.0, panel, theme);
    }

    let valid_agents: &[AgentConfigSummary] = state
        .configuration
        .as_ref()
        .map_or(&[], |cfg| cfg.agents.as_slice());
    let invalid_agents: &[InvalidAgentView] = state
        .configuration
        .as_ref()
        .map_or(&[], |cfg| cfg.invalid_agents.as_slice());

    let subtitle = agent_counts_subtitle(valid_agents.len(), invalid_agents.len());
    let new_btn = state.is_admin().then(|| {
        Button::new("New agent")
            .icon(&icons::PLUS)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| {
                let seeded = seed_new_agent_value(&s.capabilities);
                s.entity_editor.start_create("agent", None, None);
                s.entity_editor.form_value = seeded;
            })
            .build(&theme.kit)
            .key("agents-new-button")
    });

    let mut content = col()
        .key("agents-list-content")
        .w_full()
        .gap(16.0)
        .child(settings_page_header(
            "Agents",
            Some(&subtitle),
            new_btn,
            theme,
        ));

    if !invalid_agents.is_empty() {
        content = content.child(invalid_agents_alert_card(invalid_agents, theme));
    }

    if valid_agents.is_empty() && invalid_agents.is_empty() {
        let empty_action = state.is_admin().then(|| {
            Button::new("New agent")
                .icon(&icons::PLUS)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| {
                    let seeded = seed_new_agent_value(&s.capabilities);
                    s.entity_editor.start_create("agent", None, None);
                    s.entity_editor.form_value = seeded;
                })
                .build(&theme.kit)
                .key("agents-empty-new-button")
        });
        content = content.child(empty_state(
            &icons::ROBOT,
            "No agents configured",
            "An agent sets the harness, model, effort, and standing instructions used by runs.",
            empty_action,
            theme,
        ));
    } else if !valid_agents.is_empty() {
        content = content.child(agents_table_card(state, valid_agents, theme));
    }

    settings_page("agents-list-scroll", 1120.0, content, theme)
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

    let editor = entity_editor_shell(
        state,
        &cfg,
        Some(read_body),
        form_body,
        move |s: &mut AppState| {
            let payload =
                build_agent_json(&s.entity_editor.form_value, &agent_for_save, &s.capabilities);
            dispatch_entity_save(s, "agent", &agent_for_save, Some(payload), None);
        },
        theme,
    );

    let mut body = col()
        .key(format!("agent-detail-content-{safe_agent}"))
        .w_full()
        .gap(20.0);

    if let Some(inv) = invalid
        && summary.is_none()
    {
        body = body.child(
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

    body = body.child(editor);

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

    settings_page(&format!("agent-detail-scroll-{agent}"), 960.0, body, theme)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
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
    fn agents_new_button_seeds_dynamic_harness_and_effort_for_create_wizard() {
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
        assert_eq!(
            rt.state.entity_editor.form_value["harness"],
            json!("harness-alpha")
        );
        assert_eq!(rt.state.entity_editor.form_value["effort"], json!("medium"));
        assert!(rt.find("create-entity-step-name-agent").is_some());
    }
}
