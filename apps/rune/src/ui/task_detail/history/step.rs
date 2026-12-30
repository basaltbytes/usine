use super::StepParams;
use super::menu::{menu_item, step_edit_form, step_menu};
use crate::commands::{OpensPage, ids};
use crate::state::{
    AppState, Pending, PrCompareChoice, TaskState, TaskTab, day_time_label, duration_label_web,
    full_time_label,
};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::{
    Callout, HasRowMenu, Pill, external_pill, item_mark_el, open_external_url, panel_card,
    state_dot, with_shortcut_help,
};
use crate::ui::run::parts::{
    run_item_ref_el, run_verdict_el, run_who_el, short_loop_name, short_prefix,
};
use crate::ui::stall::resolve_harness_label;
use crate::ui::task_detail::files::dispatch_pr_files;
use chrono::{DateTime, Utc};
use rune::{Align, Cursor, El, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Markdown, Skeleton};
use std::time::Duration;
use usine_rune_core::api::types::{
    AttemptOutcomeView, FailureView, FileChangesScope, ResultParts, RunSummaryView,
    TaskAttemptChangesView, TaskCommentView, TaskView, result_parts, run_verdict_view,
};
use usine_rune_core::commands::AppCommand;

/// The height that a result keeps while the page reads it: one line, or the **Details** button.
const RESULT_LINE: f32 = 24.0;

pub(super) fn render_step(params: StepParams<'_>) -> El {
    let StepParams {
        state,
        task,
        task_state,
        run,
        item,
        source,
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
    let open_run = ids::RUN_OPEN.on(run.id.as_str());

    let node_glyph = if verdict.state == "Failed" {
        icon(&icons::CLOSE, 11.0)
            .color(theme.colors.run_failed)
            .a11y_hidden()
    } else {
        state_dot(verdict.state, theme)
    };

    let chord = state.chord(ids::RUN_OPEN.on(rid_loop.as_str()));
    let loop_link = row()
        .key(format!("task-step-loop-{}", run.id))
        .px(4.0)
        .py(2.0)
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .help(format!("Open {} run", run.loop_name))
        .prefetch_run(&rid_loop)
        .opens_page(ids::RUN_OPEN.on(rid_loop.as_str()))
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.follow_link(ids::RUN_OPEN.on(rid_loop.as_str()), tx);
        })
        .child(
            text(short_loop_name(&run.loop_name).to_owned())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text),
        );
    let mut header_left = row()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(node_glyph)
        .child(with_shortcut_help(loop_link, chord));

    if let Some(it) = item {
        header_left = header_left.child(item_mark_el(
            &it.kind,
            &it.state,
            it.number,
            Some(&it.url),
            theme,
        ));
    }

    if let Some(source) = source {
        let key = format!("task-step-source-{}", run.id);
        header_left = header_left.children(run_item_ref_el(source, &key, theme));
    }

    if !verdict.quiet {
        header_left = header_left.child(run_verdict_el(&verdict, theme));
    }

    header_left = header_left.child(run_who_el(&run.agent, latest_brain, state, theme));

    let menu_btn = step_menu(state, run, project_id);

    let header_right = row()
        .gap(8.0)
        .center_y()
        .child(
            text(day_time_label(&run.opened_at))
                .font(theme.mono_sm())
                .color(theme.colors.text_muted)
                .help(format!("Opened {}", full_time_label(&run.opened_at))),
        )
        .children(dur_el)
        .child(
            Button::new("Open run")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press({
                    let open_run = open_run.clone();
                    move |s: &mut AppState, tx: &mut Tx| {
                        s.follow_link(open_run.clone(), tx);
                    }
                })
                .build(&theme.kit)
                .opens_page(open_run)
                .prefetch_run(&run.id)
                .key(format!("task-step-open-run-{}", run.id)),
        )
        .child(menu_btn);

    let of = menu_item(run);
    let lit = state.row_menu_open(&of);
    // Only the header has the menu. The text under it keeps its own, which copies it.
    let mut header = row()
        .key(format!("task-step-header-{}", run.id))
        .w_full()
        .gap(12.0)
        .center_y()
        .justify_between()
        .flex_wrap()
        .radius(theme.kit.radius.sm)
        .row_menu(of);
    if lit {
        header = header.fill(theme.colors.hover_subtle);
    }
    let header = header.child(header_left).child(header_right);

    let mut card = panel_card(col(), theme)
        .w_full()
        .key(format!("task-step-{}", run.id))
        .padding(12.0)
        .gap(8.0)
        .child(header);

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
            Callout::danger()
                .title(failure.short_reason())
                .description(msg)
                .build(&theme.kit),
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
            .color(theme.colors.text_muted),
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
            .color(theme.colors.text_muted),
        );
    }

    // What the run did, and the rest of its result behind "Details".
    let details_expanded = task_state.expanded_step_details.contains(&run.id);
    let summary = result_summary(run, task_state, parsed_result.as_ref(), theme);
    let details = details_button(run, parsed_result.as_ref(), details_expanded, theme);
    // A succeeded run keeps its line when its result turns out to have nothing to show.
    if run.state == "Succeeded" || summary.is_some() || details.is_some() {
        // The button is beside the paragraph, so that neither moves the runs below when it comes.
        card = card.child(
            row()
                .key(format!("task-step-result-{}", run.id))
                .w_full()
                .gap(12.0)
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .min_h(RESULT_LINE)
                        .justify_center()
                        .children(summary),
                )
                .children(
                    details
                        .map(|button| row().h(RESULT_LINE).center_y().shrink_by(0.0).child(button)),
                ),
        );
    }
    if details_expanded && let Some(parts) = parsed_result.as_ref().filter(|p| !p.rest.is_empty()) {
        card = card.child(
            col()
                .key(format!("task-step-rest-{}", run.id))
                .w_full()
                .pt(4.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(
                    result_markdown(&parts.rest, theme)
                        .key(format!("task-step-rest-md-{}", run.id)),
                ),
        );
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

    // Inline Edit and retry / Edit and run again form for this step.
    if let Some((edit_rid, form)) = &task_state.step_editing
        && edit_rid == &run.id
    {
        card = card.child(step_edit_form(
            state, run, form, project_id, theme, overlays,
        ));
    }

    card
}

fn result_markdown(source: &str, theme: &UsineTheme) -> El {
    Markdown::new(source)
        .style(crate::ui::markdown::markdown_style(theme, false))
        .scroll_wide(true)
        .selectable(true)
        .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| open_external_url(s, url, tx))
        .build(&theme.kit)
}

/// The first paragraph of the result, or what stands in its place while the page reads it or when
/// that failed. A run that didn't succeed has none until **Details** asks for its result.
fn result_summary(
    run: &RunSummaryView,
    task_state: &TaskState,
    result: Option<&ResultParts>,
    theme: &UsineTheme,
) -> Option<El> {
    if let Some(parts) = result {
        if !parts.headline.is_empty() {
            return Some(
                result_markdown(&parts.headline, theme)
                    .key(format!("task-step-headline-{}", run.id)),
            );
        }
        return parts.ci_wait.as_ref().map(|ci| {
            text(format!(
                "Pushed {} to #{}. CI passed.",
                short_prefix(&ci.head, 7),
                ci.pull_request
            ))
            .font(theme.kit.ty.small)
            .color(theme.colors.text_secondary)
        });
    }
    let error = task_state
        .run_texts
        .get(&run.id)
        .and_then(|cache| cache.error.as_deref());
    if let Some(error) = error {
        let retried = run.id.clone();
        return Some(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text(format!("Could not load result: {error}"))
                        .font(theme.kit.ty.small)
                        .color(theme.ink(theme.colors.run_failed))
                        .wrap()
                        .shrink()
                        .min_w(0.0),
                )
                .child(
                    Button::new("Retry")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            dispatch_run_result_text(s, retried.clone());
                        })
                        .build(&theme.kit)
                        .shrink_by(0.0)
                        .key(format!("task-step-details-retry-{}", run.id)),
                ),
        );
    }
    if run.state == "Succeeded" {
        return Some(
            Skeleton::new()
                .color(theme.colors.surface.alpha(0.70))
                .build(&theme.kit)
                .w_frac(0.75)
                .key(format!("task-step-result-loading-{}", run.id)),
        );
    }
    task_state
        .waits_for(&Pending::RunText(run.id.clone()))
        .then(|| {
            text("Loading result details…")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
        })
}

/// Shows the rest of the result. A run that was handed off reads its result on the first press.
fn details_button(
    run: &RunSummaryView,
    result: Option<&ResultParts>,
    expanded: bool,
    theme: &UsineTheme,
) -> Option<El> {
    let offered = match result {
        Some(parts) => !parts.rest.is_empty(),
        None => run.state == "HandedOff",
    };
    if !offered {
        return None;
    }
    let run_id = run.id.clone();
    let label = if expanded { "Hide details" } else { "Details" };
    Some(
        Button::new(label)
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut AppState| {
                let Some(active) = s.active_task.as_mut() else {
                    return;
                };
                if active.expanded_step_details.remove(&run_id) {
                    return;
                }
                active.expanded_step_details.insert(run_id.clone());
                let known = active.run_texts.get(&run_id);
                if known.is_none_or(|known| known.text.is_none()) {
                    dispatch_run_result_text(s, run_id.clone());
                }
            })
            .build(&theme.kit)
            .key(format!("task-step-details-btn-{}", run.id)),
    )
}

/// Reads the result of a run, unless the page waits for it already.
pub(crate) fn dispatch_run_result_text(state: &mut AppState, run_id: String) {
    let Some(active) = state.active_task.as_mut() else {
        return;
    };
    if !active.ask(Pending::RunText(run_id.clone())) {
        return;
    }
    active.run_texts.entry(run_id.clone()).or_default().error = None;
    let task = active.key.clone();
    state.send(AppCommand::LoadRunText {
        task,
        run_id,
        part: "result".to_owned(),
    });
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
            Pill::new(format!("Attempt #{} · {short_head}", push.number))
                .icon(&icons::GIT_COMMIT, theme.colors.accent)
                .pressable()
                .build(theme)
                .key(format!("task-step-push-{}", push.attempt_id))
                .cursor(Cursor::Pointer)
                .help("Open this attempt's diff in the Files tab")
                .on_press(move |s: &mut AppState| {
                    let choice = PrCompareChoice::Attempt {
                        attempt_id: att_id.clone(),
                        base: base.clone(),
                        head: head.clone(),
                    };
                    if let Some(active) = s.active_task.as_mut() {
                        active.active_tab = Some(TaskTab::Files);
                        active.selected_pr_files = Some(pr_num);
                        active.expanded_pr_changes.insert(pr_num);
                        active.pr_compare.insert(pr_num, choice);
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
                    s.load_task_review();
                }),
        );
    }

    for (c_idx, comment) in comments.iter().enumerate() {
        let label = match comment.kind.as_str() {
            "review" => "Review",
            "review-comment" => "Review comment",
            _ => "Comment",
        };
        bar = bar.child(
            external_pill(Pill::new(label), comment.url.clone(), theme)
                .key(format!("task-step-comment-{}-{c_idx}", comment.run_id))
                .help("Open on GitHub"),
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
            handle
                .el()
                .align(Align::End)
                .font(theme.mono_sm())
                .color(theme.detail_ink)
                .help("Total attempt time"),
        );
    }

    Some(
        text(duration_label_web(ended_ms))
            .font(theme.mono_sm())
            .color(theme.detail_ink)
            .help("Total attempt time"),
    )
}

fn pull_request_number_from_url(url: &str) -> Option<u64> {
    let (_, tail) = url.rsplit_once("/pull/")?;
    let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
    digits.parse::<u64>().ok()
}
