use super::{
    Align, AppState, BoardItemLink, BoardTaskView, COL_COST, COL_ELAPSED, COL_PR, COL_RUNS,
    COL_STATUS, COL_TOKENS, Cursor, DefaultHasher, El, Hash, Hasher, LiveText, Route, Span,
    TaskRow, TaskStatus, TextStyle, UNPRICED_NOTE, UNTIMED_NOTE, UsineTheme, col,
    duration_label_web, duration_placeholder, el, format_commas, format_cost, format_tokens,
    full_time_label, icon, is_pr_kind, item_mark_el, item_state_icon, relative_time,
    repository_mark_with_pixels, row, short_loop_name, short_prefix, state_dot, status_display,
    task_duration_ms, text, usine_mark_running_el,
};

pub(super) fn table_header(theme: &UsineTheme) -> El {
    let head_style = theme.kit.ty.small_medium;
    let muted = theme.colors.subtext0;
    row()
        .key("tasks-table-header")
        .w_full()
        .h(36.0)
        .px(8.0)
        .gap(12.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            text("Task")
                .grow(1.0)
                .shrink()
                .min_w(200.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            text("Status")
                .w(COL_STATUS)
                .shrink_by(0.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            text("Runs")
                .w(COL_RUNS)
                .shrink_by(0.0)
                .font(head_style)
                .color(muted),
        )
        .child(
            row()
                .w(COL_PR)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Pull request").font(head_style).color(muted)),
        )
        .child(
            row()
                .w(COL_ELAPSED)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Elapsed time").font(head_style).color(muted)),
        )
        .child(
            row()
                .w(COL_TOKENS)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Tokens").font(head_style).color(muted)),
        )
        .child(
            row()
                .w(COL_COST)
                .shrink_by(0.0)
                .justify_end()
                .child(text("Estimated cost").font(head_style).color(muted)),
        )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn task_row_memo_version(
    has_top_border: bool,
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
    has_top_border.hash(&mut hasher);
    project_id.hash(&mut hasher);
    show_repository.hash(&mut hasher);
    has_live_elapsed.hash(&mut hasher);
    state.capabilities_revision.hash(&mut hasher);

    t.item_key.hash(&mut hasher);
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
    if show_repository {
        state.owner_avatar_pixels(&t.repository).is_some().hash(&mut hasher);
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

#[allow(clippy::too_many_arguments)]
pub(super) fn render_task_row(
    has_top_border: bool,
    task_row: &TaskRow<'_>,
    project_id: &str,
    show_repository: bool,
    now_ms: i64,
    live_elapsed: Option<&LiveText>,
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
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .help(t.title.clone()),
        );

    let mut task_col = col()
        .grow(1.0)
        .shrink()
        .min_w(200.0)
        .gap(4.0)
        .child(title_line);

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
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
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

    let proj = project_id.to_owned();
    let repo = t.repository.clone();

    let mut tr = row()
        .w_full()
        .px(8.0)
        .py(12.0)
        .gap(12.0)
        .items_start()
        .hover(theme.colors.surface0.alpha(0.45))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            s.navigate(Route::TaskDetail {
                project: proj.clone(),
                repository: repo.clone(),
                number: origin_number,
            });
        })
        .child(task_col)
        .child(status_col)
        .child(runs_col)
        .child(pr_col)
        .child(elapsed_col)
        .child(tokens_col)
        .child(cost_col);

    if has_top_border {
        tr = tr.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
    }
    tr
}

fn status_cell(task_row: &TaskRow<'_>, state: &AppState, theme: &UsineTheme) -> El {
    let disp = status_display(task_row, state);
    let (glyph, glyph_top_pad) = if disp.is_running {
        (usine_mark_running_el(12.0, theme), 4.0)
    } else if disp.is_done {
        (
            icon(
                item_state_icon(&task_row.task.kind, &task_row.task.state),
                14.0,
            )
            .color(theme.colors.item_state_tone(&task_row.task.state))
            .a11y_hidden(),
            3.0,
        )
    } else {
        (state_dot(disp.state_key, theme), 4.0)
    };

    let status_font = TextStyle::new(12.0, 500.0).lh(20.0).features("'tnum' 1");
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
                    .color(theme.colors.subtext0),
                Span::new(ago_start, ago_start + ago.len())
                    .weight(400.0)
                    .mono()
                    .color(theme.colors.subtext0),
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

    let mut stack = col()
        .w(COL_STATUS)
        .shrink_by(0.0)
        .gap(2.0)
        .child(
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
        && let Some(source) = task_row
            .task
            .board_task_runs()
            .into_iter()
            .rev()
            .find(|r| {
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
        stack = stack.child(
            row()
                .pl(18.0)
                .child(
                    row()
                        .radius(3.0)
                        .hover(theme.colors.surface0)
                        .cursor(Cursor::Pointer)
                        .help(handoff.reason.clone())
                        .on_press(move |s: &mut AppState| s.open_run_drawer(fix_id.clone()))
                        .child(
                            text(label)
                                .font(theme.kit.ty.small)
                                .color(theme.colors.mauve)
                                .truncate(),
                        ),
                ),
        );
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
    let loop_font = TextStyle::new(12.0, 400.0).lh(20.0);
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
                            .color(theme.colors.subtext1)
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
                                .color(theme.colors.subtext1)
                                .truncate()
                                .shrink()
                                .min_w(0.0),
                        ),
                )
                .child(
                    text("·")
                        .font(loop_font)
                        .color(theme.colors.overlay0)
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
                                .color(theme.colors.subtext1)
                                .truncate()
                                .shrink()
                                .min_w(0.0),
                        ),
                );
            if entries.len() > 2 {
                loops_row = loops_row.child(
                    text(format!("+{}", entries.len() - 2))
                        .font(theme.mono_table())
                        .color(theme.colors.overlay0)
                        .shrink_by(0.0),
                );
            }
        }
        loops_row
    } else {
        el().grow(1.0).shrink().min_w(0.0)
    };

    row()
        .w(COL_RUNS)
        .h(20.0)
        .pr(8.0)
        .gap(8.0)
        .shrink_by(0.0)
        .center_y()
        .child(loops_el)
        .child(
            text(run_count.to_string())
                .align(Align::End)
                .font(theme.mono_table())
                .color(theme.colors.subtext0)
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
        .w(COL_PR)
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
        return cell.child(item_mark_el("pr", &pr.state, pr.number, Some(&pr.url), theme));
    }

    cell
}

fn elapsed_cell(
    task: &BoardTaskView,
    now_ms: i64,
    live_elapsed: Option<&LiveText>,
    theme: &UsineTheme,
) -> El {
    let total_ms = task_duration_ms(&task.usage, now_ms);
    if task.attempt_count == 0 && total_ms == 0 {
        return row().w(COL_ELAPSED).h(20.0).shrink_by(0.0);
    }
    let untimed = task.usage.unmeasured > 0;
    let tip = if untimed {
        UNTIMED_NOTE
    } else {
        "Total attempt time"
    };
    if let Some(handle) = live_elapsed {
        let suffix = if untimed { "*" } else { "" };
        return row()
            .w(COL_ELAPSED)
            .shrink_by(0.0)
            .justify_end()
            .child(
                text(duration_placeholder("", suffix))
                    .align(Align::End)
                    .font(theme.mono_table())
                    .color(theme.colors.text)
                    .help(tip)
                    .live_text(handle),
            );
    }
    let formatted = duration_label_web(total_ms);
    let label = if untimed {
        format!("{formatted}*")
    } else {
        formatted
    };
    row()
        .w(COL_ELAPSED)
        .shrink_by(0.0)
        .justify_end()
        .child(
            text(label)
                .align(Align::End)
                .font(theme.mono_table())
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
        .fill(theme.colors.mauve)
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
                .font(theme.mono_table())
                .color(if open {
                    theme.colors.mauve
                } else {
                    theme.colors.text
                })
                .group_color(theme.colors.mauve),
        )
        .child(underline)
}

fn tokens_cell(task: &BoardTaskView, state: &AppState, theme: &UsineTheme) -> El {
    if task.usage.tokens == 0 && task.usage.pools.is_empty() {
        return row().w(COL_TOKENS).h(20.0).shrink_by(0.0);
    }
    let formatted = format_tokens(task.usage.tokens);
    if task.usage.pools.is_empty() {
        return row()
            .w(COL_TOKENS)
            .shrink_by(0.0)
            .justify_end()
            .child(
                text(formatted)
                    .align(Align::End)
                    .font(theme.mono_table())
                    .color(theme.colors.text),
            );
    }

    let pop_id = format!("tokens:{}", task.item_key);
    let trigger_key = format!("task-pool-tokens-{}", task.item_key);
    let open = state.tasks_pool_popover.as_deref() == Some(pop_id.as_str());
    let tip = format!(
        "Tokens: {}. Show per pool",
        format_commas(task.usage.tokens)
    );

    row()
        .w(COL_TOKENS)
        .shrink_by(0.0)
        .justify_end()
        .child(breakdown_trigger_text(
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
        return row().w(COL_COST).h(20.0).shrink_by(0.0);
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
            .font(theme.mono_table())
            .color(theme.colors.text);
        if unpriced {
            t = t.help(UNPRICED_NOTE);
        }
        return row()
            .w(COL_COST)
            .shrink_by(0.0)
            .justify_end()
            .child(t);
    }

    let pop_id = format!("cost:{}", task.item_key);
    let trigger_key = format!("task-pool-cost-{}", task.item_key);
    let open = state.tasks_pool_popover.as_deref() == Some(pop_id.as_str());
    let tip = if unpriced {
        format!("Estimated cost: at least {formatted}. Show per pool")
    } else {
        format!("Estimated cost: {formatted}. Show per pool")
    };

    row()
        .w(COL_COST)
        .shrink_by(0.0)
        .justify_end()
        .child(breakdown_trigger_text(
            trigger_key,
            display,
            tip,
            open,
            pop_id,
            theme,
        ))
}
