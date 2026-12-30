use super::{
    STARTER_PERSONA, available_harnesses, default_effort, default_harness_id, ensure_agent_object,
    form_str, suggested_models_for_harness,
};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    Checkbox, INSPECTOR_PILL_MAX_W, Pill, SegmentedControl, brand_mark_el, compact_empty_state,
    surface_card,
};
use crate::ui::markdown::{plain_markdown_el, sanitize_key_segment};
use crate::ui::settings::editor::{FormSection, field_block, field_problem, settings_card};
use crate::ui::settings::effort::{EFFORT_HINT, EffortControl, effort_control};
use rune::{Cursor, El, Icon, TextEdit, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, TextArea, TextInput,
};
use serde_json::Value;

const PERSONA_INPUT: &str = "agent.persona";
/// Rows an empty prompt keeps clickable.
const DOCUMENT_ROWS: usize = 14;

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
    let mut options = available_harnesses(&state.capabilities);
    if !selected.trim().is_empty() && !options.iter().any(|(id, _)| id == selected) {
        options.push((selected.to_owned(), selected.to_owned()));
    }

    if options.is_empty() {
        return compact_empty_state("No harnesses reported by server capabilities yet.", theme);
    }

    let name = agent_name.to_owned();
    let key = format!("agent-harness-picker-{}", sanitize_key_segment(agent_name));
    SegmentedControl::new(key, "Harness", options, selected)
        .marks(|id| {
            let mark = state.capabilities.harness(id)?.mark.as_ref()?;
            Some(brand_mark_el(mark, theme))
        })
        .disabled(disabled)
        .on_pick(move |s, id, _| {
            ensure_agent_object(s, &name).insert("harness".to_owned(), Value::String(id));
            s.entity_editor.changed();
        })
        .build(theme)
}

fn selected_workers(value: &Value) -> Vec<String> {
    value
        .get("workers")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|name| !name.is_empty())
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn workers_control(
    state: &AppState,
    agent_name: &str,
    busy: bool,
    theme: &UsineTheme,
) -> Option<El> {
    let selected = selected_workers(&state.entity_editor.form_value);
    let mut choices: Vec<String> = state
        .configuration
        .as_ref()
        .map(|cfg| cfg.workers.iter().map(|w| w.name.clone()).collect())
        .unwrap_or_default();
    for worker in &selected {
        if !choices.iter().any(|existing| existing == worker) {
            choices.push(worker.clone());
        }
    }
    if choices.is_empty() {
        return None;
    }

    let safe_agent = sanitize_key_segment(agent_name);
    let mut list = col().w_full().gap(6.0);
    for worker in choices {
        let checked = selected.iter().any(|entry| entry == &worker);
        let name = agent_name.to_owned();
        let worker_c = worker.clone();
        list = list.child(
            Checkbox::new(worker.clone(), checked)
                .disabled(busy)
                .on_toggle(move |s: &mut AppState| {
                    let mut next = selected_workers(&s.entity_editor.form_value);
                    if let Some(pos) = next.iter().position(|entry| entry == &worker_c) {
                        next.remove(pos);
                    } else {
                        next.push(worker_c.clone());
                    }
                    let obj = ensure_agent_object(s, &name);
                    if next.is_empty() {
                        obj.remove("workers");
                    } else {
                        obj.insert(
                            "workers".to_owned(),
                            Value::Array(next.into_iter().map(Value::String).collect()),
                        );
                    }
                    s.entity_editor.changed();
                })
                .build(theme)
                .key(format!(
                    "agent-worker-{safe_agent}-{}",
                    sanitize_key_segment(&worker)
                )),
        );
    }
    Some(list)
}

pub(super) fn execution_section(
    state: &AppState,
    agent_name: &str,
    theme: &UsineTheme,
) -> FormSection {
    let ed = &state.entity_editor;
    let safe_agent = sanitize_key_segment(agent_name);
    let busy = ed.is_writing();

    let def_harness = default_harness_id(&state.capabilities);
    let def_effort = default_effort(&state.capabilities);
    let current_harness = form_str(&ed.form_value, "harness", &def_harness);
    let current_model = form_str(&ed.form_value, "model", "");
    let current_effort = form_str(&ed.form_value, "effort", &def_effort);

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
            s.entity_editor.changed();
        })
        .build(&theme.kit)
        .key(format!("agent-model-input-{safe_agent}"));

    let suggestions = suggested_models_for_harness(state, &current_harness);
    let mut model_control = col().w_full().gap(8.0).child(model_input);
    if !suggestions.is_empty() {
        let mut sug_row = row().w_full().gap(6.0).flex_wrap().center_y();
        for (idx, model_id) in suggestions.into_iter().enumerate() {
            let active = model_id == current_model;
            let chosen = model_id.clone();
            let key_for_click = model_key.clone();
            let name_for_click = agent_name.to_owned();
            let mut chip = Pill::choice(model_id.clone(), active, theme)
                .max_w(INSPECTOR_PILL_MAX_W)
                .build(theme)
                .key(format!("agent-model-sug-{safe_agent}-{idx}"))
                .role("button")
                .label(format!("Use model {model_id}"));
            if busy {
                chip = chip.opacity(0.5);
            } else {
                chip = chip.cursor(Cursor::Pointer).focusable(true).on_press(
                    move |s: &mut AppState| {
                        let obj = ensure_agent_object(s, &name_for_click);
                        obj.insert("model".to_owned(), Value::String(chosen.clone()));
                        s.entity_editor
                            .form_inputs
                            .insert(key_for_click.clone(), TextEdit::new(chosen.clone()));
                        s.entity_editor.changed();
                    },
                );
            }
            sug_row = sug_row.child(chip);
        }
        model_control = model_control.child(sug_row);
    }

    let name_for_effort = agent_name.to_owned();
    let effort = effort_control(
        state,
        EffortControl {
            pills_key: &format!("agent-effort-{safe_agent}"),
            field_key: &format!("agent-effort-input-{safe_agent}"),
            input_key: "agent.effort",
            label: "Reasoning effort",
            current: &current_effort,
            invalid: field_problem(state, "effort").is_some(),
            disabled: busy,
        },
        move |s: &mut AppState, value: String| {
            ensure_agent_object(s, &name_for_effort)
                .insert("effort".to_owned(), Value::String(value));
        },
        theme,
    );

    let mut fields = vec![
        field_block(
            "Harness",
            None,
            field_problem(state, "harness"),
            harness_selector(state, agent_name, &current_harness, busy, theme),
            theme,
        ),
        field_block(
            "Model",
            None,
            field_problem(state, "model"),
            model_control,
            theme,
        ),
        field_block(
            "Reasoning effort",
            Some(EFFORT_HINT),
            field_problem(state, "effort"),
            effort,
            theme,
        ),
    ];
    if let Some(workers) = workers_control(state, agent_name, busy, theme) {
        fields.push(field_block(
            "Workers",
            Some("Unchecked = any worker that the loop allows."),
            field_problem(state, "workers"),
            workers,
            theme,
        ));
    }

    FormSection::new("Model & execution", fields)
}

fn persona_draft(state: &AppState) -> TextEdit {
    let ed = &state.entity_editor;
    ed.form_inputs
        .get(PERSONA_INPUT)
        .cloned()
        .unwrap_or_else(|| TextEdit::new(form_str(&ed.form_value, "persona", STARTER_PERSONA)))
}

fn persona_editor(state: &AppState, agent_name: &str) -> TextArea {
    let name = agent_name.to_owned();
    TextArea::new(&persona_draft(state))
        .label("Persona prompt")
        .placeholder("Standing instructions sent to the agent with every task…")
        .width(None)
        .return_inserts_newline(true)
        .read_only(state.entity_editor.is_writing())
        .on_edit(|s: &mut AppState| {
            let cur = form_str(&s.entity_editor.form_value, "persona", STARTER_PERSONA);
            s.entity_editor
                .form_inputs
                .entry(PERSONA_INPUT.to_owned())
                .or_insert_with(|| TextEdit::new(cur))
        })
        .on_change(move |s: &mut AppState, _| {
            let val = s.entity_editor.form_input(PERSONA_INPUT).text.clone();
            let obj = ensure_agent_object(s, &name);
            obj.insert("persona".to_owned(), Value::String(val));
            s.entity_editor.changed();
        })
}

fn persona_preview(state: &AppState, safe_agent: &str, theme: &UsineTheme) -> El {
    let draft = persona_draft(state);
    let rendered = if draft.text.trim().is_empty() {
        text("Persona prompt is empty.")
            .font(theme.kit.ty.small)
            .color(theme.detail_ink)
    } else {
        plain_markdown_el(
            &draft.text,
            &format!("agent-persona-md-{safe_agent}"),
            false,
            false,
            theme,
        )
    };
    col()
        .key(format!("agent-persona-preview-{safe_agent}"))
        .w_full()
        .child(rendered)
}

fn persona_problem(state: &AppState, theme: &UsineTheme) -> Option<El> {
    field_problem(state, "persona").map(|err| {
        text(err.to_owned())
            .role("alert")
            .font(theme.kit.ty.small_medium)
            .color(theme.ink(theme.colors.run_failed))
            .wrap_anywhere()
    })
}

/// The persona prompt as the page itself: it grows with its text, and the page scrolls.
pub(super) fn persona_document(state: &AppState, agent_name: &str, theme: &UsineTheme) -> El {
    let safe_agent = sanitize_key_segment(agent_name);
    let content = if state.entity_editor.persona_preview {
        persona_preview(state, &safe_agent, theme)
    } else {
        persona_editor(state, agent_name)
            .plain()
            .rows(DOCUMENT_ROWS)
            .build(&theme.document_kit())
            .key(format!("agent-persona-textarea-{safe_agent}"))
    };
    col()
        .w_full()
        .gap(6.0)
        .children(persona_problem(state, theme))
        .child(content)
}

pub(super) fn persona_preview_toggle(state: &AppState, agent_name: &str, theme: &UsineTheme) -> El {
    let (label, glyph) = preview_action(state);
    IconButton::new(glyph)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .label(label)
        .help(label)
        .on_press(toggle_preview)
        .build(&theme.kit)
        .key(format!(
            "agent-persona-preview-toggle-{}",
            sanitize_key_segment(agent_name)
        ))
}

fn preview_action(state: &AppState) -> (&'static str, &'static Icon) {
    if state.entity_editor.persona_preview {
        ("Edit Markdown", &icons::EDIT)
    } else {
        ("Preview persona", &icons::EYE)
    }
}

fn toggle_preview(state: &mut AppState) {
    state.entity_editor.persona_preview = !state.entity_editor.persona_preview;
}

/// The form for a new agent, which has no inspector yet.
pub(super) fn agent_form_body(state: &AppState, agent_name: &str, theme: &UsineTheme) -> El {
    let safe_agent = sanitize_key_segment(agent_name);
    let (label, glyph) = preview_action(state);
    let preview_toggle = Button::new(label)
        .icon(glyph)
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .on_press(toggle_preview)
        .build(&theme.kit)
        .key(format!("agent-persona-preview-toggle-{safe_agent}"));
    let content = if state.entity_editor.persona_preview {
        surface_card(persona_preview(state, &safe_agent, theme), theme).padding(16.0)
    } else {
        persona_editor(state, agent_name)
            .rows(12)
            .max_height(420.0)
            .scroll_bar_styled(theme.scroll_bar())
            .build(&theme.kit)
            .key(format!("agent-persona-textarea-{safe_agent}"))
    };
    col()
        .key(format!("agent-form-body-{safe_agent}"))
        .w_full()
        .gap(20.0)
        .child(execution_section(state, agent_name, theme).card(theme))
        .child(settings_card(
            "Persona prompt",
            None,
            Some(preview_toggle),
            col()
                .w_full()
                .gap(6.0)
                .child(content)
                .children(persona_problem(state, theme)),
            theme,
        ))
}
