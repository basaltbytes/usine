//! Floating right `LoopDrawer` (`448 px`) with Form & YAML modes, plus the full-canvas
//! `WritingSheet` prompt overlay.

pub mod settings;
pub mod task;
pub mod triggers;

use rune::{Cursor, El, ScrollSpec, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, Callout, CodeEditor, ControlSize, IconButton, IconButtonVariant,
    ScrollBar, SegmentedControl,
};
use serde_json::Value;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::{EntitySaveStatus, FlowLoop, ProblemPlace, problem_place};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::status_badge;
use crate::ui::loops::nodes::{stream_icon, stream_short_label};
use crate::ui::loops::state::{
    DRAWER_WIDTH, DrawerEditorMode, FlowSceneData, PayloadPickerTarget, close_loop_drawer,
    edit_loop_field_and_check, open_preview_modal, trigger_loop_check,
};
use settings::settings_section;
use task::{labels_section, task_section};
use triggers::{field_problems, payload_field_picker, problems_list_el, triggers_section};

/// Renders the docked `448 px` right-side `LoopDrawer` for `loop_id`, if loaded.
pub fn loop_drawer(
    state: &AppState,
    project_id: &str,
    loop_id: &str,
    scene: &FlowSceneData,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> Option<El> {
    let (flow, _val, stored) = state.loops_ui.effective_loop_pair(loop_id)?;
    let paused = state
        .configuration
        .as_ref()
        .and_then(|c| c.loops.iter().find(|lp| lp.name == loop_id))
        .is_some_and(|lp| lp.paused);
    let problems = state.loops_ui.problems_for_loop(loop_id);
    let failure = state
        .loops_ui
        .drafts
        .loops
        .get(loop_id)
        .and_then(|d| d.failure.as_ref())
        .or_else(|| state.loops_ui.save_errors.get(&format!("loop:{loop_id}")));
    let check_error = state.loops_ui.check_errors.get(loop_id);
    let is_checking = state.loops_ui.checking_loop.as_deref() == Some(loop_id);

    let header = drawer_header(
        state,
        project_id,
        &flow,
        stored.number,
        paused,
        is_checking,
        &problems,
        theme,
    );

    let mut body = col().w_full().gap(0.0);

    // Stale conflict / save failure / check error / general problems banners
    let mut alerts = col().w_full().px(16.0).gap(8.0);
    let mut has_alerts = false;

    if let Some(EntitySaveStatus::Stale { message, .. }) = failure {
        has_alerts = true;
        let proj = project_id.to_owned();
        let lid = flow.id.clone();
        alerts = alerts.child(
            Callout::warning()
                .title("Configuration changed")
                .description(format!(
                    "{message} Reload loop loads the newer revision and drops local edits."
                ))
                .action(
                    Button::new("Reload loop")
                        .icon(&icons::REFRESH)
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.send(AppCommand::ReloadFlowEntity {
                                project: proj.clone(),
                                kind: "loop".to_owned(),
                                identifier: lid.clone(),
                            });
                        })
                        .build(&theme.kit)
                        .key("drawer-reload-loop-btn"),
                )
                .build(&theme.kit)
                .key("drawer-stale-callout"),
        );
    } else if let Some(EntitySaveStatus::Failed { message }) = failure {
        has_alerts = true;
        alerts = alerts.child(
            Callout::danger()
                .title("Save failed")
                .description(message.clone())
                .build(&theme.kit)
                .key("drawer-failed-callout"),
        );
    }

    if let Some(err) = check_error {
        has_alerts = true;
        alerts = alerts.child(
            Callout::danger()
                .title("Check failed")
                .description(err.clone())
                .build(&theme.kit)
                .key("drawer-check-error"),
        );
    }

    let general_probs: Vec<String> = problems
        .iter()
        .filter(|p| problem_place(p) == ProblemPlace::General)
        .map(|p| p.message.clone())
        .collect();
    if let Some(gen_el) = problems_list_el(&general_probs, theme) {
        has_alerts = true;
        alerts = alerts.child(
            col()
                .w_full()
                .padding(10.0)
                .gap(4.0)
                .radius(6.0)
                .fill(theme.colors.run_failed.alpha(0.12))
                .border(1.0, tone_border(theme.colors.run_failed))
                .child(
                    text("The server refused this loop:")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_failed),
                )
                .child(gen_el),
        );
    }

    if has_alerts {
        body = body.child(alerts.pb(12.0));
    }

    if state.loops_ui.confirm_delete_loop {
        let proj = project_id.to_owned();
        let lid = flow.id.clone();
        let expected = stored.number;
        let orig_val = stored.value.clone();
        body = body.child(
            col()
                .key("drawer-delete-confirm")
                .w_full()
                .px(16.0)
                .pb(12.0)
                .child(
                    col()
                        .w_full()
                        .padding(12.0)
                        .gap(8.0)
                        .radius(8.0)
                        .fill(theme.colors.run_failed.alpha(0.12))
                        .border(1.0, tone_border(theme.colors.run_failed))
                        .child(
                            text(format!("Delete {}?", flow.short_name))
                                .font(theme.kit.ty.body_medium)
                                .color(theme.colors.text),
                        )
                        .child(
                            text("This removes the loop definition from instance configuration.")
                                .font(theme.kit.ty.small)
                                .color(theme.colors.subtext0)
                                .wrap(),
                        )
                        .child(
                            row()
                                .w_full()
                                .justify_end()
                                .gap(6.0)
                                .child(
                                    Button::new("Cancel")
                                        .variant(ButtonVariant::GhostMuted)
                                        .control_size(ControlSize::Small)
                                        .on_press(|s: &mut AppState| {
                                            s.loops_ui.confirm_delete_loop = false;
                                        })
                                        .build(&theme.kit)
                                        .key("drawer-delete-cancel"),
                                )
                                .child(
                                    Button::new("Confirm delete")
                                        .icon(&icons::TRASH)
                                        .variant(ButtonVariant::Danger)
                                        .control_size(ControlSize::Small)
                                        .on_press(move |s: &mut AppState| {
                                            s.send(AppCommand::DeleteLoop {
                                                project: proj.clone(),
                                                name: lid.clone(),
                                                expected,
                                                original_value: Some(orig_val.clone()),
                                                message: None,
                                            });
                                            s.loops_ui.confirm_delete_loop = false;
                                        })
                                        .build(&theme.kit)
                                        .key("drawer-delete-confirm-btn"),
                                ),
                        ),
                ),
        );
    }

    match state.loops_ui.drawer_mode {
        DrawerEditorMode::Form => {
            let s0 = state.loops_ui.drawer_sections_open[0];
            let s1 = state.loops_ui.drawer_sections_open[1];
            let s2 = state.loops_ui.drawer_sections_open[2];
            let s3 = state.loops_ui.drawer_sections_open[3];

            body = body
                .child(drawer_section(
                    0,
                    "Triggers",
                    s0,
                    triggers_section(state, &flow, scene, &problems, theme),
                    theme,
                ))
                .child(drawer_section(
                    1,
                    "Agent task",
                    s1,
                    task_section(state, &flow, &problems, theme, overlays),
                    theme,
                ))
                .children(
                    (flow.stream.is_item_stream()
                        || state
                            .capabilities
                            .stream(flow.stream.as_wire())
                            .is_some_and(|stream| stream.labels))
                    .then(|| {
                        drawer_section(
                            2,
                            "Label changes",
                            s2,
                            labels_section(state, &flow, scene, &problems, theme),
                            theme,
                        )
                    }),
                )
                .child(drawer_section(
                    3,
                    "More settings",
                    s3,
                    settings_section(state, project_id, &flow, scene, &problems, theme, overlays),
                    theme,
                ));
        }
        DrawerEditorMode::Yaml => {
            body = body.child(yaml_mode_panel(
                state,
                project_id,
                &flow.id,
                stored.number,
                &stored.text,
                &problems,
                theme,
            ));
        }
    }

    let scroll = col()
        .key("loop-drawer-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(body.pb(24.0))
        .scroll_bar(&theme.kit);

    let inner = col()
        .w_full()
        .h_full()
        .radius(11.0)
        .clip_rounded(11.0)
        .child(header)
        .child(scroll);

    Some(crate::ui::loops::nodes::with_raised_shadow(
        col()
            .key("flow-loop-drawer")
            .pin(None, Some(12.0), Some(16.0), Some(16.0))
            .w(DRAWER_WIDTH)
            .min_h(0.0)
            .radius(12.0)
            .fill(theme.colors.base)
            .border(1.0, theme.colors.border_overlay)
            .border_layout()
            .child(inner),
    ))
}

#[allow(clippy::too_many_arguments)]
fn drawer_header(
    state: &AppState,
    _project_id: &str,
    flow: &FlowLoop,
    _revision: u64,
    paused: bool,
    is_checking: bool,
    problems: &[usine_rune_core::api::types::ConfigProblem],
    theme: &UsineTheme,
) -> El {
    let loop_id_pause = flow.id.clone();
    let loop_id_preview = flow.id.clone();
    let mode_idx = match state.loops_ui.drawer_mode {
        DrawerEditorMode::Form => 0,
        DrawerEditorMode::Yaml => 1,
    };

    let pause_resume_btn = Button::new(if paused { "Resume" } else { "Pause" })
        .icon(if paused { &icons::PLAY } else { &icons::PAUSE })
        .variant(if paused {
            ButtonVariant::Contrast
        } else {
            ButtonVariant::Neutral
        })
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut AppState| {
            if paused {
                open_preview_modal(s, &loop_id_pause, true);
            } else {
                s.send(AppCommand::ToggleLoopPause {
                    loop_name: loop_id_pause.clone(),
                    pause: true,
                });
            }
        })
        .build(&theme.kit)
        .key("drawer-pause-resume-btn");

    let close_btn = IconButton::new(&icons::CLOSE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Close drawer")
        .on_press(|s: &mut AppState| close_loop_drawer(s))
        .build(&theme.kit)
        .key("drawer-close-btn");

    let top_row = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .child(
            text(flow.short_name.clone())
                .font(theme.heading_lg())
                .color(theme.colors.text)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
        .child(
            row()
                .h(20.0)
                .px(6.0)
                .gap(4.0)
                .center_y()
                .radius(4.0)
                .fill(theme.colors.surface0)
                .child(icon(stream_icon(&flow.stream), 11.0).color(theme.colors.subtext0))
                .child(
                    text(stream_short_label(&flow.stream))
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                ),
        )
        .child(status_badge(
            if paused { "paused" } else { "live" },
            None,
            theme,
        ))
        .child(el().grow(1.0))
        .child(pause_resume_btn)
        .child(close_btn);

    let mode_seg = SegmentedControl::new(&["Form", "YAML"], Some(mode_idx))
        .label("Editor mode")
        .fit()
        .on_pick(move |s: &mut AppState, idx, _| {
            let next_mode = if idx == 1 {
                DrawerEditorMode::Yaml
            } else {
                DrawerEditorMode::Form
            };
            if s.loops_ui.drawer_mode == next_mode {
                return;
            }
            if next_mode == DrawerEditorMode::Form && s.loops_ui.is_yaml_dirty() {
                // Keep unsaved YAML buffer untouched if returning via Discard/Save; allow switch
                // cleanly only after warning or reset.
            }
            s.loops_ui.drawer_mode = next_mode;
        })
        .build(&theme.kit)
        .key("drawer-mode-seg");

    let actions_row = row()
        .w_full()
        .center_y()
        .justify_between()
        .gap(8.0)
        .child(mode_seg)
        .child(
            row()
                .gap(4.0)
                .center_y()
                .child(
                    Button::new("Preview")
                        .icon(&icons::EYE)
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            open_preview_modal(s, &loop_id_preview, false);
                        })
                        .build(&theme.kit)
                        .key("drawer-preview-btn"),
                )
                .child(
                    IconButton::new(&icons::TRASH)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label("Delete loop")
                        .help("Delete loop")
                        .on_press(|s: &mut AppState| {
                            s.loops_ui.confirm_delete_loop = !s.loops_ui.confirm_delete_loop;
                        })
                        .build(&theme.kit)
                        .key("drawer-delete-btn"),
                ),
        );

    let (check_color, check_text) = if is_checking {
        (theme.colors.subtext0, "Checking…".to_owned())
    } else if problems.is_empty() {
        (theme.colors.run_succeeded, "No problems".to_owned())
    } else {
        (
            theme.colors.run_failed,
            format!(
                "{} {}",
                problems.len(),
                if problems.len() == 1 {
                    "problem"
                } else {
                    "problems"
                }
            ),
        )
    };

    let check_strip = row()
        .w_full()
        .center_y()
        .gap(6.0)
        .child(
            el().size(6.0, 6.0)
                .radius(3.0)
                .fill(check_color)
                .a11y_hidden(),
        )
        .child(text(check_text).font(theme.kit.ty.small).color(check_color));

    col()
        .w_full()
        .px(16.0)
        .pt(14.0)
        .pb(12.0)
        .gap(10.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(top_row)
        .child(actions_row)
        .child(check_strip)
}

fn drawer_section(idx: usize, title: &str, open: bool, content: El, theme: &UsineTheme) -> El {
    let chevron = if open {
        &icons::CHEVRON_DOWN
    } else {
        &icons::CHEVRON_RIGHT
    };
    let header = row()
        .key(format!("drawer-section-toggle-{idx}"))
        .w_full()
        .h(42.0)
        .px(16.0)
        .center_y()
        .justify_between()
        .hover(theme.colors.surface0.alpha(0.55))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            s.loops_ui.drawer_sections_open[idx] = !s.loops_ui.drawer_sections_open[idx];
        })
        .child(
            text(title.to_owned())
                .font(theme.kit.ty.body_medium)
                .color(theme.colors.text),
        )
        .child(icon(chevron, 13.0).color(theme.colors.subtext0));

    let mut sec = col()
        .w_full()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(header);
    if open {
        sec = sec.child(col().w_full().px(16.0).pt(4.0).pb(16.0).child(content));
    }
    sec
}

#[allow(clippy::too_many_arguments)]
fn yaml_mode_panel(
    state: &AppState,
    project_id: &str,
    loop_id: &str,
    expected: u64,
    original_text: &str,
    problems: &[usine_rune_core::api::types::ConfigProblem],
    theme: &UsineTheme,
) -> El {
    let lid_check = loop_id.to_owned();
    let lid_save = loop_id.to_owned();
    let proj_save = project_id.to_owned();
    let orig_text = original_text.to_owned();
    let is_dirty = state.loops_ui.yaml_edit.text != original_text;

    let mut panel = col()
        .key("drawer-yaml-panel")
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .child(
            text("Raw loop Markdown with YAML frontmatter. Saving writes directly to the store.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        );

    if !problems.is_empty() {
        let mut prob_col = col()
            .w_full()
            .padding(10.0)
            .gap(4.0)
            .radius(6.0)
            .fill(theme.colors.run_failed.alpha(0.12))
            .border(1.0, tone_border(theme.colors.run_failed));
        for p in problems {
            let path = p.path_strings().join(".");
            let line = if path.is_empty() {
                p.message.clone()
            } else {
                format!("{path}: {}", p.message)
            };
            prob_col = prob_col.child(
                text(line)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.run_failed)
                    .wrap(),
            );
        }
        panel = panel.child(prob_col);
    }

    panel
        .child(
            CodeEditor::new(&state.loops_ui.yaml_edit)
                .language("yaml")
                .line_numbers(true)
                .wrap(false)
                .height(440.0)
                .scroll_bar(true)
                .on_edit(|s: &mut AppState| &mut s.loops_ui.yaml_edit)
                .build(&theme.kit)
                .key("drawer-yaml-editor"),
        )
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .gap(8.0)
                .child(
                    text(if is_dirty { "Unsaved YAML edits" } else { "" })
                        .font(theme.kit.ty.small)
                        .color(theme.colors.needs_you),
                )
                .child(
                    row()
                        .gap(8.0)
                        .child(
                            Button::new("Check YAML")
                                .icon(&icons::CHECK)
                                .variant(ButtonVariant::Neutral)
                                .control_size(ControlSize::Small)
                                .on_press(move |s: &mut AppState| {
                                    let raw = s.loops_ui.yaml_edit.text.clone();
                                    trigger_loop_check(s, &lid_check, Some(raw));
                                })
                                .build(&theme.kit)
                                .key("drawer-yaml-check-btn"),
                        )
                        .child(
                            Button::new("Save YAML")
                                .variant(ButtonVariant::Contrast)
                                .control_size(ControlSize::Small)
                                .disabled(!is_dirty)
                                .on_press(move |s: &mut AppState| {
                                    let raw = s.loops_ui.yaml_edit.text.clone();
                                    s.send(AppCommand::SaveLoopText {
                                        project: proj_save.clone(),
                                        name: lid_save.clone(),
                                        expected,
                                        original_text: orig_text.clone(),
                                        text: raw,
                                        message: None,
                                    });
                                })
                                .build(&theme.kit)
                                .key("drawer-yaml-save-btn"),
                        ),
                ),
        )
}

/// Full-canvas `WritingSheet` overlay positioned over the canvas pane to the left of `LoopDrawer`.
pub fn writing_sheet_overlay(state: &AppState, loop_id: &str, theme: &UsineTheme) -> Option<El> {
    if !state.loops_ui.writing_sheet_open {
        return None;
    }
    let (flow, _, _) = state.loops_ui.effective_loop_pair(loop_id)?;
    let problems = field_problems(&state.loops_ui.problems_for_loop(loop_id), "prompt");
    let picker_open = state.loops_ui.payload_picker_open == Some(PayloadPickerTarget::Prompt);
    let loop_id_edit = flow.id.clone();

    let header = row()
        .w_full()
        .px(20.0)
        .py(12.0)
        .center_y()
        .justify_between()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text(format!("Prompt of {}", flow.short_name))
                        .font(theme.heading_lg())
                        .color(theme.colors.text),
                )
                .child(
                    text("Markdown")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                ),
        )
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    Button::new("Insert field")
                        .icon(&icons::CODE)
                        .variant(if picker_open {
                            ButtonVariant::Neutral
                        } else {
                            ButtonVariant::GhostMuted
                        })
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| {
                            if s.loops_ui.payload_picker_open == Some(PayloadPickerTarget::Prompt) {
                                s.loops_ui.payload_picker_open = None;
                            } else {
                                s.loops_ui.payload_picker_open = Some(PayloadPickerTarget::Prompt);
                                s.loops_ui.payload_filter_edit = rune::TextEdit::default();
                            }
                        })
                        .build(&theme.kit)
                        .key("writing-sheet-fields-btn"),
                )
                .child(
                    Button::new("Done")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut AppState| s.loops_ui.writing_sheet_open = false)
                        .build(&theme.kit)
                        .key("writing-sheet-done-btn"),
                ),
        );

    let mut content = col()
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .padding(20.0)
        .gap(12.0);

    if picker_open {
        content = content.child(payload_field_picker(
            state,
            &flow,
            PayloadPickerTarget::Prompt,
            theme,
        ));
    }
    if let Some(err) = problems_list_el(&problems, theme) {
        content = content.child(err);
    }

    let editor_h = (state.loops_ui.viewport_size[1] - 110.0).clamp(240.0, 560.0);
    content = content.child(
        CodeEditor::new(&state.loops_ui.prompt_edit)
            .language("markdown")
            .line_numbers(true)
            .wrap(true)
            .height(editor_h)
            .scroll_bar(true)
            .on_edit(|s: &mut AppState| &mut s.loops_ui.prompt_edit)
            .on_change(move |s: &mut AppState, _| {
                let body = s.loops_ui.prompt_edit.text.clone();
                edit_loop_field_and_check(s, &loop_id_edit, "body", Some(Value::String(body)));
            })
            .build(&theme.kit)
            .key("writing-sheet-editor"),
    );

    Some(
        col()
            .key("flow-writing-sheet")
            .pin(Some(0.0), Some(0.0), Some(DRAWER_WIDTH + 24.0), Some(0.0))
            .fill(theme.colors.base)
            .child(header)
            .child(content),
    )
}
