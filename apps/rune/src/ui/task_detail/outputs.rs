//! `TaskOutputs` list and lazy dispatch helpers for step outputs, walkthrough review marks,
//! and project git blobs.

use crate::ui::components::read::DetailPrefetch;
use rune::{El, FileDialogOptions, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Markdown};
use usine_rune_core::api::types::{TaskOutputView, TaskView};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, TaskState, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{open_external_url, panel_card, section_heading};
use crate::ui::run::parts::{short_loop_name, short_prefix};

/// Returns whether `output` is a compiled Balade walkthrough (`type == "balade.walkthrough"`).
pub fn is_walkthrough_output(output: &TaskOutputView) -> bool {
    output.output_type == "balade.walkthrough"
}

/// Returns all walkthrough outputs on `task`, newest first.
pub fn walkthroughs_of(task: &TaskView) -> Vec<&TaskOutputView> {
    task.outputs
        .iter()
        .filter(|o| is_walkthrough_output(o))
        .collect()
}

/// Returns all non-walkthrough outputs on `task`, newest first.
pub fn other_outputs_of(task: &TaskView) -> Vec<&TaskOutputView> {
    task.outputs
        .iter()
        .filter(|o| !is_walkthrough_output(o))
        .collect()
}

/// Stable identifier for a walkthrough output within a task.
pub fn walkthrough_key(output: &TaskOutputView) -> String {
    format!("{}/{}", output.attempt_id, output.name)
}

/// Resolves the currently selected walkthrough output, falling back to the newest one.
pub fn selected_walkthrough<'a>(
    walkthroughs: &[&'a TaskOutputView],
    task_state: &TaskState,
) -> Option<&'a TaskOutputView> {
    task_state
        .selected_walkthrough
        .as_deref()
        .and_then(|sel| {
            walkthroughs
                .iter()
                .copied()
                .find(|w| walkthrough_key(w) == sel)
        })
        .or_else(|| walkthroughs.first().copied())
}

/// Resolves the `(run_id, name)` of the currently selected unpruned walkthrough output, if any.
pub fn active_walkthrough_target(
    task: &TaskView,
    task_state: &TaskState,
) -> Option<(String, String)> {
    let wts = walkthroughs_of(task);
    let chosen = selected_walkthrough(&wts, task_state)?;
    if chosen.pruned_at.is_some() {
        return None;
    }
    Some((chosen.run_id.clone(), chosen.name.clone()))
}

/// Formats byte sizes concisely (`512 B`, `14.2 KB`, `1.4 MB`).
pub fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

/// Dispatches `AppCommand::LoadStepOutput` if not cached/loading (or when `force` is true).
pub fn dispatch_step_output(state: &mut AppState, run_id: String, name: String, force: bool) {
    let key = (run_id.clone(), name.clone());
    let should_fetch = if let Some(active) = state.active_task.as_mut() {
        let entry = active.outputs_cache.entry(key).or_default();
        if entry.loading || (!force && (entry.value.is_some() || entry.pruned)) {
            false
        } else {
            entry.loading = true;
            entry.error = None;
            true
        }
    } else {
        false
    };
    if should_fetch {
        state.send(AppCommand::LoadStepOutput { run_id, name });
    }
}

/// Dispatches `AppCommand::LoadWalkthroughReview` if not yet ready/loading (or when `force` is true).
pub fn dispatch_walkthrough_review(
    state: &mut AppState,
    run_id: String,
    name: String,
    force: bool,
) {
    let key = (run_id.clone(), name.clone());
    let should_fetch = if let Some(active) = state.active_task.as_mut() {
        let entry = active.walkthrough.reviews.entry(key).or_default();
        if entry.loading || (!force && entry.ready) {
            false
        } else {
            entry.loading = true;
            if force {
                entry.ready = false;
                entry.reconciled = false;
                entry.persist_failed = false;
            }
            true
        }
    } else {
        false
    };
    if should_fetch {
        state.send(AppCommand::LoadWalkthroughReview { run_id, name });
    }
}

/// Dispatches both step-output content and persisted review marks for a walkthrough output.
pub fn dispatch_walkthrough_load(state: &mut AppState, run_id: String, name: String, force: bool) {
    dispatch_step_output(state, run_id.clone(), name.clone(), force);
    dispatch_walkthrough_review(state, run_id, name, force);
}

/// Dispatches `AppCommand::LoadProjectBlob` for `sha` when not yet loaded or in flight.
/// When `force` is `true`, clears any prior failure state and retries the fetch.
pub fn dispatch_project_blob(
    state: &mut AppState,
    project: String,
    repository: String,
    sha: String,
    force: bool,
) {
    let should_fetch = if let Some(active) = state.active_task.as_mut() {
        let entry = active
            .walkthrough
            .file_blobs
            .entry(sha.clone())
            .or_default();
        if entry.loading || entry.text.is_some() || (!force && entry.failed) {
            false
        } else {
            entry.failed = false;
            entry.loading = true;
            true
        }
    } else {
        false
    };
    if should_fetch {
        state.send(AppCommand::LoadProjectBlob {
            project,
            repository,
            sha,
        });
    }
}

pub(crate) fn run_loop_for<'a>(task: &'a TaskView, run_id: &'a str) -> &'a str {
    task.comment_runs
        .iter()
        .find(|r| r.id == run_id)
        .map(|r| short_loop_name(&r.loop_name))
        .or_else(|| {
            task.runs
                .iter()
                .find(|r| r.id == run_id)
                .map(|r| short_loop_name(&r.loop_name))
        })
        .unwrap_or(run_id)
}

/// Renders the `Outputs` section on the `Result` tab for non-walkthrough outputs.
pub fn other_outputs_section(
    task: &TaskView,
    task_state: &TaskState,
    theme: &UsineTheme,
) -> Option<El> {
    let outputs = other_outputs_of(task);
    if outputs.is_empty() {
        return None;
    }

    let mut list = panel_card(theme)
        .key("task-outputs-list")
        .padding(0.0)
        .gap(0.0);

    for (idx, output) in outputs.iter().enumerate() {
        let cache = task_state
            .outputs_cache
            .get(&(output.run_id.clone(), output.name.clone()));
        let preview_key = format!("output:{}:{}", output.run_id, output.name);
        let expanded = task_state.expanded_step_details.contains(&preview_key);
        let is_pruned = output.pruned_at.is_some() || cache.is_some_and(|c| c.pruned);

        let mut meta = row()
            .gap(8.0)
            .center_y()
            .flex_wrap()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .child(icon(&icons::LAYERS, 13.5).color(theme.colors.subtext0))
            .child(
                text(output.name.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.text),
            )
            .child(
                row()
                    .h(18.0)
                    .px(6.0)
                    .center_y()
                    .radius(999.0)
                    .fill(theme.colors.surface0)
                    .child(
                        text(output.output_type.clone())
                            .font(theme.kit.ty.small)
                            .color(theme.colors.subtext1),
                    ),
            );

        if let Some(commit) = &output.commit {
            meta = meta.child(
                row()
                    .gap(4.0)
                    .center_y()
                    .child(icon(&icons::GIT_COMMIT, 12.0).color(theme.colors.overlay0))
                    .child(
                        text(short_prefix(commit, 7))
                            .font(theme.mono_sm())
                            .color(theme.colors.subtext0),
                    ),
            );
        }

        meta = meta.child(
            text(format_bytes(output.size))
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0),
        );

        if output.stale {
            meta = meta.child(
                row()
                    .h(18.0)
                    .px(6.0)
                    .center_y()
                    .radius(999.0)
                    .fill(theme.colors.warning.alpha(0.14))
                    .child(
                        text("Stale")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.warning),
                    ),
            );
        }

        let rid = output.run_id.clone();
        let loop_name = run_loop_for(task, &output.run_id).to_owned();
        let mut right = row().gap(8.0).center_y().child(
            Button::new(format!("Run ({loop_name})"))
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| s.open_run_drawer(rid.clone()))
                .build(&theme.kit)
                .key(format!("task-output-run-{idx}"))
                .prefetch_run(&output.run_id),
        );

        if is_pruned {
            let pruned_tip = output
                .pruned_at
                .as_deref()
                .map(|ts| format!("Removed {}", full_time_label(ts)))
                .unwrap_or_else(|| "Output content pruned by retention".to_owned());
            right = right.child(
                text("Pruned")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.overlay0)
                    .help(pruned_tip),
            );
        } else {
            let run_id = output.run_id.clone();
            let name = output.name.clone();
            right = right.child(
                Button::new("Download JSON")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press_tx(move |_: &mut AppState, tx: &mut Tx| {
                        let run_id = run_id.clone();
                        let name = name.clone();
                        let options = FileDialogOptions {
                            file_name: Some(format!(
                                "{}.json",
                                name.replace(['/', '\\', ':'], "_")
                            )),
                            ..Default::default()
                        };
                        tx.save_file(options, move |s: &mut AppState, result, tx| match result {
                            Ok(Some(destination)) => s.send(AppCommand::DownloadStepOutput {
                                run_id,
                                name,
                                destination,
                            }),
                            Ok(None) => {}
                            Err(err) => s.push_toast_tx(err.0, true, tx),
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("task-output-download-{idx}"))
                    .label(format!("Download {} as JSON", output.name)),
            );
            let run_id_load = output.run_id.clone();
            let name_load = output.name.clone();
            let pkey = preview_key.clone();
            right = right.child(
                Button::new(if expanded { "Hide" } else { "Preview" })
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        let mut opening = false;
                        if let Some(active) = s.active_task.as_mut()
                            && !active.expanded_step_details.remove(&pkey)
                        {
                            active.expanded_step_details.insert(pkey.clone());
                            opening = true;
                        }
                        if opening {
                            dispatch_step_output(s, run_id_load.clone(), name_load.clone(), false);
                        }
                    })
                    .build(&theme.kit)
                    .key(format!("task-output-preview-{idx}")),
            );
        }

        let mut item_col = col()
            .key(format!("task-output-{idx}-{}", output.name))
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(8.0)
            .child(
                row()
                    .w_full()
                    .gap(12.0)
                    .center_y()
                    .justify_between()
                    .flex_wrap()
                    .child(meta)
                    .child(right),
            );

        if expanded && !is_pruned {
            item_col = item_col.child(output_preview_body(output, cache, theme));
        }

        if idx > 0 {
            item_col = item_col.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
        }
        list = list.child(item_col);
    }

    Some(
        col()
            .key("task-outputs-section")
            .w_full()
            .gap(12.0)
            .child(section_heading("Outputs", Some(outputs.len()), None, theme))
            .child(list),
    )
}

fn output_preview_body(
    output: &TaskOutputView,
    cache: Option<&crate::state::StepOutputCache>,
    theme: &UsineTheme,
) -> El {
    let Some(c) = cache else {
        return text("Loading output…")
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0);
    };
    if c.loading {
        return text("Loading output…")
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0);
    }
    if c.pruned {
        return text("Pruned — output content was removed by retention.")
            .font(theme.kit.ty.small)
            .color(theme.colors.overlay0);
    }
    if let Some(err) = &c.error {
        let rid = output.run_id.clone();
        let name = output.name.clone();
        return row()
            .gap(8.0)
            .center_y()
            .child(
                text(format!("Could not load output: {err}"))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.run_failed),
            )
            .child(
                Button::new("Retry")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        dispatch_step_output(s, rid.clone(), name.clone(), true);
                    })
                    .build(&theme.kit)
                    .key(format!(
                        "task-output-retry-{}-{}",
                        output.run_id, output.name
                    )),
            );
    }
    let Some(val) = &c.value else {
        return text("Empty output.")
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0);
    };

    if let Some(md_str) = val.as_str() {
        return col()
            .w_full()
            .padding(12.0)
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.base)
            .border(1.0, theme.colors.border_subtle)
            .child(
                Markdown::new(md_str)
                    .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
                    .scroll_wide(true)
                    .selectable(true)
                    .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| open_external_url(s, url, tx))
                    .build(&theme.kit)
                    .key(format!("task-output-md-{}-{}", output.run_id, output.name)),
            );
    }

    let pretty = serde_json::to_string_pretty(val).unwrap_or_else(|_| val.to_string());
    col()
        .w_full()
        .padding(12.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_subtle)
        .scroll_x()
        .child(
            text(pretty)
                .font(theme.kit.ty.mono)
                .color(theme.colors.subtext1),
        )
}
