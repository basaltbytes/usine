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
use rune::{Align, Cursor, El, GrowthSpec, ScrollSpec, Span, Tx, col, el, icon, memo, row, text};
use rune_kit::{Placement, Popover, ScrollBar};
use usine_rune_core::api::types::{
    BoardItemLink, BoardTaskView, ProjectView, RunSummaryView, StallReasonView, StalledItemView,
    TaskOpeningView, UsageSummary, is_pr_kind, is_settled_item_state,
};

use crate::commands::ids;
use crate::state::{
    AppState, Route, duration_label_web, format_cost, format_int, format_tokens, full_time_label,
    relative_time,
};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{
    Column, DataTable, Pill, data_table, empty_state, filter_field, item_mark_el, item_state_icon,
    keep_scroll, loading_skeleton_panel, page_frame, page_header, page_scroll,
    repository_mark_with_pixels, state_dot, usine_mark_running_el,
};
use crate::ui::live_clock::LiveClock;
use crate::ui::run::parts::{run_item_ref_el, short_loop_name, short_prefix};
use crate::ui::stall::resolve_harness_label;

const UNTIMED_NOTE: &str = "Some attempts have no recorded timing; the real figure is higher";
const UNPRICED_NOTE: &str = "Some sessions have no price yet; the real figure is higher";
const POOL_FOOTNOTE: &str = "Tokens are output and uncached input. Dollars reflect prices reported by each harness or estimated API pricing.";

const TASKS: DataTable<7> = data_table(
    "tasks",
    [
        Column::Flex("Task", 240.0),
        Column::Left("Status", 172.0),
        Column::Left("Runs", 176.0),
        Column::Right("Pull request", 88.0),
        Column::Right("Elapsed time", 86.0),
        Column::Right("Tokens", 78.0),
        Column::Right("Estimated cost", 100.0),
    ],
);

mod model;
use model::{
    TaskLocation, TaskRowRef, collect_located_task_rows, resolve_task_row, status_display,
};
pub use model::{
    TaskRow, TaskStatus, TaskTotals, collect_task_rows, compute_task_status, compute_totals,
    row_place, task_counts, task_duration_ms,
};

/// The tasks that the page of `project` lists under its filters.
fn listed_rows<'a>(
    state: &'a AppState,
    project: &'a ProjectView,
) -> Vec<(TaskRow<'a>, TaskLocation)> {
    let pid = project.project_id();
    let mut rows = collect_located_task_rows(state, project);
    if let Some(repo) = selected_repository(state, &pid) {
        rows.retain(|(r, _)| r.task.repository.eq_ignore_ascii_case(repo));
    }
    let query = filter_query(state, &pid);
    if query.is_empty() {
        return rows;
    }
    rows.retain(|(r, _)| {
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
    });
    rows
}

fn selected_repository<'a>(state: &'a AppState, project: &str) -> Option<&'a str> {
    let selected = state.tasks_repository_filter.get(project)?;
    (!selected.is_empty()).then_some(selected.as_str())
}

fn filter_query(state: &AppState, project: &str) -> String {
    let filter = state.tasks_filter.get(project);
    filter.map_or_else(String::new, |filter| {
        filter.text.trim().to_ascii_lowercase()
    })
}

/// The task of the row that the page of `project` has for `item_key`.
pub(crate) fn listed_task<'a>(
    state: &'a AppState,
    project: &str,
    item_key: &str,
) -> Option<&'a BoardTaskView> {
    let rows = listed_rows(state, state.project_tasks_by_id(project)?);
    let mut tasks = rows.into_iter().map(|(row, _)| row.task);
    tasks.find(|task| task.item_key == item_key)
}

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
            loading_skeleton_panel("Loading tasks…", 4, theme),
            theme,
        );
    };

    let pid = project.project_id().into_owned();
    let show_repository = project.repositories.len() > 1;
    let selected_repo = selected_repository(state, &pid);

    let filter = state.tasks_filter.get(&*pid).cloned().unwrap_or_default();
    let edited = pid.to_string();
    let query = filter_query(state, &pid);
    let (filtered, filtered_locs): (Vec<TaskRow<'_>>, Vec<TaskLocation>) =
        listed_rows(state, project).into_iter().unzip();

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
                .color(theme.colors.text_muted)
        }),
        Some(
            filter_field(
                &filter,
                "Filter tasks…",
                Some(320.0),
                move |s| s.tasks_filter.entry(edited.clone()).or_default(),
                theme,
            )
            .key("tasks-filter-input"),
        ),
        theme,
    );

    let repository_filter = show_repository.then(|| {
        let filter = |pill: El, repository: Option<String>| {
            let project = pid.clone();
            pill.on_press(move |s: &mut AppState| {
                select_repository(s, &project, repository.as_deref());
            })
        };
        repository_strip(state, &project.repositories, selected_repo, theme, filter)
    });
    if filtered.is_empty() {
        let content = col()
            .key("tasks-page-content")
            .w_full()
            .child(header)
            .children(repository_filter);
        let empty = if query.is_empty() {
            empty_state(&icons::TASKS, "No runs yet", "", None, theme)
        } else {
            empty_state(&icons::TASKS, "No matching tasks", "", None, theme)
        };
        return page_scroll(state, "tasks-scroll", content.child(empty), theme);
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

    let top_section = page_frame(col().key("tasks-page-content"), theme)
        .shrink_by(0.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(header)
        .children(repository_filter)
        .child(totals_line(&totals, theme));

    let row_count = row_refs.len();
    let rows_for_key = Rc::clone(&row_refs);
    let rows_for_build = Rc::clone(&row_refs);
    let pid_for_build = pid.clone();

    let table_body = col()
        .key("tasks-table-body")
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
                let row_rev = task_row_memo_version(
                    &task_row,
                    &pid_for_build,
                    show_repository,
                    row_ref.live_elapsed.is_some(),
                    row_now_ms,
                    s,
                );
                let memo_id = cells::row_key(&pid_for_build, &task_row.task.item_key);
                let content = memo(memo_id, row_rev, || {
                    render_task_row(
                        &task_row,
                        &pid_for_build,
                        show_repository,
                        row_now_ms,
                        row_ref.live_elapsed.as_ref(),
                        s,
                        &s.theme,
                    )
                });
                col()
                    .w_full()
                    .child(TASKS.indexed_row(i, content, &s.theme))
            },
        );

    let scroll = keep_scroll(
        col()
            .key("tasks-scroll")
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(table_body),
        "tasks-scroll",
        state,
    )
    .scroll_bar_styled(theme.scroll_bar());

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
                .px(theme.layout.page_pad_x)
                .pt(theme.layout.page_pad_y)
                .pb(12.0)
                .child(TASKS.sticky(scroll, state, theme)),
        )
}

fn select_repository(state: &mut AppState, project: &str, repository: Option<&str>) {
    if let Some(repo) = repository {
        state
            .tasks_repository_filter
            .insert(project.to_owned(), repo.to_owned());
    } else {
        state.tasks_repository_filter.remove(project);
    }
    state.tasks_pool_popover = None;
}

/// Opens the tasks of `project` in one repository, or in all of them. A press that opens no page,
/// because a tab shows the tasks already, leaves the filter of that tab.
pub(super) fn open_repository_tasks(
    state: &mut AppState,
    project: &str,
    repository: Option<&str>,
    tx: &mut Tx,
) {
    let page = Route::Tasks {
        project: project.to_owned(),
    };
    let had_tab = state.tab_showing(&page.tab_key()).is_some();
    state.follow_link(ids::NAV_TASKS.on(project), tx);
    let opened_behind = !had_tab && state.tab_showing(&page.tab_key()).is_some();
    if state.route == page || opened_behind {
        select_repository(state, project, repository);
    }
}

/// A pill for **All** and one for each repository. `pressable` gives a pill what it does.
pub(super) fn repository_strip(
    state: &AppState,
    repositories: &[String],
    selected: Option<&str>,
    theme: &UsineTheme,
    pressable: impl Fn(El, Option<String>) -> El,
) -> El {
    let pill = |repository: Option<&String>| {
        let active = match (repository, selected) {
            (Some(repository), Some(selected)) => repository.eq_ignore_ascii_case(selected),
            (None, None) => true,
            _ => false,
        };
        let name = repository.map_or("All", String::as_str);
        let mut pill = Pill::choice(name, active, theme);
        if let Some(repository) = repository {
            let pixels = state.owner_avatar_pixels(repository);
            pill = pill.lead(repository_mark_with_pixels(repository, 14.0, pixels, theme));
        }
        let key = repository.map_or("all", String::as_str);
        let pill = pill
            .build(theme)
            .key(format!("tasks-repo-pill-{key}"))
            .cursor(Cursor::Pointer);
        pressable(pill, repository.cloned())
    };
    row()
        .key("tasks-repo-filter")
        .w_full()
        .gap(6.0)
        .center_y()
        .flex_wrap()
        .child(pill(None))
        .children(repositories.iter().map(|repository| pill(Some(repository))))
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
                .color(theme.colors.text_muted),
        )
        .child(sep_dot(theme))
        .child(
            text(format!("{} {run_word}", totals.runs))
                .font(theme.tabular_xs())
                .color(theme.colors.text_muted),
        )
        .child(sep_dot(theme));

    let elapsed_el = if totals.unmeasured > 0 {
        text(format!("{elapsed_fig}* elapsed"))
            .key("tasks-totals-elapsed-lower")
            .font(theme.tabular_xs())
            .color(theme.colors.text_muted)
            .help(UNTIMED_NOTE)
    } else {
        text(format!("{elapsed_fig} elapsed"))
            .font(theme.tabular_xs())
            .color(theme.colors.text_muted)
    };
    line = line.child(elapsed_el).child(sep_dot(theme)).child(
        text(format!("{tokens_fig} tokens"))
            .font(theme.tabular_xs())
            .color(theme.colors.text_muted),
    );

    if let Some(usd) = totals.usd {
        let cost_fig = format_cost(usd, totals.estimate);
        let cost_el = if totals.unpriced {
            text(format!("{cost_fig}* estimated"))
                .key("tasks-totals-cost-lower")
                .font(theme.tabular_xs())
                .color(theme.colors.text_muted)
                .help(UNPRICED_NOTE)
        } else {
            text(format!("{cost_fig} estimated"))
                .font(theme.tabular_xs())
                .color(theme.colors.text_muted)
        };
        line = line.child(sep_dot(theme)).child(cost_el);
    }

    line
}

fn sep_dot(theme: &UsineTheme) -> El {
    text("·")
        .font(theme.kit.ty.small)
        .color(theme.colors.text_faint)
        .a11y_hidden()
}

mod cells;
use cells::{render_task_row, task_row_memo_version};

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
                .color(theme.ink(theme.colors.warning))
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
                .gap(12.0)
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
                        text(format_int(pool.tokens))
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
                            .color(theme.colors.text_muted),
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
            .color(theme.colors.text_muted)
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
mod tests;
