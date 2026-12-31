//! Floating right `LoopDrawer` (`448 px`) with Form & YAML modes, plus the full-canvas
//! `WritingSheet` prompt overlay.

mod effects;
mod facts;
mod menu;
pub mod settings;
pub mod task;
pub mod triggers;

use rune::{Cursor, El, ScrollSpec, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, CodeEditor, ControlSize, IconButton, IconButtonVariant, ScrollBar,
};
use serde_json::Value;
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::{EntitySaveFailure, FlowLoop, ProblemPlace, problem_place};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::code_lines::syntax_theme;
use crate::ui::components::{
    Callout, Pill, SegmentedControl, keep_scroll, overlay_surface, status_badge,
};
use crate::ui::loops::actions::discard_yaml;
use crate::ui::loops::fields::{field_button, payload_field_picker, picker_shortcut};
use crate::ui::loops::nodes::{stream_icon, stream_short_label};
use crate::ui::loops::state::{
    DRAWER_WIDTH, DrawerEditorMode, FlowSceneData, PayloadPickerTarget, close_loop_drawer,
    edit_loop_field_and_check, open_preview_modal, save_flow_changes, trigger_loop_check,
};
use effects::effects_section;
use facts::{settings_facts, task_facts, trigger_facts};
use settings::settings_section;
use task::{labels_section, task_section};
use triggers::{field_problems, problems_list_el, triggers_section};

/// The index of the "Label changes" section, which holds the form that adds an outcome.
const LABELS: usize = 2;
/// The index of the `github.labels` section, below "Label changes".
const EFFECTS: usize = 4;

fn has_labels_section(state: &AppState, flow: &FlowLoop) -> bool {
    flow.stream.is_item_stream()
        || state
            .capabilities
            .stream(flow.stream.as_wire())
            .is_some_and(|stream| stream.labels)
}

/// Returns whether the drawer shows the form that adds an outcome.
pub(super) fn shows_outcome_form(state: &AppState) -> bool {
    let ui = &state.loops_ui;
    let open = ui.drawer_loop.as_deref();
    ui.drawer_mode == DrawerEditorMode::Form
        && ui.drawer_sections_open[LABELS]
        && open
            .and_then(|id| ui.effective_loop_pair(id))
            .is_some_and(|(flow, ..)| {
                has_labels_section(state, &flow) && task::adds_outcome(state, &flow)
            })
}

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
    let editable = state.loops_ui.can_edit();

    let menu = menu::actions(state, project_id, loop_id, &stored, theme, overlays);
    let header = drawer_header(state, &flow, is_checking, &problems, menu, theme);

    let mut body = col().w_full().gap(0.0);

    // Stale conflict / save failure / check error / general problems banners
    let mut alerts = col().w_full().px(16.0).gap(8.0);
    let mut has_alerts = false;

    if let Some(EntitySaveFailure::Stale { message, .. }) = failure {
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
    } else if let Some(EntitySaveFailure::Failed { message }) = failure {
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

    if let Some(unreadable) = state.loops_ui.unreadable.get(loop_id) {
        has_alerts = true;
        let edited = state.loops_ui.yaml_edit_revision();
        let older_edit = edited.filter(|revision| *revision < unreadable.number);
        let source = match older_edit {
            Some(revision) => format!(
                " YAML keeps your edit of revision {revision}. Copy what you need, then discard it to see the new source."
            ),
            None if state.loops_ui.drawer_mode == DrawerEditorMode::Form => {
                " Select YAML to read or edit the source.".to_owned()
            }
            None => String::new(),
        };
        let mut callout = Callout::warning()
            .title(format!(
                "The form can't show revision {}",
                unreadable.number
            ))
            .description(format!(
                "{}. The form still shows revision {}.{source}",
                unreadable.error.trim_end_matches('.'),
                stored.number
            ));
        if older_edit.is_some() {
            callout = callout.action(
                Button::new("Discard YAML edit")
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .disabled(state.loops_ui.saving.is_some())
                    .on_press(discard_yaml)
                    .build(&theme.kit)
                    .key("drawer-discard-yaml-btn"),
            );
        }
        alerts = alerts.child(callout.build(&theme.kit).key("drawer-unreadable-callout"));
    }

    let general_probs: Vec<String> = problems
        .iter()
        .filter(|p| problem_place(p) == ProblemPlace::General)
        .map(|p| p.message.clone())
        .collect();
    if let Some(gen_el) = problems_list_el(&general_probs, theme) {
        has_alerts = true;
        alerts = alerts.child(
            Callout::danger()
                .role("alert")
                .title("The server refused this loop:")
                .child(gen_el)
                .build(&theme.kit),
        );
    }

    if has_alerts {
        body = body.child(alerts.pb(12.0));
    }

    match state.loops_ui.drawer_mode {
        DrawerEditorMode::Form => {
            let s0 = state.loops_ui.drawer_sections_open[0];
            let s1 = state.loops_ui.drawer_sections_open[1];
            let s2 = state.loops_ui.drawer_sections_open[LABELS];
            let s3 = state.loops_ui.drawer_sections_open[3];

            let (triggers, task, settings) = if editable {
                (
                    triggers_section(state, &flow, scene, &problems, theme),
                    task_section(state, &flow, &problems, theme, overlays),
                    settings_section(state, project_id, &flow, scene, &problems, theme, overlays),
                )
            } else {
                (
                    trigger_facts(state, &flow, &scene.labels, theme),
                    task_facts(state, &flow, theme),
                    settings_facts(state, &flow, theme),
                )
            };

            body = body
                .child(drawer_section(0, "Triggers", s0, triggers, theme))
                .child(drawer_section(1, "Agent task", s1, task, theme))
                .children(has_labels_section(state, &flow).then(|| {
                    drawer_section(
                        LABELS,
                        "Label changes",
                        s2,
                        labels_section(state, &flow, scene, &problems, theme),
                        theme,
                    )
                }))
                .children(effects_section(&flow, &scene.labels, theme).map(|effects| {
                    let open = state.loops_ui.drawer_sections_open[EFFECTS];
                    drawer_section(EFFECTS, "github.labels", open, effects, theme)
                }))
                .child(drawer_section(3, "More settings", s3, settings, theme));
        }
        DrawerEditorMode::Yaml => {
            body = body.child(yaml_mode_panel(state, &flow.id, &problems, theme));
        }
    }

    let scroll = keep_scroll(
        col()
            .key("loop-drawer-scroll")
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(body.pb(24.0)),
        "loop-drawer-scroll",
        state,
    )
    .scroll_bar_styled(theme.scroll_bar());

    Some(
        overlay_surface(col(), theme)
            .key("flow-loop-drawer")
            .role("dialog")
            .label("Loop editor")
            .pin(None, Some(12.0), Some(16.0), Some(16.0))
            .w(DRAWER_WIDTH)
            .min_h(0.0)
            // Without a handler here, a click on a disabled button reaches the canvas behind the
            // drawer, which closes it.
            .on_drag(|_: &mut AppState, _, tx| tx.live_only())
            .child(header)
            .child(scroll),
    )
}

fn drawer_header(
    state: &AppState,
    flow: &FlowLoop,
    is_checking: bool,
    problems: &[usine_rune_core::api::types::ConfigProblem],
    menu: El,
    theme: &UsineTheme,
) -> El {
    let loop_id_preview = flow.id.clone();

    let configured = state
        .configuration
        .as_ref()
        .and_then(|cfg| cfg.loops.iter().find(|lp| lp.name == flow.id));
    let paused = configured.is_some_and(|lp| lp.paused);
    let can = configured.and_then(|lp| lp.can.as_ref());
    let pause_resume_btn =
        super::pause_resume_button(&flow.id, paused, can, theme).key("drawer-pause-resume-btn");

    let close_btn = IconButton::new(&icons::CLOSE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Close drawer")
        .on_press(|s: &mut AppState| {
            close_loop_drawer(s);
        })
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
            Pill::new(stream_short_label(&flow.stream))
                .icon(stream_icon(&flow.stream), theme.colors.text_muted)
                .build(theme),
        )
        .child(status_badge(
            if paused { "paused" } else { "live" },
            None,
            theme,
        ))
        .child(el().grow(1.0))
        .child(pause_resume_btn)
        .child(close_btn);

    let mode_seg = SegmentedControl::new(
        "drawer-mode-seg",
        "Editor mode",
        [
            (DrawerEditorMode::Form, "Form"),
            (DrawerEditorMode::Yaml, "YAML"),
        ],
        state.loops_ui.drawer_mode,
    )
    .on_pick(|s, mode, _| s.loops_ui.drawer_mode = mode)
    .build(theme);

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
                .child(menu),
        );

    let (check_color, check_text) = if is_checking {
        (theme.colors.text_muted, "Checking…".to_owned())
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
                .radius(theme.kit.radius.xs)
                .fill(check_color)
                .a11y_hidden(),
        )
        .child(
            text(check_text)
                .font(theme.kit.ty.small)
                .color(theme.ink(check_color)),
        );

    col()
        .w_full()
        .px(16.0)
        .pt(12.0)
        .pb(12.0)
        .gap(12.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(top_row)
        .child(actions_row)
        .children(state.loops_ui.can_edit().then_some(check_strip))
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
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            s.loops_ui.drawer_sections_open[idx] = !s.loops_ui.drawer_sections_open[idx];
        })
        .child(
            text(title.to_owned())
                .font(theme.kit.ty.body_medium)
                .color(theme.colors.text),
        )
        .child(icon(chevron, 13.0).color(theme.colors.text_muted));

    let mut sec = col()
        .w_full()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(header);
    if open {
        sec = sec.child(col().w_full().px(16.0).pt(4.0).pb(16.0).child(content));
    }
    sec
}

fn yaml_mode_panel(
    state: &AppState,
    loop_id: &str,
    problems: &[usine_rune_core::api::types::ConfigProblem],
    theme: &UsineTheme,
) -> El {
    let lid_check = loop_id.to_owned();
    let is_dirty = state.loops_ui.is_yaml_dirty();
    let editable = state.loops_ui.can_edit();

    let mut panel = col()
        .key("drawer-yaml-panel")
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .child(
            text(if editable {
                "Raw loop Markdown with YAML frontmatter. Saving writes directly to the store."
            } else {
                "Raw loop Markdown with YAML frontmatter."
            })
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted)
            .wrap(),
        );

    if !problems.is_empty() {
        let mut prob_col = Callout::danger().role("alert");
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
                    .color(theme.ink(theme.colors.run_failed))
                    .wrap(),
            );
        }
        panel = panel.child(prob_col.build(&theme.kit));
    }

    panel = panel.child(
        CodeEditor::new(state.loops_ui.shown_yaml())
            .language("yaml")
            .syntax_theme(syntax_theme(theme))
            .line_numbers(true)
            .wrap(false)
            .height(440.0)
            .read_only(!editable)
            .scroll_bar_styled(theme.scroll_bar())
            .on_edit(|s: &mut AppState| s.loops_ui.shown_yaml_mut())
            .build(&theme.detail_kit())
            .key("drawer-yaml-editor"),
    );
    if !editable {
        return panel;
    }

    panel.child(
        row()
            .w_full()
            .center_y()
            .justify_between()
            .gap(8.0)
            .child(
                text(if is_dirty { "Unsaved YAML edits" } else { "" })
                    .font(theme.kit.ty.small)
                    .color(theme.ink(theme.colors.needs_you)),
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
                                let raw = s.loops_ui.yaml.edit.text.clone();
                                trigger_loop_check(s, &lid_check, Some(raw));
                            })
                            .build(&theme.kit)
                            .key("drawer-yaml-check-btn"),
                    )
                    .child(
                        Button::new("Save YAML")
                            .variant(ButtonVariant::Contrast)
                            .control_size(ControlSize::Small)
                            .disabled(!state.loops_ui.can_save_yaml())
                            .on_press(save_flow_changes)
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
                        .color(theme.detail_ink),
                ),
        )
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    field_button(state, PayloadPickerTarget::Prompt, "Insert field", theme)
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
            .syntax_theme(syntax_theme(theme))
            .line_numbers(true)
            .wrap(true)
            .height(editor_h)
            .scroll_bar_styled(theme.scroll_bar())
            .on_edit(|s: &mut AppState| &mut s.loops_ui.prompt_edit)
            .on_change(move |s: &mut AppState, _| {
                let body = s.loops_ui.prompt_edit.text.clone();
                edit_loop_field_and_check(s, &loop_id_edit, "body", Some(Value::String(body)));
            })
            .build(&theme.detail_kit())
            .on_key_preview(picker_shortcut(PayloadPickerTarget::Prompt))
            .key("writing-sheet-editor"),
    );

    Some(
        overlay_surface(col(), theme)
            .key("flow-writing-sheet")
            .pin(Some(0.0), Some(0.0), Some(DRAWER_WIDTH + 24.0), Some(0.0))
            .child(header)
            .child(content),
    )
}
