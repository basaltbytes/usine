use super::{
    Align, AppState, BoardItemLink, BoardTaskView, Cursor, DefaultHasher, El, Hash, Hasher,
    LiveClock, Span, TASKS, TaskRow, TaskStatus, Tx, UNPRICED_NOTE, UNTIMED_NOTE, UsineTheme, col,
    duration_label_web, el, format_cost, format_int, format_tokens, full_time_label, icon,
    is_pr_kind, item_mark_el, item_state_icon, relative_time, repository_mark_with_pixels, row,
    run_item_ref_el, short_loop_name, short_prefix, state_dot, status_display, task_duration_ms,
    text, usine_mark_running_el,
};
use crate::commands::{OpensPage, ids, task_target};
use crate::state::{RowItem, TaskList};
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::{HasRowMenu, lit_row, with_shortcut_help};

/// The ID of a row's memo, which is the key of the row too.
pub(super) fn row_key(project_id: &str, item_key: &str) -> String {
    format!("tasks-memo-{project_id}-{item_key}")
}

fn menu_item(task: &BoardTaskView, project_id: &str) -> RowItem {
    RowItem::Task {
        project: project_id.to_owned(),
        item_key: task.item_key.clone(),
        list: TaskList::Tasks,
    }
}

pub(super) fn task_row_memo_version(
    task_row: &TaskRow<'_>,
    project_id: &str,
    show_repository: bool,
    has_live_elapsed: bool,
    now_ms: i64,
    state: &AppState,
) -> u64 {
    let t = task_row.task;
    let disp = status_display(task_row, state);
    let mut hasher = DefaultHasher::new();
    project_id.hash(&mut hasher);
    show_repository.hash(&mut hasher);
    has_live_elapsed.hash(&mut hasher);
    state.live_clocks.width_revision().hash(&mut hasher);
    state.capabilities_revision.hash(&mut hasher);
    state.keys_revision().hash(&mut hasher);

    t.item_key.hash(&mut hasher);
    let lit = state.row_menu_open(&menu_item(t, project_id));
    lit.hash(&mut hasher);
    t.kind.hash(&mut hasher);
    t.state.hash(&mut hasher);
    t.number.hash(&mut hasher);
    t.title.hash(&mut hasher);
    t.repository.hash(&mut hasher);
    t.needs_you.hash(&mut hasher);
    t.run_count.hash(&mut hasher);
    t.attempt_count.hash(&mut hasher);
    if let Some(origin) = t.origin_item() {
        origin.kind.hash(&mut hasher);
        origin.state.hash(&mut hasher);
        origin.number.hash(&mut hasher);
    }
    for opening in &t.openings {
        opening.run_id.hash(&mut hasher);
        opening.item.source.hash(&mut hasher);
        opening.item.label.hash(&mut hasher);
        opening.item.url.hash(&mut hasher);
    }
    if show_repository {
        state
            .owner_avatar_pixels(&t.repository)
            .is_some()
            .hash(&mut hasher);
    }

    disp.state_key.hash(&mut hasher);
    disp.words.hash(&mut hasher);
    disp.is_running.hash(&mut hasher);
    disp.is_done.hash(&mut hasher);
    disp.at.hash(&mut hasher);
    if let Some(at) = disp.at {
        relative_time(at).hash(&mut hasher);
    }

    let displayed_id = match &task_row.status {
        TaskStatus::Running(r)
        | TaskStatus::AwaitingCi(r)
        | TaskStatus::AwaitingApproval(r)
        | TaskStatus::Queued(r) => Some(r.id.as_str()),
        TaskStatus::Stalled { run, .. } | TaskStatus::Ended(run) => {
            run.or(task_row.last).map(|r| r.id.as_str())
        }
        _ => task_row.last.map(|r| r.id.as_str()),
    };
    if let Some(disp_id) = displayed_id
        && let Some(source) = t.board_task_runs().into_iter().rev().find(|r| {
            r.handoff
                .as_ref()
                .is_some_and(|h| h.fix_run_id == disp_id || r.id == disp_id)
        })
        && let Some(handoff) = &source.handoff
    {
        handoff.fix_run_id.hash(&mut hasher);
        handoff.fix_loop.hash(&mut hasher);
        handoff.reason.hash(&mut hasher);
    }

    for (loop_name, loop_state) in effective_loop_states(t) {
        loop_name.hash(&mut hasher);
        loop_state.hash(&mut hasher);
    }
    for m in &t.items {
        if is_pr_kind(&m.kind) {
            m.kind.hash(&mut hasher);
            m.state.hash(&mut hasher);
            m.number.hash(&mut hasher);
            m.url.hash(&mut hasher);
        }
    }
    if let Some(pr) = &t.pull_request {
        pr.number.hash(&mut hasher);
        pr.state.hash(&mut hasher);
        pr.url.hash(&mut hasher);
    }

    t.usage.unmeasured.hash(&mut hasher);
    if !has_live_elapsed {
        duration_label_web(task_duration_ms(&t.usage, now_ms)).hash(&mut hasher);
    }
    t.usage.tokens.hash(&mut hasher);
    t.usage.pools.len().hash(&mut hasher);
    t.usage.cost_unpriced().hash(&mut hasher);
    if let Some(c) = &t.usage.cost {
        c.usd.to_bits().hash(&mut hasher);
        c.estimate.hash(&mut hasher);
    }
    let tokens_pop = format!("tokens:{}", t.item_key);
    let cost_pop = format!("cost:{}", t.item_key);
    (state.tasks_pool_popover.as_deref() == Some(tokens_pop.as_str())).hash(&mut hasher);
    (state.tasks_pool_popover.as_deref() == Some(cost_pop.as_str())).hash(&mut hasher);
    hasher.finish()
}

pub(super) fn render_task_row(
    task_row: &TaskRow<'_>,
    project_id: &str,
    show_repository: bool,
    now_ms: i64,
    live_elapsed: Option<&LiveClock>,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let t = task_row.task;
    let origin = t.origin_item();
    let origin_kind = origin.map(|m| m.kind.as_str()).unwrap_or(t.kind.as_str());
    let origin_state = origin.map(|m| m.state.as_str()).unwrap_or(t.state.as_str());
    let origin_number = origin.map(|m| m.number).unwrap_or(t.number);

    // Column 1: Task (inline origin mark + single-line truncated title; subtle repo sub-line only when multi-repo)
    let title_line = row()
        .w_full()
        .h(20.0)
        .gap(6.0)
        .center_y()
        .child(item_mark_el(
            origin_kind,
            origin_state,
            origin_number,
            None,
            theme,
        ))
        .child(
            text(t.title.clone())
                .font(theme.body_sm())
                .color(theme.colors.text)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .help(t.title.clone()),
        );

    let mut task_col = col().gap(4.0).child(title_line);

    // The item that a run worked on when it opened the task's issue.
    task_col = task_col.children(t.openings.iter().filter_map(|opening| {
        let key = format!("task-opening-{}-{}", t.item_key, opening.run_id);
        run_item_ref_el(&opening.item, &key, theme).map(|pill| row().w_full().child(pill))
    }));

    if show_repository {
        task_col = task_col.child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(repository_mark_with_pixels(
                    &t.repository,
                    14.0,
                    state.owner_avatar_pixels(&t.repository),
                    theme,
                ))
                .child(
                    text(t.repository.clone())
                        .help(t.repository.clone())
                        .font(theme.body_sm())
                        .color(theme.colors.text_muted)
                        .truncate()
                        .shrink()
                        .min_w(0.0),
                ),
        );
    }

    // Column 2: Status
    let status_col = status_cell(task_row, state, theme);

    // Column 3: Runs
    let runs_col = runs_cell(t, theme);

    // Column 4: Pull request marks
    let pr_col = pull_request_marks_cell(t, origin_number, theme);

    // Column 5: Elapsed time
    let elapsed_col = elapsed_cell(t, now_ms, live_elapsed, theme);

    // Column 6: Tokens (clickable -> PoolBreakdown popover)
    let tokens_col = tokens_cell(t, state, theme);

    // Column 7: Estimated cost (clickable -> PoolBreakdown popover)
    let cost_col = cost_cell(t, state, theme);

    let command = task_target(project_id, &t.repository, origin_number);
    let of = menu_item(t, project_id);

    TASKS.row(
        lit_row(state.row_menu_open(&of), theme)
            .key(row_key(project_id, &t.item_key))
            .prefetch_task(&t.repository, origin_number)
            .py(12.0)
            .items_start()
            .hover(theme.colors.hover_subtle)
            .cursor(Cursor::Pointer)
            .opens_page(command.clone())
            .row_menu(of)
            .on_press(move |s: &mut AppState, tx: &mut Tx| {
                s.follow_link(command.clone(), tx);
            }),
        [
            task_col,
            status_col,
            runs_col,
            pr_col,
            elapsed_col,
            tokens_col,
            cost_col,
        ],
    )
}

fn status_cell(task_row: &TaskRow<'_>, state: &AppState, theme: &UsineTheme) -> El {
    let disp = status_display(task_row, state);
    let (glyph, glyph_top_pad) = if disp.is_running {
        (usine_mark_running_el(12.0, theme), 2.0)
    } else if disp.is_done {
        (
            icon(
                item_state_icon(&task_row.task.kind, &task_row.task.state),
                14.0,
            )
            .color(theme.colors.item_state_tone(&task_row.task.state))
            .a11y_hidden(),
            1.0,
        )
    } else {
        (state_dot(disp.state_key, theme), 2.0)
    };

    let status_font = theme.body_sm();
    let status_text = if let Some(at) = disp.at {
        let ago = relative_time(at);
        let sep = " · ";
        let full = format!("{}{sep}{ago}", disp.words);
        let dot_start = disp.words.len();
        let ago_start = dot_start + sep.len();
        let glue_start = disp
            .words
            .rfind(' ')
            .map(|i| i + 1)
            .filter(|&start| disp.words.len() - start <= 18)
            .unwrap_or(dot_start + 1);
        text(full)
            .font(status_font)
            .color(theme.colors.text)
            .spans([
                Span::new(dot_start, ago_start)
                    .weight(400.0)
                    .color(theme.colors.text_muted),
                Span::new(ago_start, ago_start + ago.len())
                    .weight(400.0)
                    .mono()
                    .color(theme.colors.text_muted),
            ])
            .no_wrap_range(glue_start..(ago_start + ago.len()))
            .wrap()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .help(full_time_label(at))
    } else {
        text(disp.words)
            .font(status_font)
            .color(theme.colors.text)
            .wrap()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
    };

    // Puts the first of its lines on the line of the task's title, which is taller.
    let mut stack = col().pt(2.0).gap(2.0).child(
        row()
            .w_full()
            .gap(6.0)
            .items_start()
            .child(row().pt(glyph_top_pad).shrink_by(0.0).child(glyph))
            .child(status_text),
    );

    // Optional CI handoff note if a run in the task handed off to the displayed run.
    let displayed_id = match &task_row.status {
        TaskStatus::Running(r)
        | TaskStatus::AwaitingCi(r)
        | TaskStatus::AwaitingApproval(r)
        | TaskStatus::Queued(r) => Some(r.id.as_str()),
        TaskStatus::Stalled { run, .. } | TaskStatus::Ended(run) => {
            run.or(task_row.last).map(|r| r.id.as_str())
        }
        _ => task_row.last.map(|r| r.id.as_str()),
    };
    if let Some(disp_id) = displayed_id
        && let Some(source) = task_row.task.board_task_runs().into_iter().rev().find(|r| {
            r.handoff
                .as_ref()
                .is_some_and(|h| h.fix_run_id == disp_id || r.id == disp_id)
        })
        && let Some(handoff) = &source.handoff
    {
        let fix_id = handoff.fix_run_id.clone();
        let label = format!(
            "CI handoff → {} {}",
            short_loop_name(&handoff.fix_loop),
            short_prefix(&handoff.fix_run_id, 7)
        );
        let chord = state.chord(ids::RUN_OPEN.on(fix_id.as_str()));
        let link = row()
            .key(format!("task-ci-handoff-{fix_id}"))
            .radius(theme.kit.radius.xs)
            .hover(theme.colors.hover_subtle)
            .cursor(Cursor::Pointer)
            .help(handoff.reason.clone())
            .prefetch_run(&fix_id)
            .opens_page(ids::RUN_OPEN.on(fix_id.as_str()))
            .on_press(move |s: &mut AppState, tx: &mut Tx| {
                s.follow_link(ids::RUN_OPEN.on(fix_id.as_str()), tx);
            })
            .child(
                text(label)
                    .font(theme.body_sm())
                    .color(theme.ink(theme.colors.accent))
                    .truncate(),
            );
        stack = stack.child(row().pl(18.0).child(with_shortcut_help(link, chord)));
    }

    stack
}

fn compact_loop_dot(state: &str, theme: &UsineTheme) -> El {
    if state.eq_ignore_ascii_case("running") {
        return usine_mark_running_el(12.0, theme);
    }
    el().size(6.0, 6.0)
        .radius(999.0)
        .shrink_by(0.0)
        .fill(theme.colors.state_tone(state))
        .a11y_hidden()
}

/// Returns effective `(loop_name, state)` entries for a task's `Runs` column, falling back to
/// deduplicated latest states derived from `task.board_task_runs()` when `task.loop_states` is
/// empty so `Runs` never renders blank while `run_count > 0`.
pub(crate) fn effective_loop_states(task: &BoardTaskView) -> Vec<(&str, &str)> {
    if !task.loop_states.is_empty() {
        return task
            .loop_states
            .iter()
            .map(|entry| (entry.loop_name.as_str(), entry.state.as_str()))
            .collect();
    }
    let mut derived: Vec<(&str, &str)> = Vec::new();
    for run in task.board_task_runs() {
        if let Some(existing) = derived
            .iter_mut()
            .find(|(name, _)| *name == run.loop_name.as_str())
        {
            existing.1 = run.state.as_str();
        } else {
            derived.push((run.loop_name.as_str(), run.state.as_str()));
        }
    }
    derived
}

fn runs_cell(task: &BoardTaskView, theme: &UsineTheme) -> El {
    let run_count = task.run_count.max(task.board_task_runs().len() as u64);
    let loop_font = theme.body_sm();
    let entries = effective_loop_states(task);

    let loops_el = if !entries.is_empty() {
        let tip = entries
            .iter()
            .map(|(loop_name, state)| format!("{loop_name} ({state})"))
            .collect::<Vec<_>>()
            .join(" · ");
        let mut loops_row = row()
            .gap(6.0)
            .center_y()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .help(tip);

        if entries.len() == 1 {
            let (loop_name, state) = entries[0];
            loops_row = loops_row.child(
                row()
                    .gap(4.0)
                    .center_y()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .child(compact_loop_dot(state, theme))
                    .child(
                        text(short_loop_name(loop_name).to_owned())
                            .help(loop_name.to_owned())
                            .font(loop_font)
                            .color(theme.colors.text_secondary)
                            .truncate()
                            .shrink()
                            .min_w(0.0),
                    ),
            );
        } else {
            let (first_name, first_state) = entries[0];
            let (second_name, second_state) = entries[1];
            // Cap the first loop at 74px so the second loop stays readable alongside `+N` and run_count.
            loops_row = loops_row
                .child(
                    row()
                        .gap(4.0)
                        .center_y()
                        .shrink_by(0.0)
                        .max_w(74.0)
                        .child(compact_loop_dot(first_state, theme))
                        .child(
                            text(short_loop_name(first_name).to_owned())
                                .help(first_name.to_owned())
                                .font(loop_font)
                                .color(theme.colors.text_secondary)
                                .truncate()
                                .shrink()
                                .min_w(0.0),
                        ),
                )
                .child(
                    text("·")
                        .font(loop_font)
                        .color(theme.colors.text_faint)
                        .shrink_by(0.0)
                        .a11y_hidden(),
                )
                .child(
                    row()
                        .gap(4.0)
                        .center_y()
                        .shrink()
                        .min_w(0.0)
                        .child(compact_loop_dot(second_state, theme))
                        .child(
                            text(short_loop_name(second_name).to_owned())
                                .help(second_name.to_owned())
                                .font(loop_font)
                                .color(theme.colors.text_secondary)
                                .truncate()
                                .shrink()
                                .min_w(0.0),
                        ),
                );
            if entries.len() > 2 {
                loops_row = loops_row.child(
                    text(format!("+{}", entries.len() - 2))
                        .font(theme.body_sm())
                        .color(theme.detail_ink)
                        .shrink_by(0.0),
                );
            }
        }
        loops_row
    } else {
        el().grow(1.0).shrink().min_w(0.0)
    };

    row()
        .h(20.0)
        .pr(8.0)
        .gap(8.0)
        .shrink_by(0.0)
        .center_y()
        .child(loops_el)
        .child(
            text(run_count.to_string())
                .align(Align::End)
                .font(theme.body_sm())
                .color(theme.colors.text_muted)
                .shrink_by(0.0),
        )
}

fn pull_request_marks_cell(task: &BoardTaskView, origin_number: u64, theme: &UsineTheme) -> El {
    let mut prs: Vec<&BoardItemLink> = task
        .items
        .iter()
        .filter(|m| is_pr_kind(&m.kind) && m.number != origin_number)
        .collect();
    prs.sort_by_key(|m| m.number);

    let mut cell = row()
        .min_h(20.0)
        .shrink_by(0.0)
        .justify_end()
        .gap(6.0)
        .flex_wrap()
        .center_y();
    if !prs.is_empty() {
        for pr in prs {
            cell = cell.child(item_mark_el(
                &pr.kind,
                &pr.state,
                pr.number,
                Some(&pr.url),
                theme,
            ));
        }
        return cell;
    }

    if let Some(pr) = &task.pull_request
        && pr.number != origin_number
    {
        return cell.child(item_mark_el(
            "pr",
            &pr.state,
            pr.number,
            Some(&pr.url),
            theme,
        ));
    }

    cell
}

/// A cell on the line of the task's title.
fn first_line() -> El {
    row().h(20.0).center_y().justify_end()
}

fn elapsed_cell(
    task: &BoardTaskView,
    now_ms: i64,
    live_elapsed: Option<&LiveClock>,
    theme: &UsineTheme,
) -> El {
    let total_ms = task_duration_ms(&task.usage, now_ms);
    if task.attempt_count == 0 && total_ms == 0 {
        return row().h(20.0).shrink_by(0.0);
    }
    let untimed = task.usage.unmeasured > 0;
    let tip = if untimed {
        UNTIMED_NOTE
    } else {
        "Total attempt time"
    };
    if let Some(clock) = live_elapsed {
        return first_line().child(
            clock
                .el()
                .align(Align::End)
                .font(theme.body_sm())
                .color(theme.colors.text)
                .help(tip),
        );
    }
    let formatted = duration_label_web(total_ms);
    let label = if untimed {
        format!("{formatted}*")
    } else {
        formatted
    };
    first_line().child(
        text(label)
            .align(Align::End)
            .font(theme.body_sm())
            .color(theme.colors.text)
            .help(tip),
    )
}

fn breakdown_trigger_text(
    trigger_key: String,
    display: String,
    tip: String,
    open: bool,
    pop_id: String,
    theme: &UsineTheme,
) -> El {
    let mut underline = el()
        .pin(Some(0.0), None, Some(0.0), Some(1.0))
        .h(1.0)
        .fill(theme.colors.accent)
        .a11y_hidden();
    if !open {
        underline = underline.group_opacity(0.0, 1.0);
    }

    el().key(trigger_key)
        .hover_group()
        .cursor(Cursor::Pointer)
        .help(tip.clone())
        .label(tip)
        .on_press(move |s: &mut AppState| {
            if s.tasks_pool_popover.as_deref() == Some(pop_id.as_str()) {
                s.tasks_pool_popover = None;
            } else {
                s.tasks_pool_popover = Some(pop_id.clone());
            }
        })
        .child(
            text(display)
                .align(Align::End)
                .font(theme.body_sm())
                .color(if open {
                    theme.ink(theme.colors.accent)
                } else {
                    theme.colors.text
                })
                .group_color(theme.ink(theme.colors.accent)),
        )
        .child(underline)
}

fn tokens_cell(task: &BoardTaskView, state: &AppState, theme: &UsineTheme) -> El {
    if task.usage.tokens == 0 && task.usage.pools.is_empty() {
        return row().h(20.0).shrink_by(0.0);
    }
    let formatted = format_tokens(task.usage.tokens);
    if task.usage.pools.is_empty() {
        return first_line().child(
            text(formatted)
                .align(Align::End)
                .font(theme.body_sm())
                .color(theme.colors.text),
        );
    }

    let pop_id = format!("tokens:{}", task.item_key);
    let trigger_key = format!("task-pool-tokens-{}", task.item_key);
    let open = state.tasks_pool_popover.as_deref() == Some(pop_id.as_str());
    let tip = format!("Tokens: {}. Show per pool", format_int(task.usage.tokens));

    first_line().shrink_by(0.0).child(breakdown_trigger_text(
        trigger_key,
        formatted,
        tip,
        open,
        pop_id,
        theme,
    ))
}

fn cost_cell(task: &BoardTaskView, state: &AppState, theme: &UsineTheme) -> El {
    let Some(cost) = &task.usage.cost else {
        return row().h(20.0).shrink_by(0.0);
    };

    let unpriced = task.usage.cost_unpriced();
    let formatted = format_cost(cost.usd, cost.estimate);
    let display = if unpriced {
        format!("{formatted}*")
    } else {
        formatted.clone()
    };

    if task.usage.pools.is_empty() {
        let mut t = text(display)
            .align(Align::End)
            .font(theme.body_sm())
            .color(theme.colors.text);
        if unpriced {
            t = t.help(UNPRICED_NOTE);
        }
        return first_line().child(t);
    }

    let pop_id = format!("cost:{}", task.item_key);
    let trigger_key = format!("task-pool-cost-{}", task.item_key);
    let open = state.tasks_pool_popover.as_deref() == Some(pop_id.as_str());
    let tip = if unpriced {
        format!("Estimated cost: at least {formatted}. Show per pool")
    } else {
        format!("Estimated cost: {formatted}. Show per pool")
    };

    first_line().shrink_by(0.0).child(breakdown_trigger_text(
        trigger_key,
        display,
        tip,
        open,
        pop_id,
        theme,
    ))
}
