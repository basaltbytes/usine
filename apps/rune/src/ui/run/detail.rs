//! Full-page 2-pane `RunWorkspace`: compact top header, left `RunOutline` sidebar (~256px),
//! centered reading column (Task, Trigger, or rich `ReaderDocument` conversation), and pinned
//! bottom `SessionComposer` for live sessions.

use std::sync::Arc;

use rune::{Cursor, El, ScrollSpec, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, ScrollBar};
use usine_rune_core::api::types::RunDetailView;
use usine_rune_core::transcript::ReaderDocument;

use crate::commands::{OpensPage, task_target};
use crate::state::{AppState, OutlineSelection, RunState, day_time_label, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    item_mark_el, keep_scroll, loading_skeleton_panel, open_external_url, page_frame, page_header,
    worker_pill,
};
use crate::ui::run::outline;
use crate::ui::run::parts::{
    RunTarget, contextual_actions_el, duration_fact_el, edit_and_retry_el,
    event_document_for_target, personal_token_badge_el, personal_token_warning_el,
    resolve_run_task_heading, result_message_el, run_issues_strip_el, run_item_ref_el,
    run_markdown_el, run_state_line_el, run_summary_el, run_who_el, short_loop_name, usage_fact_el,
};
use crate::ui::transcript::{
    ConversationParams, conversation_view, reader_document_for, session_composer_view,
    update_navigation_el,
};

/// The height that a short page keeps for the outline and the reader, in points: the message box, and
/// about eight lines of the transcript above it.
const READER_H: f32 = 340.0;

/// The height that a short page keeps for the header, in points: the title and the actions.
const HEADER_MIN_H: f32 = 64.0;

const HEADER_SCROLL: &str = "run-header-scroll";

/// Renders the full-page `RunWorkspace` for `run_id`.
pub fn view(
    state: &AppState,
    _project_id: Option<&str>,
    run_id: &str,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let Some(run_state) = state.active_run.as_ref() else {
        return loading_view(state, theme);
    };
    let Some(detail) = run_state.detail.as_ref().filter(|d| d.run.id == run_id) else {
        return loading_view(state, theme);
    };

    let document = reader_document_for(detail, run_state, state);
    let effective_selection = resolve_effective_selection(run_state, &document);

    let header = workspace_header(state, run_state, detail, theme, overlays);
    let outline_rail = outline::view(
        state,
        detail,
        run_state,
        &document,
        &effective_selection,
        theme,
        overlays,
    );
    let reader_pane = workspace_reader_pane(
        state,
        detail,
        run_state,
        &document,
        &effective_selection,
        theme,
    );

    let body = row()
        .key("run-workspace-split")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(READER_H)
        .child(outline_rail)
        .child(reader_pane);

    col()
        .key("run-detail-page")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .fill(theme.colors.canvas)
        .child(header)
        .child(body)
}

pub(super) fn resolve_effective_selection(
    run_state: &RunState,
    document: &ReaderDocument,
) -> OutlineSelection {
    if let Some(sel) = &run_state.selection {
        return sel.clone();
    }
    if let Some(aid) = &run_state.selected_attempt {
        return OutlineSelection::Attempt {
            attempt_id: aid.clone(),
            anchor: None,
        };
    }
    if let Some(last) = document.chapters.last() {
        return OutlineSelection::Attempt {
            attempt_id: last.attempt_id.clone(),
            anchor: None,
        };
    }
    OutlineSelection::Task
}

fn loading_view(state: &AppState, theme: &UsineTheme) -> El {
    crate::ui::components::read::loading_page(
        state,
        "run-loading",
        state
            .active_run
            .as_ref()
            .and_then(|r| r.preview.as_deref())
            .unwrap_or("Run"),
        loading_skeleton_panel("Loading transcript…", 5, theme).max_w(theme.layout.reader_max_w),
        theme,
    )
}

fn workspace_header(
    state: &AppState,
    run_state: &RunState,
    detail: &RunDetailView,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) -> El {
    let run = &detail.run;
    let latest_brain = run
        .attempts
        .last()
        .map(|a| &a.brain)
        .unwrap_or(&run.agent_brain);
    let task_heading = resolve_run_task_heading(detail, state);

    let mut meta = row()
        .w_full()
        .gap(12.0)
        .center_y()
        .flex_wrap()
        .child(run_state_line_el(detail, state, theme));

    let has_task_heading = task_heading.is_some();
    if let Some(task) = task_heading {
        let proj = state
            .project_for_repository(&task.repository)
            .or_else(|| state.route.active_project().map(ToOwned::to_owned))
            .unwrap_or_else(|| {
                usine_rune_core::api::types::repository_project_slug(&task.repository)
            });
        let command = task_target(&proj, &task.repository, task.number);
        meta = meta.child(
            row()
                .key("run-page-task-link")
                .shrink()
                .min_w(0.0)
                .gap(6.0)
                .center_y()
                .px(4.0)
                .py(2.0)
                .radius(theme.kit.radius.sm)
                .hover(theme.colors.hover_subtle)
                .cursor(Cursor::Pointer)
                .opens_page(command.clone())
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    s.follow_link(command.clone(), tx);
                })
                .child(item_mark_el(
                    &task.kind,
                    &task.state,
                    task.number,
                    None,
                    theme,
                ))
                .children((!task.title.is_empty()).then(|| {
                    text(task.title)
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.text_secondary)
                        .truncate()
                        .shrink()
                })),
        );
    }

    if let Some(item_ref) = &run.item
        && (!has_task_heading || item_ref.source != "github")
        && let Some(chip) = run_item_ref_el(item_ref, "run-page-item-ref", theme)
    {
        meta = meta.child(chip);
    }

    meta = meta.child(
        text(run.id.clone())
            .font(theme.kit.ty.ui)
            .color(theme.detail_ink)
            .truncate()
            .shrink()
            .min_w(0.0)
            .help(run.id.clone()),
    );

    let mut facts = row()
        .key("run-workspace-facts")
        .w_full()
        .gap(12.0)
        .center_y()
        .flex_wrap()
        .child(
            text(run.repository.clone())
                .font(theme.mono_sm())
                .color(theme.colors.text_muted),
        )
        .child(run_who_el(&run.agent, latest_brain, state, theme))
        .child(
            text(day_time_label(&run.opened_at))
                .font(theme.mono_sm())
                .color(theme.colors.text_muted)
                .help(format!("Opened {}", full_time_label(&run.opened_at))),
        );

    if detail.worker.is_some() {
        facts = facts.child(duration_fact_el(&detail.duration, &run.id, state, theme));
    }

    let has_usage = !detail.usage.sessions.is_empty()
        || !detail.usage.pools.is_empty()
        || detail.usage.tokens > 0;
    if has_usage {
        facts = facts.child(usage_fact_el(
            &detail.usage,
            &run.attempts,
            RunTarget::Page,
            state,
            theme,
            Some(overlays),
        ));
    }

    if let Some(worker) = &detail.worker {
        facts = facts.child(worker_pill(worker, theme));
    }

    if let Some(pr_url) = run.pull_request_url.clone() {
        meta = meta.child(
            Button::new("Open PR")
                .icon(&icons::EXTERNAL)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &pr_url, tx))
                .build(&theme.kit)
                .key("run-action-open-pr"),
        );
    }

    if let Some(pt) = &detail.personal_token {
        facts = facts.child(personal_token_badge_el(
            pt,
            "run-page-personal-token",
            theme,
        ));
    }

    let (actions, details) =
        contextual_actions_el(detail, RunTarget::Page, state, theme, Some(overlays))
            .map(|actions| (Some(actions.bar), actions.details))
            .unwrap_or_default();
    let mut header = page_frame(col().key(HEADER_SCROLL), theme)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(page_header(
            state,
            text(short_loop_name(&run.loop_name).to_owned()).truncate(),
            None,
            Some(col().w_full().gap(8.0).child(meta).child(facts)),
            actions,
            theme,
        ))
        .children(
            detail
                .personal_token
                .as_ref()
                .map(|token| personal_token_warning_el(token, theme)),
        )
        .children(details);

    if let Some(issues_strip) = run_issues_strip_el(&run.issues, "run-page", theme) {
        header = header.child(issues_strip);
    }

    if run.loop_paused {
        header = header.child(
            text("Loop paused")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    }
    if let Some(reason) = &run.approval_reason {
        header = header.child(
            text(reason.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
        );
    }

    if let Some(form) = &run_state.editing
        && let Some(editor) =
            edit_and_retry_el(run, form, RunTarget::Page, state, theme, Some(overlays))
    {
        header = header.child(col().w_full().max_w(720.0).child(editor));
    }

    // On a short page, the header gives way before the reader does, and scrolls.
    col()
        .key("run-workspace-header")
        .w_full()
        .min_h(HEADER_MIN_H)
        .shrink()
        .fill(theme.colors.canvas)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(keep_scroll(header, HEADER_SCROLL, state).scroll_bar_styled(theme.scroll_bar()))
}

fn workspace_reader_pane(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    document: &Arc<ReaderDocument>,
    selection: &OutlineSelection,
    theme: &UsineTheme,
) -> El {
    let pane_content = match selection {
        OutlineSelection::Task => task_document_pane(state, detail, run_state, theme),
        OutlineSelection::Event => event_document_pane(state, detail, run_state, theme),
        OutlineSelection::Attempt { attempt_id, .. } => transcript_reader_pane(
            state,
            detail,
            run_state,
            document,
            selection,
            Some(attempt_id),
            None,
            theme,
        ),
        OutlineSelection::Session {
            attempt_id,
            session_key,
            ..
        } => transcript_reader_pane(
            state,
            detail,
            run_state,
            document,
            selection,
            Some(attempt_id),
            Some(session_key),
            theme,
        ),
    };

    col()
        .key("run-workspace-reader")
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .min_h(0.0)
        .child(pane_content)
}

fn back_to_transcript_button(run_state: &RunState, theme: &UsineTheme) -> Option<El> {
    let return_aid = run_state.return_to_attempt.clone()?;
    Some(
        row().w_full().child(
            Button::new("Back to transcript")
                .icon(&icons::ARROW_LEFT)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| {
                    if let Some(rs) = s.active_run.as_mut() {
                        rs.selected_attempt = Some(return_aid.clone());
                        rs.selection = Some(OutlineSelection::Attempt {
                            attempt_id: return_aid.clone(),
                            anchor: None,
                        });
                    }
                })
                .build(&theme.kit)
                .key("run-back-to-transcript"),
        ),
    )
}

fn task_document_pane(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    theme: &UsineTheme,
) -> El {
    let run = &detail.run;
    let mut inner = col()
        .key("run-workspace-task-doc")
        .w_full()
        .max_w(theme.layout.reader_max_w)
        .px(24.0)
        .py(20.0)
        .gap(20.0);

    if let Some(back_btn) = back_to_transcript_button(run_state, theme) {
        inner = inner.child(back_btn);
    }

    inner = inner
        .child(
            text("Task")
                .font(theme.heading_lg())
                .color(theme.colors.text),
        )
        .child(run_markdown_el(
            &run.task,
            &run.repository,
            state,
            "run-workspace-task-md",
            false,
            theme,
        ));

    let (heading, content) = if run.state == "Succeeded" {
        (
            "Result",
            result_message_el(
                run.result_message.as_deref().unwrap_or(""),
                &run.repository,
                state,
                theme,
            ),
        )
    } else {
        ("Summary", run_summary_el(detail, state, theme))
    };
    inner = inner.child(
        col()
            .w_full()
            .gap(8.0)
            .child(
                text(heading)
                    .w_full()
                    .pt(12.0)
                    .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                    .font(theme.heading_lg())
                    .color(theme.colors.text),
            )
            .child(content),
    );

    keep_scroll(
        col()
            .key("run-workspace-task-scroll")
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(row().w_full().justify_center().child(inner)),
        "run-workspace-task-scroll",
        state,
    )
    .scroll_bar_styled(theme.scroll_bar())
}

fn event_document_pane(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    theme: &UsineTheme,
) -> El {
    let mut inner = col()
        .key("run-workspace-event-doc")
        .w_full()
        .max_w(theme.layout.reader_max_w)
        .px(24.0)
        .py(20.0)
        .gap(20.0);

    if let Some(back_btn) = back_to_transcript_button(run_state, theme) {
        inner = inner.child(back_btn);
    }

    inner = inner
        .child(
            text("Trigger")
                .font(theme.heading_lg())
                .color(theme.colors.text),
        )
        .child(event_document_for_target(
            detail,
            RunTarget::Page,
            state,
            theme,
        ));

    keep_scroll(
        col()
            .key("run-workspace-event-scroll")
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(row().w_full().justify_center().child(inner)),
        "run-workspace-event-scroll",
        state,
    )
    .scroll_bar_styled(theme.scroll_bar())
}

#[allow(clippy::too_many_arguments)]
fn transcript_reader_pane(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    document: &Arc<ReaderDocument>,
    selection: &OutlineSelection,
    filter_attempt_id: Option<&str>,
    filter_session_key: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let is_live = match filter_attempt_id
        .and_then(|aid| document.chapters.iter().find(|c| c.attempt_id == aid))
    {
        Some(chapter) => chapter.live,
        None => matches!(
            detail.run.state.as_str(),
            "Running" | "Pending" | "Queued" | "Waiting"
        ),
    };

    // Mount the growth stack directly under `run-detail-scroll` (centered via `items_center`)
    // so Rune's `stick_bottom` tracks its grown extent smoothly without single-frame jumps.
    let reader_column = conversation_view(ConversationParams {
        state,
        detail,
        run_state,
        document,
        compact: false,
        filter_attempt_id,
        filter_session_key,
        theme,
    })
    .key("run-workspace-conversation-col")
    .max_w(theme.layout.reader_max_w)
    .px(24.0)
    .py(20.0);

    let scroll = col()
        .key("run-detail-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .items_center()
        .scroll(ScrollSpec {
            stick_bottom: is_live && run_state.selected_error.is_none(),
        })
        .scroll_anchor()
        .drawn_rect_into(&run_state.reader.viewport)
        .on_at_bottom_if(|s: &mut AppState, at_bottom| s.transcript_bottom(at_bottom))
        .child(reader_column)
        .scroll_bar_styled(theme.scroll_bar());

    let mut scroll_layer = col()
        .key("run-detail-scroll-layer")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(scroll)
        .children(crate::ui::transcript::conversation::restore_position(
            run_state, document,
        ));

    if let Some(updates_pill) = update_navigation_el(
        "run-detail-scroll",
        run_state.at_bottom,
        run_state.unread_count,
        false,
        theme,
    ) {
        scroll_layer = scroll_layer.child(updates_pill);
    }

    let mut column = col()
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(scroll_layer);

    if let Some(composer) = session_composer_view(state, run_state, document, selection, theme) {
        column = column.child(
            row()
                .key("run-workspace-composer-footer")
                .w_full()
                .justify_center()
                .fill(theme.colors.panel)
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(
                    col()
                        .w_full()
                        .max_w(theme.layout.reader_max_w)
                        .px(24.0)
                        .py(12.0)
                        .child(composer),
                ),
        );
    }

    column
}

#[cfg(test)]
mod tests {
    mod reading;
    use std::path::PathBuf;

    use rune::{Env, Runtime};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        AgentBrain, AttemptOutcomeView, AttemptStartView, AttemptView,
        ConfigurationCapabilitiesView, FailureView, HarnessPresentationView, InterventionTarget,
        ResumeCommandView, RunDetailView, RunDurationView, RunUsageView, RunView,
        TranscriptEventView, WorkerAccessView,
    };
    use usine_rune_core::commands::{AppCommand, BackendEvent, InterveneKind};
    use usine_rune_core::transcript::session_key;

    use crate::state::{AppState, DisclosureState, OutlineSelection, Route, RunState, scenes};
    use crate::theme::ThemeLayout;
    use crate::ui::tests_design::keyed;
    use crate::ui::view;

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

    fn click(rt: &mut Runtime<AppState>, key: &str) {
        rt.click(key);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    }

    fn rich_workspace_detail() -> RunDetailView {
        let brain = AgentBrain {
            harness: "harness-a".to_owned(),
            model: "model-alpha".to_owned(),
            effort: "high".to_owned(),
        };
        let parent_session_json = json!({
            "_tag": "ParentSession",
            "id": "parent-1",
            "agent": "coordinator",
            "brain": { "harness": "harness-a", "model": "model-alpha", "effort": "high" }
        });
        let child_session_json = json!({
            "_tag": "ChildSession",
            "id": "child-1",
            "parentId": "parent-1",
            "agent": "coding-agent",
            "brain": { "harness": "harness-a", "model": "model-alpha", "effort": "high" }
        });

        RunDetailView {
            run: RunView {
                id: "run-ws-1".to_owned(),
                item_key: "acme/core#142".to_owned(),
                item: None,
                issues: Vec::new(),
                loop_name: "core/implement".to_owned(),
                repository: "acme/core".to_owned(),
                agent: "coding-agent".to_owned(),
                agent_brain: brain.clone(),
                state: usine_rune_core::api::types::RunStateView::from("Running"),
                ci_wait: None,
                handoff: None,
                upgrade_wait: None,
                reconnection: None,
                provider_retry: None,
                machine_wait: None,
                reconnecting: None,
                loop_paused: false,
                opened_at: "2026-12-08T21:30:00Z".to_owned(),
                closed_at: None,
                task: "Build the 2-pane RunWorkspace with rich transcript disclosures.".to_owned(),
                attempts: vec![
                    AttemptView {
                        id: "att-1".to_owned(),
                        number: 1,
                        worker: "ssh-worker".to_owned(),
                        worker_access: Some(WorkerAccessView::Ssh {
                            destination: "ops@worker.example".to_owned(),
                            port: Some(2222),
                        }),
                        brain: brain.clone(),
                        task: "Build the 2-pane RunWorkspace with rich transcript disclosures."
                            .to_owned(),
                        agent: "coding-agent".to_owned(),
                        operator_intervened: false,
                        started_at: "2026-12-08T21:30:05Z".to_owned(),
                        outcome: Some(AttemptOutcomeView::Failed {
                            failure: FailureView::AgentFailure {
                                message: "Compilation failed on first pass.".to_owned(),
                            },
                            report: None,
                            outcome: None,
                        }),
                        ended_at: Some("2026-12-08T21:33:05Z".to_owned()),
                        salvage: None,
                        start: Some(AttemptStartView::Event),
                        reattached_at: None,
                        reattached_line: None,
                        out_of_memory: None,
                    },
                    AttemptView {
                        id: "att-2".to_owned(),
                        number: 2,
                        worker: "ssh-worker".to_owned(),
                        worker_access: Some(WorkerAccessView::Ssh {
                            destination: "ops@worker.example".to_owned(),
                            port: Some(2222),
                        }),
                        brain,
                        task: "Build the 2-pane RunWorkspace with rich transcript disclosures."
                            .to_owned(),
                        agent: "coding-agent".to_owned(),
                        operator_intervened: false,
                        started_at: "2026-12-08T21:35:00Z".to_owned(),
                        outcome: None,
                        ended_at: None,
                        salvage: None,
                        start: Some(AttemptStartView::OperatorRetry {
                            operator: Some("alice".to_owned()),
                        }),
                        reattached_at: None,
                        reattached_line: None,
                        out_of_memory: None,
                    },
                ],
                approval: None,
                approval_reason: None,
                run_again: None,
                result_message: None,
                pull_request_url: None,
                failure_unresolved: false,
                can: usine_rune_core::api::types::RunCan {
                    cancel: usine_rune_core::api::types::Can::allowed(),
                    intervene: usine_rune_core::api::types::Can::allowed(),
                    ..usine_rune_core::api::types::RunCan::default()
                },
                pickable_outcomes: None,
                incomplete_workflow_run_ids: None,
            },
            agent_definition_changed: false,
            event_dedup_key: "dedup-ws-1".to_owned(),
            event_payload: json!({
                "number": 142,
                "title": "Add RunWorkspace 2-pane UI",
                "url": "https://github.com/acme/core/issues/142",
                "state": "OPEN",
                "author": { "login": "alice" },
                "labels": { "nodes": [{ "name": "ready" }] },
                "body": "Full trigger event body."
            }),
            transcript: vec![
                // Attempt 1 failed ending
                TranscriptEventView {
                    sequence: 1,
                    attempt_id: "att-1".to_owned(),
                    received_at: "2026-12-08T21:30:10Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "Failed",
                        "failure": {
                            "_tag": "AgentFailure",
                            "message": "Compilation failed on first pass."
                        }
                    }),
                },
                // Attempt 2 parent session started
                TranscriptEventView {
                    sequence: 2,
                    attempt_id: "att-2".to_owned(),
                    received_at: "2026-12-08T21:35:01Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "SessionStarted",
                            "session": parent_session_json,
                        }
                    }),
                },
                // Attempt 2 child session started with saved harnessSession
                TranscriptEventView {
                    sequence: 3,
                    attempt_id: "att-2".to_owned(),
                    received_at: "2026-12-08T21:35:02Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "SessionStarted",
                            "session": child_session_json,
                            "prompt": "Fix the build and add tests",
                            "harnessSession": {
                                "id": "hs-991",
                                "cwd": "/srv/worktrees/att-2",
                                "home": "/srv/homes/att-2"
                            }
                        }
                    }),
                },
                // Attempt 2 tool call that errored (recovered by subsequent message)
                TranscriptEventView {
                    sequence: 4,
                    attempt_id: "att-2".to_owned(),
                    received_at: "2026-12-08T21:35:05Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "ToolStarted",
                            "callId": "call-bash-1",
                            "tool": "bash",
                            "input": { "command": "cargo test" },
                            "session": child_session_json
                        }
                    }),
                },
                TranscriptEventView {
                    sequence: 5,
                    attempt_id: "att-2".to_owned(),
                    received_at: "2026-12-08T21:35:08Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "ToolFinished",
                            "callId": "call-bash-1",
                            "tool": "bash",
                            "isError": true,
                            "output": "error[E0425]: cannot find value",
                            "session": child_session_json
                        }
                    }),
                },
                // Follow-up agent message so call-bash-1 counts as recovered, plus a [usine:question] error
                TranscriptEventView {
                    sequence: 6,
                    attempt_id: "att-2".to_owned(),
                    received_at: "2026-12-08T21:35:12Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "TextOutput",
                            "session": child_session_json,
                            "text": "[usine:question] Should we keep the legacy key format?"
                        }
                    }),
                },
            ],
            session_state: Vec::new(),
            earlier_transcript: Vec::new(),
            worker: Some("ssh-worker".to_owned()),
            settled_item_state: None,
            duration: RunDurationView {
                ended_millis: 180_000,
                running_since: Some("2026-12-08T21:35:00Z".to_owned()),
                unmeasured: 0,
            },
            usage: RunUsageView::default(),
            unconfirmed_stop: None,
            machine: None,
            personal_token: None,
        }
    }

    fn setup_workspace_runtime() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-ws-test"), Some(tx));
        let (_, setup_overview) = scenes()
            .iter()
            .find(|(name, _)| *name == "overview")
            .expect("overview scene");
        setup_overview(&mut state);
        state.capabilities = ConfigurationCapabilitiesView {
            harnesses: vec!["harness-a".to_owned()],
            harness_details: vec![HarnessPresentationView {
                id: "harness-a".to_owned(),
                label: "Engine Alpha".to_owned(),
                mark: None,
                handoff: Some(ResumeCommandView {
                    command: "engine-alpha --resume".to_owned(),
                    home_variable: Some("ENGINE_ALPHA_HOME".to_owned()),
                    gateway: true,
                }),
                own_tools: None,
            }],
            supervisor_harnesses: Vec::new(),
            efforts: Vec::new(),
            pools: Vec::new(),
            form_kinds: Vec::new(),
            streams: Vec::new(),
            worker_kinds: Vec::new(),
            keyed_providers: Vec::new(),
        };

        let detail = rich_workspace_detail();
        state.route = Route::RunDetail {
            project: Some("core".to_owned()),
            run_id: detail.run.id.clone(),
        };
        state.active_run = Some(RunState::from_detail(detail));
        while rx.try_recv().is_ok() {}

        let mut rt = Runtime::new(state, view, (1440.0, 900.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        (rt, rx)
    }

    #[test]
    fn an_earlier_stop_preserves_the_ci_status_and_checks_link() {
        use usine_rune_core::api::types::{CiHandoffView, UnconfirmedStopView};

        let (mut rt, _rx) =
            crate::ui::tests_layout::mount_scene("run-awaiting-ci", (1360.0, 860.0), |state| {
                let detail = state.active_run.as_mut().unwrap().detail.as_mut().unwrap();
                detail.run.ci_wait = Some(CiHandoffView {
                    pull_request: 188,
                    head: "abc12345".into(),
                    fix_loop: "core/fix".into(),
                    timeout_seconds: 600,
                    on_green: Vec::new(),
                    loop_labels: None,
                    missing_labels_of: None,
                });
                detail.unconfirmed_stop = Some(UnconfirmedStopView {
                    run_id: "run-141".into(),
                    attempt_number: 1,
                    worker: "local".into(),
                });
            });
        assert!(rt.elements().iter().any(|el| {
            el.path.contains("run-state-line") && el.text.as_deref() == Some("Waiting for CI")
        }));
        click(&mut rt, "run-ci-wait-link");
        assert_eq!(
            rt.take_url_requests(),
            ["https://github.com/acme/core/pull/188/checks"]
        );
    }

    #[test]
    fn summary_explains_why_a_paused_loop_holds_a_queued_run() {
        let (rt, _rx) = crate::ui::tests_layout::mount_scene("run-paused", (1360.0, 860.0), |_| {});
        assert!(rt.elements().iter().any(|el| {
            el.path.contains("run-workspace-task-doc")
                && el.text.as_deref() == Some("Held while the loop is paused")
        }));
    }

    #[test]
    fn trigger_copies_the_complete_json_without_markdown_fences() {
        let (mut rt, _rx) =
            crate::ui::tests_layout::mount_scene("run-trigger", (1360.0, 860.0), |_| {});
        let clipboard = rune::clipboard::memory();
        rt.use_clipboard(&clipboard);
        assert!(collect_text(&rt).iter().any(|text| text == "json"));
        click(&mut rt, "md-code-copy-0");
        let copied: serde_json::Value = serde_json::from_str(&clipboard.text().unwrap()).unwrap();
        let detail = rt
            .state
            .active_run
            .as_ref()
            .unwrap()
            .detail
            .as_ref()
            .unwrap();
        assert_eq!(copied, detail.event_payload);
    }

    #[test]
    fn outline_switches_between_attempt_task_event_and_back_to_transcript() {
        let (mut rt, _rx) = setup_workspace_runtime();

        assert!(rt.find("run-outline").is_some(), "RunOutline must render");
        assert!(
            rt.find("run-workspace-reader").is_some(),
            "Reader pane must render"
        );

        // Switch to Task document
        click(&mut rt, "outline-doc-task");
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.selection.clone()),
            Some(OutlineSelection::Task)
        );
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.return_to_attempt.as_deref()),
            Some("att-2")
        );
        assert!(
            collect_text(&rt)
                .iter()
                .any(|t| t.contains("Build the 2-pane RunWorkspace"))
        );

        // Switch to Trigger/Event document and toggle Raw payload on Page
        click(&mut rt, "outline-doc-event");
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.selection.clone()),
            Some(OutlineSelection::Event)
        );
        assert!(rt.find("run-trigger-raw-payload").is_none());
        click(&mut rt, "run-trigger-raw-toggle");
        assert!(
            rt.state
                .active_run
                .as_ref()
                .is_some_and(|r| r.raw_trigger_open),
            "Raw trigger toggle on Page must mutate active_run.raw_trigger_open"
        );
        assert!(rt.find("run-trigger-raw-payload").is_some());

        // Click "Back to transcript" -> returns to att-2
        click(&mut rt, "run-back-to-transcript");
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.selection.clone()),
            Some(OutlineSelection::Attempt {
                attempt_id: "att-2".to_owned(),
                anchor: None,
            })
        );
    }

    #[test]
    fn long_tool_output_expands_in_place_and_stays_expanded_after_a_refresh() {
        let (mut rt, _rx) =
            crate::ui::tests_layout::mount_scene("run-long-output", (1360.0, 860.0), |_| {});
        let key = json!(["att-142-2", "sess-1", "call-1"]).to_string();
        let show_all = format!("tool-show-all-{key}-out-0");
        let text = collect_text(&rt);
        let preview = text.iter().find(|t| t.starts_with("✓ transcript")).unwrap();
        assert_eq!(preview.chars().count(), 16_000);
        assert!(text.iter().any(|t| t == "Show all (19 KB)"));
        let clipboard = rune::clipboard::memory();
        rt.use_clipboard(&clipboard);
        click(&mut rt, &format!("copy-code-{key}-out-0"));
        let full = clipboard.text().unwrap();
        assert!(full.ends_with("All updates processed."));

        click(&mut rt, &show_all);
        assert!(collect_text(&rt).iter().any(|t| t == full.as_str()));
        assert!(rt.find(&show_all).is_none());

        let detail = rt
            .state
            .active_run
            .as_ref()
            .unwrap()
            .detail
            .clone()
            .unwrap();
        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail,
                append_tail: false,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut rune::Tx::default(),
        );
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        let toggle = format!("tool-toggle-{key}");
        click(&mut rt, &toggle);
        click(&mut rt, &toggle);
        assert!(collect_text(&rt).iter().any(|t| t == full.as_str()));
    }

    #[test]
    fn burst_disclosure_tool_disclosure_and_raw_json_toggle() {
        let (mut rt, _rx) = setup_workspace_runtime();

        let tool_key = serde_json::to_string(&("att-2", "child-1", "call-bash-1")).unwrap();
        let burst_key = format!("burst:{tool_key}");
        let burst_toggle = format!("burst-toggle-{burst_key}");
        let tool_toggle = format!("tool-toggle-{tool_key}");
        let raw_toggle = format!("tool-raw-toggle-{tool_key}");
        let raw_panel = format!("tool-raw-panel-{tool_key}");

        // Initially collapsed
        assert!(
            rt.find(&burst_toggle).is_some(),
            "burst toggle should render"
        );
        assert!(
            rt.find(&tool_toggle).is_none(),
            "tool row should stay hidden until burst opens"
        );

        // Expand burst
        click(&mut rt, &burst_toggle);
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.disclosures.get(&burst_key).copied()),
            Some(DisclosureState::Open)
        );
        assert!(
            rt.find(&tool_toggle).is_some(),
            "tool row should appear once burst opens"
        );

        // Expand individual tool
        click(&mut rt, &tool_toggle);
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.disclosures.get(&tool_key).copied()),
            Some(DisclosureState::Open)
        );
        assert!(
            rt.find(&raw_toggle).is_some(),
            "Raw toggle should appear inside expanded tool"
        );
        assert!(rt.find(&raw_panel).is_none());

        // Toggle Raw JSON panel
        click(&mut rt, &raw_toggle);
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.disclosures.get(&tool_key).copied()),
            Some(DisclosureState::Raw)
        );
        assert!(
            rt.find(&raw_panel).is_some(),
            "Raw JSON payload panel should mount"
        );
        let texts = collect_text(&rt);
        assert!(texts.iter().any(|t| t == "Input payload"));
        assert!(texts.iter().any(|t| t == "Output payload"));
    }

    #[test]
    fn error_controls_step_errors_and_open_enclosing_burst_for_recovered_tool() {
        let (mut rt, _rx) = setup_workspace_runtime();

        // Next error -> jumps to Attempt 1's failed ending (`event:1`)
        assert!(rt.find("outline-errors-next").is_some());
        click(&mut rt, "outline-errors-next");
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.selected_error.as_deref()),
            Some("event:1")
        );
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.selected_attempt.as_deref()),
            Some("att-1")
        );

        // Next error again -> jumps to Attempt 2's question (`event:6`)
        click(&mut rt, "outline-errors-next");
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.selected_error.as_deref()),
            Some("event:6")
        );
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.selected_attempt.as_deref()),
            Some("att-2")
        );

        // Prev error -> returns to Attempt 1's error (`event:1`)
        click(&mut rt, "outline-errors-prev");
        assert_eq!(
            rt.state
                .active_run
                .as_ref()
                .and_then(|r| r.selected_error.as_deref()),
            Some("event:1")
        );

        // Next recovered tool failure -> switches to att-2 AND opens both the enclosing burst and failing tool!
        let tool_key = serde_json::to_string(&("att-2", "child-1", "call-bash-1")).unwrap();
        let burst_key = format!("burst:{tool_key}");
        click(&mut rt, "outline-recovered-next");
        let rs = rt.state.active_run.as_ref().unwrap();
        assert_eq!(rs.selected_error.as_deref(), Some(tool_key.as_str()));
        assert_eq!(rs.selected_attempt.as_deref(), Some("att-2"));
        assert_eq!(
            rs.disclosures.get(&burst_key).copied(),
            Some(DisclosureState::Open)
        );
        assert_eq!(
            rs.disclosures.get(&tool_key).copied(),
            Some(DisclosureState::Open)
        );

        let elements = rt.elements();
        assert!(
            elements
                .iter()
                .any(|el| el.text.as_deref() == Some("1 failed")),
            "failed tool count"
        );
        let row_key = format!("tool-row-{tool_key}");
        let selected = keyed(&elements, &row_key);
        assert_eq!(selected.role, "note");

        rt.state.active_run.as_mut().unwrap().selected_error = None;
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let unselected = rt.elements();
        assert_ne!(
            selected.border_color,
            keyed(&unselected, &row_key).border_color
        );
    }

    #[test]
    fn session_composer_dispatches_operator_message_for_parent_and_child_targets() {
        let (mut rt, mut rx) = setup_workspace_runtime();

        // Default target on att-2 is ParentSession -> Target::Parent
        rt.state.active_run.as_mut().unwrap().composer_input =
            rune::TextEdit::new("Focus on unit test coverage");
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        click(&mut rt, "session-composer-send");
        let cmd = rx
            .try_recv()
            .expect("OperatorMessage dispatched for Parent");
        assert!(
            matches!(
                cmd,
                AppCommand::Intervene {
                    ref run_id,
                    ref attempt_id,
                    target: Some(InterventionTarget::Parent),
                    action: InterveneKind::OperatorMessage(ref body),
                    review_request: None,
                } if run_id == "run-ws-1" && attempt_id == "att-2" && body == "Focus on unit test coverage"
            ),
            "Parent composer must send InterveneKind::OperatorMessage with explicit Parent target"
        );

        // Simulate InterveneFinished error -> preserves draft and shows inline error
        rt.poll = Some(|state: &mut AppState, _, tx| {
            state.apply_backend_event(
                BackendEvent::InterveneFinished {
                    run_id: "run-ws-1".to_owned(),
                    attempt_id: "att-2".to_owned(),
                    clear_draft: true,
                    error: Some("Session is busy".to_owned()),
                },
                tx,
            );
            true
        });
        rt.frame(1.0 / 60.0);
        rt.poll = None;
        assert_eq!(
            rt.state.active_run.as_ref().unwrap().composer_input.text,
            "Focus on unit test coverage",
            "Draft must be preserved on InterveneFinished error"
        );
        assert!(
            collect_text(&rt)
                .iter()
                .any(|t| t.contains("Session is busy"))
        );

        // Select the child session in the outline -> composer targets Child { session_id: "child-1" }
        let child_skey = session_key("att-2", "child-1");
        click(&mut rt, &format!("outline-session-{child_skey}"));
        rt.state.active_run.as_mut().unwrap().composer_input =
            rune::TextEdit::new("Run clippy before finishing");
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        click(&mut rt, "session-composer-send");
        let child_cmd = rx.try_recv().expect("OperatorMessage dispatched for Child");
        assert!(
            matches!(
                child_cmd,
                AppCommand::Intervene {
                    ref run_id,
                    ref attempt_id,
                    target: Some(InterventionTarget::Child { ref session_id }),
                    action: InterveneKind::OperatorMessage(ref body),
                    review_request: None,
                } if run_id == "run-ws-1"
                    && attempt_id == "att-2"
                    && session_id == "child-1"
                    && body == "Run clippy before finishing"
            ),
            "Child composer must send InterveneKind::OperatorMessage with explicit Child target"
        );

        // Finish sending so Interrupt and Release controls become active
        rt.state.active_run.as_mut().unwrap().composer_sending = false;
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        click(&mut rt, "session-composer-interrupt");
        let int_cmd = rx.try_recv().expect("Interrupt dispatched for Child");
        assert!(matches!(
            int_cmd,
            AppCommand::Intervene {
                ref run_id,
                ref attempt_id,
                target: Some(InterventionTarget::Child { ref session_id }),
                action: InterveneKind::Interrupt,
                review_request: None,
            } if run_id == "run-ws-1" && attempt_id == "att-2" && session_id == "child-1"
        ));

        rt.state.active_run.as_mut().unwrap().composer_sending = false;
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        click(&mut rt, "session-composer-release");
        let rel_cmd = rx.try_recv().expect("Release dispatched for Child");
        assert!(matches!(
            rel_cmd,
            AppCommand::Intervene {
                ref run_id,
                ref attempt_id,
                target: Some(InterventionTarget::Child { ref session_id }),
                action: InterveneKind::Release,
                review_request: None,
            } if run_id == "run-ws-1" && attempt_id == "att-2" && session_id == "child-1"
        ));
    }

    #[test]
    fn resume_details_popover_renders_dynamic_command_from_capabilities() {
        let (mut rt, _rx) = setup_workspace_runtime();

        let child_skey = session_key("att-2", "child-1");
        let trigger_key = format!("outline-resume-trigger-{child_skey}");
        assert!(
            rt.find(&trigger_key).is_some(),
            "Child session with handoff capability + harnessSession must show Resume trigger"
        );

        click(&mut rt, &trigger_key);
        let texts = collect_text(&rt);
        let expected_cmd = "ssh -t -p 2222 ops@worker.example 'cd -- '\\''/srv/worktrees/att-2'\\'' && ENGINE_ALPHA_HOME='\\''/srv/homes/att-2'\\'' engine-alpha --resume '\\''hs-991'\\'''";
        assert!(
            texts.iter().any(|t| t == expected_cmd),
            "ResumeDetails popover must format SSH + homeVariable + dynamic harness command; got: {texts:?}"
        );
        assert!(
            rt.find(&format!("outline-resume-copy-{child_skey}"))
                .is_some(),
            "ResumeDetails popover must expose Copy button"
        );
    }

    #[test]
    fn transcript_distinguishes_waiting_answers_from_operator_pauses() {
        let (mut rt, _rx) = setup_workspace_runtime();
        let mut detail = rich_workspace_detail();
        let started = detail.transcript[1].clone();
        let session = &started.payload["event"]["session"];
        let wait =
            |tag: &str| json!({"_tag":"SessionEvent","event":{"_tag":tag, "session":session}});
        detail.transcript = vec![
            started.clone(),
            TranscriptEventView {
                sequence: 3,
                payload: wait("AnswerWaiting"),
                ..started.clone()
            },
            TranscriptEventView {
                sequence: 4,
                payload: json!({"_tag":"InterventionApplied", "inputSequence":3, "intervention":{
                    "operator":"alice", "target":{"_tag":"Parent"}, "action":{"_tag":"ReturnAnswer"}
                }}),
                ..started.clone()
            },
            TranscriptEventView {
                sequence: 5,
                payload: wait("AnswerWaitEnded"),
                ..started.clone()
            },
        ];
        rt.state.active_run = Some(RunState::from_detail(detail));
        rt.invalidate();
        rt.frame(0.1);
        rt.settle_all();
        rt.frame(0.2);
        let text = collect_text(&rt).join(" ");
        for notice in [
            "Waiting for background work",
            "alice requested the waiting answer",
            "Stopped waiting for background work",
        ] {
            assert!(text.contains(notice), "Missing {notice} in {text}");
        }
    }

    #[test]
    fn live_tail_append_respects_at_bottom_and_updates_navigation_pill() {
        let (mut rt, _rx) = setup_workspace_runtime();

        // Starts pinned at bottom with zero unread updates and no pill.
        let rs = rt.state.active_run.as_ref().expect("active run");
        assert!(rs.at_bottom);
        assert_eq!(rs.unread_count, 0);
        assert!(rt.find("transcript-new-updates").is_none());

        // Appending tail events while at_bottom == true must NOT create false unread count.
        let mut tail_at_bottom = rich_workspace_detail();
        tail_at_bottom.transcript = vec![TranscriptEventView {
            sequence: 7,
            attempt_id: "att-2".to_owned(),
            received_at: "2026-12-08T21:35:20Z".to_owned(),
            direction: "outbound".to_owned(),
            target: None,
            operator: None,
            payload: json!({
                "_tag": "SessionEvent",
                "event": {
                    "_tag": "TextOutput",
                    "text": "Still streaming while pinned at bottom."
                }
            }),
        }];
        let mut tx = rune::Tx::default();
        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail: tail_at_bottom,
                append_tail: true,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let rs = rt.state.active_run.as_ref().expect("active run");
        assert_eq!(
            rs.unread_count, 0,
            "at_bottom == true must not accumulate unread count"
        );
        assert!(
            rt.find("transcript-new-updates").is_none(),
            "no new-updates pill while already at bottom"
        );

        // Simulate user scrolled up with zero unread -> renders "Jump to latest".
        rt.state.active_run.as_mut().expect("active run").at_bottom = false;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(
            rt.find("transcript-new-updates").is_some(),
            "scrolling away from bottom must show Jump to latest pill"
        );
        let texts = collect_text(&rt);
        assert!(
            texts.iter().any(|t| t == "Jump to latest"),
            "expected 'Jump to latest' pill text when unread == 0; got: {texts:?}"
        );

        // Appending 2 new events while scrolled up accumulates unread_count == 2 -> "2 new updates".
        let mut tail_scrolled_up = rich_workspace_detail();
        tail_scrolled_up.transcript = vec![
            TranscriptEventView {
                sequence: 8,
                attempt_id: "att-2".to_owned(),
                received_at: "2026-12-08T21:35:25Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": { "_tag": "TextOutput", "text": "Update one while away." }
                }),
            },
            TranscriptEventView {
                sequence: 9,
                attempt_id: "att-2".to_owned(),
                received_at: "2026-12-08T21:35:27Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": { "_tag": "TextOutput", "text": "Update two while away." }
                }),
            },
        ];
        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail: tail_scrolled_up,
                append_tail: true,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let rs = rt.state.active_run.as_ref().expect("active run");
        assert_eq!(rs.unread_count, 2);
        let texts = collect_text(&rt);
        assert!(
            texts.iter().any(|t| t == "2 new updates"),
            "expected '2 new updates' pill text; got: {texts:?}"
        );

        // Clicking the pill clears unread, sets at_bottom = true, and hides the pill.
        click(&mut rt, "transcript-new-updates");
        let rs = rt.state.active_run.as_ref().expect("active run");
        assert!(rs.at_bottom);
        assert_eq!(rs.unread_count, 0);
        assert!(rt.find("transcript-new-updates").is_none());
    }

    #[test]
    fn auto_follows_new_attempt_unless_operator_pinned_earlier_attempt() {
        let (mut rt, _rx) = setup_workspace_runtime();
        let rs = rt.state.active_run.as_ref().expect("active run");
        assert!(rs.following_latest_attempt);
        assert_eq!(rs.selected_attempt.as_deref(), Some("att-2"));

        // New Attempt 3 arrives while following_latest_attempt == true -> auto-follows att-3.
        let mut detail_with_att3 = rich_workspace_detail();
        let mut att3 = detail_with_att3.run.attempts[1].clone();
        att3.id = "att-3".to_owned();
        att3.number = 3;
        att3.started_at = "2026-12-08T21:40:00Z".to_owned();
        detail_with_att3.run.attempts[1].ended_at = Some("2026-12-08T21:39:00Z".to_owned());
        detail_with_att3.run.attempts.push(att3);

        let mut tx = rune::Tx::default();
        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail: detail_with_att3.clone(),
                append_tail: false,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let rs = rt.state.active_run.as_ref().expect("active run");
        assert!(rs.following_latest_attempt);
        assert_eq!(rs.selected_attempt.as_deref(), Some("att-3"));
        assert_eq!(
            rs.selection,
            Some(OutlineSelection::Attempt {
                attempt_id: "att-3".to_owned(),
                anchor: None,
            })
        );

        // Operator manually selects Attempt 1 -> following_latest_attempt turns false.
        click(&mut rt, "outline-attempt-att-1");
        let rs = rt.state.active_run.as_ref().expect("active run");
        assert!(!rs.following_latest_attempt);
        assert_eq!(rs.selected_attempt.as_deref(), Some("att-1"));

        // New Attempt 4 arrives -> stays pinned on Attempt 1.
        let mut detail_with_att4 = detail_with_att3;
        let mut att4 = detail_with_att4.run.attempts[2].clone();
        att4.id = "att-4".to_owned();
        att4.number = 4;
        att4.started_at = "2026-12-08T21:45:00Z".to_owned();
        detail_with_att4.run.attempts.push(att4);

        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail: detail_with_att4,
                append_tail: false,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let rs = rt.state.active_run.as_ref().expect("active run");
        assert!(!rs.following_latest_attempt);
        assert_eq!(
            rs.selected_attempt.as_deref(),
            Some("att-1"),
            "must remain pinned on manually selected Attempt 1"
        );

        // Selecting newest Attempt 4 re-enables following_latest_attempt.
        click(&mut rt, "outline-attempt-att-4");
        let rs = rt.state.active_run.as_ref().expect("active run");
        assert!(rs.following_latest_attempt);
        assert_eq!(rs.selected_attempt.as_deref(), Some("att-4"));
    }

    #[test]
    fn reader_document_cache_reuses_arc_until_inputs_change() {
        let (mut rt, _rx) = setup_workspace_runtime();
        let rs = rt.state.active_run.as_ref().expect("active run");
        let detail = rs.detail.as_ref().expect("detail");
        let doc1 = rs.cached_or_build_document(
            detail,
            &rt.state.capabilities,
            rt.state.capabilities_revision,
        );
        let doc2 = rs.cached_or_build_document(
            detail,
            &rt.state.capabilities,
            rt.state.capabilities_revision,
        );
        assert!(
            std::sync::Arc::ptr_eq(&doc1, &doc2),
            "repeated views without state changes must reuse cached ReaderDocument Arc"
        );

        let mut next = detail.clone();
        next.transcript = vec![TranscriptEventView {
            sequence: 10,
            attempt_id: "att-2".to_owned(),
            received_at: "2026-12-08T21:36:00Z".to_owned(),
            direction: "outbound".to_owned(),
            target: None,
            operator: None,
            payload: json!({
                "_tag": "SessionEvent",
                "event": { "_tag": "TextOutput", "text": "Cache invalidation event." }
            }),
        }];
        let mut tx = rune::Tx::default();
        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail: next,
                append_tail: true,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        let rs = rt.state.active_run.as_ref().expect("active run");
        let detail = rs.detail.as_ref().expect("detail");
        let doc3 = rs.cached_or_build_document(
            detail,
            &rt.state.capabilities,
            rt.state.capabilities_revision,
        );
        assert!(
            !std::sync::Arc::ptr_eq(&doc1, &doc3),
            "appending a transcript event must invalidate and rebuild the cached ReaderDocument"
        );

        // Direct in-place mutation to an attempt's outcome must also invalidate the cache.
        if let Some(rs_mut) = rt.state.active_run.as_mut()
            && let Some(d_mut) = rs_mut.detail.as_mut()
        {
            d_mut.run.attempts[1].outcome = Some(AttemptOutcomeView::Succeeded { outcome: None });
        }
        let rs = rt.state.active_run.as_ref().expect("active run");
        let detail = rs.detail.as_ref().expect("detail");
        let doc4 = rs.cached_or_build_document(
            detail,
            &rt.state.capabilities,
            rt.state.capabilities_revision,
        );
        assert!(
            !std::sync::Arc::ptr_eq(&doc3, &doc4),
            "mutating attempt outcome directly must invalidate cached ReaderDocument"
        );

        // CapabilitiesLoaded bumps capabilities_revision and invalidates the cache.
        rt.state.apply_backend_event(
            BackendEvent::CapabilitiesLoaded(ConfigurationCapabilitiesView::default()),
            &mut tx,
        );
        let rs = rt.state.active_run.as_ref().expect("active run");
        let detail = rs.detail.as_ref().expect("detail");
        let doc5 = rs.cached_or_build_document(
            detail,
            &rt.state.capabilities,
            rt.state.capabilities_revision,
        );
        assert!(
            !std::sync::Arc::ptr_eq(&doc4, &doc5),
            "CapabilitiesLoaded must invalidate cached ReaderDocument"
        );
    }

    #[test]
    fn overlay_updates_pill_preserves_scroll_height_and_ignores_hidden_telemetry_events() {
        let (mut rt, _rx) = setup_workspace_runtime();
        let height_at_bottom = rt
            .presented("run-detail-scroll")
            .expect("scroll viewport rect at bottom")
            .0[3];

        // Scroll away from bottom -> floating overlay pill appears WITHOUT shrinking viewport.
        if let Some(rs) = rt.state.active_run.as_mut() {
            rs.at_bottom = false;
        }
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(rt.find("transcript-new-updates").is_some());
        let height_scrolled_up = rt
            .presented("run-detail-scroll")
            .expect("scroll viewport rect scrolled up")
            .0[3];
        assert!(
            (height_at_bottom - height_scrolled_up).abs() < 0.5,
            "overlay updates pill must not shrink scroll viewport height ({height_at_bottom} vs {height_scrolled_up})"
        );

        // Appending hidden telemetry events (token & rate-limit updates) must NOT bump unread_count.
        let mut telemetry_tail = rich_workspace_detail();
        telemetry_tail.transcript = vec![
            TranscriptEventView {
                sequence: 20,
                attempt_id: "att-2".to_owned(),
                received_at: "2026-12-08T21:35:40Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": { "_tag": "SessionTokensUpdated", "tokens": 1200 }
                }),
            },
            TranscriptEventView {
                sequence: 21,
                attempt_id: "att-2".to_owned(),
                received_at: "2026-12-08T21:35:41Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": { "_tag": "PoolRateLimitsUpdated", "pool": "default", "windows": [] }
                }),
            },
        ];
        let mut tx = rune::Tx::default();
        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail: telemetry_tail,
                append_tail: true,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        let rs = rt.state.active_run.as_ref().expect("active run");
        assert_eq!(
            rs.unread_count, 0,
            "hidden telemetry events must not increment unread_count"
        );
    }

    #[test]
    fn eviction_preserves_earlier_transcript_cursor_and_finished_attempt_disables_live_mode() {
        let (mut rt, _rx) = setup_workspace_runtime();

        // Viewing finished Attempt 1 while Attempt 2 is running must NOT render a live footer or
        // stick_bottom on Attempt 1, and clicking a checkpoint in Attempt 1 pins following_latest_attempt = false.
        click(&mut rt, "outline-attempt-att-1");
        assert!(
            rt.find("current-activity-att-1").is_none(),
            "finished Attempt 1 must not render live activity bar"
        );
        assert!(
            !rt.state
                .active_run
                .as_ref()
                .expect("active run")
                .following_latest_attempt
        );

        // Re-enable following_latest_attempt on Attempt 2, then press an Attempt 1 checkpoint to verify M2.
        click(&mut rt, "outline-attempt-att-2");
        assert!(
            rt.state
                .active_run
                .as_ref()
                .expect("active run")
                .following_latest_attempt
        );
        click(&mut rt, "outline-attempt-att-1");
        let cp_key = rt
            .elements()
            .into_iter()
            .filter_map(|el| el.key)
            .find(|k| k.starts_with("outline-cp-"));
        if let Some(key) = cp_key {
            if let Some(rs) = rt.state.active_run.as_mut() {
                rs.following_latest_attempt = true;
            }
            click(&mut rt, &key);
            assert!(
                !rt.state
                    .active_run
                    .as_ref()
                    .expect("active run")
                    .following_latest_attempt,
                "pressing a checkpoint on an older attempt must clear following_latest_attempt"
            );
        }

        // Appending > MAX_TRANSCRIPT_EVENTS evicts oldest events AND inserts EarlierTranscriptCursor.
        let mut big_tail = rich_workspace_detail();
        big_tail.transcript = (100u64..1700u64)
            .map(|seq| TranscriptEventView {
                sequence: seq,
                attempt_id: "att-2".to_owned(),
                received_at: "2026-12-08T21:36:00Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": { "_tag": "TextOutput", "text": format!("Line {seq}") }
                }),
            })
            .collect();
        let mut tx = rune::Tx::default();
        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail: big_tail,
                append_tail: true,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        let detail = rt
            .state
            .active_run
            .as_ref()
            .and_then(|rs| rs.detail.as_ref())
            .expect("detail");
        assert_eq!(detail.transcript.len(), 1500);
        let att2_cursor = detail
            .earlier_transcript
            .iter()
            .find(|c| c.attempt_id == "att-2")
            .expect("eviction must record EarlierTranscriptCursor for att-2");
        let earliest_att2 = detail
            .transcript
            .iter()
            .filter(|ev| ev.attempt_id == "att-2")
            .map(|ev| ev.sequence)
            .min()
            .expect("att-2 has remaining events");
        assert_eq!(att2_cursor.before, earliest_att2);
    }

    #[test]
    fn transcript_virtualizes_100_items_keeps_centered_column_and_scroll_anchor_with_zero_paint_keep_mismatches()
     {
        let (mut rt, _rx) = setup_workspace_runtime();
        let child_session_json = json!({
            "_tag": "ChildSession",
            "id": "child-1",
            "parentId": "parent-1",
            "agent": "coding-agent",
            "brain": { "harness": "harness-a", "model": "model-alpha", "effort": "high" }
        });

        let mut events = Vec::new();
        let mut seq = 100u64;
        for step in 0..60u64 {
            // Alternating agent message + tool call creates 120 distinct ChapterRows.
            events.push(TranscriptEventView {
                sequence: seq,
                attempt_id: "att-2".to_owned(),
                received_at: "2026-12-08T21:36:00Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": {
                        "_tag": "TextOutput",
                        "session": child_session_json,
                        "text": format!("Step {step}: analyzing module layout and checking invariants.")
                    }
                }),
            });
            seq += 1;
            let call_id = format!("call-step-{step}");
            events.push(TranscriptEventView {
                sequence: seq,
                attempt_id: "att-2".to_owned(),
                received_at: "2026-12-08T21:36:01Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": {
                        "_tag": "ToolStarted",
                        "callId": call_id,
                        "tool": "read",
                        "input": { "path": format!("src/step_{step}.rs") },
                        "session": child_session_json
                    }
                }),
            });
            seq += 1;
            events.push(TranscriptEventView {
                sequence: seq,
                attempt_id: "att-2".to_owned(),
                received_at: "2026-12-08T21:36:02Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": {
                        "_tag": "ToolFinished",
                        "callId": format!("call-step-{step}"),
                        "tool": "read",
                        "isError": false,
                        "output": "ok",
                        "session": child_session_json
                    }
                }),
            });
            seq += 1;
        }

        let mut detail = rich_workspace_detail();
        detail.transcript.extend(events);
        let mut tx = rune::Tx::default();
        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail,
                append_tail: false,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        rt.set_paint_keep_strict(true);
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let mounted_rows: Vec<String> = rt
            .elements()
            .into_iter()
            .filter_map(|e| e.key)
            .filter(|k| k.starts_with("row-msg-") || k.starts_with("burst-"))
            .filter(|k| {
                !k.starts_with("burst-toggle-")
                    && !k.starts_with("burst-body-")
                    && !k.starts_with("burst-live-")
            })
            .collect();
        assert!(
            !mounted_rows.is_empty() && mounted_rows.len() < 80,
            "120+ item transcript should lazily mount far fewer than 120 rows, got {}",
            mounted_rows.len()
        );
        assert!(
            rt.find("current-activity-att-2").is_some(),
            "live attempt must keep current-activity footer visible at bottom"
        );

        // Verify the reading column stays centered inside the wider reader pane.
        let scroll_rect = rt.presented("run-detail-scroll").expect("scroll rect").0;
        let col_rect = rt
            .presented("run-workspace-conversation-col")
            .expect("conversation col rect")
            .0;
        let reader_max_w = ThemeLayout::default().reader_max_w;
        assert!(
            col_rect[2] <= reader_max_w + 0.5,
            "reader column width ({}) must not exceed reader_max_w ({reader_max_w})",
            col_rect[2]
        );
        let left_margin = col_rect[0] - scroll_rect[0];
        let right_margin = (scroll_rect[0] + scroll_rect[2]) - (col_rect[0] + col_rect[2]);
        assert!(
            (left_margin - right_margin).abs() < 1.5,
            "reader column must stay centered inside scroll viewport (left={left_margin}, right={right_margin})"
        );

        // Scroll up inside the transcript, then append live events -> scroll_anchor preserves reading position.
        let (sx, sy) = rt
            .find("run-detail-scroll")
            .expect("run-detail-scroll viewport");
        for _ in 0..16 {
            rt.wheel(sx, sy, 260.0);
            rt.frame(1.0 / 60.0);
        }
        for _ in 0..20 {
            rt.frame(1.0 / 60.0);
        }
        assert_eq!(
            rt.scroll_pinned("run-detail-scroll"),
            Some(false),
            "wheeling up must unpin stick_bottom transcript viewport"
        );

        let anchor_key = rt
            .elements()
            .into_iter()
            .find(|e| {
                e.visible[3] > 0.0 && e.key.as_deref().is_some_and(|k| k.starts_with("row-msg-"))
            })
            .and_then(|e| e.key)
            .expect("visible message row to anchor after scrolling up");
        let before_y = rt.presented(&anchor_key).expect("anchor rect before").0[1];

        let mut tail_detail = rich_workspace_detail();
        tail_detail.transcript = vec![TranscriptEventView {
            sequence: seq + 1,
            attempt_id: "att-2".to_owned(),
            received_at: "2026-12-08T21:37:00Z".to_owned(),
            direction: "outbound".to_owned(),
            target: None,
            operator: None,
            payload: json!({
                "_tag": "SessionEvent",
                "event": {
                    "_tag": "TextOutput",
                    "session": child_session_json,
                    "text": "Fresh tail update arriving while scrolled up."
                }
            }),
        }];
        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail: tail_detail,
                append_tail: true,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        rt.invalidate();
        for _ in 0..10 {
            rt.frame(1.0 / 60.0);
        }

        assert_eq!(
            rt.scroll_pinned("run-detail-scroll"),
            Some(false),
            "appending transcript events while scrolled up must keep viewport unpinned"
        );
        let after_y = rt.presented(&anchor_key).expect("anchor rect after").0[1];
        assert!(
            (before_y - after_y).abs() < 1.0,
            "scroll_anchor must keep visible transcript row `{anchor_key}` stable ({before_y} vs {after_y})"
        );
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "virtualized transcript must have 0 PaintKeep mismatches"
        );
    }

    #[test]
    fn github_changes_interleaving_into_settled_chapter_bumps_version_cleanly() {
        use usine_rune_core::api::types::{
            AttemptGitHubChangesView, GitHubChangeView, LabelView, RunGitHubChangesView,
        };

        let (mut rt, _rx) = setup_workspace_runtime();
        let mut settled = rich_workspace_detail();
        settled.run.state = usine_rune_core::api::types::RunStateView::from("Succeeded");
        settled.run.closed_at = Some("2026-12-08T21:40:00Z".to_owned());
        settled.duration.running_since = None;
        for attempt in &mut settled.run.attempts {
            if attempt.outcome.is_none() {
                attempt.outcome = Some(AttemptOutcomeView::Succeeded { outcome: None });
                attempt.ended_at = Some("2026-12-08T21:40:00Z".to_owned());
            }
        }
        let mut tx = rune::Tx::default();
        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail: settled.clone(),
                append_tail: false,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        rt.set_paint_keep_strict(true);
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let hash_before = crate::ui::transcript::conversation::github_changes_version_hash(
            rt.state
                .active_run
                .as_ref()
                .and_then(|rs| rs.github_changes.as_ref()),
        );
        assert!(
            rt.elements()
                .into_iter()
                .filter_map(|e| e.key)
                .all(|k| !k.starts_with("row-gh-")),
            "settled transcript starts with no interleaved GitHub change rows"
        );

        // Interleave a GitHub label change right between seq 3 (21:35:01Z) and seq 4 (21:35:05Z)
        // inside the settled chapter where `.virtual_rows_append_only()` is active.
        let changes = RunGitHubChangesView {
            attempts: vec![AttemptGitHubChangesView {
                attempt_id: "att-2".to_owned(),
                changes: vec![GitHubChangeView::LabelAdded {
                    at: "2026-12-08T21:35:03Z".to_owned(),
                    label: LabelView {
                        name: "ready".to_owned(),
                        color: Some("a6e3a1".to_owned()),
                        description: None,
                    },
                }],
            }],
        };
        let hash_after =
            crate::ui::transcript::conversation::github_changes_version_hash(Some(&changes));
        assert_ne!(
            hash_before, hash_after,
            "RunGitHubChangesLoaded must bump transcript list_version"
        );

        rt.state.apply_backend_event(
            BackendEvent::RunGitHubChangesLoaded {
                run_id: settled.run.id.clone(),
                result: Ok(changes),
            },
            &mut tx,
        );
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let mounted_keys: Vec<String> = rt.elements().into_iter().filter_map(|e| e.key).collect();
        assert!(
            mounted_keys.iter().any(|k| k.starts_with("row-gh-")),
            "interleaved GitHub change row must mount cleanly after version bump; keys={mounted_keys:?}"
        );
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "interleaving GitHub changes into settled chapter must have 0 PaintKeep mismatches"
        );
    }

    #[test]
    fn connectivity_clocks_in_virtualized_live_activity_survive_frame_pruning() {
        let (mut rt, _rx) = setup_workspace_runtime();
        let child_session_json = json!({
            "_tag": "ChildSession",
            "id": "child-1",
            "parentId": "parent-1",
            "agent": "coding-agent",
            "brain": { "harness": "harness-a", "model": "model-alpha", "effort": "high" }
        });

        let mut detail = rich_workspace_detail();
        let mut seq = 100u64;
        for step in 0..40u64 {
            detail.transcript.push(TranscriptEventView {
                sequence: seq,
                attempt_id: "att-2".to_owned(),
                received_at: "2026-12-08T21:36:00Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": {
                        "_tag": "TextOutput",
                        "session": child_session_json,
                        "text": format!("Long step {step} pushing LiveActivity far below the fold.")
                    }
                }),
            });
            seq += 1;
        }
        // Add BOTH WorkerSilent and ProviderRetrying connectivity signals to live attempt `att-2`.
        detail.transcript.push(TranscriptEventView {
            sequence: seq,
            attempt_id: "att-2".to_owned(),
            received_at: "2026-12-08T21:37:00Z".to_owned(),
            direction: "outbound".to_owned(),
            target: None,
            operator: None,
            payload: json!({
                "_tag": "WorkerUnresponsive",
                "worker": "ssh-worker",
                "lastAnsweredAt": "2026-12-08T21:36:45Z",
                "reason": "timeout"
            }),
        });
        seq += 1;
        detail.transcript.push(TranscriptEventView {
            sequence: seq,
            attempt_id: "att-2".to_owned(),
            received_at: "2026-12-08T21:37:10Z".to_owned(),
            direction: "outbound".to_owned(),
            target: None,
            operator: None,
            payload: json!({
                "_tag": "SessionEvent",
                "event": {
                    "_tag": "ProviderRetrying",
                    "session": child_session_json,
                    "retries": 2,
                    "message": "upstream 503"
                }
            }),
        });

        let mut tx = rune::Tx::default();
        rt.state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail,
                append_tail: false,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        // Scroll far up so the bottom `LiveActivity` virtual row unmounts offscreen.
        let (sx, sy) = rt
            .find("run-detail-scroll")
            .expect("run-detail-scroll viewport");
        for _ in 0..24 {
            rt.wheel(sx, sy, 320.0);
            rt.frame(1.0 / 60.0);
        }
        // Trigger a fresh `view()` commit (`begin_frame()` .. `end_frame()`) while `LiveActivity` is offscreen.
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        assert!(
            rt.state
                .live_clocks
                .current_text("activity-conn-att-2-0")
                .is_some(),
            "activity-conn-att-2-0 (WorkerSilent) must survive begin_frame/end_frame pruning"
        );
        assert!(
            rt.state
                .live_clocks
                .current_text("activity-conn-att-2-1")
                .is_some(),
            "activity-conn-att-2-1 (ProviderRetrying) must survive begin_frame/end_frame pruning"
        );
    }

    #[test]
    fn run_detail_renders_non_github_item_verified_issues_and_personal_token() {
        use usine_rune_core::api::types::{ItemRef, PersonalTokenNotice, VerifiedIssueView};

        let mut detail = rich_workspace_detail();
        detail.run.item = Some(ItemRef {
            key: "linear:LIN-88".to_owned(),
            source: "linear".to_owned(),
            stream: "issues".to_owned(),
            label: "LIN-88 · Migrate worker snapshots".to_owned(),
            url: Some("https://tracker.example/LIN-88".to_owned()),
        });
        detail.run.issues = vec![VerifiedIssueView {
            tag: "VerifiedIssue".to_owned(),
            number: 309,
            title: "Follow up on snapshot pruning".to_owned(),
            url: "https://github.com/acme/core/issues/309".to_owned(),
            at: "2026-12-08T21:38:00Z".to_owned(),
        }];
        detail.personal_token = Some(PersonalTokenNotice {
            login: "alice".to_owned(),
            permissions: "write".to_owned(),
        });

        let (mut rt, _rx) = setup_workspace_runtime();
        rt.state.active_run = Some(RunState::from_detail(detail));
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.settle_all();
        assert!(rt.find("run-page-item-ref").is_some());
        assert!(rt.find("run-page-issues").is_some());
        assert!(rt.find("run-page-issue-0").is_some());
        assert!(rt.find("run-page-personal-token").is_some());

        let texts = collect_text(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t == "LIN-88 · Migrate worker snapshots")
        );
        assert!(texts.iter().any(|t| t == "#309"));
        assert!(texts.iter().any(|t| t == "Follow up on snapshot pruning"));
        assert!(texts.iter().any(|t| t == "Personal token @alice · write"));
        assert!(texts.iter().any(|t| t == "Attempts use alice's GitHub token: access to every repository alice can access, no expiry"));
        assert!(!texts.iter().any(|t| t.contains("pre-push hook")));
    }
}
