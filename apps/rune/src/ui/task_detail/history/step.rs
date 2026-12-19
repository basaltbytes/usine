use super::StepParams;
use super::menu::{step_edit_form, step_menu_trigger_and_popover};
use crate::state::{
    AppState, PrCompareChoice, TaskTab, day_time_label, duration_label_web, full_time_label,
};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::{item_mark_el, open_external_url, panel_card, state_dot};
use crate::ui::live_clock::duration_placeholder;
use crate::ui::run::parts::{run_verdict_el, run_who_el, short_loop_name, short_prefix};
use crate::ui::stall::resolve_harness_label;
use crate::ui::task_detail::files::dispatch_pr_files;
use chrono::{DateTime, Utc};
use rune::{Align, Cursor, El, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Markdown};
use std::time::Duration;
use usine_rune_core::api::types::{
    AttemptOutcomeView, FailureView, FileChangesScope, RunSummaryView, TaskAttemptChangesView,
    TaskCommentView, TaskView, result_parts, run_verdict_view,
};
use usine_rune_core::commands::{AppCommand, RunActionKind};

pub(super) fn render_step(params: StepParams<'_>) -> El {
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
    let parsed_result = text_cache.and_then(|c| c.text.as_deref()).map(result_parts);

    let ended_outcome = run
        .attempts
        .last()
        .and_then(|att| att.outcome.as_ref())
        .and_then(AttemptOutcomeView::succeeded_outcome);
    let parsed_outcome = parsed_result.as_ref().and_then(|p| p.outcome.as_deref());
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
                .py(2.0)
                .radius(theme.kit.radius.xs)
                .hover(theme.colors.surface0)
                .cursor(Cursor::Pointer)
                .help(format!("Open {} run", run.loop_name))
                .prefetch_run(&rid_loop)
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

    let menu_btn =
        step_menu_trigger_and_popover(state, task_state, run, project_id, theme, overlays);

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
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| s.open_run_drawer(rid_open.clone()))
                .build(&theme.kit)
                .prefetch_run(&run.id)
                .key(format!("task-step-open-run-{}", run.id)),
        )
        .child(menu_btn);

    let mut card = panel_card(col(), theme)
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .key(format!("task-step-{}", run.id))
        .padding(12.0)
        .gap(8.0)
        .child(
            row()
                .w_full()
                .gap(12.0)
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
                .radius(theme.kit.radius.sm)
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
                    .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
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
                            .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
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
                            .control_size(ControlSize::Small)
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
                    .control_size(ControlSize::Small)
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
            task, project_id, &pushes, &comments, opened_pr, theme,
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
                        .control_size(ControlSize::Small)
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
                        .control_size(ControlSize::Small)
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
                .px(6.0)
                .gap(4.0)
                .center_y()
                .radius(theme.kit.radius.xs)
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
                .px(6.0)
                .gap(4.0)
                .center_y()
                .radius(theme.kit.radius.xs)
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
            ended_ms = ended_ms
                .saturating_add(end.signed_duration_since(start).num_milliseconds().max(0) as u64);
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
