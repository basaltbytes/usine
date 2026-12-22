//! Triggers section for `LoopDrawer`.

mod streams;

use rune::{Cursor, El, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, TextInput};
use serde_json::Value;
use usine_rune_core::api::types::ConfigProblem;
use usine_rune_core::flow::{
    FlowLabel, FlowLoop, LabelSlot, ProblemPlace, TriggerLabelKey, can_remove_start_label,
    label_choices, label_edit, problem_place, same_label,
};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::surface_card;
use crate::ui::loops::fields::{field_button, payload_field_picker, picker_shortcut};
use crate::ui::loops::nodes::lifted_accent_color;
use crate::ui::loops::state::{
    FlowSceneData, PayloadPickerTarget, edit_loop_field_and_check, edit_loop_labels_and_check,
};

pub fn field_problems(problems: &[ConfigProblem], field: &str) -> Vec<String> {
    problems
        .iter()
        .filter(|p| matches!(problem_place(p), ProblemPlace::Field(ref f) if f == field))
        .map(|p| p.message.clone())
        .collect()
}

pub fn problems_list_el(messages: &[String], theme: &UsineTheme) -> Option<El> {
    if messages.is_empty() {
        return None;
    }
    let mut c = col().w_full().gap(4.0);
    for msg in messages {
        c = c.child(
            row()
                .w_full()
                .gap(4.0)
                .child(icon(&icons::ALERT, 12.0).color(theme.colors.run_failed))
                .child(
                    text(msg.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.run_failed)
                        .wrap_anywhere()
                        .shrink(),
                ),
        );
    }
    Some(c)
}

/// Section 1: Triggers (`Runs on`, `Starts on items with`, `Skips items with`, `Condition (CEL)`).
pub fn triggers_section(
    state: &AppState,
    flow: &FlowLoop,
    scene: &FlowSceneData,
    problems: &[ConfigProblem],
    theme: &UsineTheme,
) -> El {
    let (stream_seg, labels) = streams::controls(state, flow, theme);
    let choices = label_choices(
        &scene.effective_declared_names,
        &[&flow.label, &flow.without],
    );

    let starts_el = trigger_label_chips(
        state,
        flow,
        "Starts on items with",
        TriggerLabelKey::Label,
        &flow.label,
        &choices,
        can_remove_start_label(flow),
        &scene.labels,
        theme,
    );
    let skips_el = trigger_label_chips(
        state,
        flow,
        "Skips items with",
        TriggerLabelKey::Without,
        &flow.without,
        &choices,
        true,
        &scene.labels,
        theme,
    );

    let cond_label = if flow.label.is_empty() {
        "Condition (CEL)"
    } else {
        "Condition (CEL), optional"
    };
    let cond_probs = field_problems(problems, "condition");
    let trig_probs = field_problems(problems, "trigger");
    let loop_id_cond = flow.id.clone();
    let cond_input = TextInput::new(&state.loops_ui.condition_edit)
        .placeholder(r#"e.g. item.state == "OPEN""#)
        .width(None)
        .invalid(!cond_probs.is_empty())
        .on_edit(|s: &mut AppState| &mut s.loops_ui.condition_edit)
        .on_change(move |s: &mut AppState, _| {
            let text_val = s.loops_ui.condition_edit.text.trim().to_owned();
            let next = (!text_val.is_empty()).then_some(Value::String(text_val));
            edit_loop_field_and_check(s, &loop_id_cond, "trigger.if", next);
        })
        .build(&theme.kit)
        .on_key_preview(picker_shortcut(PayloadPickerTarget::Condition))
        .key("drawer-condition-input");

    let picker_open = state.loops_ui.payload_picker_open == Some(PayloadPickerTarget::Condition);
    let mut cond_block = col()
        .w_full()
        .gap(4.0)
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .child(
                    text(cond_label)
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_secondary),
                )
                .child(
                    field_button(state, PayloadPickerTarget::Condition, "Fields", theme)
                        .key("drawer-condition-fields-btn"),
                ),
        )
        .child(cond_input);
    if picker_open {
        cond_block = cond_block.child(payload_field_picker(
            state,
            flow,
            PayloadPickerTarget::Condition,
            theme,
        ));
    }
    if let Some(err) = problems_list_el(&cond_probs, theme) {
        cond_block = cond_block.child(err);
    }

    let mut sec = col()
        .w_full()
        .gap(12.0)
        .child(
            col()
                .w_full()
                .gap(4.0)
                .child(
                    text("Runs on")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text_secondary),
                )
                .child(stream_seg),
        )
        .children(labels.then_some(starts_el))
        .children(labels.then_some(skips_el))
        .child(cond_block);

    if let Some(err) = problems_list_el(&trig_probs, theme) {
        sec = sec.child(err);
    }
    sec
}

#[allow(clippy::too_many_arguments)]
fn trigger_label_chips(
    state: &AppState,
    flow: &FlowLoop,
    title: &str,
    key: TriggerLabelKey,
    current: &[String],
    choices: &[String],
    removable: bool,
    all_labels: &[FlowLabel],
    theme: &UsineTheme,
) -> El {
    let picker_open = state.loops_ui.trigger_add_picker == Some(key);
    let slug = match key {
        TriggerLabelKey::Label => "start",
        TriggerLabelKey::Without => "without",
    };

    let mut chips = row().w_full().gap(4.0).flex_wrap().center_y();
    for name in current {
        let accent = all_labels
            .iter()
            .find(|l| same_label(&l.name, name))
            .map(|l| lifted_accent_color(&l.accent_hex))
            .unwrap_or(theme.colors.text_secondary);
        let mut chip = row()
            .key(format!("drawer-trig-{slug}-{name}"))
            .h(22.0)
            .pl(6.0)
            .pr(if removable { 4.0 } else { 7.0 })
            .gap(4.0)
            .center_y()
            .radius(999.0)
            .fill(accent.alpha(0.12))
            .border(1.0, theme.colors.border_strong)
            .child(
                text(name.clone())
                    .font(theme.kit.ty.small_medium)
                    .color(accent),
            );
        if removable {
            let loop_id = flow.id.clone();
            let name_c = name.clone();
            chip = chip.child(
                row()
                    .key(format!("drawer-trig-{slug}-rm-{name}"))
                    .role("button")
                    .label(format!("Remove label {name}"))
                    .size(16.0, 16.0)
                    .center()
                    .radius(theme.kit.radius.md)
                    .hover(theme.colors.surface_hover)
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        edit_loop_labels_and_check(
                            s,
                            &loop_id,
                            label_edit(LabelSlot::Trigger(key), name_c.clone(), false),
                        );
                    })
                    .child(
                        icon(&icons::CLOSE, 10.0)
                            .color(theme.colors.text_muted)
                            .a11y_hidden(),
                    ),
            );
        }
        chips = chips.child(chip);
    }

    if !choices.is_empty() {
        chips = chips.child(
            Button::new("Add label")
                .icon(&icons::PLUS)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    if s.loops_ui.trigger_add_picker == Some(key) {
                        s.loops_ui.trigger_add_picker = None;
                    } else {
                        s.loops_ui.trigger_add_picker = Some(key);
                    }
                })
                .build(&theme.kit)
                .key(format!("drawer-trig-{slug}-add-btn")),
        );
    } else if current.is_empty() {
        chips = chips.child(
            text("None")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_faint),
        );
    }

    let mut out = col()
        .w_full()
        .gap(4.0)
        .child(
            text(title.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_secondary),
        )
        .child(chips);

    if picker_open && !choices.is_empty() {
        let mut pick_row = surface_card(row(), theme)
            .w_full()
            .padding(6.0)
            .gap(4.0)
            .flex_wrap();
        for choice in choices {
            let loop_id = flow.id.clone();
            let choice_c = choice.clone();
            let accent = all_labels
                .iter()
                .find(|l| same_label(&l.name, choice))
                .map(|l| lifted_accent_color(&l.accent_hex))
                .unwrap_or(theme.colors.text_secondary);
            pick_row = pick_row.child(
                row()
                    .key(format!("drawer-trig-{slug}-pick-{choice}"))
                    .h(22.0)
                    .px(6.0)
                    .gap(4.0)
                    .center_y()
                    .radius(theme.kit.radius.sm)
                    .fill(theme.colors.surface)
                    .hover(theme.colors.surface_hover)
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        edit_loop_labels_and_check(
                            s,
                            &loop_id,
                            label_edit(LabelSlot::Trigger(key), choice_c.clone(), true),
                        );
                        s.loops_ui.trigger_add_picker = None;
                    })
                    .child(el().size(6.0, 6.0).radius(999.0).fill(accent))
                    .child(
                        text(choice.clone())
                            .font(theme.kit.ty.small)
                            .color(theme.colors.text),
                    ),
            );
        }
        out = out.child(pick_row);
    }

    out
}
