//! `TaskHistory`: `TaskMerges` banners, lane-grouped timeline stages, per-step `RunVerdict` /
//! `RunWho` / lazy `Details` (`LoadRunText`) / `RunEffects` / overflow `⋯` menu + inline edit
//! and cancel confirmation, and `Load more runs` pagination.

use std::collections::HashMap;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rune::{Align, Color, Cursor, El, TextEdit, Tx, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Markdown, Placement,
    Popover, Select, SelectAppearance, SelectOption, SelectState, TextArea,
};
use usine_rune_core::api::types::{
    AttemptOutcomeView, FailureView, FileChangesScope, ProjectView, RunSummaryView,
    TaskAttemptChangesView, TaskCommentView, TaskItemView, TaskRunLaneView, TaskView, result_parts,
    run_verdict_view,
};
use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::state::{
    AppState, PrCompareChoice, Route, RunEditFormState, RunEditIntent, TaskState, TaskTab,
    day_time_label, duration_label_web, full_time_label,
};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    empty_state, item_mark_el, open_external_url, panel_card, section_heading, state_dot,
};
use crate::ui::live_clock::duration_placeholder;
use crate::ui::run_parts::{run_verdict_el, run_who_el, short_loop_name, short_prefix};
use crate::ui::stall::{resolve_harness_label, retry_description};
use crate::ui::task_detail::files::dispatch_pr_files;

/// Consecutive runs of a task triggered from the same board lane, newest first.
#[derive(Clone, Debug)]
pub struct HistoryStage<'a> {
    pub name: String,
    pub pass: usize,
    pub runs: Vec<&'a RunSummaryView>,
}

/// Formats a stage heading with ordinal pass count from the 2nd pass onward
/// (e.g. `"Working"`, `"Working · 2nd pass"`, `"Reviewing · 3rd pass"`).
pub fn stage_heading(name: &str, pass: usize) -> String {
    if pass <= 1 {
        return name.to_owned();
    }
    let tens = pass % 100;
    let suffix = if (11..=13).contains(&tens) {
        "th"
    } else {
        match pass % 10 {
            1 => "st",
            2 => "nd",
            3 => "rd",
            _ => "th",
        }
    };
    format!("{name} · {pass}{suffix} pass")
}

/// Groups `runs` (newest first) into consecutive lane stages, resolving lane display names from
/// `project.board.lanes`, and tracking repeated pass counts per lane.
pub fn history_stages<'a>(
    runs: &'a [RunSummaryView],
    run_lanes: &[TaskRunLaneView],
    project: Option<&ProjectView>,
) -> Vec<HistoryStage<'a>> {
    let lane_names_by_id: HashMap<&str, &str> = project
        .map(|p| {
            p.board
                .lanes
                .iter()
                .map(|l| (l.id(), l.name()))
                .collect()
        })
        .unwrap_or_default();

    let run_lane_map: HashMap<&str, Option<&str>> = run_lanes
        .iter()
        .map(|entry| (entry.run_id.as_str(), entry.lane.as_deref()))
        .collect();

    let mut stages: Vec<HistoryStage<'a>> = Vec::new();
    let mut passes: HashMap<String, usize> = HashMap::new();

    for run in runs.iter().rev() {
        let name = run_lane_map
            .get(run.id.as_str())
            .and_then(|opt| *opt)
            .map(|raw| {
                lane_names_by_id
                    .get(raw)
                    .copied()
                    .unwrap_or(raw)
                    .to_owned()
            })
            .unwrap_or_else(|| short_loop_name(&run.loop_name).to_owned());

        if let Some(last) = stages.last_mut()
            && last.name == name
        {
            last.runs.insert(0, run);
            continue;
        }

        let pass = passes.entry(name.clone()).or_insert(0);
        *pass += 1;
        stages.push(HistoryStage {
            name,
            pass: *pass,
            runs: vec![run],
        });
    }

    stages.reverse();
    stages
}

/// Renders the `History` section: `TaskMerges`, lane-grouped (or ungrouped chronological) run
/// timeline rail, and `Load more runs`.
pub fn view(
    state: &AppState,
    task: &TaskView,
    task_state: &TaskState,
    project_id: &str,
    project: Option<&ProjectView>,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let total_count = task.runs_total.unwrap_or(task.runs.len() as u64) as usize;
    let mut section = col()
        .key("task-history-section")
        .w_full()
        .gap(14.0)
        .child(section_heading("History", Some(total_count), None, theme));

    if !task.merges.is_empty() {
        section = section.child(merges_rail(task, theme));
    }

    if task.runs.is_empty() {
        return section.child(empty_state(
            &icons::LOOPS,
            "No runs yet",
            "A run opens when a loop's trigger matches one of the task's items.",
            None,
            theme,
        ));
    }

    let items_by_key: HashMap<&str, &TaskItemView> = task
        .items
        .iter()
        .map(|i| (i.item_key.as_str(), i))
        .collect();
    let multi_item = task.items.len() > 1;
    let now = state
        .deterministic_now_ms
        .and_then(DateTime::from_timestamp_millis)
        .unwrap_or_else(Utc::now);

    if task.run_lanes.is_empty() {
        let mut rail = timeline_rail(theme).key("task-history-rail-ungrouped");
        for run in &task.runs {
            rail = rail.child(render_step(StepParams {
                state,
                task,
                task_state,
                run,
                item: multi_item
                    .then(|| items_by_key.get(run.item_key.as_str()).copied())
                    .flatten(),
                project_id,
                now,
                theme,
                overlays,
            }));
        }
        section = section.child(rail);
    } else {
        let stages = history_stages(&task.runs, &task.run_lanes, project);
        let mut stages_col = col().key("task-history-stages").w_full().gap(18.0);
        for (s_idx, stage) in stages.iter().enumerate() {
            let heading = stage_heading(&stage.name, stage.pass);
            let mut rail = timeline_rail(theme).key(format!("task-history-stage-rail-{s_idx}"));
            for run in &stage.runs {
                rail = rail.child(render_step(StepParams {
                    state,
                    task,
                    task_state,
                    run,
                    item: multi_item
                        .then(|| items_by_key.get(run.item_key.as_str()).copied())
                        .flatten(),
                    project_id,
                    now,
                    theme,
                    overlays,
                }));
            }
            stages_col = stages_col.child(
                col()
                    .key(format!("task-history-stage-{s_idx}"))
                    .w_full()
                    .gap(8.0)
                    .child(
                        text(heading)
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.subtext0),
                    )
                    .child(rail),
            );
        }
        section = section.child(stages_col);
    }

    // Load more runs pagination button.
    if let Some(total) = task.runs_total
        && (task.runs.len() as u64) < total
    {
        let remaining = total.saturating_sub(task.runs.len() as u64);
        let offset = task.runs.len() as u64;
        let repo = task.repository.clone();
        let num = task.number;
        let loading = task_state.loading_more_runs;
        let label = if loading {
            "Loading runs…".to_owned()
        } else {
            format!("Load more runs ({remaining} remaining)")
        };

        let mut footer = row().w_full().gap(10.0).center_y().child(
            Button::new(label)
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .disabled(loading)
                .on_press(move |s: &mut AppState| {
                    if let Some(active) = s.active_task.as_mut() {
                        active.loading_more_runs = true;
                        active.runs_error = None;
                    }
                    s.send(AppCommand::LoadMoreTaskRuns {
                        repository: repo.clone(),
                        number: num,
                        offset,
                    });
                })
                .build(&theme.kit)
                .key("task-load-more-runs"),
        );

        if let Some(err) = &task_state.runs_error {
            footer = footer.child(
                text(format!("Could not load runs: {err}"))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.run_failed),
            );
        }
        section = section.child(footer);
    }

    section
}

fn timeline_rail(theme: &UsineTheme) -> El {
    col()
        .w_full()
        .ml(6.0)
        .pl(18.0)
        .gap(14.0)
        .border_sides([0.0, 0.0, 0.0, 1.5], theme.colors.border_subtle)
}

fn merges_rail(task: &TaskView, theme: &UsineTheme) -> El {
    let mut list = col().key("task-merges-list").w_full().gap(8.0);
    for m in task.merges.iter().rev() {
        let pr_item = task
            .items
            .iter()
            .find(|i| i.is_pull_request() && i.number == m.pull_request);
        let pr_url = pr_item
            .map(|i| i.url.clone())
            .unwrap_or_else(|| format!("https://github.com/{}/pull/{}", task.repository, m.pull_request));
        let pr_state = pr_item.map(|i| i.state.as_str()).unwrap_or("pr-merged");
        let commit_url = format!("https://github.com/{}/commit/{}", task.repository, m.commit);
        let short_commit = short_prefix(&m.commit, 7);

        list = list.child(
            row()
                .key(format!("task-merge-banner-{}", m.pull_request))
                .w_full()
                .px(12.0)
                .py(9.0)
                .gap(8.0)
                .center_y()
                .justify_between()
                .flex_wrap()
                .radius(theme.kit.radius.md)
                .fill(theme.colors.mauve.alpha(0.10))
                .border(1.0, theme.colors.mauve.alpha(0.28))
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .flex_wrap()
                        .child(icon(&icons::PR_MERGED, 14.0).color(theme.colors.mauve))
                        .child(
                            text("Merged")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.text),
                        )
                        .child(item_mark_el(
                            "pr",
                            pr_state,
                            m.pull_request,
                            Some(&pr_url),
                            theme,
                        ))
                        .child(
                            text(format!("via {} by @{}", m.method, m.merged_by))
                                .font(theme.kit.ty.small)
                                .color(theme.colors.subtext1),
                        )
                        .child(
                            row()
                                .gap(4.0)
                                .center_y()
                                .px(5.0)
                                .py(1.0)
                                .radius(4.0)
                                .fill(theme.colors.surface0)
                                .hover(theme.colors.surface1)
                                .cursor(Cursor::Pointer)
                                .help("View merge commit on GitHub")
                                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                                    open_external_url(s, &commit_url, tx);
                                })
                                .child(icon(&icons::GIT_COMMIT, 12.0).color(theme.colors.subtext0))
                                .child(
                                    text(short_commit)
                                        .font(theme.mono_sm())
                                        .color(theme.colors.text),
                                ),
                        ),
                )
                .child(
                    text(day_time_label(&m.merged_at))
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext0)
                        .help(format!("Merged {}", full_time_label(&m.merged_at))),
                ),
        );
    }
    list
}

struct StepParams<'a> {
    state: &'a AppState,
    task: &'a TaskView,
    task_state: &'a TaskState,
    run: &'a RunSummaryView,
    item: Option<&'a TaskItemView>,
    project_id: &'a str,
    now: DateTime<Utc>,
    theme: &'a UsineTheme,
    overlays: &'a mut Vec<El>,
}

fn render_step(params: StepParams<'_>) -> El {
    let StepParams {
        state,
        task,
        task_state,
        run,
        item,
        project_id,
        now,
        theme,
        overlays,
    } = params;

    let text_cache = task_state.run_texts.get(&run.id);
    let parsed_result = text_cache
        .and_then(|c| c.text.as_deref())
        .map(result_parts);

    let ended_outcome = run
        .attempts
        .last()
        .and_then(|att| att.outcome.as_ref())
        .and_then(AttemptOutcomeView::succeeded_outcome);
    let parsed_outcome = parsed_result
        .as_ref()
        .and_then(|p| p.outcome.as_deref());
    let verdict = run_verdict_view(&run.state, ended_outcome.or(parsed_outcome));

    let latest_brain = run
        .attempts
        .last()
        .map(|a| &a.brain)
        .unwrap_or(&run.agent_brain);
    let dur_el = live_or_static_step_duration_el(run, now, state, theme);

    let rid_loop = run.id.clone();
    let rid_open = run.id.clone();

    let node_glyph = if verdict.state == "Failed" {
        icon(&icons::CLOSE, 11.0)
            .color(theme.colors.run_failed)
            .a11y_hidden()
    } else {
        state_dot(verdict.state, theme)
    };

    let mut header_left = row()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(node_glyph)
        .child(
            row()
                .key(format!("task-step-loop-{}", run.id))
                .px(4.0)
                .py(1.0)
                .radius(4.0)
                .hover(theme.colors.surface0)
                .cursor(Cursor::Pointer)
                .help(format!("Open {} run", run.loop_name))
                .on_press(move |s: &mut AppState| s.open_run_drawer(rid_loop.clone()))
                .child(
                    text(short_loop_name(&run.loop_name).to_owned())
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text),
                ),
        );

    if let Some(it) = item {
        header_left = header_left.child(item_mark_el(
            &it.kind,
            &it.state,
            it.number,
            Some(&it.url),
            theme,
        ));
    }

    if !verdict.quiet {
        header_left = header_left.child(run_verdict_el(&verdict, theme));
    }

    header_left = header_left.child(run_who_el(&run.agent, latest_brain, state, theme));

    let menu_btn = step_menu_trigger_and_popover(
        state,
        task_state,
        run,
        project_id,
        theme,
        overlays,
    );

    let header_right = row()
        .gap(8.0)
        .center_y()
        .child(
            text(day_time_label(&run.opened_at))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0)
                .help(format!("Opened {}", full_time_label(&run.opened_at))),
        )
        .children(dur_el)
        .child(
            Button::new("Open run")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Mini)
                .on_press(move |s: &mut AppState| s.open_run_drawer(rid_open.clone()))
                .build(&theme.kit)
                .key(format!("task-step-open-run-{}", run.id)),
        )
        .child(menu_btn);

    let mut card = panel_card(theme)
        .key(format!("task-step-{}", run.id))
        .padding(12.0)
        .gap(8.0)
        .child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .justify_between()
                .flex_wrap()
                .child(header_left)
                .child(header_right),
        );

    // Failure line when the run failed.
    if run.state == "Failed"
        && let Some(failure) = run
            .attempts
            .last()
            .and_then(|att| att.outcome.as_ref())
            .and_then(AttemptOutcomeView::failure)
    {
        let harness_id = match failure {
            FailureView::ConfigurationFailure { harness, .. } => harness.as_str(),
            _ => run.agent_brain.harness.as_str(),
        };
        let h_label = resolve_harness_label(state, harness_id);
        let msg = failure.display_message(h_label);
        card = card.child(
            row()
                .w_full()
                .px(8.0)
                .py(6.0)
                .gap(6.0)
                .radius(6.0)
                .fill(theme.colors.run_failed.alpha(0.08))
                .flex_wrap()
                .child(
                    text(failure.short_reason())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_failed),
                )
                .child(
                    text(msg)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext1)
                        .wrap()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                ),
        );
    }

    // Approval & RunAgain metadata lines.
    if let Some(approval) = &run.approval {
        let by = approval
            .source
            .as_ref()
            .and_then(|s| s.approver.as_deref())
            .map(|a| format!(" by @{a}"))
            .unwrap_or_default();
        card = card.child(
            text(format!(
                "Approved{by} at {}",
                day_time_label(&approval.approved_at)
            ))
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0),
        );
    }
    if let Some(again) = &run.run_again {
        let who = again
            .requested_by
            .as_deref()
            .map(|r| format!(" by @{r}"))
            .unwrap_or_default();
        card = card.child(
            text(format!(
                "Opened again from {}{who}",
                short_prefix(&again.from, 8)
            ))
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0),
        );
    }

    // Result headline + expandable "Details" (lazy-fetches `LoadRunText { part: "result" }`).
    let details_expanded = task_state.expanded_step_details.contains(&run.id);
    if let Some(parts) = &parsed_result {
        if !parts.headline.is_empty() {
            card = card.child(
                Markdown::new(&parts.headline)
                    .scroll_wide(true)
                    .selectable(true)
                    .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| open_external_url(s, url, tx))
                    .build(&theme.kit)
                    .key(format!("task-step-headline-{}", run.id)),
            );
        } else if let Some(ci) = &parts.ci_wait {
            card = card.child(
                text(format!(
                    "Pushed {} to #{}. CI passed.",
                    short_prefix(&ci.head, 7),
                    ci.pull_request
                ))
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext1),
            );
        }
        if details_expanded && !parts.rest.is_empty() {
            card = card.child(
                col()
                    .key(format!("task-step-rest-{}", run.id))
                    .w_full()
                    .pt(4.0)
                    .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                    .child(
                        Markdown::new(&parts.rest)
                            .scroll_wide(true)
                            .selectable(true)
                            .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| {
                                open_external_url(s, url, tx);
                            })
                            .build(&theme.kit)
                            .key(format!("task-step-rest-md-{}", run.id)),
                    ),
            );
        }
    } else if details_expanded {
        if text_cache.is_some_and(|c| c.loading) {
            card = card.child(
                text("Loading result details…")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        } else if let Some(err) = text_cache.and_then(|c| c.error.as_deref()) {
            let rid_retry = run.id.clone();
            card = card.child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(
                        text(format!("Could not load result: {err}"))
                            .font(theme.kit.ty.small)
                            .color(theme.colors.run_failed),
                    )
                    .child(
                        Button::new("Retry")
                            .variant(ButtonVariant::Outline)
                            .control_size(ControlSize::Mini)
                            .on_press(move |s: &mut AppState| {
                                dispatch_run_result_text(s, rid_retry.clone(), true);
                            })
                            .build(&theme.kit)
                            .key(format!("task-step-details-retry-{}", run.id)),
                    ),
            );
        }
    }

    let show_details_toggle = run.state == "Succeeded"
        || run.state == "HandedOff"
        || parsed_result.as_ref().is_some_and(|p| !p.rest.is_empty());
    if show_details_toggle {
        let should_show_btn = match &parsed_result {
            Some(p) => !p.rest.is_empty(),
            None => true,
        };
        if should_show_btn {
            let rid_toggle = run.id.clone();
            card = card.child(
                row().child(
                    Button::new(if details_expanded {
                        "Hide details"
                    } else {
                        "Details"
                    })
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Mini)
                    .on_press(move |s: &mut AppState| {
                        let mut opening = false;
                        if let Some(active) = s.active_task.as_mut()
                            && !active.expanded_step_details.remove(&rid_toggle)
                        {
                            active.expanded_step_details.insert(rid_toggle.clone());
                            opening = true;
                        }
                        if opening {
                            dispatch_run_result_text(s, rid_toggle.clone(), false);
                        }
                    })
                    .build(&theme.kit)
                    .key(format!("task-step-details-btn-{}", run.id)),
                ),
            );
        }
    }

    // RunEffects: linked pushes (jump to Files tab), comments (external GitHub links), opened PR.
    let pushes: Vec<&TaskAttemptChangesView> = task
        .attempt_changes
        .iter()
        .filter(|a| a.run_id == run.id && a.base != a.head)
        .collect();
    let comments: Vec<&TaskCommentView> = task
        .comments
        .iter()
        .filter(|c| c.run_id == run.id)
        .collect();
    let opened_pr = run.pull_request_url.as_deref().and_then(|url| {
        let pr_num = pull_request_number_from_url(url)?;
        let own_num = task
            .items
            .iter()
            .find(|i| i.item_key == run.item_key)
            .map(|i| i.number);
        if Some(pr_num) == own_num {
            return None;
        }
        let state_str = task
            .items
            .iter()
            .find(|i| i.is_pull_request() && i.number == pr_num)
            .map(|i| i.state.as_str())
            .unwrap_or("pr-open");
        Some((pr_num, state_str, url))
    });

    if !pushes.is_empty() || !comments.is_empty() || opened_pr.is_some() {
        card = card.child(run_effects_row(
            task,
            project_id,
            &pushes,
            &comments,
            opened_pr,
            theme,
        ));
    }

    // Inline Cancel confirmation for this step.
    if task_state.step_confirm_cancel.as_deref() == Some(run.id.as_str()) {
        let rid_confirm = run.id.clone();
        card = card.child(
            row()
                .key(format!("task-step-cancel-confirm-{}", run.id))
                .w_full()
                .pt(6.0)
                .gap(8.0)
                .center_y()
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(
                    text("Stop this run and any active attempt?")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                )
                .child(
                    Button::new("Confirm cancel")
                        .icon(&icons::CLOSE)
                        .variant(ButtonVariant::Danger)
                        .control_size(ControlSize::Mini)
                        .on_press(move |s: &mut AppState| {
                            if let Some(active) = s.active_task.as_mut() {
                                active.step_confirm_cancel = None;
                            }
                            s.send(AppCommand::RunAction {
                                run_id: rid_confirm.clone(),
                                action: RunActionKind::Cancel,
                            });
                        })
                        .build(&theme.kit)
                        .key(format!("task-step-confirm-cancel-btn-{}", run.id)),
                )
                .child(
                    Button::new("Keep running")
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Mini)
                        .on_press(|s: &mut AppState| {
                            if let Some(active) = s.active_task.as_mut() {
                                active.step_confirm_cancel = None;
                            }
                        })
                        .build(&theme.kit)
                        .key(format!("task-step-keep-running-btn-{}", run.id)),
                ),
        );
    }

    // Inline Edit and retry / Edit and run again form for this step.
    if let Some((edit_rid, form)) = &task_state.step_editing
        && edit_rid == &run.id
    {
        card = card.child(step_edit_form(state, run, form, theme, overlays));
    }

    card
}

fn dispatch_run_result_text(state: &mut AppState, run_id: String, force: bool) {
    let should_fetch = if let Some(active) = state.active_task.as_mut() {
        let entry = active.run_texts.entry(run_id.clone()).or_default();
        if entry.loading || (!force && entry.text.is_some()) {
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
        state.send(AppCommand::LoadRunText {
            run_id,
            part: "result".to_owned(),
        });
    }
}

fn run_effects_row(
    task: &TaskView,
    project_id: &str,
    pushes: &[&TaskAttemptChangesView],
    comments: &[&TaskCommentView],
    opened_pr: Option<(u64, &str, &str)>,
    theme: &UsineTheme,
) -> El {
    let mut bar = row().w_full().gap(8.0).center_y().flex_wrap();

    if let Some((pr_num, pr_state, pr_url)) = opened_pr {
        bar = bar.child(item_mark_el("pr", pr_state, pr_num, Some(pr_url), theme));
    }

    for push in pushes {
        let pr_num = push.pull_request;
        let att_id = push.attempt_id.clone();
        let base = push.base.clone();
        let head = push.head.clone();
        let proj = project_id.to_owned();
        let repo = task.repository.clone();
        let short_head = short_prefix(&push.head, 7);

        bar = bar.child(
            row()
                .key(format!("task-step-push-{}", push.attempt_id))
                .h(22.0)
                .px(7.0)
                .gap(5.0)
                .center_y()
                .radius(4.0)
                .fill(theme.colors.surface0)
                .hover(theme.colors.surface1)
                .cursor(Cursor::Pointer)
                .help("Open this attempt's diff in the Files tab")
                .on_press(move |s: &mut AppState| {
                    if let Some(active) = s.active_task.as_mut() {
                        active.active_tab = Some(TaskTab::Files);
                        active.selected_pr_files = Some(pr_num);
                        active.expanded_pr_changes.insert(pr_num);
                        active.pr_compare.insert(
                            pr_num,
                            PrCompareChoice::Attempt {
                                attempt_id: att_id.clone(),
                                base: base.clone(),
                                head: head.clone(),
                            },
                        );
                    }
                    dispatch_pr_files(
                        s,
                        &proj,
                        &repo,
                        pr_num,
                        FileChangesScope::CommitRangeFiles,
                        base.clone(),
                        head.clone(),
                        false,
                    );
                })
                .child(icon(&icons::GIT_COMMIT, 12.0).color(theme.colors.mauve))
                .child(
                    text(format!("Attempt #{} · {short_head}", push.number))
                        .font(theme.mono_sm())
                        .color(theme.colors.text),
                ),
        );
    }

    for (c_idx, comment) in comments.iter().enumerate() {
        let label = match comment.kind.as_str() {
            "review" => "Review",
            "review-comment" => "Review comment",
            _ => "Comment",
        };
        let url = comment.url.clone();
        bar = bar.child(
            row()
                .key(format!("task-step-comment-{}-{c_idx}", comment.run_id))
                .h(22.0)
                .px(7.0)
                .gap(5.0)
                .center_y()
                .radius(4.0)
                .fill(theme.colors.surface0.alpha(0.70))
                .hover(theme.colors.surface0)
                .cursor(Cursor::Pointer)
                .help("Open on GitHub")
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    open_external_url(s, &url, tx);
                })
                .child(
                    text(label)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext1),
                )
                .child(icon(&icons::EXTERNAL, 11.0).color(theme.colors.overlay0)),
        );
    }

    bar
}

fn step_menu_trigger_and_popover(
    state: &AppState,
    task_state: &TaskState,
    run: &RunSummaryView,
    project_id: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let trigger_key = format!("task-step-menu-btn-{}", run.id);
    let open = task_state.step_menu_run.as_deref() == Some(run.id.as_str());
    let rid_toggle = run.id.clone();

    if open {
        let mut menu = col()
            .key(format!("task-step-menu-{}", run.id))
            .w_full()
            .gap(2.0);

        let rid_drawer = run.id.clone();
        menu = menu.child(step_menu_item(
            &format!("step-menu-open-{}", run.id),
            "Open run",
            theme.colors.text,
            None,
            theme,
            move |s: &mut AppState| {
                close_step_menu(s);
                s.open_run_drawer(rid_drawer.clone());
            },
        ));

        let rid_page = run.id.clone();
        let pid = project_id.to_owned();
        menu = menu.child(step_menu_item(
            &format!("step-menu-page-{}", run.id),
            "Open run page",
            theme.colors.text,
            None,
            theme,
            move |s: &mut AppState| {
                close_step_menu(s);
                s.navigate(Route::RunDetail {
                    project: Some(pid.clone()),
                    run_id: rid_page.clone(),
                });
            },
        ));

        let has_actions = run.can.approve.allowed
            || run.can.retry.allowed
            || run.can.edit_and_retry.allowed
            || run.can.run_again.allowed
            || run.can.resolve_failure.allowed
            || run.can.cancel.allowed;

        if has_actions {
            menu = menu.child(
                el().w_full()
                    .h(1.0)
                    .my(2.0)
                    .fill(theme.colors.border_subtle)
                    .a11y_hidden(),
            );
        }

        if run.can.approve.allowed {
            let rid = run.id.clone();
            menu = menu.child(step_menu_item(
                &format!("step-menu-approve-{}", run.id),
                "Approve",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    s.send(AppCommand::RunAction {
                        run_id: rid.clone(),
                        action: RunActionKind::Approve,
                    });
                },
            ));
        }

        if run.can.retry.allowed {
            let rid = run.id.clone();
            let tip = retry_description(&run.agent_brain, state);
            menu = menu.child(step_menu_item(
                &format!("step-menu-retry-{}", run.id),
                "Retry",
                theme.colors.text,
                Some(tip),
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    s.send(AppCommand::RunAction {
                        run_id: rid.clone(),
                        action: RunActionKind::Retry,
                    });
                },
            ));
        }

        if run.can.edit_and_retry.allowed {
            let rid_edit = run.id.clone();
            let agent = run.agent.clone();
            menu = menu.child(step_menu_item(
                &format!("step-menu-edit-retry-{}", run.id),
                "Edit and retry",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    if let Some(active) = s.active_task.as_mut() {
                        active.step_confirm_cancel = None;
                        active.step_editing = Some((
                            rid_edit.clone(),
                            RunEditFormState {
                                intent: RunEditIntent::Retry,
                                task_edit: TextEdit::default(),
                                agent: agent.clone(),
                                agent_select: SelectState::default(),
                                submitting: false,
                                error: None,
                            },
                        ));
                    }
                    s.send(AppCommand::LoadRunText {
                        run_id: rid_edit.clone(),
                        part: "task".to_owned(),
                    });
                },
            ));
        }

        if run.can.run_again.allowed {
            let rid = run.id.clone();
            menu = menu.child(step_menu_item(
                &format!("step-menu-run-again-{}", run.id),
                "Run again",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    s.send(AppCommand::RunAgainUnchanged {
                        item_key: None,
                        run_id: rid.clone(),
                        open_on_claim: true,
                    });
                },
            ));

            let rid_edit = run.id.clone();
            let agent = run.agent.clone();
            menu = menu.child(step_menu_item(
                &format!("step-menu-edit-run-again-{}", run.id),
                "Edit and run again",
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    if let Some(active) = s.active_task.as_mut() {
                        active.step_confirm_cancel = None;
                        active.step_editing = Some((
                            rid_edit.clone(),
                            RunEditFormState {
                                intent: RunEditIntent::RunAgain,
                                task_edit: TextEdit::default(),
                                agent: agent.clone(),
                                agent_select: SelectState::default(),
                                submitting: false,
                                error: None,
                            },
                        ));
                    }
                    s.send(AppCommand::LoadRunText {
                        run_id: rid_edit.clone(),
                        part: "task".to_owned(),
                    });
                },
            ));
        }

        if run.can.resolve_failure.allowed
            && let Some(latest) = run.attempts.last()
        {
            let is_question = latest
                .outcome
                .as_ref()
                .and_then(AttemptOutcomeView::failure)
                .is_some_and(FailureView::is_question);
            let rid = run.id.clone();
            let aid = latest.id.clone();
            menu = menu.child(step_menu_item(
                &format!("step-menu-resolve-{}", run.id),
                if is_question {
                    "Mark answered"
                } else {
                    "Mark resolved"
                },
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    s.send(AppCommand::RunAction {
                        run_id: rid.clone(),
                        action: RunActionKind::ResolveFailure {
                            attempt_id: aid.clone(),
                        },
                    });
                },
            ));
        }

        if run.can.cancel.allowed {
            let rid = run.id.clone();
            menu = menu.child(step_menu_item(
                &format!("step-menu-cancel-{}", run.id),
                "Cancel run",
                theme.colors.run_failed,
                None,
                theme,
                move |s: &mut AppState| {
                    close_step_menu(s);
                    if let Some(active) = s.active_task.as_mut() {
                        active.step_editing = None;
                        active.step_confirm_cancel = Some(rid.clone());
                    }
                },
            ));
        }

        Popover::new(format!("task-step-menu-popover-{}", run.id))
            .anchor_key(trigger_key.clone())
            .placement(Placement::BottomEnd)
            .gutter(4.0)
            .padding(4.0)
            .min_width(184.0)
            .open(true)
            .on_close(|s: &mut AppState| close_step_menu(s))
            .child(menu)
            .build_overlay(&theme.kit, overlays);
    }

    IconButton::new(&icons::DOTS_THREE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Mini)
        .label(format!("Actions for run {}", short_prefix(&run.id, 8)))
        .help("Run actions")
        .on_press(move |s: &mut AppState| {
            if let Some(active) = s.active_task.as_mut() {
                if active.step_menu_run.as_deref() == Some(rid_toggle.as_str()) {
                    active.step_menu_run = None;
                } else {
                    active.step_menu_run = Some(rid_toggle.clone());
                }
            }
        })
        .build(&theme.kit)
        .key(trigger_key)
}

fn close_step_menu(state: &mut AppState) {
    if let Some(active) = state.active_task.as_mut() {
        active.step_menu_run = None;
    }
}

fn step_menu_item(
    key: &str,
    label: &str,
    ink: Color,
    tip: Option<String>,
    theme: &UsineTheme,
    on_press: impl Fn(&mut AppState) + 'static,
) -> El {
    let mut item = row()
        .key(key)
        .w_full()
        .h(28.0)
        .px(8.0)
        .center_y()
        .radius(5.0)
        .hover(theme.colors.surface1.alpha(0.75))
        .cursor(Cursor::Pointer)
        .on_press(on_press)
        .child(text(label.to_owned()).font(theme.kit.ty.small_medium).color(ink));
    if let Some(help) = tip {
        item = item.help(help);
    }
    item
}

fn step_edit_form(
    state: &AppState,
    run: &RunSummaryView,
    form: &RunEditFormState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let (title, submit_label) = match form.intent {
        RunEditIntent::Retry => ("Edit and retry", "Save and retry"),
        RunEditIntent::RunAgain => ("Edit and run again", "Save and run again"),
    };

    let roster: Vec<String> = if !state.agents.is_empty() {
        state.agents.clone()
    } else {
        state
            .configuration
            .as_ref()
            .map(|c| c.agents.iter().map(|a| a.name.clone()).collect())
            .unwrap_or_default()
    };
    let selected_valid = roster.iter().any(|a| a == &form.agent) || !form.agent.is_empty();
    let options: Vec<SelectOption> = roster
        .iter()
        .map(|name| SelectOption::new(name.clone(), name.clone()))
        .collect();

    let select_key = format!("task-step-edit-agent-{}", run.id);
    let agent_select = Select::options(select_key, options)
        .appearance(SelectAppearance::Field)
        .fill()
        .match_trigger_width()
        .label("Agent")
        .placeholder("Choose an agent")
        .current((!form.agent.is_empty()).then_some(form.agent.as_str()))
        .disabled(form.submitting || roster.is_empty())
        .open(form.agent_select.is_open())
        .on_toggle(|s: &mut AppState| {
            if let Some((_, f)) = s.active_task.as_mut().and_then(|a| a.step_editing.as_mut()) {
                f.agent_select.toggle();
            }
        })
        .on_close(|s: &mut AppState| {
            if let Some((_, f)) = s.active_task.as_mut().and_then(|a| a.step_editing.as_mut()) {
                f.agent_select.close();
            }
        })
        .on_choose(|s: &mut AppState, val, _| {
            if let Some((_, f)) = s.active_task.as_mut().and_then(|a| a.step_editing.as_mut()) {
                f.agent = val.to_owned();
                f.agent_select.close();
                f.error = None;
            }
        })
        .build(&theme.kit, overlays);

    let task_area = TextArea::new(&form.task_edit)
        .placeholder("Updated task prompt…")
        .width(None)
        .rows(5)
        .read_only(form.submitting)
        .on_edit_opt(|s: &mut AppState| {
            s.active_task
                .as_mut()
                .and_then(|a| a.step_editing.as_mut())
                .map(|(_, f)| &mut f.task_edit)
        })
        .build(&theme.kit)
        .key(format!("task-step-edit-prompt-{}", run.id));

    let valid = !form.task_edit.text.trim().is_empty() && selected_valid;
    let rid = run.id.clone();
    let intent = form.intent;

    let mut box_el = col()
        .key(format!("task-step-edit-form-{}", run.id))
        .w_full()
        .padding(12.0)
        .gap(10.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_input)
        .child(
            text(title)
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text),
        )
        .child(agent_select)
        .child(task_area);

    if let Some(err) = &form.error {
        box_el = box_el.child(
            text(err.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.run_failed)
                .wrap()
                .w_full(),
        );
    }

    box_el.child(
        row()
            .gap(8.0)
            .justify_end()
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .disabled(form.submitting)
                    .on_press(|s: &mut AppState| {
                        if let Some(active) = s.active_task.as_mut() {
                            active.step_editing = None;
                        }
                    })
                    .build(&theme.kit)
                    .key(format!("task-step-edit-cancel-{}", run.id)),
            )
            .child(
                Button::new(if form.submitting { "Saving…" } else { submit_label })
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .disabled(form.submitting || !valid)
                    .on_press(move |s: &mut AppState| {
                        let payload = s
                            .active_task
                            .as_mut()
                            .and_then(|a| a.step_editing.as_mut())
                            .map(|(_, f)| {
                                f.submitting = true;
                                f.error = None;
                                (f.task_edit.text.trim().to_owned(), f.agent.clone())
                            });
                        if let Some((task_text, agent_name)) = payload {
                            let action = match intent {
                                RunEditIntent::Retry => RunActionKind::EditAndRetry {
                                    task: task_text,
                                    agent: agent_name,
                                },
                                RunEditIntent::RunAgain => RunActionKind::RunAgain {
                                    task: task_text,
                                    agent: agent_name,
                                },
                            };
                            s.send(AppCommand::RunAction {
                                run_id: rid.clone(),
                                action,
                            });
                        }
                    })
                    .build(&theme.kit)
                    .key(format!("task-step-edit-submit-{}", run.id)),
            ),
    )
}

fn live_or_static_step_duration_el(
    run: &RunSummaryView,
    now: DateTime<Utc>,
    state: &AppState,
    theme: &UsineTheme,
) -> Option<El> {
    if run.attempts.is_empty() {
        return None;
    }
    let mut ended_ms: u64 = 0;
    let mut active_since: Option<&str> = None;
    for att in &run.attempts {
        let start = DateTime::parse_from_rfc3339(&att.started_at)
            .ok()?
            .with_timezone(&Utc);
        if att.outcome.is_none() {
            if active_since.is_none() {
                active_since = Some(att.started_at.as_str());
            } else {
                ended_ms = ended_ms.saturating_add(
                    now.signed_duration_since(start).num_milliseconds().max(0) as u64,
                );
            }
        } else {
            let end = DateTime::parse_from_rfc3339(att.ended_at.as_deref()?)
                .ok()?
                .with_timezone(&Utc);
            ended_ms = ended_ms.saturating_add(
                end.signed_duration_since(start).num_milliseconds().max(0) as u64,
            );
        }
    }

    if let Some(since) = active_since {
        let handle = state.live_clocks.bind_duration(
            format!("task-step-dur-{}", run.id),
            since,
            ended_ms,
            "",
            "",
            Some(Duration::from_secs(30)),
            state.deterministic_now_ms,
        );
        return Some(
            text(duration_placeholder("", ""))
                .align(Align::End)
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help("Total attempt time")
                .live_text(&handle),
        );
    }

    Some(
        text(duration_label_web(ended_ms))
            .font(theme.mono_sm())
            .color(theme.colors.overlay0)
            .help("Total attempt time"),
    )
}

fn pull_request_number_from_url(url: &str) -> Option<u64> {
    let (_, tail) = url.rsplit_once("/pull/")?;
    let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
    digits.parse::<u64>().ok()
}
