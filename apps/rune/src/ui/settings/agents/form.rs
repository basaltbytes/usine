use super::{
    STARTER_PERSONA, available_harnesses, configured_models, default_harness_id,
    ensure_agent_object, form_str,
};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    Checkbox, SegmentedControl, brand_mark_el, compact_empty_state, surface_card,
};
use crate::ui::markdown::{plain_markdown_el, sanitize_key_segment};
use crate::ui::settings::brain::{BrainField, BrainForm};
use crate::ui::settings::editor::{FormSection, field_block, field_problem, settings_card};
use rune::{El, Icon, TextEdit, col, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, TextArea};
use serde_json::Value;

const PERSONA_INPUT: &str = "agent.persona";
/// Rows an empty prompt keeps clickable.
const DOCUMENT_ROWS: usize = 14;

// ---------------------------------------------------------------------------
// Detail Form & Read Views
// ---------------------------------------------------------------------------

fn brain_form(agent_name: &str) -> BrainForm {
    let name = agent_name.to_owned();
    BrainForm::agent(agent_name, move |s| {
        ensure_agent_object(s, &name);
    })
}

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

    let form = brain_form(agent_name);
    let key = format!("agent-harness-picker-{}", sanitize_key_segment(agent_name));
    SegmentedControl::new(key, "Harness", options, selected)
        .marks(|id| {
            let mark = state.capabilities.harness(id)?.mark.as_ref()?;
            Some(brand_mark_el(mark, theme))
        })
        // The catalog decides whether the model stays.
        .disabled(disabled || state.model_catalog_pending)
        .on_pick(move |s, id, _| form.pick_harness(s, id))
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

/// Shows the list of the agent's model while it is open.
pub(super) fn mount_models(state: &AppState, agent_name: &str, overlays: &mut Vec<El>) {
    let harness = current_harness(state);
    let models = configured_models(state, &harness);
    brain_form(agent_name).mount_models(state, &harness, &models, overlays);
}

fn current_harness(state: &AppState) -> String {
    let default = default_harness_id(&state.capabilities);
    form_str(&state.entity_editor.form_value, "harness", &default)
}

pub(super) fn execution_section(
    state: &AppState,
    agent_name: &str,
    theme: &UsineTheme,
) -> FormSection {
    let ed = &state.entity_editor;
    let busy = ed.is_writing();

    let current_harness = current_harness(state);
    let form = brain_form(agent_name);
    let models = configured_models(state, &current_harness);
    let model = form.model_control(state, &current_harness, &models, busy, theme);
    let effort = form.effort_control(state, &current_harness, "Reasoning effort", busy, theme);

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
            form.problem(state, BrainField::Model),
            model,
            theme,
        ),
        field_block(
            "Reasoning effort",
            None,
            form.problem(state, BrainField::Effort),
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
