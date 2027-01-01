//! Project Loops workspace: GPU-accelerated Flow canvas diagram, inline popovers, LoopDrawer
//! editor, List view, New loop creation, and Preview/Resume modal.

pub mod actions;
pub mod canvas;
pub mod create;
pub mod drawer;
mod fields;
pub mod label_form;
pub mod list;
pub mod nodes;
pub mod popovers;
pub mod preview;
mod source;
pub mod state;

use rune::{Cx, El, Tx, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{LoopCan, LoopFileView, QuarantinedLoopView};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::{
    EntitySaveFailure, FlowStream, project_loops, project_quarantined, short_name,
};

use crate::commands::ids;
use crate::commands::page::{self, PageButton};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{Callout, SegmentedControl, empty_state, page_frame, page_header};
use crate::ui::loops::state::{
    DrawerOverlay, FlowSceneData, open_new_loop_modal, request_view_mode,
};

pub(crate) use actions::{
    can_save, covers_flow, discard_yaml, fit_active_project, set_view_mode, show_loop_drawer,
    shows_flow,
};
pub use actions::{handle_key, handle_key_up};
pub(crate) use source::{open as open_source, open_unloaded};
pub use state::{
    DrawerEditorMode, LabelFormState, LoopsUiState, LoopsViewMode, discard_flow_changes,
    open_label_popover, open_loop_drawer,
};
pub(crate) use state::{close_loop_drawer, save_flow_changes};

/// Returns whether the page shows a dialog, or a form that the project's drafts don't hold yet.
pub fn form_open(state: &AppState) -> bool {
    let ui = &state.loops_ui;
    if shows_source(state) {
        return false;
    }
    ui.new_loop.is_some()
        || ui.preview.is_some()
        || ui.open_label.is_some()
        || ui.drawer_overlay == Some(DrawerOverlay::ConfirmDelete)
        || outcome_form_shown(state)
}

/// Returns whether the page shows the form of an outcome, in the drawer or in a popover.
fn outcome_form_shown(state: &AppState) -> bool {
    state.loops_ui.view_mode == LoopsViewMode::Flow
        && !shows_source(state)
        && (drawer::shows_outcome_form(state) || popovers::shows_outcome_form(state))
}

/// Returns whether the source of one loop takes the place of the loops.
pub(crate) fn shows_source(state: &AppState) -> bool {
    state.loops_ui.source.kind == "loop"
}

/// The loop whose source or drawer the page shows.
pub(crate) fn shown_loop(state: &AppState) -> Option<&str> {
    let ui = &state.loops_ui;
    if shows_source(state) {
        return Some(&ui.source.identifier);
    }
    let drawer = ui.drawer_loop.as_deref();
    drawer.filter(|_| ui.view_mode == LoopsViewMode::Flow)
}

/// Returns whether the member can create a loop in `project_id`.
fn can_create_loop(state: &AppState, project_id: &str) -> bool {
    state
        .project_by_id(project_id)
        .and_then(|project| project.can.as_ref())
        .is_some_and(|can| can.create_entity.loop_entity.allowed)
}

/// Closes each open form whose change the member can no longer make, and shows a member who can only
/// read the current YAML of the open loop.
pub(crate) fn follow_access(state: &mut AppState) {
    if !state.loops_ui.can_edit() {
        state.loops_ui.close_editors();
        state.loops_ui.show_current_yaml();
    }
    if state.loops_ui.new_loop.is_some() {
        let project = state.loops_ui.project.as_deref();
        if !project.is_some_and(|project| can_create_loop(state, project)) {
            state.loops_ui.new_loop = None;
        }
    }
}

/// Main Loops screen entry point rendered inside the application shell.
pub fn view(
    state: &AppState,
    project_id: &str,
    theme: &UsineTheme,
    cx: &mut Cx<AppState>,
    overlays: &mut Vec<El>,
) -> El {
    if shows_source(state) {
        return source::view(state, project_id, theme);
    }
    let scene = state
        .loops_ui
        .build_scene_data(project_id, state.configuration.as_ref());

    let header = header_bar(state, project_id, theme);
    let failures_banner = draft_failures_banner(state, project_id, theme);

    let workspace = match state.loops_ui.view_mode {
        LoopsViewMode::Flow => flow_workspace(state, project_id, &scene, theme, cx, overlays),
        LoopsViewMode::List => list::view(state, project_id, theme),
    };

    // Mount overlays in priority order (popovers -> creation/preview). The leave guard dialog is
    // mounted by `ui::shell` so it stays reachable even on blocking screens (e.g. version gate).
    if state.loops_ui.view_mode == LoopsViewMode::Flow {
        popovers::mount_popovers(state, &scene, theme, overlays);
    }
    create::mount_new_loop_dialog(state, project_id, theme, overlays);
    preview::mount_preview_dialog(state, theme, overlays);

    let mut page = col()
        .key("loops-workspace")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .on_key_up(|s: &mut AppState, ev, _| handle_key_up(s, ev))
        .child(header);

    if let Some(banner) = failures_banner {
        page = page.child(banner);
    }

    page.child(workspace)
}

fn pause_resume_button(name: &str, paused: bool, can: Option<&LoopCan>, theme: &UsineTheme) -> El {
    let label = if paused { "Resume" } else { "Pause" };
    let title = format!("{label} {}", short_name(name));
    let id = if paused {
        ids::LOOP_RESUME
    } else {
        ids::LOOP_PAUSE
    };
    let command = id.on(name);
    let takes = page::takes(
        command.clone(),
        &title,
        false,
        can.map(|c| if paused { &c.unpause } else { &c.pause }),
    );
    let name = name.to_owned();
    Button::new(label)
        .icon(if paused { &icons::PLAY } else { &icons::PAUSE })
        .variant(if paused {
            ButtonVariant::Contrast
        } else {
            ButtonVariant::Neutral
        })
        .control_size(ControlSize::Small)
        .page_action(command, title, takes, move |s| {
            if paused {
                state::open_preview_modal(s, &name, true);
            } else {
                s.send(AppCommand::ToggleLoopPause {
                    loop_name: name.clone(),
                    pause: true,
                });
            }
        })
        .build(&theme.kit)
}

fn loop_summary(state: &AppState, project_id: &str) -> String {
    let config = state.configuration.as_ref();
    let loops = config
        .map(|c| project_loops(c, project_id))
        .unwrap_or_default();
    let count = loops.len();
    let paused = loops.iter().filter(|lp| lp.paused).count();
    let quarantined = config.map_or(0, |c| project_quarantined(c, project_id).len());
    let mut summary = if count == 1 {
        "1 loop".to_owned()
    } else {
        format!("{count} loops")
    };
    if paused > 0 {
        summary.push_str(&format!(", {paused} paused"));
    }
    if quarantined > 0 {
        summary.push_str(&format!(", {quarantined} not loaded"));
    }
    summary
}

fn header_bar(state: &AppState, project_id: &str, theme: &UsineTheme) -> El {
    let mode_switch = SegmentedControl::new(
        "loops-view-switch",
        "Loops view",
        [(LoopsViewMode::Flow, "Flow"), (LoopsViewMode::List, "List")],
        state.loops_ui.view_mode,
    )
    .on_pick(|s, mode, _| request_view_mode(s, mode))
    .build(theme);

    let dirty = state.loops_ui.has_unsaved_changes();
    let dirty_total =
        state.loops_ui.drafts.dirty_counts().total() + usize::from(state.loops_ui.is_yaml_dirty());
    let saving = state.loops_ui.saving.is_some();

    let mut right = row()
        .key("loops-header-actions")
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .motion(rune::Spring::NONE);
    if dirty && state.loops_ui.can_edit() {
        right = right
            .child(
                text(if dirty_total == 1 {
                    "Unsaved change".to_owned()
                } else {
                    format!("{dirty_total} unsaved changes")
                })
                .key("loops-dirty-badge")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
            )
            .child(
                Button::new(if saving { "Saving…" } else { "Save" })
                    .icon(&icons::CHECK)
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Regular)
                    .disabled(!can_save(state))
                    .on_press(|s: &mut AppState, tx: &mut Tx| {
                        s.run_command(ids::FLOW_SAVE, tx);
                    })
                    .build(&theme.kit)
                    .key("loops-save-btn")
                    .motion(rune::Spring::NONE),
            )
            .child(
                Button::new("Discard")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Regular)
                    .disabled(saving)
                    .on_press(|s: &mut AppState| discard_flow_changes(s))
                    .build(&theme.kit)
                    .key("loops-discard-btn")
                    .motion(rune::Spring::NONE),
            );
    } else if let Some(summary) = &state.loops_ui.save_summary {
        right = right.child(
            text(summary.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    }

    right = right
        .child(mode_switch)
        .children(can_create_loop(state, project_id).then(|| {
            Button::new("New loop")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| open_new_loop_modal(s))
                .build(&theme.kit)
                .key("loops-new-btn")
                .motion(rune::Spring::NONE)
        }));

    page_frame(col(), theme)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(page_header(
            state,
            text("Loops"),
            None,
            Some(
                text(loop_summary(state, project_id))
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text_muted)
                    .truncate(),
            ),
            Some(right),
            theme,
        ))
}

fn draft_failures_banner(state: &AppState, project_id: &str, theme: &UsineTheme) -> Option<El> {
    let mut rows: Vec<El> = Vec::new();
    let saving = state.loops_ui.saving.is_some();

    for id in state.loops_ui.deleted_unsaved() {
        let short = short_name(id);
        let deleted = id.to_owned();
        rows.push(
            row()
                .key(format!("deleted-loop-{id}"))
                .w_full()
                .center_y()
                .justify_between()
                .gap(12.0)
                .child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .child(icon(&icons::ALERT, 13.0).color(theme.colors.run_failed))
                        .child(
                            text(format!(
                                "Loop {short} was deleted. Your unsaved changes to it can't be saved."
                            ))
                            .font(theme.kit.ty.small)
                            .color(theme.ink(theme.colors.run_failed))
                            .wrap_anywhere()
                            .shrink(),
                        ),
                )
                .child(
                    Button::new("Discard changes")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .disabled(saving)
                        .on_press(move |s: &mut AppState| {
                            s.loops_ui.forget_loop(&deleted);
                        })
                        .build(&theme.kit)
                        .key(format!("discard-deleted-loop-{id}")),
                ),
        );
    }

    for (key, draft) in &state.loops_ui.drafts.labels {
        let Some(failure) = &draft.failure else {
            continue;
        };
        let is_new_label = draft.is_new;
        let label_name = draft
            .original_name
            .as_deref()
            .unwrap_or(&draft.name)
            .to_owned();
        let reason = format_save_failure(failure);
        let key_reload = key.clone();
        let proj = project_id.to_owned();
        let ident = format!("{project_id}/{label_name}");
        rows.push(
            row()
                .key(format!("draft-failure-label-{key}"))
                .w_full()
                .center_y()
                .justify_between()
                .gap(12.0)
                .child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .child(icon(&icons::ALERT, 13.0).color(theme.colors.run_failed))
                        .child(
                            text(format!("Label {label_name} not saved. {reason}"))
                                .font(theme.kit.ty.small)
                                .color(theme.ink(theme.colors.run_failed))
                                .wrap_anywhere()
                                .shrink(),
                        ),
                )
                .child(
                    Button::new(if is_new_label {
                        "Discard label"
                    } else {
                        "Reload label"
                    })
                    .icon(&icons::REFRESH)
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .disabled(saving)
                    .on_press(move |s: &mut AppState| {
                        s.loops_ui.drafts.reload_label(&key_reload);
                        s.loops_ui
                            .save_errors
                            .remove(&format!("label:{key_reload}:create"));
                        s.loops_ui
                            .save_errors
                            .remove(&format!("label:{key_reload}:remove"));
                        if !is_new_label {
                            s.send(AppCommand::ReloadFlowEntity {
                                project: proj.clone(),
                                kind: "label".to_owned(),
                                identifier: ident.clone(),
                            });
                        }
                    })
                    .build(&theme.kit)
                    .key(format!("reload-label-btn-{key}")),
                ),
        );
    }

    if let Some(lanes_draft) = &state.loops_ui.drafts.lanes
        && let Some(failure) = &lanes_draft.failure
    {
        let reason = format_save_failure(failure);
        let proj = project_id.to_owned();
        rows.push(
            row()
                .key("draft-failure-lanes")
                .w_full()
                .center_y()
                .justify_between()
                .gap(12.0)
                .child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .child(icon(&icons::ALERT, 13.0).color(theme.colors.run_failed))
                        .child(
                            text(format!("Board lanes not saved. {reason}"))
                                .font(theme.kit.ty.small)
                                .color(theme.ink(theme.colors.run_failed))
                                .wrap_anywhere()
                                .shrink(),
                        ),
                )
                .child(
                    Button::new("Reload lanes")
                        .icon(&icons::REFRESH)
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .disabled(saving)
                        .on_press(move |s: &mut AppState| {
                            s.loops_ui.drafts.reload_lanes();
                            s.send(AppCommand::ReloadFlowEntity {
                                project: proj.clone(),
                                kind: "project".to_owned(),
                                identifier: proj.clone(),
                            });
                        })
                        .build(&theme.kit)
                        .key("reload-lanes-btn"),
                ),
        );
    }

    if rows.is_empty() {
        return None;
    }

    Some(
        Callout::danger()
            .role("alert")
            .hide_icon()
            .children(rows)
            .build(&theme.kit)
            .key("flow-draft-failures"),
    )
}

fn format_save_failure(failure: &EntitySaveFailure) -> String {
    match failure {
        EntitySaveFailure::Stale { .. } => {
            "The configuration changed since this page read it. Reload drops this change."
                .to_owned()
        }
        EntitySaveFailure::Invalid { message, problems } => {
            if problems.is_empty() {
                message.clone()
            } else {
                problems
                    .iter()
                    .map(|p| p.message.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            }
        }
        EntitySaveFailure::Failed { message } => message.clone(),
    }
}

fn flow_workspace(
    state: &AppState,
    project_id: &str,
    scene: &FlowSceneData,
    theme: &UsineTheme,
    cx: &mut Cx<AppState>,
    overlays: &mut Vec<El>,
) -> El {
    let config = state.configuration.as_ref();
    let loops = config
        .map(|cfg| project_loops(cfg, project_id))
        .unwrap_or_default();
    let quarantined: Vec<&QuarantinedLoopView> = config
        .map(|cfg| project_quarantined(cfg, project_id))
        .unwrap_or_default();
    let (schedule_loops, other_loops): (Vec<_>, Vec<_>) =
        strip_loops(state, scene, &loops, &quarantined)
            .into_iter()
            .partition(|entry| entry.stream == FlowStream::Schedule);

    let canvas_area = if loops.is_empty()
        && quarantined.is_empty()
        && scene.effective_loops.is_empty()
        && !state.loops_ui.loading_entities
    {
        col()
            .key("flow-empty-state")
            .w_full()
            .grow(1.0)
            .padding(24.0)
            .child(empty_state(
                &icons::LOOPS,
                "No loops in this project",
                "New loops start paused.",
                can_create_loop(state, project_id).then(|| {
                    Button::new("New loop")
                        .icon(&icons::PLUS)
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .on_press(|s: &mut AppState| open_new_loop_modal(s))
                        .build(&theme.kit)
                        .key("flow-empty-new-loop")
                }),
                theme,
            ))
    } else {
        let mut pane = el()
            .key("flow-canvas-pane")
            .w_full()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .min_h(0.0)
            .child(canvas::view(state, project_id, scene, theme, cx));

        if let Some(loop_id) = &state.loops_ui.drawer_loop
            && let Some(sheet) = drawer::writing_sheet_overlay(state, loop_id, theme)
        {
            pane = pane.child(sheet);
        }
        pane
    };

    // The drawer covers the canvas only, so that the strips below it stay in reach.
    let mut stage = col()
        .key("flow-stage")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .min_h(0.0)
        .child(canvas_area);
    if let Some(loop_id) = &state.loops_ui.drawer_loop {
        stage = stage.children(drawer::loop_drawer(
            state, project_id, loop_id, scene, theme, overlays,
        ));
    }

    let mut workspace = col()
        .key("flow-workspace-split")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .min_h(0.0)
        .child(stage);

    if !schedule_loops.is_empty() || !other_loops.is_empty() || !quarantined.is_empty() {
        let mut strips = col()
            .key("flow-bottom-strips")
            .w_full()
            .px(24.0)
            .py(8.0)
            .gap(12.0)
            .fill(theme.colors.panel)
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
        if !schedule_loops.is_empty() {
            let heading = schedule_heading(theme);
            strips = strips.child(
                loop_strip(Some(heading), &schedule_loops, theme).key("flow-schedule-strip"),
            );
        }
        if !other_loops.is_empty() {
            strips = strips.child(loop_strip(None, &other_loops, theme).key("flow-loop-strip"));
        }
        if !quarantined.is_empty() {
            strips = strips.child(quarantined_strip(&quarantined, theme));
        }
        workspace = workspace.child(strips);
    }

    workspace
}

/// A loop in a strip below the canvas.
struct StripLoop<'a> {
    id: &'a str,
    stream: FlowStream,
    cron: Option<&'a str>,
    paused: bool,
}

/// Returns the loops that the canvas has no node for: those of the configuration, then those that it
/// doesn't have yet, such as a loop that was just created. A quarantined loop has a card instead.
fn strip_loops<'a>(
    state: &AppState,
    scene: &'a FlowSceneData,
    configured: &[&'a LoopFileView],
    quarantined: &[&QuarantinedLoopView],
) -> Vec<StripLoop<'a>> {
    let ui = &state.loops_ui;
    let config = state.configuration.as_ref();
    let known = |id: &str| {
        configured.iter().any(|lp| lp.name == id) || quarantined.iter().any(|lp| lp.name == id)
    };
    let below = configured.iter().filter(|lp| !ui.canvas_shows(lp, config));
    let unlisted = scene.effective_loops.iter();
    below
        .filter_map(|lp| {
            Some(StripLoop {
                id: &lp.name,
                stream: ui.effective_stream(lp)?,
                cron: lp.effective_cron(),
                paused: lp.paused,
            })
        })
        .chain(
            unlisted
                .filter(|flow| !known(&flow.id) && !ui.canvas_has(flow, config))
                .map(|flow| StripLoop {
                    id: &flow.id,
                    stream: flow.stream.clone(),
                    cron: flow.cron.as_deref(),
                    paused: false,
                }),
        )
        .collect()
}

/// Renders the loops of a strip, each with its cron or its stream's name.
fn loop_strip(heading: Option<El>, loops: &[StripLoop<'_>], theme: &UsineTheme) -> El {
    let mut chips = row().gap(12.0).center_y().flex_wrap();
    for StripLoop {
        id,
        stream,
        cron,
        paused,
    } in loops
    {
        let starts_on = match stream {
            FlowStream::Schedule => cron.unwrap_or("schedule").to_owned(),
            other => nodes::stream_short_label(other),
        };
        let name_click = (*id).to_owned();
        chips = chips.child(
            row()
                .key(format!("loop-strip-{id}"))
                .h(24.0)
                .px(8.0)
                .gap(6.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .hover(theme.colors.hover_subtle)
                .cursor(rune::Cursor::Pointer)
                .on_press(move |s: &mut AppState| {
                    state::open_loop_drawer(s, &name_click);
                })
                .child(nodes::stream_marks(
                    std::slice::from_ref(stream),
                    theme.colors.text_muted,
                ))
                .child(
                    text(short_name(id).to_owned())
                        .font(theme.mono_sm())
                        .color(theme.ink(theme.colors.accent)),
                )
                .child(
                    text(starts_on)
                        .font(theme.mono_sm())
                        .color(theme.detail_ink),
                )
                .children(paused.then(|| {
                    text("paused")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted)
                })),
        );
    }

    row()
        .w_full()
        .gap(12.0)
        .center_y()
        .flex_wrap()
        .children(heading)
        .child(chips)
}

fn schedule_heading(theme: &UsineTheme) -> El {
    row()
        .gap(6.0)
        .center_y()
        .child(
            text("Schedule loops")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text),
        )
        .child(
            text("They start on a clock and change no labels.")
                .font(theme.kit.ty.small)
                .color(theme.detail_ink),
        )
}

fn quarantined_strip(loops: &[&QuarantinedLoopView], theme: &UsineTheme) -> El {
    let mut cards = row().gap(8.0).flex_wrap();
    for q in loops {
        cards = cards.child(
            Callout::danger()
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .justify_between()
                        .child(
                            text(short_name(&q.name).to_owned())
                                .font(theme.mono_sm())
                                .color(theme.colors.text)
                                .truncate()
                                .shrink()
                                .min_w(0.0),
                        )
                        .child(
                            text("Not loaded")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.ink(theme.colors.run_failed))
                                .shrink_by(0.0),
                        ),
                )
                .child(
                    row().w_full().child(
                        text(q.error.display_message().to_owned())
                            .font(theme.kit.ty.small)
                            .color(theme.ink(theme.colors.run_failed))
                            .truncate(),
                    ),
                )
                .build(&theme.kit)
                .key(format!("quarantined-strip-{}", q.name))
                .w(280.0),
        );
    }

    col()
        .key("flow-quarantined-strip")
        .w_full()
        .gap(6.0)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text("Not loaded")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.ink(theme.colors.run_failed)),
                )
                .child(
                    text("No runs until the file loads.")
                        .font(theme.kit.ty.small)
                        .color(theme.detail_ink),
                ),
        )
        .child(cards)
}
