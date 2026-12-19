//! `LabelForm` popover for creating, renaming, coloring, re-laning, and deleting project labels.

use std::rc::Rc;

use rune::{Cursor, El, ScrollSpec, TextEdit, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Placement, Popover, ScrollBar, TextInput};
use usine_rune_core::flow::{
    Focus, GITHUB_LABEL_SWATCHES, LabelFields, color_problem, description_problem,
    label_lane_names, label_usage, lane_labels, name_problem, parse_hex_rgb, same_label,
    short_name, usage_loops,
};

use crate::state::AppState;
use crate::theme::{ThemedOverlay, UsineTheme, icons, rgb, tone_border};
use crate::ui::loops::state::{FlowSceneData, LabelFormState, save_flow_changes};
use crate::ui::settings::editor::SAVE_SHORTCUT;

/// Mounts the `LabelForm` popover into `overlays` when a label is open for editing/creation.
pub fn mount_label_form(
    state: &AppState,
    scene: &FlowSceneData,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(form) = &state.loops_ui.open_label else {
        return;
    };
    let anchor = form.anchor_key.clone();

    let body = if form.confirm_delete
        && let Some(orig) = &form.original_name
    {
        label_delete_confirm_body(orig, scene, theme)
    } else {
        label_edit_form_body(state, scene, theme)
    };

    let scrollable = col()
        .w_full()
        .max_h(520.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(body)
        .scroll_bar_styled(theme.scroll_bar());

    Popover::new("flow-label-editor")
        .anchor_key(anchor)
        .placement(Placement::RightStart)
        .gutter(12.0)
        .width(356.0)
        .open(true)
        .on_close(|s: &mut AppState| {
            // Back out of delete confirmation one level before dismissing LabelForm.
            if let Some(form) = s.loops_ui.open_label.as_mut()
                && form.confirm_delete
            {
                form.confirm_delete = false;
                return;
            }
            s.loops_ui.open_label = None;
            if matches!(s.loops_ui.selected, Some(Focus::Label(_))) {
                s.loops_ui.selected = None;
            }
        })
        .child(scrollable)
        .mount(theme, overlays);
}

fn label_delete_confirm_body(orig: &str, scene: &FlowSceneData, theme: &UsineTheme) -> El {
    let usage = label_usage(orig, &scene.effective_loops);
    let users: Vec<String> = usage_loops(&usage)
        .into_iter()
        .map(|id| short_name(&id).to_owned())
        .collect();
    let detail = if users.is_empty() {
        "No loop uses it. GitHub keeps the label on the items that have it.".to_owned()
    } else {
        format!(
            "Still referenced by: {}. Loops keep the label name, and it will appear as undeclared. GitHub keeps the label.",
            users.join(", ")
        )
    };
    let name_for_delete = orig.to_owned();

    col()
        .key("label-delete-confirm")
        .w_full()
        .gap(12.0)
        .child(
            text(format!("Delete the declaration of {orig}?"))
                .font(theme.kit.ty.body_medium)
                .color(theme.colors.text)
                .wrap(),
        )
        .child(
            text(detail)
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        )
        .child(
            row()
                .w_full()
                .justify_end()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| {
                            if let Some(form) = s.loops_ui.open_label.as_mut() {
                                form.confirm_delete = false;
                            }
                        })
                        .build(&theme.kit)
                        .key("label-delete-cancel"),
                )
                .child(
                    Button::new("Delete label")
                        .icon(&icons::TRASH)
                        .variant(ButtonVariant::Danger)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            let stored_labels = s.loops_ui.stored_labels.clone();
                            let stored_project = s.loops_ui.fallback_project_entity();
                            let stored_lanes = s.loops_ui.stored_lanes.clone();
                            s.loops_ui.drafts.delete_label(
                                &stored_labels,
                                &stored_project,
                                &stored_lanes,
                                &name_for_delete,
                            );
                            s.loops_ui.open_label = None;
                            s.loops_ui.selected = None;
                            s.loops_ui.save_summary = None;
                        })
                        .build(&theme.kit)
                        .key("label-delete-confirm-btn"),
                ),
        )
}

fn label_edit_form_body(state: &AppState, scene: &FlowSceneData, theme: &UsineTheme) -> El {
    let Some(form) = &state.loops_ui.open_label else {
        return el();
    };
    let mut existing_names: Vec<String> = scene.labels.iter().map(|l| l.name.clone()).collect();
    existing_names.extend(lane_labels(&scene.effective_lanes));

    let name_err = name_problem(
        &existing_names,
        form.original_name.as_deref(),
        &form.name_edit.text,
    );
    let raw_hex = form
        .color_edit
        .text
        .trim()
        .trim_start_matches('#')
        .to_ascii_lowercase();
    let color_err = form.color_hex.is_some() && color_problem(&raw_hex);
    let desc_err = description_problem(&form.desc_edit.text);

    let is_declared = form.original_name.as_deref().is_some_and(|orig| {
        scene
            .effective_declared
            .iter()
            .any(|d| same_label(&d.name, orig))
    });
    let users_count = form
        .original_name
        .as_deref()
        .map(|orig| usage_loops(&label_usage(orig, &scene.effective_loops)).len())
        .unwrap_or(0);

    let mut content = col().key("label-form-body").w_full().gap(12.0);

    if !form.is_new && !is_declared {
        content = content.child(
            text("Loops use this label, but it isn't declared, so usine doesn't create it in the project's repositories.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        );
    }

    // Name input
    let name_input = TextInput::new(&form.name_edit)
        .placeholder("label-name")
        .width(None)
        .invalid(form.tried_submit && name_err.is_some())
        .on_edit_opt(|s: &mut AppState| s.loops_ui.open_label.as_mut().map(|f| &mut f.name_edit))
        .build(&theme.kit)
        .key("label-form-name");

    let mut name_col = col()
        .w_full()
        .gap(4.0)
        .child(
            text("Name")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext1),
        )
        .child(name_input);
    if users_count > 0 {
        name_col = name_col.child(
            text("Loops that use this label are updated with the new name.")
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
                .wrap(),
        );
    }
    if form.tried_submit
        && let Some(err) = name_err
    {
        name_col = name_col.child(
            text(err.message())
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed),
        );
    }
    content = content.child(name_col);

    // Color picker (No color + 2x8 swatches + hex input)
    content = content.child(label_color_section(form, &raw_hex, color_err, theme));

    // Description input
    let desc_input = TextInput::new(&form.desc_edit)
        .placeholder("Optional description (max 100 chars)")
        .width(None)
        .invalid(desc_err)
        .on_edit_opt(|s: &mut AppState| s.loops_ui.open_label.as_mut().map(|f| &mut f.desc_edit))
        .build(&theme.kit)
        .key("label-form-description");

    let mut desc_col = col()
        .w_full()
        .gap(4.0)
        .child(
            text("Description")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext1),
        )
        .child(desc_input);
    if desc_err {
        desc_col = desc_col.child(
            text("GitHub allows at most 100 characters.")
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed),
        );
    }
    content = content.child(desc_col);

    // Board lane picker
    content = content.child(label_lane_section(form, scene, theme));

    content = content.child(label_fields(state, form, theme));

    // Footer buttons
    let apply_label = if form.is_new {
        "Add label"
    } else if !is_declared {
        "Declare label"
    } else {
        "Apply"
    };
    let mut footer = row().w_full().center_y().justify_between().pt(4.0);
    if !form.is_new && is_declared {
        footer = footer.child(
            Button::new("Delete label")
                .icon(&icons::TRASH)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    if let Some(f) = s.loops_ui.open_label.as_mut() {
                        f.confirm_delete = true;
                    }
                })
                .build(&theme.kit)
                .key("label-form-delete"),
        );
    } else {
        footer = footer.child(el());
    }

    let names = Rc::new(existing_names);
    let existing_for_apply = names.clone();
    footer = footer.child(
        row()
            .gap(6.0)
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut AppState| {
                        s.loops_ui.open_label = None;
                        if matches!(s.loops_ui.selected, Some(Focus::Label(_))) {
                            s.loops_ui.selected = None;
                        }
                    })
                    .build(&theme.kit)
                    .key("label-form-cancel"),
            )
            .child(
                Button::new(apply_label)
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        apply_label_form_submit(s, &existing_for_apply);
                    })
                    .build(&theme.kit)
                    .key("label-form-apply"),
            ),
    );

    content
        .child(footer)
        .on_key_preview(move |s: &mut AppState, event, tx| {
            if !SAVE_SHORTCUT.matches_tx(event, tx) {
                return false;
            }
            if !s.loops_ui.saving && apply_label_form_submit(s, &names) {
                save_flow_changes(s);
            }
            true
        })
}

fn label_fields(state: &AppState, form: &LabelFormState, theme: &UsineTheme) -> El {
    let mut section = col().w_full().gap(4.0).child(
        text("Copy a loop field")
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.subtext1),
    );
    let mut streams = row().w_full().gap(4.0).flex_wrap();
    for stream in &state.capabilities.streams {
        let name = stream.name.clone();
        let selected = form.field_stream.as_ref() == Some(&name);
        streams = streams.child(
            Button::new(name.clone())
                .variant(if selected {
                    ButtonVariant::Neutral
                } else {
                    ButtonVariant::Outline
                })
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    if let Some(form) = &mut s.loops_ui.open_label {
                        form.field_stream = (!selected).then(|| name.clone());
                        s.loops_ui.payload_filter_edit = TextEdit::default();
                    }
                })
                .build(&theme.kit)
                .key(format!("label-fields-{}", stream.name)),
        );
    }
    section = section.child(streams);
    if form.field_stream.is_some() || state.capabilities.streams.is_empty() {
        let stream = form
            .field_stream
            .as_deref()
            .and_then(|name| state.capabilities.stream(name));
        section = section.child(super::fields::picker(
            state,
            stream,
            theme,
            |_, tx, path| tx.copy(path),
        ));
    }
    section
}

fn label_color_section(
    form: &LabelFormState,
    raw_hex: &str,
    color_err: bool,
    theme: &UsineTheme,
) -> El {
    let is_no_color = form.color_hex.is_none();
    let header = row()
        .w_full()
        .center_y()
        .justify_between()
        .child(
            text("Color")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext1),
        )
        .child(
            row()
                .key("label-color-none")
                .h(20.0)
                .px(6.0)
                .center()
                .radius(theme.kit.radius.xs)
                .fill(if is_no_color {
                    theme.colors.surface1
                } else {
                    theme.colors.surface0
                })
                .border(
                    1.0,
                    if is_no_color {
                        tone_border(theme.colors.mauve)
                    } else {
                        theme.colors.border_subtle
                    },
                )
                .cursor(Cursor::Pointer)
                .on_press(|s: &mut AppState| {
                    if let Some(f) = s.loops_ui.open_label.as_mut() {
                        f.color_hex = None;
                        f.color_edit = TextEdit::default();
                    }
                })
                .child(
                    text("No color")
                        .font(theme.kit.ty.small)
                        .color(if is_no_color {
                            theme.colors.text
                        } else {
                            theme.colors.subtext0
                        }),
                ),
        );

    let build_swatch_row = |slice: &[&str]| -> El {
        let mut r = row().w_full().gap(6.0);
        for &hex in slice {
            let swatch_color = parse_hex_rgb(hex)
                .map(|(r, g, b)| rgb(r, g, b))
                .unwrap_or(theme.colors.surface1);
            let active = form
                .color_hex
                .as_deref()
                .is_some_and(|c| c.eq_ignore_ascii_case(hex));
            let hex_owned = hex.to_owned();
            r = r.child(
                el().key(format!("label-swatch-{hex}"))
                    .role("button")
                    .label(format!("Select color #{hex}"))
                    .size(22.0, 22.0)
                    .radius(999.0)
                    .fill(swatch_color)
                    .border(
                        if active { 2.0 } else { 1.0 },
                        if active {
                            theme.colors.text
                        } else {
                            theme.colors.border_strong
                        },
                    )
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        if let Some(f) = s.loops_ui.open_label.as_mut() {
                            f.color_hex = Some(hex_owned.clone());
                            f.color_edit = TextEdit::new(hex_owned.clone());
                        }
                    }),
            );
        }
        r
    };

    let preview_swatch = parse_hex_rgb(raw_hex)
        .map(|(r, g, b)| rgb(r, g, b))
        .unwrap_or(theme.colors.surface1);

    let hex_input = TextInput::new(&form.color_edit)
        .placeholder("1d76db")
        .width(None)
        .invalid(form.tried_submit && color_err)
        .on_edit_opt(|s: &mut AppState| s.loops_ui.open_label.as_mut().map(|f| &mut f.color_edit))
        .on_change(|s: &mut AppState, _| {
            if let Some(f) = s.loops_ui.open_label.as_mut() {
                let clean = f
                    .color_edit
                    .text
                    .trim()
                    .trim_start_matches('#')
                    .to_ascii_lowercase();
                f.color_hex = (!clean.is_empty()).then_some(clean);
            }
        })
        .build(&theme.kit)
        .key("label-form-hex");

    let mut sec = col()
        .w_full()
        .gap(6.0)
        .child(header)
        .child(build_swatch_row(&GITHUB_LABEL_SWATCHES[..8]))
        .child(build_swatch_row(&GITHUB_LABEL_SWATCHES[8..]))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    el().size(20.0, 20.0)
                        .radius(999.0)
                        .fill(preview_swatch)
                        .border(1.0, theme.colors.border_strong),
                )
                .child(col().grow(1.0).child(hex_input)),
        );
    if form.tried_submit && color_err {
        sec = sec.child(
            text("Use six hex digits, such as 0e8a16.")
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed),
        );
    }
    sec
}

fn label_lane_section(form: &LabelFormState, scene: &FlowSceneData, theme: &UsineTheme) -> El {
    let mut lane_names = label_lane_names(&scene.effective_lanes);
    if let Some(cur) = &form.lane
        && !lane_names.iter().any(|l| l == cur)
    {
        lane_names.push(cur.clone());
    }

    let mut pills = row().w_full().gap(4.0).flex_wrap().child(lane_pill(
        "No lane",
        form.lane.is_none(),
        None,
        theme,
    ));
    for lane_name in lane_names {
        let active = form.lane.as_deref() == Some(lane_name.as_str());
        pills = pills.child(lane_pill(
            &lane_name,
            active,
            Some(lane_name.clone()),
            theme,
        ));
    }

    let new_lane_input = TextInput::new(&form.new_lane_edit)
        .placeholder("New lane…")
        .width(None)
        .on_edit_opt(|s: &mut AppState| {
            s.loops_ui.open_label.as_mut().map(|f| &mut f.new_lane_edit)
        })
        .on_submit(|s: &mut AppState, _| {
            if let Some(f) = s.loops_ui.open_label.as_mut() {
                let next = f.new_lane_edit.text.trim().to_owned();
                if !next.is_empty() {
                    f.lane = Some(next);
                    f.new_lane_edit = TextEdit::default();
                }
            }
        })
        .build(&theme.kit)
        .key("label-form-new-lane");

    col()
        .w_full()
        .gap(6.0)
        .child(
            text("Board lane")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext1),
        )
        .child(pills)
        .child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(col().grow(1.0).child(new_lane_input))
                .child(
                    Button::new("Use")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| {
                            if let Some(f) = s.loops_ui.open_label.as_mut() {
                                let next = f.new_lane_edit.text.trim().to_owned();
                                if !next.is_empty() {
                                    f.lane = Some(next);
                                    f.new_lane_edit = TextEdit::default();
                                }
                            }
                        })
                        .build(&theme.kit)
                        .key("label-form-use-lane"),
                ),
        )
}

fn lane_pill(label: &str, active: bool, value: Option<String>, theme: &UsineTheme) -> El {
    let key = match &value {
        Some(v) => format!("label-lane-pill-{v}"),
        None => "label-lane-pill-none".to_owned(),
    };
    row()
        .key(key)
        .h(22.0)
        .px(8.0)
        .center()
        .radius(999.0)
        .fill(if active {
            theme.colors.mauve.alpha(0.18)
        } else {
            theme.colors.surface0
        })
        .border(
            1.0,
            if active {
                tone_border(theme.colors.mauve)
            } else {
                theme.colors.border_subtle
            },
        )
        .hover(theme.colors.surface1)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            if let Some(f) = s.loops_ui.open_label.as_mut() {
                f.lane = value.clone();
            }
        })
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(if active {
                    theme.colors.mauve
                } else {
                    theme.colors.subtext1
                }),
        )
}

fn apply_label_form_submit(state: &mut AppState, existing_names: &[String]) -> bool {
    let Some(form) = state.loops_ui.open_label.as_mut() else {
        return false;
    };
    form.tried_submit = true;
    let trimmed_name = form.name_edit.text.trim().to_owned();
    let from = form.original_name.clone();
    let raw_hex = form
        .color_edit
        .text
        .trim()
        .trim_start_matches('#')
        .to_ascii_lowercase();
    let next_color = if form.color_hex.is_some() {
        Some(raw_hex.clone())
    } else {
        None
    };
    let desc_trimmed = form.desc_edit.text.trim().to_owned();
    let next_desc = (!desc_trimmed.is_empty()).then_some(desc_trimmed);

    let pending_lane = form.new_lane_edit.text.trim().to_owned();
    let next_lane = if !pending_lane.is_empty() {
        Some(pending_lane)
    } else {
        form.lane.clone()
    };

    if name_problem(existing_names, from.as_deref(), &trimmed_name).is_some() {
        return false;
    }
    if next_color.as_deref().is_some_and(color_problem) {
        return false;
    }
    if next_desc.as_deref().is_some_and(description_problem) {
        return false;
    }

    let next_fields = LabelFields {
        extra: Default::default(),
        name: trimmed_name,
        color: next_color,
        description: next_desc,
    };

    let stored_labels = state.loops_ui.stored_labels.clone();
    let stored_project = state.loops_ui.fallback_project_entity();
    let stored_lanes = state.loops_ui.stored_lanes.clone();
    let stored_loops: Vec<_> = state.loops_ui.stored_loops.values().cloned().collect();

    state.loops_ui.drafts.apply_label_edit(
        &stored_labels,
        &stored_project,
        &stored_lanes,
        &stored_loops,
        from.as_deref(),
        next_fields,
        next_lane.as_deref(),
    );
    state.loops_ui.open_label = None;
    state.loops_ui.selected = None;
    state.loops_ui.save_summary = None;
    true
}
