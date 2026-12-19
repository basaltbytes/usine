use super::*;
use crate::theme::tone_border;

#[allow(clippy::too_many_arguments)]
pub(super) fn render_chapter_row(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    chapter: &Chapter,
    row_item: &ChapterRow,
    changed_speaker: Option<&str>,
    is_last_overall: bool,
    is_live_tail: bool,
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let selected_error = run_state.selected_error.as_deref();
    let repo = detail.run.repository.as_str();

    match row_item {
        ChapterRow::Message {
            key,
            received_at,
            speaker,
            from,
            text: body,
            format,
            undelivered,
            queued,
            delivery,
            blocked,
            question,
            ..
        } => message_row_el(MessageRowParams {
            key,
            received_at,
            speaker_name: &speaker.name,
            show_speaker: changed_speaker.is_some(),
            from: *from,
            body,
            format: *format,
            undelivered: *undelivered,
            queued: *queued,
            delivery: *delivery,
            blocked: *blocked,
            question: *question,
            is_live_tail: is_live_tail && *from == MessageFrom::Agent,
            compact,
            repository: repo,
            state,
            selected_error,
            theme,
        }),
        ChapterRow::Note {
            key,
            received_at,
            text: body,
            tone,
            ..
        } => note_row_el(
            key,
            received_at,
            changed_speaker,
            body,
            *tone,
            selected_error,
            theme,
        ),
        ChapterRow::Burst { key, tools, .. } => tool_burst_el(
            key,
            tools,
            changed_speaker,
            DisclosureScope::Run,
            state,
            theme,
        ),
        ChapterRow::Delegation { key, tool, .. } => {
            delegation_row_el(key, tool, changed_speaker, chapter, state, compact, theme)
        }
        ChapterRow::GitHubChange { key, at, change } => {
            github_change_row_el(key, at, change, repo, state, theme)
        }
        ChapterRow::BoardMove {
            key,
            at,
            from_lane,
            to_lane,
        } => board_move_row_el(key, at, from_lane, to_lane, theme),
        ChapterRow::LoopLabels {
            key,
            at,
            moment,
            added,
            removed,
        } => loop_labels_row_el(LoopLabelsRowParams {
            key,
            at,
            moment,
            added,
            removed,
            repository: repo,
            state,
            theme,
        }),
        ChapterRow::EffectApplied {
            key,
            at,
            effect,
            moment,
            target,
            state: effect_state,
            failure,
            ..
        } => effect_applied_row_el(EffectAppliedRowParams {
            key,
            at,
            effect,
            moment,
            target: target.as_deref(),
            state: effect_state,
            failure: failure.as_deref(),
            theme,
        }),
        ChapterRow::ToolAction {
            key,
            at,
            tool,
            args,
            state: action_state,
            failure,
            ..
        } => tool_action_row_el(ToolActionRowParams {
            key,
            at,
            tool,
            args,
            state: action_state,
            failure: failure.as_deref(),
            theme,
        }),
        ChapterRow::Ending {
            key,
            received_at,
            end,
            out_of_memory,
            ..
        } => ending_row_el(
            key,
            received_at.as_deref(),
            end,
            out_of_memory.as_ref(),
            &detail.run,
            is_last_overall,
            selected_error,
            state,
            theme,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn chapter_header_el(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    chapter: &Chapter,
    compact: bool,
    has_top_divider: bool,
    theme: &UsineTheme,
) -> El {
    let title = match chapter.attempt_number {
        Some(n) => format!("Attempt {n}"),
        None => "Attempt".to_owned(),
    };
    let state_key = chapter_state_key(chapter);

    let mut title_row = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .justify_between()
        .flex_wrap()
        .child(
            row()
                .gap(6.0)
                .center_y()
                .child(state_dot(state_key, theme))
                .child(
                    text(title)
                        .font(if compact {
                            theme.kit.ty.ui_medium
                        } else {
                            theme.heading_lg()
                        })
                        .color(theme.colors.text),
                )
                .child(
                    text(chapter.state_label.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                ),
        );

    let mut times = row().gap(8.0).center_y();
    if let Some(started) = chapter.started_at.as_deref() {
        times = times.child(
            text(day_time_label(started))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(format!("Started {}", full_time_label(started))),
        );
    }
    if chapter.live
        && let Some(started) = chapter.started_at.as_deref()
    {
        let handle = state.live_clocks.bind(
            format!("chapter-elapsed-{}", chapter.attempt_id),
            started,
            LiveClockKind::ToolElapsed,
            state.deterministic_now_ms,
        );
        times = times.child(
            text(LiveClockKind::ToolElapsed.placeholder())
                .align(Align::End)
                .font(theme.mono_sm())
                .color(theme.colors.run_active)
                .live_text(&handle),
        );
    } else if let Some(ms) = chapter.span_ms {
        times = times.child(
            text(duration_label_web(ms))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );
    } else if let Some(ended) = chapter.ended_at.as_deref() {
        times = times.child(
            text(day_time_label(ended))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(format!("Ended {}", full_time_label(ended))),
        );
    }
    title_row = title_row.child(times);

    let mut meta = row().w_full().gap(12.0).center_y().flex_wrap();
    if let Some(attempt) = &chapter.attempt {
        // Worker badge
        meta = meta.child(
            row()
                .h(20.0)
                .px(6.0)
                .gap(4.0)
                .center_y()
                .radius(theme.kit.radius.xs)
                .fill(theme.colors.surface0)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text("Worker")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                )
                .child(
                    text(attempt.worker.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.sapphire),
                ),
        );

        // Brain spec with dynamic harness label
        let h_label = harness_label_for(state, &attempt.brain.harness);
        let brain_summary = format!(
            "{} on {h_label} · {} ({})",
            attempt.agent, attempt.brain.model, attempt.brain.effort
        );
        meta = meta.child(
            text(brain_summary)
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );

        if let Some(start) = &attempt.start {
            meta = meta.child(
                text(start.label())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        }

        if let Some(reattached) = attempt.reattached_at.as_deref() {
            meta = meta.child(
                row()
                    .h(18.0)
                    .px(6.0)
                    .center_y()
                    .radius(999.0)
                    .fill(theme.colors.warning.alpha(0.14))
                    .border(1.0, tone_border(theme.colors.warning))
                    .help(format!("Reattached {}", full_time_label(reattached)))
                    .child(
                        text("Reattached")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.warning),
                    ),
            );
        }

        if attempt.operator_intervened {
            meta = meta.child(
                text("Operator intervened")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.mauve),
            );
        }
    }

    if let ChapterParent::Model(model) = &chapter.parent_info {
        let parent_sess = chapter.sessions.iter().find(|s| s.session.is_parent());
        let parent_text = match parent_sess.and_then(|s| s.session.brain()) {
            Some(brain) => format!(
                "Parent on {} · {model}",
                harness_label_for(state, &brain.harness)
            ),
            None => format!("Parent model · {model}"),
        };
        meta = meta.child(
            text(parent_text)
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );
    }

    let mut header = col()
        .key(format!("chapter-header-{}", chapter.attempt_id))
        .w_full()
        .gap(6.0)
        .pb(6.0)
        .child(title_row)
        .child(meta);
    if has_top_divider {
        header = header
            .pt(12.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
    }

    // Collapsible child session prompts and modified attempt task in workspace mode.
    if !compact {
        for sess in &chapter.sessions {
            if sess.session.is_child()
                && let Some(prompt_text) = sess.prompt.as_deref().filter(|p| !p.trim().is_empty())
                && let Some(sid) = sess.session.id()
            {
                let dkey = format!("child-prompt:{}:{sid}", chapter.attempt_id);
                let label = format!("Prompt received by {} ({sid})", sess.session.agent());
                header = header.child(collapsible_meta_text(
                    &dkey,
                    &label,
                    prompt_text,
                    false,
                    run_state,
                    theme,
                ));
            }
        }
        if let Some(attempt) = &chapter.attempt
            && !attempt.task.trim().is_empty()
            && attempt.task != detail.run.task
        {
            let dkey = format!("attempt-task:{}", chapter.attempt_id);
            header = header.child(collapsible_meta_text(
                &dkey,
                "Task used by this attempt",
                &attempt.task,
                true,
                run_state,
                theme,
            ));
        }
    }

    header
}

pub(super) fn collapsible_meta_text(
    disclosure_key: &str,
    label: &str,
    body: &str,
    as_markdown: bool,
    run_state: &RunState,
    theme: &UsineTheme,
) -> El {
    let open = run_state
        .disclosures
        .get(disclosure_key)
        .copied()
        .unwrap_or(DisclosureState::Closed)
        != DisclosureState::Closed;
    let dkey = disclosure_key.to_owned();

    let trigger = row()
        .key(format!("meta-toggle-{disclosure_key}"))
        .px(6.0)
        .py(4.0)
        .gap(4.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.surface0.alpha(0.60))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            if let Some(rs) = s.active_run.as_mut() {
                let current = rs
                    .disclosures
                    .get(&dkey)
                    .copied()
                    .unwrap_or(DisclosureState::Closed);
                let next = if current == DisclosureState::Closed {
                    DisclosureState::Open
                } else {
                    DisclosureState::Closed
                };
                rs.disclosures.insert(dkey.clone(), next);
            }
        })
        .child(
            icon(
                if open {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                11.0,
            )
            .color(theme.colors.subtext0),
        )
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .truncate()
                .shrink(),
        );

    let mut block = col().w_full().gap(4.0).child(trigger);
    if open {
        let content = if as_markdown {
            col().w_full().child(
                Markdown::new(body)
                    .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
                    .scroll_wide(true)
                    .selectable(true)
                    .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| open_external_url(s, url, tx))
                    .build(&theme.kit)
                    .key(format!("meta-md-{disclosure_key}")),
            )
        } else {
            text(body.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext1)
                .wrap()
                .w_full()
        };
        block = block.child(
            col()
                .w_full()
                .padding(8.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.mantle)
                .border(1.0, theme.colors.border_subtle)
                .child(content),
        );
    }
    block
}

pub(super) fn row_speaker_ref(row: &ChapterRow) -> Option<&Speaker> {
    match row {
        ChapterRow::Message { speaker, .. }
        | ChapterRow::Burst { speaker, .. }
        | ChapterRow::Delegation { speaker, .. } => Some(speaker),
        ChapterRow::Note { speaker, .. } | ChapterRow::Ending { speaker, .. } => speaker.as_ref(),
        ChapterRow::GitHubChange { .. }
        | ChapterRow::BoardMove { .. }
        | ChapterRow::LoopLabels { .. }
        | ChapterRow::EffectApplied { .. }
        | ChapterRow::ToolAction { .. } => None,
    }
}
