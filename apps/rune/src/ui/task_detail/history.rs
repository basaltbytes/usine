//! `TaskHistory`: `TaskMerges` banners, lane-grouped timeline stages, per-step `RunVerdict` /
//! `RunWho` / lazy `Details` (`LoadRunText`) / `RunEffects` / overflow `⋯` menu + inline edit
//! and cancel confirmation, and `Load more runs` pagination.

mod menu;
mod step;

use chrono::{DateTime, Utc};
use rune::{Cursor, El, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use std::collections::HashMap;
use usine_rune_core::api::types::{
    ProjectView, RunSummaryView, TaskItemView, TaskRunLaneView, TaskView,
};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, TaskState, day_time_label, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, item_mark_el, open_external_url, section_heading};
use crate::ui::run_parts::{short_loop_name, short_prefix};
use step::render_step;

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
