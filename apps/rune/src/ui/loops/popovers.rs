//! Overlay popovers for Flow editing: `ChangeEditor` and shared inline `OutcomeForm`.
//! Delegates `LabelForm` mounting to `label_form.rs`.

use rune::{Cursor, El, TextEdit, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Placement, Popover, TextInput};
use usine_rune_core::flow::{
    FlowLabel, FlowLoop, FlowOutcome, LabelSlot, LoopEdit, Moment, MomentLabelKey, MomentRef,
    OutcomeProblem, ProblemPlace, apply_edit, label_choices, label_edit, moments, outcome_edits,
    problem_place, same_label,
};

use crate::state::AppState;
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::surface_card;
use crate::ui::loops::label_form::mount_label_form;
use crate::ui::loops::nodes::{lifted_accent_color, moment_title_and_phrase};
use crate::ui::loops::state::{FlowSceneData, OutcomeFormState, edit_loop_labels_and_check};

/// Mounts the active `ChangeEditor` or `LabelForm` popover into `overlays`, if one is open.
pub fn mount_popovers(
    state: &AppState,
    scene: &FlowSceneData,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    if let Some((loop_id, moment_ref)) = &state.loops_ui.open_moment {
        mount_change_editor(state, scene, loop_id, moment_ref, theme, overlays);
    }
    if state.loops_ui.open_label.is_some() {
        mount_label_form(state, scene, theme, overlays);
    }
}

fn edits_outcome(state: &AppState, outcome: &FlowOutcome) -> bool {
    let form = state.loops_ui.outcome_form.as_ref();
    form.is_some_and(|form| form.editing_name.as_deref() == Some(outcome.name.as_str()))
}

/// Returns whether the open popover shows the form that edits an outcome.
pub(super) fn shows_outcome_form(state: &AppState) -> bool {
    let ui = &state.loops_ui;
    let Some((loop_id, open)) = &ui.open_moment else {
        return false;
    };
    ui.effective_loop_pair(loop_id).is_some_and(|(flow, ..)| {
        let moment = moments(&flow).into_iter().find(|m| m.kind == *open);
        let outcome = moment.and_then(|m| m.outcome);
        outcome.is_some_and(|outcome| edits_outcome(state, &outcome))
    })
}

fn mount_change_editor(
    state: &AppState,
    scene: &FlowSceneData,
    loop_id: &str,
    moment_ref: &MomentRef,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(flow) = scene.effective_loops.iter().find(|lp| lp.id == *loop_id) else {
        return;
    };
    let Some(moment) = moments(flow).into_iter().find(|m| m.kind == *moment_ref) else {
        return;
    };
    let anchor = state
        .loops_ui
        .open_moment_anchor
        .clone()
        .unwrap_or_else(|| format!("flow-row-{}-{}", flow.id, moment.id));
    let placement = if state.loops_ui.open_moment_from_drawer {
        Placement::LeftStart
    } else {
        Placement::RightStart
    };

    let (_title, phrase) = moment_title_and_phrase(&moment);
    let problems: Vec<String> = state
        .loops_ui
        .problems_for_loop(loop_id)
        .into_iter()
        .filter(|p| problem_place(p) == ProblemPlace::Moment(moment.kind.clone()))
        .map(|p| p.message)
        .collect();

    let mut body = col().key("change-editor-body").w_full().gap(12.0).child(
        row()
            .w_full()
            .gap(6.0)
            .center_y()
            .flex_wrap()
            .child(
                text(flow.short_name.clone())
                    .font(theme.kit.ty.mono)
                    .color(theme.colors.text),
            )
            .child(
                text(phrase)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            ),
    );

    if let Some(outcome) = &moment.outcome {
        if edits_outcome(state, outcome) {
            body = body.child(outcome_form_el(state, flow, Some(outcome), theme));
        } else {
            body = body.child(
                text(outcome.when.clone())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted)
                    .wrap(),
            );
            let outcome_clone = outcome.clone();
            let loop_id_rem = flow.id.clone();
            let outcome_name_rem = outcome.name.clone();
            body = body.child(
                row()
                    .gap(6.0)
                    .child(
                        Button::new("Rename or describe")
                            .icon(&icons::EDIT)
                            .variant(ButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                s.loops_ui.outcome_form = Some(OutcomeFormState {
                                    editing_name: Some(outcome_clone.name.clone()),
                                    name_edit: TextEdit::new(outcome_clone.name.clone()),
                                    when_edit: TextEdit::new(outcome_clone.when.clone()),
                                    error: None,
                                });
                            })
                            .build(&theme.kit)
                            .key("change-editor-rename-outcome"),
                    )
                    .child(
                        Button::new("Remove outcome")
                            .icon(&icons::TRASH)
                            .variant(ButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut AppState| {
                                edit_loop_labels_and_check(
                                    s,
                                    &loop_id_rem,
                                    LoopEdit::RemoveOutcome {
                                        name: outcome_name_rem.clone(),
                                    },
                                );
                                s.loops_ui.open_moment = None;
                                s.loops_ui.open_moment_anchor = None;
                            })
                            .build(&theme.kit)
                            .key("change-editor-remove-outcome"),
                    ),
            );
        }
    }

    for msg in problems {
        body = body.child(
            row()
                .w_full()
                .gap(6.0)
                .child(icon(&icons::ALERT, 13.0).color(theme.colors.run_failed))
                .child(
                    text(msg)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.run_failed)
                        .wrap_anywhere()
                        .shrink(),
                ),
        );
    }

    body = body
        .child(moment_label_section(
            "Adds",
            "+",
            flow,
            &moment,
            MomentLabelKey::Add,
            &moment.change.add,
            &scene.effective_declared_names,
            &scene.labels,
            theme,
        ))
        .child(moment_label_section(
            "Removes",
            "−",
            flow,
            &moment,
            MomentLabelKey::Remove,
            &moment.change.remove,
            &scene.effective_declared_names,
            &scene.labels,
            theme,
        ));

    Popover::new("flow-change-editor")
        .anchor_key(anchor)
        .placement(placement)
        .gutter(12.0)
        .width(332.0)
        .open(true)
        .on_close(|s: &mut AppState| {
            // Back out of an open inline OutcomeForm one level before dismissing ChangeEditor.
            if s.loops_ui.outcome_form.is_some() {
                s.loops_ui.outcome_form = None;
                return;
            }
            s.loops_ui.open_moment = None;
            s.loops_ui.open_moment_anchor = None;
        })
        .child(body)
        .mount(theme, overlays);
}

#[allow(clippy::too_many_arguments)]
fn moment_label_section(
    heading: &str,
    sign: &str,
    flow: &FlowLoop,
    moment: &Moment,
    key: MomentLabelKey,
    current: &[String],
    declared: &[String],
    all_labels: &[FlowLabel],
    theme: &UsineTheme,
) -> El {
    let slot = LabelSlot::Moment {
        moment: moment.kind.clone(),
        key,
    };
    let choices = label_choices(declared, &[current]);
    let key_slug = match key {
        MomentLabelKey::Add => "add",
        MomentLabelKey::Remove => "remove",
    };

    let mut chips = row().w_full().gap(6.0).flex_wrap();
    if current.is_empty() {
        chips = chips.child(
            text("None")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_faint),
        );
    } else {
        for name in current {
            let loop_id = flow.id.clone();
            let slot_c = slot.clone();
            let name_c = name.clone();
            let accent = all_labels
                .iter()
                .find(|l| same_label(&l.name, name))
                .map(|l| lifted_accent_color(&l.accent_hex))
                .unwrap_or(theme.colors.text_secondary);
            let tone = if key == MomentLabelKey::Remove {
                theme.colors.text_muted
            } else {
                accent
            };
            chips = chips.child(
                row()
                    .key(format!("change-{key_slug}-chip-{name}"))
                    .h(22.0)
                    .pl(6.0)
                    .pr(4.0)
                    .gap(4.0)
                    .center_y()
                    .radius(999.0)
                    .fill(tone.alpha(0.12))
                    .border(1.0, theme.colors.border_strong)
                    .child(
                        text(format!("{sign} {name}"))
                            .font(theme.kit.ty.small_medium)
                            .color(tone),
                    )
                    .child(
                        row()
                            .key(format!("change-{key_slug}-rm-{name}"))
                            .size(16.0, 16.0)
                            .center()
                            .radius(theme.kit.radius.md)
                            .hover(theme.colors.surface_hover)
                            .cursor(Cursor::Pointer)
                            .on_press(move |s: &mut AppState| {
                                edit_loop_labels_and_check(
                                    s,
                                    &loop_id,
                                    label_edit(slot_c.clone(), name_c.clone(), false),
                                );
                            })
                            .child(icon(&icons::CLOSE, 10.0).color(theme.colors.text_muted)),
                    ),
            );
        }
    }

    let mut section = col()
        .w_full()
        .gap(6.0)
        .pt(6.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .child(
            text(heading.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_secondary),
        )
        .child(chips);

    if !choices.is_empty() {
        let mut picker = row().w_full().gap(4.0).flex_wrap();
        for choice in choices {
            let loop_id = flow.id.clone();
            let slot_c = slot.clone();
            let choice_c = choice.clone();
            let accent = all_labels
                .iter()
                .find(|l| same_label(&l.name, &choice))
                .map(|l| lifted_accent_color(&l.accent_hex))
                .unwrap_or(theme.colors.text_secondary);
            picker = picker.child(
                row()
                    .key(format!("change-{key_slug}-pick-{choice}"))
                    .h(22.0)
                    .px(6.0)
                    .gap(4.0)
                    .center_y()
                    .radius(theme.kit.radius.sm)
                    .fill(theme.colors.surface)
                    .border(1.0, theme.colors.border_subtle)
                    .hover(theme.colors.surface_hover)
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        edit_loop_labels_and_check(
                            s,
                            &loop_id,
                            label_edit(slot_c.clone(), choice_c.clone(), true),
                        );
                    })
                    .child(el().size(6.0, 6.0).radius(999.0).fill(accent))
                    .child(
                        text(choice)
                            .font(theme.kit.ty.small)
                            .color(theme.colors.text),
                    ),
            );
        }
        section = section.child(picker);
    }

    section
}

/// Inline form for adding or editing a loop's named outcome.
pub fn outcome_form_el(
    state: &AppState,
    flow: &FlowLoop,
    current: Option<&FlowOutcome>,
    theme: &UsineTheme,
) -> El {
    let Some(form) = &state.loops_ui.outcome_form else {
        return el();
    };
    let name_input = TextInput::new(&form.name_edit)
        .placeholder("e.g. approved")
        .width(None)
        .on_edit_opt(|s: &mut AppState| s.loops_ui.outcome_form.as_mut().map(|f| &mut f.name_edit))
        .build(&theme.kit)
        .key("outcome-form-name");
    let when_input = TextInput::new(&form.when_edit)
        .placeholder("Describe when the agent picks this outcome")
        .width(None)
        .on_edit_opt(|s: &mut AppState| s.loops_ui.outcome_form.as_mut().map(|f| &mut f.when_edit))
        .build(&theme.kit)
        .key("outcome-form-when");

    let loop_id = flow.id.clone();
    let current_cloned = current.cloned();

    let mut box_col = surface_card(col(), theme)
        .key("outcome-form")
        .w_full()
        .padding(8.0)
        .gap(8.0)
        .child(
            text("Name")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_secondary),
        )
        .child(name_input)
        .child(
            text("When the agent picks it")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_secondary),
        )
        .child(when_input);

    if let Some(err) = &form.error {
        box_col = box_col.child(
            text(err.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed)
                .wrap_anywhere(),
        );
    }

    box_col.child(
        row()
            .w_full()
            .justify_end()
            .gap(6.0)
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut AppState| s.loops_ui.outcome_form = None)
                    .build(&theme.kit)
                    .key("outcome-form-cancel"),
            )
            .child(
                Button::new("Done")
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        submit_outcome_form(s, &loop_id, current_cloned.as_ref());
                    })
                    .build(&theme.kit)
                    .key("outcome-form-done"),
            ),
    )
}

fn submit_outcome_form(state: &mut AppState, loop_id: &str, current: Option<&FlowOutcome>) {
    let Some(form) = state.loops_ui.outcome_form.clone() else {
        return;
    };
    let Some((flow, _, _)) = state.loops_ui.effective_loop_pair(loop_id) else {
        return;
    };
    match outcome_edits(&flow, &form.name_edit.text, &form.when_edit.text, current) {
        Ok(edits) => {
            let mut next_moment_name = None;
            let mut current_flow = flow;
            for edit in edits {
                if let LoopEdit::RenameOutcome { ref to, .. } = edit {
                    next_moment_name = Some(to.clone());
                }
                current_flow = apply_edit(&current_flow, &edit);
                edit_loop_labels_and_check(state, loop_id, edit);
            }
            if let Some(renamed_to) = next_moment_name
                && let Some((open_lp, open_m)) = state.loops_ui.open_moment.as_mut()
                && open_lp == loop_id
            {
                let next_ref = MomentRef::Outcome(renamed_to);
                let next_moment_id = next_ref.id();
                *open_m = next_ref;
                let anchor = if state.loops_ui.open_moment_from_drawer {
                    format!("drawer-row-{loop_id}-{next_moment_id}")
                } else {
                    crate::ui::loops::nodes::row_anchor_key(loop_id, &next_moment_id)
                };
                state.loops_ui.open_moment_anchor = Some(anchor);
            }
            state.loops_ui.outcome_form = None;
        }
        Err(problem) => {
            let msg = match problem {
                OutcomeProblem::Name => "Use a kebab-case name, such as passed or head-moved.",
                OutcomeProblem::Taken => "Another outcome of this loop has this name.",
                OutcomeProblem::When => "Describe when the agent picks this outcome.",
            };
            if let Some(f) = state.loops_ui.outcome_form.as_mut() {
                f.error = Some(msg.to_owned());
            }
        }
    }
}
