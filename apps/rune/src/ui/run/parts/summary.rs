//! `RunSummary` (Result-tab summaries for queued, live running, failed, and canceled runs).

use crate::ui::components::read::DetailPrefetch;
use rune::{Cursor, El, Tx, col, icon, row, text};
use rune_kit::Markdown;
use serde_json::Value;
use usine_rune_core::api::types::{AttemptOutcomeView, FailureView, RunDetailView, RunView};

use crate::state::{AppState, day_time_label, full_time_label, relative_time};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{open_external_url, state_dot, usine_mark_running_el};

use super::{
    harness_label_for, out_of_memory_el, result_message_el, run_markdown_el, salvage_line_el,
    short_prefix,
};

// ---------------------------------------------------------------------------
// RunSummary (parity with apps/web/src/components/runs/summary.tsx + outcome.tsx)
// ---------------------------------------------------------------------------

/// Renders the Run's Result-tab summary for non-succeeded runs (upgrade/machine wait, Pending,
/// Waiting, Queued, AwaitingCi, HandedOff, live Running activity + latest message, Failed outcome
/// + report + salvage + OOM warning, and Canceled + salvage + OOM warning).
pub fn run_summary_el(detail: &RunDetailView, state: &AppState, theme: &UsineTheme) -> El {
    let run = &detail.run;

    if let Some(wait) = &run.upgrade_wait {
        return text(format!(
            "Waiting for the upgrade restart to {}",
            wait.target
        ))
        .font(theme.kit.ty.ui)
        .color(theme.colors.subtext0)
        .wrap();
    }

    if let Some(mw) = &run.machine_wait {
        return text(format!("Waiting for {}: {}", mw.worker, mw.message))
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0)
            .wrap();
    }

    match run.state.as_str() {
        "Pending" => text("Opened, not scheduled yet")
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0),
        "Waiting" => text("Waiting for approval")
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0),
        "Queued" => {
            if let Some(machine) = &detail.machine
                && (machine.state == "creating" || machine.state == "preparing")
            {
                let ago = relative_time(&machine.since);
                let msg = if machine.state == "preparing" {
                    format!("Preparing the attempt image, machine started {ago}")
                } else {
                    format!("Creating a {} machine, started {ago}", machine.provider)
                };
                text(msg)
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.subtext0)
                    .wrap()
            } else {
                text("Approved, waiting for a free worker")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.subtext0)
            }
        }
        "AwaitingCi" => ci_wait_line_el(run, theme),
        "HandedOff" => ci_handoff_line_el(run, theme),
        "Running" => live_summary_el(detail, state, theme),
        "Succeeded" => {
            let mut body = col().w_full().gap(12.0).child(result_message_el(
                run.result_message.as_deref().unwrap_or(""),
                &run.repository,
                state,
                theme,
            ));
            if let Some(oom) = run.attempts.last().and_then(|a| a.out_of_memory.as_ref()) {
                body = body.child(out_of_memory_el(oom, theme));
            }
            body
        }
        "Failed" => failed_summary_el(run, state, theme),
        "Canceled" => canceled_summary_el(run, theme),
        other => text(other.to_owned())
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0),
    }
}

fn ci_wait_line_el(run: &RunView, theme: &UsineTheme) -> El {
    let Some(ci) = &run.ci_wait else {
        return text("Waiting for CI")
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0);
    };
    let checks_url = format!(
        "https://github.com/{}/pull/{}/checks",
        run.repository, ci.pull_request
    );
    row()
        .key("run-ci-wait-link")
        .gap(6.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .px(4.0)
        .py(2.0)
        .hover(theme.colors.surface0.alpha(0.65))
        .cursor(Cursor::Pointer)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &checks_url, tx))
        .child(
            text("Waiting for CI")
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.mauve),
        )
        .child(icon(&icons::EXTERNAL, 13.0).color(theme.colors.mauve))
}

fn ci_handoff_line_el(run: &RunView, theme: &UsineTheme) -> El {
    let Some(handoff) = &run.handoff else {
        return text("Handed off")
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0);
    };
    let head_short = short_prefix(&handoff.head, 8);
    let fix_short = short_prefix(&handoff.fix_run_id, 8);
    let fix_run_id = handoff.fix_run_id.clone();

    row()
        .key("run-ci-handoff-line")
        .w_full()
        .gap(4.0)
        .center_y()
        .flex_wrap()
        .help(handoff.reason.clone())
        .child(
            text(format!("CI failed on {head_short};"))
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0),
        )
        .child(
            row()
                .key(format!("run-handoff-fix-{}", handoff.fix_run_id))
                .px(4.0)
                .py(2.0)
                .radius(theme.kit.radius.xs)
                .hover(theme.colors.surface0.alpha(0.65))
                .cursor(Cursor::Pointer)
                .prefetch_run(&fix_run_id)
                .on_press(move |s: &mut AppState| s.open_run_drawer(fix_run_id.clone()))
                .child(
                    text(format!("{} run {fix_short}", handoff.fix_loop))
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.mauve),
                ),
        )
        .child(
            text("continues the work")
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0),
        )
}

fn live_summary_el(detail: &RunDetailView, state: &AppState, theme: &UsineTheme) -> El {
    let latest_attempt_id = detail.run.attempts.last().map(|a| a.id.as_str());
    let attempt_events: Vec<&usine_rune_core::api::types::TranscriptEventView> = detail
        .transcript
        .iter()
        .filter(|ev| latest_attempt_id.is_none_or(|aid| ev.attempt_id == aid))
        .collect();

    // Find currently running tool call (ToolStarted without a later ToolFinished for the same callId).
    let mut active_tool: Option<(String, String, String)> = None;
    let mut finished_calls: std::collections::HashSet<String> = std::collections::HashSet::new();
    for ev in attempt_events.iter().rev() {
        if let Some(se) = ev.session_event() {
            match se.get("_tag").and_then(Value::as_str) {
                Some("ToolFinished") => {
                    if let Some(cid) = se.get("callId").and_then(Value::as_str) {
                        finished_calls.insert(cid.to_owned());
                    }
                }
                Some("ToolStarted") => {
                    let cid = se.get("callId").and_then(Value::as_str).unwrap_or("");
                    if active_tool.is_none() && !finished_calls.contains(cid) {
                        let speaker = se
                            .get("session")
                            .and_then(|s| s.get("agent"))
                            .and_then(Value::as_str)
                            .unwrap_or(&detail.run.agent)
                            .to_owned();
                        let tool = se
                            .get("tool")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_owned();
                        active_tool = Some((speaker, tool, ev.received_at.clone()));
                    }
                }
                _ => {}
            }
        }
    }

    let last_activity_at = attempt_events.last().map(|ev| ev.received_at.as_str());

    let mut stack = col().key("run-live-summary").w_full().gap(12.0);

    // Current activity row
    let mut activity = col().w_full().gap(4.0);
    if let Some((speaker, tool, since)) = active_tool {
        activity = activity.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .justify_between()
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .shrink()
                        .min_w(0.0)
                        .child(usine_mark_running_el(13.0, theme))
                        .child(
                            text(speaker)
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.text),
                        )
                        .child(
                            text(format!("Running {tool}"))
                                .font(theme.kit.ty.small)
                                .color(theme.colors.subtext0)
                                .truncate(),
                        ),
                )
                .child(
                    text(relative_time(&since))
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0)
                        .help(format!("Started {}", full_time_label(&since))),
                ),
        );
    } else if attempt_events.is_empty() {
        activity = activity.child(
            row()
                .gap(8.0)
                .center_y()
                .child(usine_mark_running_el(13.0, theme))
                .child(
                    text("Attempt starting")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                ),
        );
    } else {
        activity = activity.child(
            row()
                .gap(8.0)
                .center_y()
                .child(usine_mark_running_el(13.0, theme))
                .child(
                    text(detail.run.agent.clone())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text),
                )
                .child(
                    text("Working")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                ),
        );
    }

    if let Some(at) = last_activity_at {
        activity = activity.child(
            text(format!("Last activity {}", relative_time(at)))
                .font(theme.kit.ty.small)
                .color(theme.colors.overlay0)
                .help(full_time_label(at)),
        );
    }
    stack = stack.child(activity);

    if let Some(banner) = provider_retry_banner_el(detail, theme) {
        stack = stack.child(banner);
    }
    if let Some(msg_card) = latest_run_message_el(detail, state, theme) {
        stack = stack.child(msg_card);
    }

    stack
}

/// Renders the capacity retry notice when a live run has `provider_retry` metadata.
pub(crate) fn provider_retry_banner_el(detail: &RunDetailView, theme: &UsineTheme) -> Option<El> {
    let retry = detail.run.provider_retry.as_ref()?;
    let when = if retry.tested_by_another_run {
        "after another run's attempt tests the provider".to_owned()
    } else {
        format!("at {}", full_time_label(&retry.retry_at))
    };
    Some(
        text(format!(
            "Provider at capacity: {} Next try: attempt {} {when}.",
            retry.message, retry.next_attempt
        ))
        .font(theme.kit.ty.small)
        .color(theme.colors.warning)
        .wrap()
        .w_full(),
    )
}

/// Renders the newest assistant or operator text message preview for a live run summary.
pub(crate) fn latest_run_message_el(
    detail: &RunDetailView,
    state: &AppState,
    theme: &UsineTheme,
) -> Option<El> {
    let latest_attempt_id = detail.run.attempts.last().map(|a| a.id.as_str());
    let attempt_events: Vec<&usine_rune_core::api::types::TranscriptEventView> = detail
        .transcript
        .iter()
        .filter(|ev| latest_attempt_id.is_none_or(|aid| ev.attempt_id == aid))
        .collect();

    let (speaker, body, received_at) = attempt_events.iter().rev().find_map(|ev| {
        if let Some(se) = ev.session_event()
            && se.get("_tag").and_then(Value::as_str) == Some("TextOutput")
            && let Some(body) = se.get("text").and_then(Value::as_str)
            && !body.trim().is_empty()
        {
            let speaker = se
                .get("session")
                .and_then(|s| s.get("agent"))
                .and_then(Value::as_str)
                .unwrap_or(&detail.run.agent)
                .to_owned();
            return Some((speaker, body.trim().to_owned(), ev.received_at.clone()));
        }
        if matches!(ev.payload_tag(), "Steer" | "OperatorMessage")
            && let Some(body) = ev.payload.get("message").and_then(Value::as_str)
            && !body.trim().is_empty()
        {
            let speaker = ev.operator.clone().unwrap_or_else(|| "Operator".to_owned());
            return Some((speaker, body.trim().to_owned(), ev.received_at.clone()));
        }
        None
    })?;

    let preview = if body.chars().count() > 420 {
        let truncated: String = body.chars().take(420).collect();
        format!("{truncated}…")
    } else {
        body
    };
    Some(
        col()
            .key("run-live-latest-message")
            .w_full()
            .min_w(0.0)
            .gap(4.0)
            .padding(8.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle)
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .justify_between()
                    .child(
                        text(speaker)
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text),
                    )
                    .child(
                        text(day_time_label(&received_at))
                            .font(theme.mono_sm())
                            .color(theme.colors.overlay0)
                            .help(full_time_label(&received_at)),
                    ),
            )
            .child(run_markdown_el(
                &preview,
                &detail.run.repository,
                state,
                "run-live-latest-message-md",
                false,
                theme,
            )),
    )
}

fn failed_summary_el(run: &RunView, state: &AppState, theme: &UsineTheme) -> El {
    let Some(attempt) = run.attempts.last() else {
        return text("No attempt started")
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0);
    };
    let Some(AttemptOutcomeView::Failed {
        failure,
        report,
        outcome,
    }) = &attempt.outcome
    else {
        return text("Attempt failed")
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0);
    };

    let harness_label = match failure {
        FailureView::ConfigurationFailure { harness, .. } => {
            Some(harness_label_for(state, harness))
        }
        _ => None,
    };
    let message = failure.display_message(harness_label);

    let mut note_card = col()
        .key("run-failure-note")
        .w_full()
        .padding(12.0)
        .gap(6.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.run_failed.alpha(0.10))
        .border(1.0, tone_border(theme.colors.run_failed))
        .child(
            text(failure.short_reason())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.run_failed),
        );
    if !message.trim().is_empty() {
        note_card = note_card.child(
            Markdown::new(&message)
                .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
                .scroll_wide(true)
                .selectable(true)
                .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| open_external_url(s, url, tx))
                .build(&theme.kit)
                .key("run-failure-markdown"),
        );
    }

    let mut stack = col().w_full().gap(12.0).child(note_card);

    if let Some(picked) = outcome.as_deref().filter(|s| !s.is_empty()) {
        stack = stack.child(
            row()
                .gap(6.0)
                .center_y()
                .flex_wrap()
                .child(
                    text("Outcome picked by the operator:")
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.text),
                )
                .child(
                    row()
                        .px(6.0)
                        .py(2.0)
                        .radius(theme.kit.radius.xs)
                        .fill(theme.colors.surface0)
                        .child(
                            text(picked.to_owned())
                                .font(theme.mono_sm())
                                .color(theme.colors.text),
                        ),
                ),
        );
    }

    if let Some(rep) = report.as_deref().filter(|r| !r.trim().is_empty()) {
        stack = stack.child(
            col()
                .w_full()
                .gap(4.0)
                .child(
                    text("Final report")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext0),
                )
                .child(
                    Markdown::new(rep)
                        .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
                        .scroll_wide(true)
                        .selectable(true)
                        .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| {
                            open_external_url(s, url, tx)
                        })
                        .build(&theme.kit)
                        .key("run-final-report-md"),
                ),
        );
    }

    stack = stack.child(salvage_line_el(attempt.salvage.as_ref(), theme));

    if let Some(oom) = &attempt.out_of_memory {
        stack = stack.child(out_of_memory_el(oom, theme));
    }

    stack
}

fn canceled_summary_el(run: &RunView, theme: &UsineTheme) -> El {
    let Some(attempt) = run.attempts.last() else {
        return text("No attempt started")
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0);
    };

    let mut stack = col()
        .w_full()
        .gap(8.0)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(state_dot("Canceled", theme))
                .child(
                    text("Canceled")
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text),
                ),
        )
        .child(salvage_line_el(attempt.salvage.as_ref(), theme));

    if let Some(oom) = &attempt.out_of_memory {
        stack = stack.child(out_of_memory_el(oom, theme));
    }

    stack
}
