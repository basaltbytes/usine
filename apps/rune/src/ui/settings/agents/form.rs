use super::{
    STARTER_PERSONA, available_efforts, available_harnesses, default_effort, default_harness_id,
    ensure_agent_object, form_str, suggested_models_for_harness,
};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{brand_mark_el, compact_empty_state, surface_card};
use crate::ui::markdown::{plain_markdown_el, sanitize_key_segment};
use crate::ui::settings::editor::{
    FormSection, choice_pills, field_block, field_problem, settings_card,
};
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
    let safe_agent = sanitize_key_segment(agent_name);
    let mut options = available_harnesses(&state.capabilities);
    if !selected.trim().is_empty() && !options.iter().any(|(id, _)| id == selected) {
        options.push((selected.to_owned(), selected.to_owned()));
    }

    if options.is_empty() {
        return compact_empty_state("No harnesses reported by server capabilities yet.", theme);
    }

    let mut group = surface_card(row(), theme)
        .key(format!("agent-harness-picker-{safe_agent}"))
        .role("radiogroup")
        .shrink_by(0.0)
        .padding(2.0)
        .gap(2.0)
        .center_y()
        .flex_wrap();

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
            .checked(active)
            .h(28.0)
            .px(8.0)
            .gap(6.0)
            .center_y()
            .radius(theme.kit.radius.xs);

        if let Some(m) = mark {
            pill = pill.child(brand_mark_el(m, theme));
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
                    theme.colors.text_muted
                })
                .single_line(),
        );

        if active {
            pill = pill
                .fill(theme.colors.surface)
                .border(1.0, tone_border(theme.colors.accent));
        } else if !disabled {
            pill = pill.hover_fill(theme.colors.hover_subtle);
        }

        if disabled {
            pill = pill.opacity(0.5);
        } else {
            let next_id = id.clone();
            let name_owned = agent_name.to_owned();
            pill =
                pill.cursor(Cursor::Pointer)
                    .focusable(true)
                    .on_press(move |s: &mut AppState| {
                        let obj = ensure_agent_object(s, &name_owned);
                        obj.insert("harness".to_owned(), Value::String(next_id.clone()));
                        s.entity_editor.changed();
                    });
        }

        group = group.child(pill);
    }

    group
}

pub(super) fn execution_section(
    state: &AppState,
    agent_name: &str,
    theme: &UsineTheme,
) -> FormSection {
    let ed = &state.entity_editor;
    let safe_agent = sanitize_key_segment(agent_name);
    let busy = ed.saving;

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
            let mut chip = row()
                .key(format!("agent-model-sug-{safe_agent}-{idx}"))
                .role("button")
                .label(format!("Use model {model_id}"))
                .h(22.0)
                .px(8.0)
                .center_y()
                .radius(999.0)
                .fill(if active {
                    theme.colors.accent.alpha(0.18)
                } else {
                    theme.colors.surface.alpha(0.55)
                })
                .border(
                    1.0,
                    if active {
                        tone_border(theme.colors.accent)
                    } else {
                        theme.colors.border_subtle
                    },
                )
                .child(text(model_id).font(theme.mono_sm()).color(if active {
                    theme.colors.accent
                } else {
                    theme.colors.text_secondary
                }));
            if busy {
                chip = chip.opacity(0.5);
            } else {
                chip = chip
                    .cursor(Cursor::Pointer)
                    .focusable(true)
                    .hover_fill(theme.colors.accent.alpha(0.15))
                    .on_press(move |s: &mut AppState| {
                        let obj = ensure_agent_object(s, &name_for_click);
                        obj.insert("model".to_owned(), Value::String(chosen.clone()));
                        s.entity_editor
                            .form_inputs
                            .insert(key_for_click.clone(), TextEdit::new(chosen.clone()));
                        s.entity_editor.changed();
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
            s.entity_editor.changed();
        },
        theme,
    );

    FormSection::new(
        "Model & execution",
        vec![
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
                None,
                field_problem(state, "effort"),
                effort_pills,
                theme,
            ),
        ],
    )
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
        .read_only(state.entity_editor.saving)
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
            .color(theme.colors.text_faint)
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
            .color(theme.colors.run_failed)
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
