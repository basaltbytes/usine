//! Tasks list screen matching `apps/web/src/features/tasks/list.page.tsx`:
//! 9-variant priority `TaskStatus`, 4-group sort, `TotalsLine` with `*` lower-bound marks,
//! multi-repository `RepositoryFilter`, 7-column clean table, and `PoolBreakdown` popover.

use std::borrow::Cow;
use std::collections::HashSet;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::rc::Rc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rune::{
    Align, Cursor, El, GrowthSpec, LiveText, ScrollSpec, Span, TextStyle, col, el, icon, memo, row,
    text,
};
use rune_kit::{Placement, Popover, ScrollBar, TextInput};
use usine_rune_core::api::types::{
    BoardItemLink, BoardTaskView, ProjectView, RunSummaryView, StallReasonView, StalledItemView,
    UsageSummary, is_pr_kind, is_settled_item_state,
};

use crate::state::{
    AppState, Route, duration_label_web, format_cost, format_tokens, full_time_label, relative_time,
};
use crate::theme::{ThemedPopover, UsineTheme, icons, tone_border};
use crate::ui::components::{
    empty_state, item_mark_el, item_state_icon, page_frame, page_header, page_scroll,
    repository_mark_with_pixels, state_dot, usine_mark_running_el,
};
use crate::ui::live_clock::duration_placeholder;
use crate::ui::run::parts::{format_commas, short_loop_name, short_prefix};
use crate::ui::stall::resolve_harness_label;

const UNTIMED_NOTE: &str = "Some attempts have no recorded timing; the real figure is higher";
const UNPRICED_NOTE: &str = "Some sessions have no price yet; the real figure is higher";
const POOL_FOOTNOTE: &str = "Tokens are output and uncached input. Dollars reflect prices reported by each harness or estimated API pricing.";

const COL_STATUS: f32 = 172.0;
const COL_RUNS: f32 = 176.0;
const COL_PR: f32 = 88.0;
const COL_ELAPSED: f32 = 86.0;
const COL_TOKENS: f32 = 78.0;
const COL_COST: f32 = 100.0;
const TASKS_TABLE_MIN_W: f32 = 1060.0;

mod model;
use model::{
    TaskLocation, TaskRowRef, collect_located_task_rows, resolve_task_row, status_display,
};
pub use model::{
    TaskRow, TaskStatus, TaskTotals, collect_task_rows, compute_task_status, compute_totals,
    row_place, task_counts, task_duration_ms,
};

/// Renders the project's Tasks list page.
pub fn view(state: &AppState, project_id: &str, theme: &UsineTheme, overlays: &mut Vec<El>) -> El {
    if let Some(error) = &state.project_error {
        return crate::ui::components::read::project_error(state, project_id, error, theme);
    }
    let Some(project) = state.project_tasks_by_id(project_id) else {
        return crate::ui::components::read::loading_page(
            state,
            "tasks-loading-scroll",
            "Tasks",
            empty_state(
                &icons::TASKS,
                "Loading tasks…",
                "Fetching full project task history.",
                None,
                theme,
            ),
            theme,
        );
    };

    let pid = project.project_id().into_owned();
    let show_repository = project.repositories.len() > 1;
    let selected_repo = state
        .tasks_repository_filter
        .get(&pid)
        .map(String::as_str)
        .filter(|r| !r.is_empty());

    let all_rows = collect_located_task_rows(state, project);
    let repo_rows: Vec<(TaskRow<'_>, TaskLocation)> = match selected_repo {
        Some(repo) => all_rows
            .into_iter()
            .filter(|(r, _)| r.task.repository.eq_ignore_ascii_case(repo))
            .collect(),
        None => all_rows,
    };

    let query = state.tasks_filter.text.trim().to_ascii_lowercase();
    let filtered_located: Vec<(TaskRow<'_>, TaskLocation)> = if query.is_empty() {
        repo_rows
    } else {
        repo_rows
            .into_iter()
            .filter(|(r, _)| {
                let status = status_display(r, state);
                let num = format!("#{}", r.task.number);
                let origin_num = r
                    .task
                    .origin_item()
                    .map(|m| format!("#{}", m.number))
                    .unwrap_or_default();
                r.task.title.to_ascii_lowercase().contains(&query)
                    || num.contains(&query)
                    || origin_num.contains(&query)
                    || r.task.repository.to_ascii_lowercase().contains(&query)
                    || r.lane_name.to_ascii_lowercase().contains(&query)
                    || status.words.to_ascii_lowercase().contains(&query)
                    || r.task
                        .labels
                        .iter()
                        .any(|l| l.to_ascii_lowercase().contains(&query))
            })
            .collect()
    };
    let (filtered, filtered_locs): (Vec<TaskRow<'_>>, Vec<TaskLocation>) =
        filtered_located.into_iter().unzip();

    let now_ms = state
        .deterministic_now_ms
        .unwrap_or_else(|| Utc::now().timestamp_millis());
    let totals = compute_totals(&filtered, now_ms);
    let heading_counts = task_counts(&filtered);

    let header = page_header(
        state,
        text("Tasks"),
        None,
        heading_counts.map(|counts| {
            text(counts)
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0)
        }),
        Some(
            TextInput::new(&state.tasks_filter)
                .placeholder("Filter by title, #number, repo, or status…")
                .leading_icon(&icons::SEARCH)
                .clear_button()
                .clear_button_label("Clear filter")
                .width(Some(320.0))
                .on_edit(|s: &mut AppState| &mut s.tasks_filter)
                .on_action(|s: &mut AppState, _| s.tasks_filter = rune::TextEdit::default())
                .build(&theme.kit)
                .key("tasks-filter-input"),
        ),
        theme,
    );

    if filtered.is_empty() {
        let mut content = col().key("tasks-page-content").w_full().child(header);
        if show_repository {
            content = content.child(repository_filter_strip(
                state,
                &pid,
                &project.repositories,
                selected_repo,
                theme,
            ));
        }
        let empty = if query.is_empty() {
            empty_state(
                &icons::TASKS,
                "No runs yet",
                "Tasks appear here once a loop opens a run on an issue or pull request.",
                None,
                theme,
            )
        } else {
            empty_state(
                &icons::TASKS,
                "No matching tasks",
                "Try clearing or broadening your search filter.",
                None,
                theme,
            )
        };
        return page_scroll("tasks-scroll", content.child(empty), theme);
    }

    // Mount any active pool-breakdown popover during `view()` because virtualized row builders run
    // later during layout and cannot push into the top-level overlay stack.
    if let Some(pop_id) = state.tasks_pool_popover.as_deref() {
        if let Some(item_key) = pop_id.strip_prefix("tokens:") {
            if let Some(row_item) = filtered.iter().find(|r| r.task.item_key == item_key)
                && !row_item.task.usage.pools.is_empty()
            {
                mount_pool_popover(
                    &format!("task-pool-popover-tokens-{item_key}"),
                    &format!("task-pool-tokens-{item_key}"),
                    &row_item.task.usage,
                    None,
                    theme,
                    overlays,
                );
            }
        } else if let Some(item_key) = pop_id.strip_prefix("cost:")
            && let Some(row_item) = filtered.iter().find(|r| r.task.item_key == item_key)
            && row_item.task.usage.cost.is_some()
            && !row_item.task.usage.pools.is_empty()
        {
            let unpriced = row_item.task.usage.cost_unpriced();
            mount_pool_popover(
                &format!("task-pool-popover-cost-{item_key}"),
                &format!("task-pool-cost-{item_key}"),
                &row_item.task.usage,
                unpriced.then_some(UNPRICED_NOTE),
                theme,
                overlays,
            );
        }
    }

    // Pre-bind active task elapsed clocks before `live_clocks.end_frame()` so memoized or lazy
    // virtual rows never lose their `LiveText` handles across commits.
    let mut list_hasher = DefaultHasher::new();
    pid.hash(&mut list_hasher);
    selected_repo.hash(&mut list_hasher);
    query.hash(&mut list_hasher);
    show_repository.hash(&mut list_hasher);
    filtered.len().hash(&mut list_hasher);

    let mut row_refs = Vec::with_capacity(filtered.len());
    for (task_row, location) in filtered.iter().zip(filtered_locs) {
        let t = task_row.task;
        t.item_key.hash(&mut list_hasher);
        let live_elapsed = t.usage.running_since.first().map(|first_since| {
            let extra_concurrent_ms: u64 = t
                .usage
                .running_since
                .iter()
                .skip(1)
                .filter_map(|since| DateTime::parse_from_rfc3339(since).ok())
                .map(|dt| now_ms.saturating_sub(dt.timestamp_millis()).max(0) as u64)
                .sum();
            let suffix = if t.usage.unmeasured > 0 { "*" } else { "" };
            state.live_clocks.bind_duration(
                format!("tasks-elapsed-{}", t.item_key),
                first_since,
                t.usage.duration_millis.saturating_add(extra_concurrent_ms),
                "",
                suffix,
                Some(Duration::from_secs(30)),
                state.deterministic_now_ms,
            )
        });
        row_refs.push(TaskRowRef {
            row_key: format!("task-row-{}", t.item_key),
            location,
            live_elapsed,
        });
    }
    let list_version = list_hasher.finish();
    let row_refs = Rc::new(row_refs);

    let mut top_section = page_frame(col().key("tasks-page-content"))
        .shrink_by(0.0)
        .pb(12.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(header);

    if show_repository {
        top_section = top_section.child(repository_filter_strip(
            state,
            &pid,
            &project.repositories,
            selected_repo,
            theme,
        ));
    }

    top_section = top_section.child(totals_line(&totals, theme));

    let sticky_header = col()
        .key("tasks-table-header-wrap")
        .w_full()
        .shrink_by(0.0)
        .child(table_header(theme));

    let row_count = row_refs.len();
    let rows_for_key = Rc::clone(&row_refs);
    let rows_for_build = Rc::clone(&row_refs);
    let pid_for_build = pid.clone();

    let table_body = col()
        .key("tasks-table")
        .w_full()
        .pb(20.0)
        .growth(GrowthSpec::default())
        .instant_changes()
        .virtual_overscan(1.5, 1.0)
        .virtual_rows_version(list_version)
        .virtual_rows(
            row_count,
            52.0,
            move |_: &AppState, i| {
                rows_for_key
                    .get(i)
                    .map(|r| Cow::Owned(r.row_key.clone()))
                    .unwrap_or_else(|| Cow::Owned(format!("task-row-missing-{i}")))
            },
            move |s: &AppState, i| {
                let Some(row_ref) = rows_for_build.get(i) else {
                    return el().w_full().h(52.0);
                };
                let Some(task_row) = resolve_task_row(s, &pid_for_build, &row_ref.location) else {
                    return el().w_full().h(52.0);
                };
                let row_now_ms = s
                    .deterministic_now_ms
                    .unwrap_or_else(|| Utc::now().timestamp_millis());
                let has_top_border = i > 0;
                let row_rev = task_row_memo_version(
                    has_top_border,
                    &task_row,
                    &pid_for_build,
                    show_repository,
                    row_ref.live_elapsed.is_some(),
                    row_now_ms,
                    s,
                );
                let memo_id = format!("tasks-memo-{pid_for_build}-{}", task_row.task.item_key);
                memo(memo_id, row_rev, || {
                    render_task_row(
                        has_top_border,
                        &task_row,
                        &pid_for_build,
                        show_repository,
                        row_now_ms,
                        row_ref.live_elapsed.as_ref(),
                        s,
                        &s.theme,
                    )
                })
            },
        );

    let scroll = col()
        .key("tasks-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(table_body)
        .scroll_bar(&theme.kit);

    let table_x_scroll = row()
        .key("tasks-table-x-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll_x()
        .child(
            col()
                .grow(1.0)
                // An automatic width in scroll_x expands to the longest unwrapped task title.
                .w(0.0)
                .min_w(TASKS_TABLE_MIN_W)
                .h_full()
                .min_h(0.0)
                .child(sticky_header)
                .child(scroll),
        );

    col()
        .key("tasks-page")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(top_section)
        .child(
            col()
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .px(24.0)
                .child(table_x_scroll),
        )
}

fn repository_filter_strip(
    state: &AppState,
    project_id: &str,
    repositories: &[String],
    selected: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let mut strip = row()
        .key("tasks-repo-filter")
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap();

    let all_active = selected.is_none();
    let pid_all = project_id.to_owned();
    strip = strip.child(repo_filter_pill(
        state,
        "tasks-repo-pill-all",
        "All",
        None,
        all_active,
        theme,
        move |s: &mut AppState| {
            s.tasks_repository_filter.remove(&pid_all);
            s.tasks_pool_popover = None;
        },
    ));

    for repo in repositories {
        let active = selected.is_some_and(|sel| sel.eq_ignore_ascii_case(repo));
        let pid_repo = project_id.to_owned();
        let repo_val = repo.clone();
        strip = strip.child(repo_filter_pill(
            state,
            &format!("tasks-repo-pill-{repo}"),
            repo,
            Some(repo.as_str()),
            active,
            theme,
            move |s: &mut AppState| {
                s.tasks_repository_filter
                    .insert(pid_repo.clone(), repo_val.clone());
                s.tasks_pool_popover = None;
            },
        ));
    }

    strip
}

#[allow(clippy::too_many_arguments)]
fn repo_filter_pill(
    state: &AppState,
    key: &str,
    label: &str,
    repo_mark: Option<&str>,
    active: bool,
    theme: &UsineTheme,
    on_press: impl Fn(&mut AppState) + 'static,
) -> El {
    let mut pill = row()
        .key(key)
        .h(26.0)
        .px(10.0)
        .gap(6.0)
        .center_y()
        .radius(999.0)
        .fill(if active {
            theme.colors.mauve.alpha(0.16)
        } else {
            theme.colors.mantle
        })
        .border(
            1.0,
            if active {
                tone_border(theme.colors.mauve)
            } else {
                theme.colors.border_subtle
            },
        )
        .hover(if active {
            theme.colors.mauve.alpha(0.22)
        } else {
            theme.colors.surface0
        })
        .cursor(Cursor::Pointer)
        .on_press(on_press);

    if let Some(repo) = repo_mark {
        pill = pill.child(repository_mark_with_pixels(
            repo,
            14.0,
            state.owner_avatar_pixels(repo),
            theme,
        ));
    }

    pill.child(
        text(label.to_owned())
            .font(if active {
                theme.kit.ty.small_medium
            } else {
                theme.kit.ty.small
            })
            .color(if active {
                theme.colors.mauve
            } else {
                theme.colors.subtext1
            }),
    )
}

fn totals_line(totals: &TaskTotals, theme: &UsineTheme) -> El {
    let task_word = if totals.tasks == 1 { "task" } else { "tasks" };
    let run_word = if totals.runs == 1 { "run" } else { "runs" };
    let elapsed_fig = duration_label_web(totals.duration_millis);
    let tokens_fig = if totals.tokens == 0 {
        "0".to_owned()
    } else {
        format_tokens(totals.tokens)
    };

    let mut line = row()
        .key("tasks-totals-line")
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(
            text(format!("{} {task_word}", totals.tasks))
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0),
        )
        .child(sep_dot(theme))
        .child(
            text(format!("{} {run_word}", totals.runs))
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0),
        )
        .child(sep_dot(theme));

    let elapsed_el = if totals.unmeasured > 0 {
        text(format!("{elapsed_fig}* elapsed"))
            .key("tasks-totals-elapsed-lower")
            .font(theme.tabular_xs())
            .color(theme.colors.subtext0)
            .help(UNTIMED_NOTE)
    } else {
        text(format!("{elapsed_fig} elapsed"))
            .font(theme.tabular_xs())
            .color(theme.colors.subtext0)
    };
    line = line.child(elapsed_el).child(sep_dot(theme)).child(
        text(format!("{tokens_fig} tokens"))
            .font(theme.tabular_xs())
            .color(theme.colors.subtext0),
    );

    if let Some(usd) = totals.usd {
        let cost_fig = format_cost(usd, totals.estimate);
        let cost_el = if totals.unpriced {
            text(format!("{cost_fig}* estimated"))
                .key("tasks-totals-cost-lower")
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0)
                .help(UNPRICED_NOTE)
        } else {
            text(format!("{cost_fig} estimated"))
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0)
        };
        line = line.child(sep_dot(theme)).child(cost_el);
    }

    line
}

fn sep_dot(theme: &UsineTheme) -> El {
    text("·")
        .font(theme.kit.ty.small)
        .color(theme.colors.overlay0)
        .a11y_hidden()
}

mod cells;
use cells::{render_task_row, table_header, task_row_memo_version};

fn mount_pool_popover(
    popover_key: &str,
    anchor_key: &str,
    usage: &UsageSummary,
    note: Option<&str>,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let mut body = col().key("tasks-pool-breakdown-body").w_full().gap(8.0);
    if let Some(reason) = note {
        body = body.child(
            text(format!("{reason}."))
                .font(theme.kit.ty.small)
                .color(theme.colors.warning)
                .wrap()
                .w_full(),
        );
    }
    body = body.child(
        text("Tokens per pool")
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text),
    );
    for pool in &usage.pools {
        let cost_text = match &pool.cost {
            Some(c) => {
                let mut s = format_cost(c.usd, c.estimate);
                if pool.unpriced {
                    s.push('*');
                }
                s
            }
            None if pool.unpriced => "unpriced".to_owned(),
            None => String::new(),
        };
        body = body.child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(
                    text(pool.label.clone())
                        .help(pool.label.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text)
                        .truncate()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                )
                .child(
                    row().w(88.0).shrink_by(0.0).justify_end().child(
                        text(format_commas(pool.tokens))
                            .align(Align::End)
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                    ),
                )
                .child(
                    row().w(96.0).shrink_by(0.0).justify_end().child(
                        text(cost_text)
                            .align(Align::End)
                            .font(theme.mono_sm())
                            .color(theme.colors.subtext0),
                    ),
                ),
        );
    }
    body = body.child(
        el().w_full()
            .h(1.0)
            .fill(theme.colors.border_subtle)
            .a11y_hidden(),
    );
    body = body.child(
        text(POOL_FOOTNOTE)
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
            .wrap()
            .w_full(),
    );

    Popover::new(popover_key.to_owned())
        .anchor_key(anchor_key.to_owned())
        .placement(Placement::BottomEnd)
        .gutter(6.0)
        .width(380.0)
        .open(true)
        .on_close(|s: &mut AppState| s.tasks_pool_popover = None)
        .child(body)
        .mount(theme, overlays);
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::{Env, Runtime};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        AgentBrain, AttemptSummaryView, BoardItemLink, BoardLaneSource, BoardLaneView,
        BoardTaskView, CostView, CycleBudgetAskView, RunSummaryView, StallReasonView,
        StalledItemView, TaskPoolUsageView, UsageSummary,
    };

    use super::*;
    use crate::state::scenes;
    use crate::ui::{on_key, view as app_view};

    fn make_run(id: &str, item_key: &str, state: &str, opened_at: &str) -> RunSummaryView {
        RunSummaryView {
            id: id.to_owned(),
            item_key: item_key.to_owned(),
            loop_name: "core/implement".to_owned(),
            repository: "acme/core".to_owned(),
            agent: "coding-agent".to_owned(),
            agent_brain: AgentBrain {
                harness: "h1".to_owned(),
                model: "m1".to_owned(),
                effort: "medium".to_owned(),
            },
            state: usine_rune_core::api::types::RunStateView::from(state),
            ci_wait: None,
            handoff: None,
            upgrade_wait: None,
            provider_retry: None,
            machine_wait: None,
            loop_paused: false,
            opened_at: opened_at.to_owned(),
            closed_at: (state != "Running" && state != "Waiting" && state != "Queued")
                .then(|| opened_at.to_owned()),
            attempts: vec![AttemptSummaryView {
                id: format!("att-{id}"),
                number: 1,
                worker: "local".to_owned(),
                worker_access: None,
                brain: AgentBrain::default(),
                agent: "coding-agent".to_owned(),
                operator_intervened: false,
                started_at: opened_at.to_owned(),
                outcome: None,
                ended_at: Some(opened_at.to_owned()),
                salvage: None,
                start: None,
                reattached_at: None,
                out_of_memory: None,
            }],
            approval: None,
            approval_reason: None,
            run_again: None,
            pull_request_url: None,
            failure_unresolved: state == "Failed",
            can: usine_rune_core::api::types::RunCan {
                approve: if state == "Waiting" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                retry: if state == "Failed" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                edit_and_retry: if state == "Failed" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                resolve_failure: if state == "Failed" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                cancel: if state == "Running" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                run_again: if state == "Succeeded" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                ..usine_rune_core::api::types::RunCan::default()
            },
            pickable_outcomes: None,
            incomplete_workflow_run_ids: None,
        }
    }

    fn make_task(repo: &str, num: u64, state: &str, run: Option<RunSummaryView>) -> BoardTaskView {
        let key = format!("{repo}#{num}");
        let has_run = run.is_some();
        BoardTaskView {
            item_key: key.clone(),
            kind: "issue".to_owned(),
            number: num,
            title: format!("Task #{num}"),
            url: format!("https://github.com/{repo}/issues/{num}"),
            state: state.to_owned(),
            repository: repo.to_owned(),
            labels: Vec::new(),
            items: vec![BoardItemLink {
                item_key: key,
                kind: "issue".to_owned(),
                number: num,
                title: format!("Task #{num}"),
                url: format!("https://github.com/{repo}/issues/{num}"),
                state: state.to_owned(),
                labels: Vec::new(),
                conflicting: false,
            }],
            pull_request: None,
            run_count: u64::from(has_run),
            attempt_count: u64::from(has_run),
            run_context: Vec::new(),
            loop_states: Vec::new(),
            run,
            needs_you: false,
            conflicting: false,
            loops: vec!["core/implement".to_owned()],
            usage: UsageSummary::default(),
            can: None,
        }
    }

    fn build_tasks_runtime() -> Runtime<AppState> {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-tasks-test"), Some(tx));
        let (_, setup_fn) = scenes()
            .iter()
            .find(|(name, _)| *name == "tasks")
            .expect("tasks scene should exist");
        setup_fn(&mut state);

        let mut rt = Runtime::new(state, app_view, (1440.0, 900.0), Env::new(true, 1.0));
        rt.on_key = Some(on_key);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt
    }

    fn collect_text(rt: &Runtime<AppState>) -> Vec<String> {
        let mut out = Vec::new();
        for el in rt.elements() {
            if let Some(t) = el.text {
                out.push(t);
            }
            if let Some(l) = el.label {
                out.push(l);
            }
        }
        out
    }

    fn click_key(rt: &mut Runtime<AppState>, key: &str) {
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let (x, y) = rt
            .find(key)
            .unwrap_or_else(|| panic!("expected key `{key}` to be mounted"));
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    }

    #[test]
    fn loop_behind_another_run_stays_in_flight_with_a_pending_status() {
        let task = make_task("acme/core", 42, "issue-open", None);
        let stalls = [StalledItemView {
            repository: task.repository.clone(),
            loop_name: "core/review".to_owned(),
            item: task.items[0].clone(),
            reason: serde_json::from_value(serde_json::json!({
                "_tag": "BehindRun", "runId": "r1", "loop": "core/implement"
            }))
            .unwrap(),
            action: None,
        }];
        let status = compute_task_status(&task, &[], &stalls);
        assert!(matches!(status, TaskStatus::Stalled { .. }));
        let row = TaskRow {
            task: &task,
            lane_name: "Review",
            last: None,
            status,
        };
        let state = AppState::new(PathBuf::from("/tmp/usine-tasks"), None);
        let display = status_display(&row, &state);
        assert_eq!(display.state_key, "Pending");
        assert!(
            display
                .words
                .ends_with("Waiting for core/implement to finish on this item")
        );
    }

    #[test]
    fn filters_out_zero_run_tasks_and_orders_nine_statuses_into_four_groups() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/tasks-sort"), Some(tx));

        let no_runs = make_task("acme/core", 1, "issue-open", None);
        let running = make_task(
            "acme/core",
            2,
            "issue-open",
            Some(make_run(
                "r-run",
                "acme/core#2",
                "Running",
                "2026-12-08T10:00:00Z",
            )),
        );
        let approval = make_task(
            "acme/core",
            3,
            "issue-open",
            Some(make_run(
                "r-wait",
                "acme/core#3",
                "Waiting",
                "2026-12-08T11:00:00Z",
            )),
        );
        let ci = make_task(
            "acme/core",
            4,
            "issue-open",
            Some(make_run(
                "r-ci",
                "acme/core#4",
                "AwaitingCi",
                "2026-12-08T12:00:00Z",
            )),
        );
        let queued = make_task(
            "acme/core",
            5,
            "issue-open",
            Some(make_run(
                "r-q",
                "acme/core#5",
                "Queued",
                "2026-12-08T09:00:00Z",
            )),
        );
        let stalled_task = make_task(
            "acme/core",
            6,
            "issue-open",
            Some(make_run(
                "r-st",
                "acme/core#6",
                "Succeeded",
                "2026-12-08T11:30:00Z",
            )),
        );
        let idle_task = make_task(
            "acme/core",
            7,
            "issue-open",
            Some(make_run(
                "r-idle",
                "acme/core#7",
                "Succeeded",
                "2026-12-08T15:00:00Z",
            )),
        );
        let mut needs_task = make_task(
            "acme/core",
            8,
            "issue-open",
            Some(make_run(
                "r-need",
                "acme/core#8",
                "Failed",
                "2026-12-08T14:00:00Z",
            )),
        );
        needs_task.needs_you = true;
        let done_task = make_task(
            "acme/core",
            9,
            "pr-merged",
            Some(make_run(
                "r-done",
                "acme/core#9",
                "Succeeded",
                "2026-12-08T13:00:00Z",
            )),
        );
        let ended_task = make_task(
            "acme/core",
            10,
            "issue-open",
            Some(make_run(
                "r-end",
                "acme/core#10",
                "Succeeded",
                "2026-12-08T08:00:00Z",
            )),
        );

        state.desk.not_moving = vec![
            StalledItemView {
                repository: "acme/core".to_owned(),
                loop_name: "core/implement".to_owned(),
                item: stalled_task.items[0].clone(),
                reason: StallReasonView::CycleBudgetUsedUp {
                    ask: CycleBudgetAskView {
                        id: "ask-6".to_owned(),
                        limit: 3,
                        ..CycleBudgetAskView::default()
                    },
                },
                action: None,
            },
            StalledItemView {
                repository: "acme/core".to_owned(),
                loop_name: "core/implement".to_owned(),
                item: idle_task.items[0].clone(),
                reason: StallReasonView::LoopPaused,
                action: None,
            },
        ];

        let project = ProjectView {
            id: Some("core".to_owned()),
            name: Some("Core".to_owned()),
            repositories: vec!["acme/core".to_owned()],
            repository: "acme/core".to_owned(),
            status: "active".to_owned(),
            runs: None,
            board: usine_rune_core::api::types::BoardView {
                lanes: vec![BoardLaneView::WritableBoardLane {
                    id: "all".to_owned(),
                    name: "All".to_owned(),
                    sources: vec![BoardLaneSource::Label {
                        label: "all".to_owned(),
                    }],
                    origin: "authored".to_owned(),
                    labels: vec!["all".to_owned()],
                    items: vec![
                        no_runs,
                        ended_task,
                        done_task,
                        needs_task,
                        idle_task,
                        queued,
                        stalled_task,
                        ci,
                        approval,
                        running,
                    ],
                    total_items: None,
                }],
                carded_item_keys: None,
                failures: Vec::new(),
            },
            labels: None,
            preflight_findings: Vec::new(),
            can: None,
        };

        let rows = collect_task_rows(&state, &project);
        let numbers: Vec<u64> = rows.iter().map(|r| r.task.number).collect();
        // #1 excluded (0 runs); Group 0: #2; Group 1: #3; Group 2: #4 (12:00), #6 (11:30), #5 (09:00);
        // Group 3: #7 (15:00), #8 (14:00), #9 (13:00), #10 (08:00).
        assert_eq!(numbers, vec![2, 3, 4, 6, 5, 7, 8, 9, 10]);
        assert!(matches!(rows[0].status, TaskStatus::Running(_)));
        assert!(matches!(rows[1].status, TaskStatus::AwaitingApproval(_)));
        assert!(matches!(rows[2].status, TaskStatus::AwaitingCi(_)));
        assert!(matches!(rows[3].status, TaskStatus::Stalled { .. }));
        assert!(matches!(rows[4].status, TaskStatus::Queued(_)));
        assert!(matches!(rows[5].status, TaskStatus::Idle(_)));
        assert!(matches!(rows[6].status, TaskStatus::NeedsAttention));
        assert!(matches!(rows[7].status, TaskStatus::Done));
        assert!(matches!(rows[8].status, TaskStatus::Ended(_)));
        assert_eq!(
            task_counts(&rows).as_deref(),
            Some("5 in flight, 1 needs attention, 1 done")
        );
    }

    #[test]
    fn clearing_the_tasks_filter_restores_hidden_rows() {
        let mut rt = build_tasks_runtime();
        rt.state.tasks_filter = rune::TextEdit::new("no matching task");
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("task-row-acme/core#142").is_none());
        let clear = rt
            .elements()
            .into_iter()
            .find(|el| el.label.as_deref() == Some("Clear filter"))
            .expect("labelled clear button");
        click_key(&mut rt, &clear.path);
        assert!(rt.find("task-row-acme/core#142").is_some());
    }

    #[test]
    fn tasks_view_hides_zero_run_cards_renders_lower_bounds_repo_filter_and_pool_popover() {
        let mut rt = build_tasks_runtime();

        // Tasks #148 and #151 in `scene_tasks` have 0 runs and must not appear.
        assert!(rt.find("task-row-acme/core#148").is_none());
        assert!(rt.find("task-row-acme/core#151").is_none());
        assert!(rt.find("task-row-acme/core#142").is_some());

        // Add multi-repo task, unmeasured timing, and unpriced pool usage to test TotalsLine `*`,
        // RepositoryFilter, and PoolBreakdown popover.
        if let Some(proj) = rt.state.projects_full.get_mut("core") {
            proj.repositories = vec!["acme/core".to_owned(), "acme/sdk".to_owned()];
            if let Some(BoardLaneView::WritableBoardLane { items, .. }) =
                proj.board.lanes.iter_mut().find(|l| l.id() == "working")
            {
                if let Some(t) = items.iter_mut().find(|t| t.item_key == "acme/core#142") {
                    t.usage.unmeasured = 1;
                    t.usage.pools = vec![TaskPoolUsageView {
                        pool: "pool-a".to_owned(),
                        label: "Primary Pool".to_owned(),
                        tokens: 42_800,
                        cost: Some(CostView {
                            usd: 0.38,
                            estimate: true,
                        }),
                        unpriced: true,
                    }];
                }
                let mut sdk_task = make_task(
                    "acme/sdk",
                    201,
                    "issue-open",
                    Some(make_run(
                        "r-sdk",
                        "acme/sdk#201",
                        "Succeeded",
                        "2026-12-08T19:00:00Z",
                    )),
                );
                sdk_task.usage.tokens = 5_000;
                sdk_task.usage.duration_millis = 45_000;
                items.push(sdk_task);
            }
        }
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        // TotalsLine shows `*` lower-bound marks for both unmeasured timing and unpriced cost.
        assert!(rt.find("tasks-totals-elapsed-lower").is_some());
        assert!(rt.find("tasks-totals-cost-lower").is_some());
        assert!(rt.find("tasks-repo-filter").is_some());
        assert!(rt.find("task-row-acme/sdk#201").is_some());

        assert!(
            rt.elements()
                .iter()
                .any(|el| el.help.as_deref() == Some("acme/sdk"))
        );

        // Click PoolBreakdown trigger -> mounts popover showing pool name & breakdown.
        click_key(&mut rt, "task-pool-tokens-acme/core#142");
        assert!(rt.find("tasks-pool-breakdown-body").is_some());
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "Primary Pool"));
        assert!(
            rt.elements()
                .iter()
                .any(|el| el.help.as_deref() == Some("Primary Pool"))
        );
        assert!(texts.iter().any(|t| t == "42,800"));

        // Dismiss popover before clicking the RepositoryFilter pill.
        rt.state.tasks_pool_popover = None;
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("tasks-pool-breakdown-body").is_none());

        // Filter to `acme/sdk` via RepositoryFilter -> hides `acme/core` rows.
        click_key(&mut rt, "tasks-repo-pill-acme/sdk");
        assert!(rt.find("task-row-acme/sdk#201").is_some());
        assert!(rt.find("task-row-acme/core#142").is_none());
        let loop_name = rt
            .elements()
            .into_iter()
            .find(|el| el.text.as_deref() == Some("implement"))
            .expect("single loop on the SDK task");
        assert_eq!(loop_name.help.as_deref(), Some("core/implement"));
    }

    #[test]
    fn tasks_table_renders_empty_optional_cells_multi_loop_overflow_and_aligned_triggers() {
        let mut rt = build_tasks_runtime();
        if let Some(proj) = rt.state.projects_full.get_mut("core")
            && let Some(BoardLaneView::WritableBoardLane { items, .. }) =
                proj.board.lanes.iter_mut().find(|l| l.id() == "working")
        {
            if let Some(t) = items.iter_mut().find(|t| t.item_key == "acme/core#142") {
                t.attempt_count = 5;
                t.loop_states = vec![
                    usine_rune_core::api::types::LoopStateEntry {
                        loop_name: "core/start".to_owned(),
                        state: usine_rune_core::api::types::RunStateView::from("Succeeded"),
                    },
                    usine_rune_core::api::types::LoopStateEntry {
                        loop_name: "core/rebase".to_owned(),
                        state: usine_rune_core::api::types::RunStateView::from("Running"),
                    },
                    usine_rune_core::api::types::LoopStateEntry {
                        loop_name: "core/review".to_owned(),
                        state: usine_rune_core::api::types::RunStateView::from("Succeeded"),
                    },
                ];
            }
            let mut sparse = make_task(
                "acme/core",
                199,
                "issue-open",
                Some(make_run(
                    "r-199",
                    "acme/core#199",
                    "Succeeded",
                    "2026-12-08T18:00:00Z",
                )),
            );
            sparse.attempt_count = 0;
            sparse.usage = UsageSummary::default();
            items.push(sparse);
        }
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        for help in ["core/start", "core/rebase"] {
            assert!(
                rt.elements()
                    .iter()
                    .any(|el| el.help.as_deref() == Some(help)),
                "Missing {help}"
            );
        }
        let texts = collect_text(&rt);
        assert!(
            texts.iter().any(|t| t == "start"),
            "first loop in multi-loop cell must stay readable; got: {texts:?}"
        );
        assert!(
            texts.iter().any(|t| t == "+1"),
            "more than 2 loops must render +N overflow badge"
        );
        assert!(
            !texts.iter().any(|t| t.contains("attempts")),
            "Runs cell must omit noisy attempts sub-line"
        );
        assert!(
            !texts.iter().any(|t| t == "—"),
            "Tasks table must leave absent PR/elapsed/cost cells empty instead of rendering em-dashes"
        );
        assert!(rt.find("task-pool-tokens-acme/core#142").is_some());
        assert!(rt.find("task-pool-cost-acme/core#142").is_some());
    }

    #[test]
    fn runs_cell_falls_back_to_board_task_runs_when_loop_states_empty_and_balances_multi_loop() {
        let mut rt = build_tasks_runtime();
        if let Some(proj) = rt.state.projects_full.get_mut("core")
            && let Some(BoardLaneView::WritableBoardLane { items, .. }) =
                proj.board.lanes.iter_mut().find(|l| l.id() == "working")
            && let Some(t) = items.iter_mut().find(|t| t.item_key == "acme/core#142")
        {
            t.loop_states.clear();
            let mut r1 = make_run("r-fb-1", "acme/core#142", "Failed", "2026-12-08T18:00:00Z");
            r1.loop_name = "core/implement".to_owned();
            let mut r2 = make_run(
                "r-fb-2",
                "acme/core#142",
                "Succeeded",
                "2026-12-08T19:00:00Z",
            );
            r2.loop_name = "core/implement".to_owned();
            let mut r3 = make_run("r-fb-3", "acme/core#142", "Running", "2026-12-08T20:00:00Z");
            r3.loop_name = "core/review".to_owned();
            t.run_context = vec![r1, r2, r3.clone()];
            t.run = Some(r3);
            t.attempt_count = 3;

            let derived = cells::effective_loop_states(t);
            assert_eq!(
                derived,
                vec![("core/implement", "Succeeded"), ("core/review", "Running"),],
                "fallback must deduplicate per loop and preserve the latest run state"
            );
        }
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        let texts = collect_text(&rt);
        assert!(
            texts.iter().any(|t| t == "implement"),
            "Runs cell fallback must display first derived loop short name; got: {texts:?}"
        );
        assert!(
            texts.iter().any(|t| t == "review"),
            "Runs cell fallback must display second derived loop short name; got: {texts:?}"
        );
    }

    #[test]
    fn board_project_refresh_never_wipes_cached_full_tasks_or_flashes_folded_subset() {
        let mut rt = build_tasks_runtime();
        let full_project = rt
            .state
            .projects_full
            .get("core")
            .cloned()
            .expect("scene core full project");

        // Build a lightweight `X-Usine-View: board` projection where the closed/Done lane is
        // folded (`items: []`, `total_items: Some(174)`).
        let mut board_project = full_project.clone();
        for lane in &mut board_project.board.lanes {
            if let BoardLaneView::ReadOnlyBoardLane {
                items, total_items, ..
            } = lane
            {
                items.clear();
                *total_items = Some(174);
            }
        }
        assert!(board_project.has_unloaded_folded_lanes());
        assert!(!full_project.has_unloaded_folded_lanes());

        // 1. Before any `ProjectFullLoaded` arrives, a folded board projection must NOT flash a
        //    truncated 4-task list — Tasks shows the loading state until full data arrives.
        let mut tx = rune::Tx::default();
        rt.state.projects.clear();
        rt.state.projects_full.clear();
        rt.state.apply_backend_event(
            usine_rune_core::commands::BackendEvent::ProjectLoaded(board_project.clone()),
            &mut tx,
        );
        assert!(rt.state.project_tasks_by_id("core").is_none());
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        let loading_texts = collect_text(&rt);
        assert!(
            loading_texts.iter().any(|t| t.contains("Loading tasks")),
            "folded board view before full fetch must render loading state; got: {loading_texts:?}"
        );

        // 2. Once `ProjectFullLoaded` arrives, Tasks renders all items including Done (#129).
        rt.state.apply_backend_event(
            usine_rune_core::commands::BackendEvent::ProjectFullLoaded(full_project),
            &mut tx,
        );
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        let full_texts = collect_text(&rt);
        assert!(
            full_texts.iter().any(|t| t == "#129"),
            "full project load must render settled Done task #129; got: {full_texts:?}"
        );

        // 3. Navigating to TaskDetail triggers SSE `ProjectLoaded` (board-only view with folded
        //    empty Done lane). Coming back to Tasks must STILL render #129 immediately with zero
        //    regression to the truncated board subset.
        rt.state.apply_backend_event(
            usine_rune_core::commands::BackendEvent::ProjectLoaded(board_project),
            &mut tx,
        );
        assert!(
            rt.state
                .projects
                .get("core")
                .is_some_and(ProjectView::has_unloaded_folded_lanes),
            "Board cache still tracks the latest board projection"
        );
        assert!(
            rt.state
                .project_tasks_by_id("core")
                .is_some_and(|p| !p.has_unloaded_folded_lanes()),
            "Tasks cache must retain the full projection across board refreshes"
        );
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        let after_board_sse_texts = collect_text(&rt);
        assert!(
            after_board_sse_texts.iter().any(|t| t == "#129"),
            "returning to Tasks after board SSE refresh must still show #129 immediately; got: {after_board_sse_texts:?}"
        );
    }

    #[test]
    fn tasks_table_virtualizes_250_rows_keeps_sticky_header_and_zero_paint_keep_mismatches() {
        let mut rt = build_tasks_runtime();
        if let Some(proj) = rt.state.projects_full.get_mut("core")
            && let Some(BoardLaneView::WritableBoardLane { items, .. }) =
                proj.board.lanes.iter_mut().find(|l| l.id() == "working")
        {
            items.clear();
            let mut running = make_task(
                "acme/core",
                1000,
                "issue-open",
                Some(make_run(
                    "r-live-1000",
                    "acme/core#1000",
                    "Running",
                    "2026-12-08T21:29:00Z",
                )),
            );
            running.usage.running_since = vec!["2026-12-08T21:29:00Z".to_owned()];
            items.push(running);
            for idx in 1..250u64 {
                let mut task = make_task(
                    "acme/core",
                    1000 + idx,
                    "pr-merged",
                    Some(make_run(
                        &format!("r-{idx}"),
                        &format!("acme/core#{}", 1000 + idx),
                        "Succeeded",
                        "2026-12-08T20:00:00Z",
                    )),
                );
                task.usage.tokens = 1_200 + idx;
                task.usage.duration_millis = 30_000 + idx * 1_000;
                items.push(task);
            }
        }
        // Clear any other lanes so the table has exactly 250 tasks.
        if let Some(proj) = rt.state.projects_full.get_mut("core") {
            for lane in &mut proj.board.lanes {
                if lane.id() != "working" {
                    match lane {
                        BoardLaneView::WritableBoardLane { items, .. }
                        | BoardLaneView::ReadOnlyBoardLane { items, .. } => items.clear(),
                    }
                }
            }
        }
        rt.set_paint_keep_strict(true);
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let mounted_initial: Vec<String> = rt
            .elements()
            .into_iter()
            .filter_map(|e| e.key)
            .filter(|k| k.starts_with("task-row-"))
            .collect();
        assert!(
            !mounted_initial.is_empty() && mounted_initial.len() < 100,
            "250-row Tasks table must lazily mount far fewer than 250 rows, got {}",
            mounted_initial.len()
        );
        assert!(
            mounted_initial
                .iter()
                .any(|k| k == "task-row-acme/core#1000"),
            "top running task must be mounted initially"
        );
        assert!(
            mounted_initial
                .iter()
                .any(|k| k == "task-row-acme/core#1249"),
            "highest-numbered settled task #1249 sorts near top and must be mounted initially"
        );
        assert!(
            !mounted_initial
                .iter()
                .any(|k| k == "task-row-acme/core#1001"),
            "lowest-numbered settled task #1001 sorts to bottom (index 249) and must stay unmounted initially"
        );

        // Live clock on the running task stays registered in LiveClockStore across commits.
        assert!(
            rt.state
                .live_clocks
                .current_text("tasks-elapsed-acme/core#1000")
                .is_some(),
            "running task's LiveText clock must remain registered across view commits"
        );

        let header_rect_before = rt
            .presented("tasks-table-header")
            .expect("sticky table header rect")
            .0;
        let first_row_rect = rt
            .presented("task-row-acme/core#1000")
            .expect("first task row rect")
            .0;
        assert!(
            (header_rect_before[0] - first_row_rect[0]).abs() < 0.5
                && (header_rect_before[2] - first_row_rect[2]).abs() < 0.5,
            "sticky table header ({header_rect_before:?}) and rows ({first_row_rect:?}) must align identically"
        );

        // Scroll down through the virtualized table body.
        let (sx, sy) = rt
            .find("tasks-scroll")
            .expect("tasks-scroll viewport should exist");
        for _ in 0..24 {
            rt.wheel(sx, sy, -260.0);
            rt.frame(1.0 / 60.0);
        }
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let header_rect_after = rt
            .presented("tasks-table-header")
            .expect("sticky table header rect after scroll")
            .0;
        assert!(
            (header_rect_before[1] - header_rect_after[1]).abs() < 0.5,
            "sticky table header must stay fixed while scrolling ({} vs {})",
            header_rect_before[1],
            header_rect_after[1]
        );

        let mounted_after: Vec<String> = rt
            .elements()
            .into_iter()
            .filter_map(|e| e.key)
            .filter(|k| k.starts_with("task-row-"))
            .collect();
        assert!(
            !mounted_after.is_empty() && mounted_after.len() < 120,
            "scrolled 250-row Tasks table must keep bounded mounted rows, got {}",
            mounted_after.len()
        );
        assert!(
            !mounted_after.iter().any(|k| k == "task-row-acme/core#1000"),
            "row #1000 should unmount after scrolling far down"
        );
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "250-row virtualized Tasks table must have 0 PaintKeep mismatches across scrolling"
        );
    }
}
