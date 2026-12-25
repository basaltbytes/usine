//! Searchable stream fields for the loop drawer and project label form.

use std::{borrow::Cow, rc::Rc};

use rune::{
    Chord, ChordKey, ChordMod, Cursor, El, GrowthSpec, KeyEvent, ScrollSpec, TextEdit, Tx, col,
    row, text,
};
use rune_kit::{Button, ButtonVariant, ControlSize, ScrollBar, TextInput};
use serde_json::Value;
use usine_rune_core::api::types::StreamCapabilityView;
use usine_rune_core::flow::{FlowLoop, insert_payload_field, payload_groups};

use super::state::{PayloadPickerTarget, edit_loop_field_and_check};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{compact_empty_state, loading_skeleton_row, surface_card};

fn open_picker(state: &mut AppState, target: PayloadPickerTarget) {
    let ui = &mut state.loops_ui;
    if target == PayloadPickerTarget::Prompt {
        ui.prompt_editing = true;
    }
    ui.payload_picker_open = Some(target);
    ui.payload_filter_edit = TextEdit::default();
}

pub(super) fn picker_shortcut(
    target: PayloadPickerTarget,
) -> impl Fn(&mut AppState, &KeyEvent, &mut Tx) -> bool {
    const FIELDS: Chord = Chord::new(ChordKey::Char(' ')).with(ChordMod::Ctrl);
    move |state, event, tx| {
        if !FIELDS.matches_tx(event, tx) {
            return false;
        }
        open_picker(state, target);
        tx.scroll_into_view("payload-field-picker");
        true
    }
}

pub(super) fn priority_value(base: &Value, text: &str) -> Value {
    let trimmed = text.trim();
    let value = (!trimmed.is_empty()).then(|| {
        trimmed
            .parse::<i64>()
            .map(Value::from)
            .unwrap_or_else(|_| Value::from(trimmed))
    });
    usine_rune_core::flow::model::encode_option(base, value)
}

/// Returns a loop's `priority`, an integer or a CEL expression, as text.
pub(super) fn priority_text(priority: Option<&Value>) -> String {
    match priority {
        None => String::new(),
        Some(Value::String(expression)) => expression.clone(),
        Some(other) => other.to_string(),
    }
}

pub(super) fn field_button(
    state: &AppState,
    target: PayloadPickerTarget,
    label: &'static str,
    theme: &UsineTheme,
) -> El {
    Button::new(label)
        .icon(&icons::CODE)
        .variant(if state.loops_ui.payload_picker_open == Some(target) {
            ButtonVariant::Neutral
        } else {
            ButtonVariant::GhostMuted
        })
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut AppState| {
            if s.loops_ui.payload_picker_open == Some(target) {
                s.loops_ui.payload_picker_open = None;
            } else {
                open_picker(s, target);
            }
        })
        .build(&theme.kit)
}

pub(super) fn payload_field_picker(
    state: &AppState,
    flow: &FlowLoop,
    target: PayloadPickerTarget,
    theme: &UsineTheme,
) -> El {
    let stream = flow.stream.capability(&state.capabilities);
    let loop_id = flow.id.clone();
    let priority = flow.raw["priority"].clone();
    picker(state, stream, theme, move |s, tx, field| {
        let ui = &mut s.loops_ui;
        ui.payload_picker_open = None;
        let (edit, path) = match target {
            PayloadPickerTarget::Priority => (&mut ui.priority_edit, "priority"),
            PayloadPickerTarget::Condition => (&mut ui.condition_edit, "trigger.if"),
            PayloadPickerTarget::Prompt => (&mut ui.prompt_edit, "body"),
            PayloadPickerTarget::Approval => (&mut ui.approval_cel_edit, "approval"),
            PayloadPickerTarget::Selector => {
                tx.copy(field);
                return;
            }
        };
        let (next, cursor) = insert_payload_field(
            &edit.text,
            edit.focus,
            field,
            target == PayloadPickerTarget::Prompt,
        );
        edit.text = next.clone();
        edit.set_caret(cursor);
        let value = if target == PayloadPickerTarget::Priority {
            priority_value(&priority, &next)
        } else {
            Value::String(next)
        };
        edit_loop_field_and_check(s, &loop_id, path, Some(value));
    })
}

enum FieldRow {
    Heading(String),
    Path(String),
}

pub(super) fn picker(
    state: &AppState,
    stream: Option<&StreamCapabilityView>,
    theme: &UsineTheme,
    choose: impl Fn(&mut AppState, &mut Tx, &str) + Clone + 'static,
) -> El {
    let Some(environment) = stream.and_then(|s| s.environment.as_ref()) else {
        return if state.capabilities.streams.is_empty() {
            col()
                .key("payload-field-status")
                .gap(6.0)
                .child(
                    text("Loading fields…")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted),
                )
                .child(loading_skeleton_row(1, theme))
        } else {
            compact_empty_state("No fields available for this stream.", theme)
                .key("payload-field-status")
        };
    };
    let filter = &state.loops_ui.payload_filter_edit;
    let query = filter.text.trim().to_ascii_lowercase();
    let mut rows = Vec::new();
    for group in payload_groups(environment) {
        let mut fields = group
            .fields
            .into_iter()
            .filter(|path| query.is_empty() || path.to_ascii_lowercase().contains(&query))
            .peekable();
        if fields.peek().is_some() {
            rows.push(FieldRow::Heading(group.heading));
            rows.extend(fields.map(FieldRow::Path));
        }
    }

    let search = TextInput::new(filter)
        .placeholder("Search payload fields…")
        .leading_icon(&icons::SEARCH)
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.loops_ui.payload_filter_edit)
        .build(&theme.kit)
        .key("payload-field-search");

    let panel = surface_card(col(), theme)
        .key("payload-field-picker")
        .w_full()
        .padding(8.0)
        .gap(6.0)
        .child(search);
    if rows.is_empty() {
        return panel.child(
            compact_empty_state("No matching field.", theme)
                .px(6.0)
                .py(8.0),
        );
    }

    let rows = Rc::new(rows);
    let keys = Rc::clone(&rows);
    let list = col()
        .w_full()
        .growth(GrowthSpec::default())
        .virtual_rows_version((state.capabilities_revision, stream.map(|s| &s.name), &query))
        .virtual_rows(
            rows.len(),
            26.0,
            move |_: &AppState, i| {
                Cow::Owned(match &keys[i] {
                    FieldRow::Heading(name) => format!("payload-heading-{name}"),
                    FieldRow::Path(path) => format!("payload-field-{path}"),
                })
            },
            move |s: &AppState, i| {
                let theme = &s.theme;
                match &rows[i] {
                    FieldRow::Heading(name) => text(name.clone())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_secondary)
                        .px(6.0)
                        .py(4.0),
                    FieldRow::Path(path) => {
                        let field = path.clone();
                        let choose = choose.clone();
                        row()
                            .w_full()
                            .px(8.0)
                            .py(4.0)
                            .role("button")
                            .label(path.clone())
                            .radius(theme.kit.radius.xs)
                            .hover(theme.colors.surface)
                            .cursor(Cursor::Pointer)
                            .on_press_tx(move |s, tx| choose(s, tx, &field))
                            .child(
                                text(path.clone())
                                    .font(theme.mono_sm())
                                    .color(theme.colors.accent)
                                    .wrap()
                                    .shrink(),
                            )
                    }
                }
            },
        );
    panel.child(
        col()
            .w_full()
            .max_h(180.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(list)
            .scroll_bar_styled(theme.scroll_bar()),
    )
}
