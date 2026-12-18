//! Triggers section and shared CEL payload field picker for `LoopDrawer`.

use rune::{Cursor, El, ScrollSpec, TextEdit, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, ScrollBar, SegmentedControl, TextInput};
use serde_json::Value;
use usine_rune_core::api::types::ConfigProblem;
use usine_rune_core::flow::{
    FlowLabel, FlowLoop, FlowStream, LabelSlot, ProblemPlace, TriggerLabelKey,
    can_remove_start_label, insert_payload_field, label_choices, label_edit,
    payload_fields_for_stream, problem_place, same_label,
};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::loops::nodes::lifted_accent_color;
use crate::ui::loops::state::{
    FlowSceneData, PayloadPickerTarget, edit_loop_field_and_check, edit_loop_full_and_check,
    edit_loop_labels_and_check,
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
                .gap(5.0)
                .child(icon(&icons::ALERT, 12.0).color(theme.colors.run_failed))
                .child(
                    text(msg.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.run_failed)
                        .wrap()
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
    let loop_id_stream = flow.id.clone();
    let stream_idx = match flow.stream {
        FlowStream::Pr => 1,
        _ => 0,
    };
    let stream_seg = SegmentedControl::new(&["Issues", "Pull requests"], Some(stream_idx))
        .icons(&[Some(&icons::ISSUE), Some(&icons::PULL_REQUEST)])
        .label("Runs on")
        .width(None)
        .on_pick(move |s: &mut AppState, idx, _| {
            let next_stream = if idx == 1 {
                FlowStream::Pr
            } else {
                FlowStream::Issue
            };
            if let Some((mut lp, _, _)) = s.loops_ui.effective_loop_pair(&loop_id_stream)
                && lp.stream != next_stream
            {
                lp.stream = next_stream;
                if next_stream != FlowStream::Pr {
                    lp.check = None;
                    s.loops_ui.check_edit = TextEdit::default();
                } else if let Some(labels) = lp.labels.as_mut() {
                    // PR loops cannot declare `labels.onGreen.pullRequest`.
                    labels.on_green_pr = None;
                }
                edit_loop_full_and_check(s, &loop_id_stream, lp);
            }
        })
        .build(&theme.kit)
        .key("drawer-stream-seg");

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
        .key("drawer-condition-input");

    let picker_open = state.loops_ui.payload_picker_open == Some(PayloadPickerTarget::Condition);
    let mut cond_block = col()
        .w_full()
        .gap(5.0)
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .child(
                    text(cond_label)
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext1),
                )
                .child(
                    Button::new("Fields")
                        .icon(&icons::CODE)
                        .variant(if picker_open {
                            ButtonVariant::Neutral
                        } else {
                            ButtonVariant::GhostMuted
                        })
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| {
                            if s.loops_ui.payload_picker_open
                                == Some(PayloadPickerTarget::Condition)
                            {
                                s.loops_ui.payload_picker_open = None;
                            } else {
                                s.loops_ui.payload_picker_open =
                                    Some(PayloadPickerTarget::Condition);
                                s.loops_ui.payload_filter_edit = TextEdit::default();
                            }
                        })
                        .build(&theme.kit)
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
                .gap(5.0)
                .child(
                    text("Runs on")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext1),
                )
                .child(stream_seg),
        )
        .child(starts_el)
        .child(skips_el)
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

    let mut chips = row().w_full().gap(5.0).flex_wrap().center_y();
    for name in current {
        let accent = all_labels
            .iter()
            .find(|l| same_label(&l.name, name))
            .map(|l| lifted_accent_color(&l.accent_hex))
            .unwrap_or(theme.colors.subtext1);
        let mut chip = row()
            .key(format!("drawer-trig-{slug}-{name}"))
            .h(22.0)
            .pl(7.0)
            .pr(if removable { 4.0 } else { 7.0 })
            .gap(4.0)
            .center_y()
            .radius(999.0)
            .fill(accent.alpha(0.12))
            .border(1.0, accent.alpha(0.38))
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
                    .radius(8.0)
                    .hover(theme.colors.surface1)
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
                            .color(theme.colors.subtext0)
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
                .color(theme.colors.overlay0),
        );
    }

    let mut out = col()
        .w_full()
        .gap(5.0)
        .child(
            text(title.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext1),
        )
        .child(chips);

    if picker_open && !choices.is_empty() {
        let mut pick_row = row()
            .w_full()
            .padding(6.0)
            .gap(5.0)
            .flex_wrap()
            .radius(6.0)
            .fill(theme.colors.base)
            .border(1.0, theme.colors.border_subtle);
        for choice in choices {
            let loop_id = flow.id.clone();
            let choice_c = choice.clone();
            let accent = all_labels
                .iter()
                .find(|l| same_label(&l.name, choice))
                .map(|l| lifted_accent_color(&l.accent_hex))
                .unwrap_or(theme.colors.subtext1);
            pick_row = pick_row.child(
                row()
                    .key(format!("drawer-trig-{slug}-pick-{choice}"))
                    .h(22.0)
                    .px(7.0)
                    .gap(4.0)
                    .center_y()
                    .radius(6.0)
                    .fill(theme.colors.surface0)
                    .hover(theme.colors.surface1)
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        edit_loop_labels_and_check(
                            s,
                            &loop_id,
                            label_edit(LabelSlot::Trigger(key), choice_c.clone(), true),
                        );
                        s.loops_ui.trigger_add_picker = None;
                    })
                    .child(el().size(6.0, 6.0).radius(3.0).fill(accent))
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

/// Searchable CEL payload field picker shared by Condition, Prompt, Approval, and WritingSheet.
pub fn payload_field_picker(
    state: &AppState,
    flow: &FlowLoop,
    target: PayloadPickerTarget,
    theme: &UsineTheme,
) -> El {
    let query = state
        .loops_ui
        .payload_filter_edit
        .text
        .trim()
        .to_ascii_lowercase();
    let fields = payload_fields_for_stream(flow.stream);
    let filtered: Vec<_> = fields
        .into_iter()
        .filter(|f| {
            query.is_empty()
                || f.path.to_ascii_lowercase().contains(&query)
                || f.description.to_ascii_lowercase().contains(&query)
        })
        .take(24)
        .collect();

    let search = TextInput::new(&state.loops_ui.payload_filter_edit)
        .placeholder("Search payload fields…")
        .leading_icon(&icons::SEARCH)
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.loops_ui.payload_filter_edit)
        .build(&theme.kit)
        .key("payload-field-search");

    let mut list = col().w_full().gap(2.0);
    if filtered.is_empty() {
        list = list.child(
            text("No matching field.")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
                .px(6.0)
                .py(8.0),
        );
    } else {
        for field in filtered {
            let path_str = field.path;
            let loop_id = flow.id.clone();
            list = list.child(
                row()
                    .key(format!("payload-field-{path_str}"))
                    .w_full()
                    .px(8.0)
                    .py(5.0)
                    .gap(8.0)
                    .center_y()
                    .justify_between()
                    .radius(4.0)
                    .hover(theme.colors.surface0)
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        apply_payload_field_insert(s, &loop_id, target, path_str);
                    })
                    .child(
                        text(path_str)
                            .font(theme.mono_sm())
                            .color(theme.colors.mauve)
                            .shrink(),
                    )
                    .child(
                        text(field.description)
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext0)
                            .truncate()
                            .shrink(),
                    ),
            );
        }
    }

    col()
        .key("payload-field-picker")
        .w_full()
        .padding(8.0)
        .gap(6.0)
        .radius(6.0)
        .fill(theme.colors.crust)
        .border(1.0, theme.colors.border_strong)
        .child(search)
        .child(
            col()
                .w_full()
                .max_h(180.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(list)
                .scroll_bar(&theme.kit),
        )
}

fn apply_payload_field_insert(
    state: &mut AppState,
    loop_id: &str,
    target: PayloadPickerTarget,
    field: &str,
) {
    let (edit, wrap_braces, json_path) = match target {
        PayloadPickerTarget::Condition => (&mut state.loops_ui.condition_edit, false, "trigger.if"),
        PayloadPickerTarget::Prompt => (&mut state.loops_ui.prompt_edit, true, "body"),
        PayloadPickerTarget::Approval => (&mut state.loops_ui.approval_cel_edit, false, "approval"),
    };
    let cursor = edit.focus.min(edit.text.len());
    let (next_text, next_cursor) = insert_payload_field(&edit.text, cursor, field, wrap_braces);
    edit.text = next_text.clone();
    edit.set_caret(next_cursor);
    state.loops_ui.payload_picker_open = None;

    let value = if json_path == "trigger.if" && next_text.trim().is_empty() {
        None
    } else {
        Some(Value::String(next_text))
    };
    edit_loop_field_and_check(state, loop_id, json_path, value);
}
