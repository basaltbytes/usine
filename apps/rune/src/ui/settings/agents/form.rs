use super::{
    STARTER_PERSONA, available_efforts, available_harnesses, default_effort, default_harness_id,
    ensure_agent_object, form_str, suggested_models_for_harness,
};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::brand_mark_el;
use crate::ui::markdown::{plain_markdown_el, sanitize_key_segment};
use crate::ui::settings::editor::{
    choice_pills, field_block, field_divider, field_problem, settings_card,
};
use rune::{Color, Cursor, El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, TextArea, TextInput};
use serde_json::Value;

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

pub(super) fn agent_form_body(state: &AppState, agent_name: &str, theme: &UsineTheme) -> El {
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
