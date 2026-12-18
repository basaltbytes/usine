//! Floating non-modal `RunDrawer` overlay (`Result`, `Transcript`, `Prompt`, `Trigger`, and
//! supervisor `Steer` footer).

use rune::{Color, Cursor, El, ScrollSpec, Spring, SpringPair, Transition, Tx, col, row, text};
use rune_kit::{
    ControlSize, IconButton, IconButtonVariant, ScrollBar, TextArea,
};
use usine_rune_core::api::types::{ConversationAnchorPayload, RunDetailView};
use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin};

use crate::state::{
    AppState, Route, RunDrawerState, RunDrawerTab, RunState, day_time_label, full_time_label,
};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    item_mark_el, loading_skeleton_panel, usine_mark_running_el, with_raised_shadow,
};
use crate::ui::run_parts::{
    ResolvedTaskHeading, RunTarget, contextual_actions_el, duration_fact_el, edit_and_retry_el,
    event_document_el, latest_run_message_el, personal_token_badge_el, provider_retry_banner_el,
    resolve_run_task_heading, result_message_el, run_issues_strip_el, run_item_ref_el,
    run_markdown_el, run_summary_el, run_verdict_el, run_who_el, short_loop_name, usage_fact_el,
    verdict_for_run,
};
use crate::ui::transcript::{
    ConversationParams, conversation_view, current_activity_el, reader_document_for,
    update_navigation_el,
};

const DRAWER_WIDTH: f32 = 552.0;

/// Mounts the non-modal floating `RunDrawer` card into `overlays` when open.
///
/// Child overlays (such as the `UsageFact` popover, overflow action menu, and `EditAndRetry`
/// agent select listbox) are pushed after the drawer card so they paint above it.
pub fn mount_overlay(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let Some(drawer) = &state.run_drawer else {
        return;
    };

    let mut drawer_overlays: Vec<El> = Vec::new();
    let run_state = state.active_run.as_ref();
    let loaded_detail = run_state
        .and_then(|rs| rs.detail.as_ref())
        .filter(|d| d.run.id == drawer.run_id);

    let card = match (run_state, loaded_detail) {
        (Some(rs), Some(detail)) => {
            loaded_drawer_card(state, drawer, rs, detail, theme, &mut drawer_overlays)
        }
        _ => loading_drawer_card(theme),
    };

    let positioned = with_raised_shadow(
        card.key("run-drawer")
            .role("dialog")
            .label("Run details")
            .w(DRAWER_WIDTH)
            .min_h(0.0)
            .fill(theme.colors.base)
            .radius(12.0)
            .clip_rounded(12.0)
            .border(1.0, Color::WHITE.alpha(0.12))
            .hit()
            .on_press(|_: &mut AppState| {}),
    )
    .pin(None, Some(64.0), Some(16.0), Some(16.0))
    .transition(
        Transition::offset(DRAWER_WIDTH + 24.0, 0.0)
            .fade_last(0.01)
            .springs(SpringPair::new(
                Spring::new(0.42, 0.0),
                Spring::new(0.42, 0.0),
            )),
    );

    overlays.push(positioned);
    overlays.extend(drawer_overlays);
}

fn loading_drawer_card(theme: &UsineTheme) -> El {
    let header = row()
        .key("run-drawer-header")
        .w_full()
        .px(18.0)
        .py(14.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(usine_mark_running_el(14.0, theme))
                .child(
                    text("Loading run…")
                        .font(theme.heading_lg())
                        .color(theme.colors.text),
                ),
        )
        .child(drawer_window_controls(theme));

    col()
        .min_h(0.0)
        .child(header)
        .child(
            col()
                .w_full()
                .grow(1.0)
                .padding(18.0)
                .child(loading_skeleton_panel(
                    "Loading run…",
                    "Fetching run details and transcript events.",
                    4,
                    theme,
                )),
        )
}

fn loaded_drawer_card(
    state: &AppState,
    drawer: &RunDrawerState,
    run_state: &RunState,
    detail: &RunDetailView,
    theme: &UsineTheme,
    drawer_overlays: &mut Vec<El>,
) -> El {
    let run = &detail.run;
    let verdict = verdict_for_run(run);
    let task_heading = resolve_run_task_heading(detail, state);
    let latest_brain = run
        .attempts
        .last()
        .map(|a| &a.brain)
        .unwrap_or(&run.agent_brain);

    let title_row = row()
        .w_full()
        .gap(8.0)
        .items_start()
        .justify_between()
        .child(
            row()
                .gap(10.0)
                .center_y()
                .flex_wrap()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(
                    text(short_loop_name(&run.loop_name).to_owned())
                        .font(theme.heading_lg())
                        .color(theme.colors.text)
                        .wrap(),
                )
                .child(run_verdict_el(&verdict, theme)),
        )
        .child(drawer_window_controls(theme));

    let mut header = col()
        .key("run-drawer-header")
        .w_full()
        .px(18.0)
        .pt(14.0)
        .pb(12.0)
        .gap(8.0)
        .child(title_row);

    if let Some(task) = &task_heading {
        header = header.child(clickable_task_heading(task, state, theme));
    }

    if let Some(item_ref) = &run.item
        && (task_heading.is_none() || item_ref.source != "github")
        && let Some(chip) = run_item_ref_el(item_ref, "run-drawer-item-ref", theme)
    {
        header = header.child(row().w_full().child(chip));
    }

    let mut facts = row()
        .key("run-drawer-facts")
        .w_full()
        .gap(12.0)
        .center_y()
        .flex_wrap()
        .child(run_who_el(&run.agent, latest_brain, state, theme))
        .child(
            text(day_time_label(&run.opened_at))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0)
                .help(format!("Opened {}", full_time_label(&run.opened_at))),
        );

    if detail.worker.is_some() {
        facts = facts.child(duration_fact_el(&detail.duration, &run.id, state, theme));
    }
    if !detail.usage.sessions.is_empty()
        || !detail.usage.pools.is_empty()
        || detail.usage.tokens > 0
    {
        facts = facts.child(usage_fact_el(
            &detail.usage,
            &run.attempts,
            RunTarget::Drawer,
            state,
            theme,
            Some(drawer_overlays),
        ));
    }
    if let Some(pt) = &detail.personal_token {
        facts = facts.child(personal_token_badge_el(pt, "run-drawer-personal-token", theme));
    }
    header = header.child(facts);

    if let Some(issues_strip) = run_issues_strip_el(&run.issues, "run-drawer", theme) {
        header = header.child(issues_strip);
    }

    if run.loop_paused {
        header = header.child(
            text("Loop paused")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );
    }
    if let Some(reason) = &run.approval_reason {
        header = header.child(
            text(reason.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        );
    }

    if let Some(actions) = contextual_actions_el(
        detail,
        RunTarget::Drawer,
        state,
        theme,
        Some(drawer_overlays),
    ) {
        header = header.child(actions);
    }

    let tabs_bar = drawer_tabs_bar(drawer.tab, theme);
    let tab_body = match drawer.tab {
        RunDrawerTab::Result => {
            result_tab_body(state, drawer, run_state, detail, theme, drawer_overlays)
        }
        RunDrawerTab::Transcript => transcript_tab_body(state, drawer, detail, run_state, theme),
        RunDrawerTab::Prompt => prompt_tab_body(&run.task, &run.repository, state, theme),
        RunDrawerTab::Trigger => trigger_tab_body(detail, drawer.raw_trigger_open, theme),
    };

    let mut card = col()
        .min_h(0.0)
        .child(header)
        .child(tabs_bar)
        .child(tab_body);

    // Supervisor Steer footer: shown ONLY when conversations are active, project resolves, and no refusal.
    let supervisor_unblocked = state
        .conversation_status
        .as_ref()
        .is_none_or(|st| st.refusal.is_none());
    if state.shows_conversations()
        && supervisor_unblocked
        && let Some(project) = state.project_for_repository(&run.repository)
    {
        let item_number = task_heading.as_ref().map(|t| t.number);
        card = card.child(steer_footer(drawer, detail, &project, item_number, theme));
    }

    card
}

fn drawer_window_controls(theme: &UsineTheme) -> El {
    row()
        .gap(4.0)
        .center_y()
        .child(
            IconButton::new(&icons::EXPAND)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("Open run page")
                .help("Open run page")
                .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                    tx.instant();
                    s.expand_run_drawer();
                })
                .build(&theme.kit)
                .key("run-drawer-expand"),
        )
        .child(
            IconButton::new(&icons::CLOSE)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("Close")
                .help("Close")
                .on_press(|s: &mut AppState| s.close_run_drawer())
                .build(&theme.kit)
                .key("run-drawer-close"),
        )
}

fn clickable_task_heading(
    task: &ResolvedTaskHeading,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let project = state
        .project_for_repository(&task.repository)
        .or_else(|| state.route.active_project().map(ToOwned::to_owned))
        .unwrap_or_else(|| usine_rune_core::api::types::repository_project_slug(&task.repository));
    let repo = task.repository.clone();
    let number = task.number;

    row()
        .key("run-drawer-task-link")
        .w_full()
        .px(4.0)
        .py(3.0)
        .gap(6.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .hover(theme.colors.surface0.alpha(0.65))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            s.close_run_drawer();
            s.request_navigate(Route::TaskDetail {
                project: project.clone(),
                repository: repo.clone(),
                number,
            });
        })
        .child(item_mark_el(&task.kind, &task.state, task.number, None, theme))
        .children((!task.title.is_empty()).then(|| {
            text(task.title.clone())
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext1)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
        }))
}

fn drawer_tabs_bar(active: RunDrawerTab, theme: &UsineTheme) -> El {
    let tabs = [
        (RunDrawerTab::Result, "Result", "run-drawer-tab-result"),
        (
            RunDrawerTab::Transcript,
            "Transcript",
            "run-drawer-tab-transcript",
        ),
        (RunDrawerTab::Prompt, "Prompt", "run-drawer-tab-prompt"),
        (RunDrawerTab::Trigger, "Trigger", "run-drawer-tab-trigger"),
    ];

    let mut strip = row()
        .key("run-drawer-tabs")
        .w_full()
        .padding(3.0)
        .gap(3.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle);

    for (tab, label, key) in tabs {
        let is_active = tab == active;
        strip = strip.child(
            row()
                .key(key)
                .role("tab")
                .a11y_selected(is_active)
                .grow(1.0)
                .h(26.0)
                .px(8.0)
                .center()
                .radius(theme.kit.radius.sm)
                .fill(if is_active {
                    theme.colors.surface0
                } else {
                    Color::TRANSPARENT
                })
                .hover(if is_active {
                    theme.colors.surface0
                } else {
                    theme.colors.surface0.alpha(0.50)
                })
                .cursor(Cursor::Pointer)
                .on_press(move |s: &mut AppState| {
                    if let Some(d) = s.run_drawer.as_mut() {
                        d.tab = tab;
                    }
                })
                .child(
                    text(label)
                        .font(if is_active {
                            theme.kit.ty.small_medium
                        } else {
                            theme.kit.ty.small
                        })
                        .color(if is_active {
                            theme.colors.text
                        } else {
                            theme.colors.subtext0
                        }),
                ),
        );
    }

    col()
        .w_full()
        .px(18.0)
        .pb(10.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(strip)
}

fn result_tab_body(
    state: &AppState,
    drawer: &RunDrawerState,
    run_state: &RunState,
    detail: &RunDetailView,
    theme: &UsineTheme,
    drawer_overlays: &mut Vec<El>,
) -> El {
    let run = &detail.run;
    let mut inner = col()
        .key("run-drawer-result-body")
        .w_full()
        .min_w(0.0)
        .px(18.0)
        .pt(12.0)
        .pb(16.0)
        .gap(14.0);

    if let Some(form) = &drawer.editing
        && let Some(editor) = edit_and_retry_el(
            run,
            form,
            RunTarget::Drawer,
            state,
            theme,
            Some(drawer_overlays),
        )
    {
        inner = inner.child(editor);
    }

    if run.state == "Succeeded" {
        inner = inner.child(result_message_el(
            run.result_message.as_deref().unwrap_or(""),
            &run.repository,
            state,
            theme,
        ));
    } else if run.state == "Running"
        && run.upgrade_wait.is_none()
        && run.machine_wait.is_none()
    {
        let document = reader_document_for(detail, run_state, state);
        if let Some(live_chapter) = document
            .chapters
            .iter()
            .rev()
            .find(|c| c.live)
            .or_else(|| document.chapters.last())
        {
            let mut live_col = col()
                .key("run-live-summary")
                .w_full()
                .min_w(0.0)
                .gap(12.0)
                .child(current_activity_el(live_chapter, state, theme));
            if let Some(banner) = provider_retry_banner_el(detail, theme) {
                live_col = live_col.child(banner);
            }
            if let Some(msg_card) = latest_run_message_el(detail, state, theme) {
                live_col = live_col.child(msg_card);
            }
            inner = inner.child(live_col);
        } else {
            inner = inner.child(run_summary_el(detail, state, theme));
        }
    } else {
        inner = inner.child(run_summary_el(detail, state, theme));
    }

    col()
        .key("run-drawer-result-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(inner)
        .scroll_bar(&theme.kit)
}

fn transcript_tab_body(
    state: &AppState,
    drawer: &RunDrawerState,
    detail: &RunDetailView,
    run_state: &RunState,
    theme: &UsineTheme,
) -> El {
    let document = reader_document_for(detail, run_state, state);
    let is_live = document.chapters.iter().any(|c| c.live)
        || matches!(
            detail.run.state.as_str(),
            "Running" | "Pending" | "Queued" | "Waiting"
        );

    let stream_col = conversation_view(ConversationParams {
        state,
        detail,
        run_state,
        document: &document,
        compact: true,
        filter_attempt_id: None,
        filter_session_key: None,
        theme,
    })
    .key("run-drawer-transcript-body")
    .px(18.0)
    .py(12.0);

    let mut wrapper = col()
        .key("run-drawer-transcript-tab")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(
            col()
                .key("run-drawer-transcript-scroll")
                .w_full()
                .grow(1.0)
                .shrink()
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: is_live,
                })
                .scroll_anchor()
                .on_at_bottom_if(|s: &mut AppState, at_bottom| {
                    let Some(d) = s.run_drawer.as_mut() else {
                        return false;
                    };
                    let prev_at = d.at_bottom;
                    let prev_unread = d.unread_count;
                    d.at_bottom = at_bottom;
                    if at_bottom {
                        d.unread_count = 0;
                    }
                    prev_at != d.at_bottom || prev_unread != d.unread_count
                })
                .child(stream_col)
                .scroll_bar(&theme.kit),
        );

    if let Some(pill) = update_navigation_el(
        "run-drawer-transcript-scroll",
        drawer.at_bottom,
        drawer.unread_count,
        true,
        theme,
    ) {
        wrapper = wrapper.child(pill);
    }

    wrapper
}

fn prompt_tab_body(task: &str, repository: &str, state: &AppState, theme: &UsineTheme) -> El {
    let md = run_markdown_el(task, repository, state, "run-drawer-prompt-md", false, theme);

    col()
        .key("run-drawer-prompt-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(col().w_full().px(18.0).py(14.0).child(md))
        .scroll_bar(&theme.kit)
}

fn trigger_tab_body(detail: &RunDetailView, raw_open: bool, theme: &UsineTheme) -> El {
    col()
        .key("run-drawer-trigger-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(
            col()
                .w_full()
                .px(18.0)
                .py(14.0)
                .child(event_document_el(detail, raw_open, theme)),
        )
        .scroll_bar(&theme.kit)
}

fn steer_footer(
    drawer: &RunDrawerState,
    detail: &RunDetailView,
    project: &str,
    item_number: Option<u64>,
    theme: &UsineTheme,
) -> El {
    let proj_submit = project.to_owned();
    let rid_submit = detail.run.id.clone();
    let loop_submit = detail.run.loop_name.clone();
    let repo_submit = detail.run.repository.clone();

    let proj_btn = project.to_owned();
    let rid_btn = detail.run.id.clone();
    let loop_btn = detail.run.loop_name.clone();
    let repo_btn = detail.run.repository.clone();

    let empty_draft = drawer.steer_input.text.trim().is_empty();
    let sending = drawer.steer_sending;

    let send_btn = IconButton::new(&icons::SEND)
        .variant(IconButtonVariant::Contrast)
        .control_size(ControlSize::Small)
        .label("Send to supervisor")
        .help("Message the supervisor about this run")
        .disabled(sending || empty_draft)
        .on_press(move |s: &mut AppState| {
            submit_drawer_steer(s, &proj_btn, &rid_btn, &loop_btn, &repo_btn, item_number);
        })
        .build(&theme.kit)
        .key("run-drawer-steer-send");

    let composer = TextArea::new(&drawer.steer_input)
        .placeholder("Message the supervisor about this run")
        .width(None)
        .auto_grow(1, 4)
        .read_only(sending)
        .on_edit_opt(|s: &mut AppState| s.run_drawer.as_mut().map(|d| &mut d.steer_input))
        .on_submit(move |s: &mut AppState, _| {
            submit_drawer_steer(
                s,
                &proj_submit,
                &rid_submit,
                &loop_submit,
                &repo_submit,
                item_number,
            );
        })
        .trailing(send_btn)
        .build(&theme.kit)
        .key("run-drawer-steer-input");

    col()
        .key("run-drawer-steer-footer")
        .w_full()
        .px(16.0)
        .py(10.0)
        .fill(theme.colors.mantle)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .child(composer)
}

fn submit_drawer_steer(
    state: &mut AppState,
    project: &str,
    run_id: &str,
    loop_name: &str,
    repository: &str,
    item_number: Option<u64>,
) {
    let Some(drawer) = state.run_drawer.as_mut() else {
        return;
    };
    if drawer.steer_sending {
        return;
    }
    let draft = drawer.steer_input.text.trim().to_owned();
    if draft.is_empty() {
        return;
    }
    drawer.steer_sending = true;
    drawer.action_error = None;

    let raw_title = match item_number {
        Some(n) => format!("{loop_name} run on #{n}"),
        None => format!("{loop_name} run"),
    };
    let title: String = raw_title.chars().take(200).collect();
    let preamble = format!("About the {loop_name} run {run_id} on {repository}:");
    let body = format!("{preamble}\n\n{draft}");

    state.send(AppCommand::CreateConversation {
        project: Some(project.to_owned()),
        title: Some(title),
        anchor: Some(ConversationAnchorPayload {
            kind: "run".to_owned(),
            reference: run_id.to_owned(),
        }),
        body,
        origin: ConversationCreateOrigin::RunDrawer,
    });
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Env, Runtime};
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        AgentBrain, AgentSessionView, AttemptOutcomeView, AttemptView, BrandMark,
        ConfigurationCapabilitiesView, ConversationStatusView, CostView, FailureView,
        HarnessPresentationView, MarkDarkVariant, MarkDrawing, MarkFill, MarkPath,
        RunDetailView, RunDurationView, RunPoolUsageView, RunUsageView, RunView, SessionUsageView,
        TranscriptEventView,
    };
    use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin, RunActionKind};

    use crate::state::{AppState, Route, RunDrawerTab, RunState, scenes};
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
        let (x, y) = rt
            .find(key)
            .unwrap_or_else(|| panic!("expected element `{key}` to be visible"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
    }

    fn sample_detail(id: &str, state_name: &str) -> RunDetailView {
        let brain = AgentBrain {
            harness: "default".to_owned(),
            model: "primary-model".to_owned(),
            effort: "medium".to_owned(),
        };
        let outcome = match state_name {
            "Failed" => Some(AttemptOutcomeView::Failed {
                failure: FailureView::AgentFailure {
                    message: "Build check failed on unit tests".to_owned(),
                },
                report: Some("Fixed 2 of 3 modules before error.".to_owned()),
                outcome: None,
            }),
            "Succeeded" => Some(AttemptOutcomeView::Succeeded {
                outcome: Some("ready-to-merge".to_owned()),
            }),
            _ => None,
        };
        RunDetailView {
            run: RunView {
                id: id.to_owned(),
                item_key: "acme/core#142".to_owned(),
                item: None,
                issues: Vec::new(),
                loop_name: "core/implement".to_owned(),
                repository: "acme/core".to_owned(),
                agent: "coding-agent".to_owned(),
                agent_brain: brain.clone(),
                state: usine_rune_core::api::types::RunStateView::from(state_name),
                ci_wait: None,
                handoff: None,
                upgrade_wait: None,
                provider_retry: None,
                machine_wait: None,
                loop_paused: false,
                opened_at: "2026-12-08T21:30:00Z".to_owned(),
                closed_at: (state_name != "Running").then(|| "2026-12-08T21:40:00Z".to_owned()),
                task: "Implement floating run drawer and verify tests.".to_owned(),
                attempts: vec![AttemptView {
                    id: format!("att-{id}-1"),
                    number: 1,
                    worker: "local-worker".to_owned(),
                    worker_access: None,
                    brain: brain.clone(),
                    task: "Implement floating run drawer and verify tests.".to_owned(),
                    agent: "coding-agent".to_owned(),
                    operator_intervened: false,
                    started_at: "2026-12-08T21:30:05Z".to_owned(),
                    outcome,
                    ended_at: (state_name != "Running")
                        .then(|| "2026-12-08T21:40:00Z".to_owned()),
                    salvage: None,
                    start: None,
                    reattached_at: None,
                    out_of_memory: None,
                }],
                approval: None,
                approval_reason: None,
                run_again: None,
                result_message: (state_name == "Succeeded")
                    .then(|| "[usine:outcome ready-to-merge]\nAll checks green.".to_owned()),
                pull_request_url: None,
                failure_unresolved: state_name == "Failed",
                can: usine_rune_core::api::types::RunCan {
                    approve: if state_name == "Waiting" {
                        usine_rune_core::api::types::Can::allowed()
                    } else {
                        usine_rune_core::api::types::Can::denied()
                    },
                    retry: if state_name == "Failed" {
                        usine_rune_core::api::types::Can::allowed()
                    } else {
                        usine_rune_core::api::types::Can::denied()
                    },
                    edit_and_retry: if state_name == "Failed" {
                        usine_rune_core::api::types::Can::allowed()
                    } else {
                        usine_rune_core::api::types::Can::denied()
                    },
                    resolve_failure: if state_name == "Failed" {
                        usine_rune_core::api::types::Can::allowed()
                    } else {
                        usine_rune_core::api::types::Can::denied()
                    },
                    cancel: if state_name == "Running" {
                        usine_rune_core::api::types::Can::allowed()
                    } else {
                        usine_rune_core::api::types::Can::denied()
                    },
                    run_again: if state_name == "Succeeded" {
                        usine_rune_core::api::types::Can::allowed()
                    } else {
                        usine_rune_core::api::types::Can::denied()
                    },
                    ..usine_rune_core::api::types::RunCan::default()
                },
                pickable_outcomes: None,
                incomplete_workflow_run_ids: None,
            },
            agent_definition_changed: false,
            event_dedup_key: format!("dedup-{id}"),
            event_payload: json!({
                "number": 142,
                "title": "Stream SSE delta updates directly into active transcript",
                "url": "https://github.com/acme/core/issues/142",
                "state": "OPEN",
                "author": { "login": "operator" },
                "labels": { "nodes": [{ "name": "ready" }] },
                "body": "Ensure incremental updates work."
            }),
            transcript: vec![
                TranscriptEventView {
                    sequence: 1,
                    attempt_id: format!("att-{id}-1"),
                    received_at: "2026-12-08T21:31:00Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "TextOutput",
                            "session": {
                                "_tag": "ChildSession",
                                "id": "sess-1",
                                "parentId": "parent-1",
                                "agent": "coding-agent",
                                "brain": { "harness": "default", "model": "primary-model", "effort": "medium" }
                            },
                            "text": "Working on transcript delta updates."
                        }
                    }),
                },
                TranscriptEventView {
                    sequence: 2,
                    attempt_id: format!("att-{id}-1"),
                    received_at: "2026-12-08T21:31:05Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "ToolStarted",
                            "callId": "call-read-1",
                            "tool": "read",
                            "input": { "path": "src/main.rs" },
                            "session": {
                                "_tag": "ChildSession",
                                "id": "sess-1",
                                "parentId": "parent-1",
                                "agent": "coding-agent",
                                "brain": { "harness": "default", "model": "primary-model", "effort": "medium" }
                            }
                        }
                    }),
                },
                TranscriptEventView {
                    sequence: 3,
                    attempt_id: format!("att-{id}-1"),
                    received_at: "2026-12-08T21:31:07Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "ToolFinished",
                            "callId": "call-read-1",
                            "tool": "read",
                            "isError": false,
                            "output": "fn main() {}",
                            "session": {
                                "_tag": "ChildSession",
                                "id": "sess-1",
                                "parentId": "parent-1",
                                "agent": "coding-agent",
                                "brain": { "harness": "default", "model": "primary-model", "effort": "medium" }
                            }
                        }
                    }),
                },
            ],
            session_state: Vec::new(),
            earlier_transcript: Vec::new(),
            worker: Some("local-worker".to_owned()),
            settled_item_state: None,
            duration: RunDurationView {
                ended_millis: 120_000,
                running_since: None,
                unmeasured: 0,
            },
            usage: RunUsageView {
                tokens: 18_400,
                pools: vec![RunPoolUsageView {
                    pool: "default".to_owned(),
                    label: "Default pool".to_owned(),
                    tokens: 18_400,
                    cost: Some(CostView {
                        usd: 0.24,
                        estimate: false,
                    }),
                }],
                sessions: vec![SessionUsageView {
                    attempt_id: format!("att-{id}-1"),
                    session: AgentSessionView::ChildSession {
                        id: "sess-1".to_owned(),
                        parent_id: String::new(),
                        agent: "coding-agent".to_owned(),
                        brain,
                        pool: None,
                        endpoint: None,
                        gateway_credential: None,
                    },
                    pool: "default".to_owned(),
                    tokens: 18_400,
                    cost: Some(CostView {
                        usd: 0.24,
                        estimate: true,
                    }),
                }],
            },
            unconfirmed_stop: None,
            machine: None,
            personal_token: None,
        }
    }

    fn setup_drawer_runtime(
        detail: RunDetailView,
    ) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-drawer-test"), Some(tx));
        let (_, setup_overview) = scenes()
            .iter()
            .find(|(name, _)| *name == "overview")
            .expect("overview scene");
        setup_overview(&mut state);
        state.agents = vec!["coding-agent".to_owned(), "reviewer-agent".to_owned()];
        state.capabilities = ConfigurationCapabilitiesView {
            harnesses: vec!["default".to_owned()],
            harness_details: vec![HarnessPresentationView {
                id: "default".to_owned(),
                label: "Harness One".to_owned(),
                mark: Some(BrandMark {
                    light: MarkDrawing {
                        view_box: [0.0, 0.0, 16.0, 16.0],
                        paths: vec![MarkPath {
                            d: "M2 2 H14 V14 H2 Z".to_owned(),
                            fill: MarkFill::Color("#cba6f7".to_owned()),
                            opacity: 1.0,
                            fill_rule: "nonzero".to_owned(),
                        }],
                    },
                    dark: MarkDarkVariant::Mode("light".to_owned()),
                }),
                handoff: None,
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

        let rid = detail.run.id.clone();
        state.open_run_drawer(rid);
        state.active_run = Some(RunState::from_detail(detail));
        while rx.try_recv().is_ok() {}

        let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        (rt, rx)
    }

    #[test]
    fn drawer_opens_switches_expands_and_closes() {
        let (mut rt, mut rx) = setup_drawer_runtime(sample_detail("run-1", "Running"));
        assert!(rt.find("run-drawer").is_some(), "RunDrawer should mount");
        assert!(
            rt.find("nav-overview").is_some(),
            "underlying page should stay visible beside non-modal drawer"
        );

        // Switch to another run without leaving overview
        rt.state.open_run_drawer("run-2".to_owned());
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
            Some("run-2")
        );
        let cmd = rx.try_recv().expect("OpenRun dispatched on switch");
        assert!(matches!(cmd, AppCommand::OpenRun { ref run_id } if run_id == "run-2"));

        // Close drawer via close button
        click(&mut rt, "run-drawer-close");
        assert!(rt.state.run_drawer.is_none());
        let close_cmd = rx.try_recv().expect("CloseRun dispatched on close");
        assert!(matches!(close_cmd, AppCommand::CloseRun));

        // Re-open and expand into full-page RunDetail
        rt.state.open_run_drawer("run-1".to_owned());
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        while rx.try_recv().is_ok() {}
        click(&mut rt, "run-drawer-expand");
        assert!(rt.state.run_drawer.is_none());
        assert_eq!(
            rt.state.route,
            Route::RunDetail {
                project: None,
                run_id: "run-1".to_owned()
            }
        );
    }

    #[test]
    fn drawer_switches_all_four_tabs_and_toggles_raw_trigger() {
        let (mut rt, _rx) = setup_drawer_runtime(sample_detail("run-1", "Succeeded"));
        let initial_text = collect_text(&rt);
        assert!(
            initial_text.iter().any(|t| t.contains("Ready to merge")),
            "verdict should render sentence-cased named outcome"
        );
        assert!(
            initial_text.iter().any(|t| t.contains("All checks green")),
            "Result tab should render cleaned result message"
        );

        click(&mut rt, "run-drawer-tab-transcript");
        assert_eq!(
            rt.state.run_drawer.as_ref().map(|d| d.tab),
            Some(RunDrawerTab::Transcript)
        );
        assert!(
            collect_text(&rt)
                .iter()
                .any(|t| t.contains("Working on transcript delta updates")),
            "Transcript tab should render transcript stream"
        );

        click(&mut rt, "run-drawer-tab-prompt");
        assert_eq!(
            rt.state.run_drawer.as_ref().map(|d| d.tab),
            Some(RunDrawerTab::Prompt)
        );
        assert!(
            collect_text(&rt)
                .iter()
                .any(|t| t.contains("Implement floating run drawer")),
            "Prompt tab should render run.task"
        );

        click(&mut rt, "run-drawer-tab-trigger");
        assert_eq!(
            rt.state.run_drawer.as_ref().map(|d| d.tab),
            Some(RunDrawerTab::Trigger)
        );
        assert!(
            collect_text(&rt).iter().any(|t| t.contains("core/implement matched")),
            "Trigger tab should render decoded GitHub item snapshot"
        );
        assert!(rt.find("run-trigger-raw-payload").is_none());

        click(&mut rt, "run-trigger-raw-toggle");
        assert!(
            rt.find("run-trigger-raw-payload").is_some(),
            "Raw details should expand on toggle"
        );
        assert!(collect_text(&rt).iter().any(|t| t.contains("dedup-run-1")));
    }

    #[test]
    fn drawer_opens_and_submits_edit_and_retry_and_usage_popover() {
        let (mut rt, mut rx) = setup_drawer_runtime(sample_detail("run-fail", "Failed"));

        // Open UsageFact popover
        click(&mut rt, "run-drawer-usage-trigger");
        assert!(rt.state.run_drawer.as_ref().is_some_and(|d| d.usage_open));
        let usage_texts = collect_text(&rt);
        assert!(usage_texts.iter().any(|t| t == "Tokens per pool"));
        assert!(usage_texts.iter().any(|t| t == "Tokens per session"));
        assert!(usage_texts.iter().any(|t| t.contains("Default pool")));
        assert!(usage_texts
            .iter()
            .any(|t| t.contains("prices reported by each harness")));

        // Close UsageFact before interacting with actions
        rt.state.run_drawer.as_mut().unwrap().usage_open = false;
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        // Open Edit and retry form
        click(&mut rt, "run-drawer-action-edit-retry");
        assert!(rt.find("run-drawer-edit-form").is_some());

        // Edit task and switch agent, then submit
        {
            let form = rt
                .state
                .run_drawer
                .as_mut()
                .unwrap()
                .editing
                .as_mut()
                .unwrap();
            form.task_edit = rune::TextEdit::new("Updated retry prompt");
            form.agent = "reviewer-agent".to_owned();
        }
        rt.invalidate();
        rt.frame(1.0 / 60.0);

        click(&mut rt, "run-drawer-edit-submit");
        let cmd = rx.try_recv().expect("EditAndRetry command dispatched");
        assert!(matches!(
            cmd,
            AppCommand::RunAction {
                ref run_id,
                action: RunActionKind::EditAndRetry { ref task, ref agent }
            } if run_id == "run-fail" && task == "Updated retry prompt" && agent == "reviewer-agent"
        ));
    }

    #[test]
    fn drawer_steer_hides_without_conversations_and_sends_anchored_conversation_when_ready() {
        let (mut rt, mut rx) = setup_drawer_runtime(sample_detail("run-steer", "Running"));

        // Initially conversation_status is None -> shows_conversations() is false -> Steer hidden.
        assert!(!rt.state.shows_conversations());
        assert!(
            rt.find("run-drawer-steer-footer").is_none(),
            "Steer composer must stay hidden when !shows_conversations()"
        );

        // Supervisor ready with a refusal -> still hidden.
        rt.state.conversation_status = Some(ConversationStatusView {
            state: "ready".to_owned(),
            reason: None,
            placement: Some("container".to_owned()),
            tools: Some("read-only".to_owned()),
            refusal: Some("Read-only member".to_owned()),
        });
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        assert!(
            rt.find("run-drawer-steer-footer").is_none(),
            "Steer composer must hide when supervisor reports a refusal"
        );

        // Clear refusal -> Steer appears.
        rt.state.conversation_status.as_mut().unwrap().refusal = None;
        rt.state.run_drawer.as_mut().unwrap().steer_input =
            rune::TextEdit::new("Why did the test step stall?");
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        assert!(
            rt.find("run-drawer-steer-footer").is_some(),
            "Steer composer should appear when supervisor is ready"
        );

        click(&mut rt, "run-drawer-steer-send");
        let cmd = rx
            .try_recv()
            .expect("CreateConversation dispatched from Steer");
        assert!(
            matches!(
                cmd,
                AppCommand::CreateConversation {
                    project: Some(ref proj),
                    title: Some(ref title),
                    anchor: Some(ref anchor),
                    ref body,
                    origin: ConversationCreateOrigin::RunDrawer,
                } if proj == "core"
                    && title == "core/implement run on #142"
                    && anchor.kind == "run"
                    && anchor.reference == "run-steer"
                    && body.contains("About the core/implement run run-steer on acme/core:")
                    && body.contains("Why did the test step stall?")
            ),
            "Steer must send anchored project CreateConversation with preamble + draft"
        );
    }

    #[test]
    fn drawer_cancel_requires_inline_confirmation() {
        let (mut rt, mut rx) = setup_drawer_runtime(sample_detail("run-cancel", "Running"));
        click(&mut rt, "run-drawer-action-cancel");
        assert!(rx.try_recv().is_err(), "Cancel run must require confirmation");
        assert!(rt.find("run-drawer-confirm-cancel").is_some());
        assert!(rt.find("run-drawer-keep-running").is_some());

        click(&mut rt, "run-drawer-keep-running");
        assert!(rt.find("run-drawer-confirm-cancel").is_none());
        assert!(rx.try_recv().is_err());

        click(&mut rt, "run-drawer-action-cancel");
        click(&mut rt, "run-drawer-confirm-cancel");
        let cmd = rx.try_recv().expect("Confirm cancel dispatches Cancel");
        assert!(matches!(
            cmd,
            AppCommand::RunAction {
                ref run_id,
                action: RunActionKind::Cancel
            } if run_id == "run-cancel"
        ));
    }

    #[test]
    fn drawer_unavailable_agent_guard_blocks_submit_and_task_heading_navigates() {
        let mut detail = sample_detail("run-unavail", "Failed");
        detail.run.agent = "retired-agent".to_owned();
        let (mut rt, mut rx) = setup_drawer_runtime(detail);

        // Open Edit and retry with a retired agent not present in state.agents
        click(&mut rt, "run-drawer-action-edit-retry");
        assert!(rt.find("run-drawer-edit-form").is_some());
        let texts = collect_text(&rt);
        assert!(
            texts
                .iter()
                .any(|t| t.contains("not in the loaded agent roster")),
            "Unavailable-agent guard must warn when run.agent is missing from state.agents"
        );

        // Clicking disabled submit must not dispatch any command
        click(&mut rt, "run-drawer-edit-submit");
        assert!(
            rx.try_recv().is_err(),
            "Unavailable agent must prevent submitting EditAndRetry"
        );

        // Clicking Task heading closes drawer and navigates to TaskDetail
        click(&mut rt, "run-drawer-task-link");
        assert!(rt.state.run_drawer.is_none());
        assert_eq!(
            rt.state.route,
            Route::TaskDetail {
                project: "core".to_owned(),
                repository: "acme/core".to_owned(),
                number: 142
            }
        );
    }

    #[test]
    fn action_plan_matches_web_prominence_and_ordering_rules() {
        use crate::ui::run_parts::{PlannedAction, action_plan};

        // 1. Approval waiting: Approve primary, Cancel in overflow.
        let mut approval = sample_detail("r-app", "Waiting");
        approval.run.can.approve = usine_rune_core::api::types::Can::allowed();
        approval.run.can.cancel = usine_rune_core::api::types::Can::allowed();
        let p1 = action_plan(&approval);
        assert_eq!(p1.primary, Some(PlannedAction::Approve));
        assert_eq!(p1.secondary, None);
        assert_eq!(p1.more, vec![PlannedAction::Cancel]);

        // 2. Question failure: Mark answered primary, Edit and retry secondary, Retry in overflow.
        let mut question = sample_detail("r-q", "Failed");
        question.run.attempts[0].outcome = Some(AttemptOutcomeView::Failed {
            failure: FailureView::QuestionFailure {
                question: "Continue?".to_owned(),
                message: String::new(),
            },
            report: None,
            outcome: None,
        });
        let p2 = action_plan(&question);
        assert_eq!(
            p2.primary,
            Some(PlannedAction::Resolve {
                attempt_id: "att-r-q-1".to_owned(),
                question: true
            })
        );
        assert_eq!(p2.primary.as_ref().map(PlannedAction::label), Some("Mark answered"));
        assert_eq!(p2.secondary, Some(PlannedAction::EditRetry));
        assert_eq!(p2.more, vec![PlannedAction::Retry]);

        // 3. Agent definition changed on failure: RetryCurrentAgent primary.
        let mut changed = sample_detail("r-chg", "Failed");
        changed.agent_definition_changed = true;
        let p3 = action_plan(&changed);
        assert_eq!(p3.primary, Some(PlannedAction::RetryCurrentAgent));
        assert_eq!(p3.secondary, Some(PlannedAction::EditRetry));
        assert_eq!(
            p3.more,
            vec![
                PlannedAction::Retry,
                PlannedAction::Resolve {
                    attempt_id: "att-r-chg-1".to_owned(),
                    question: false
                }
            ]
        );

        // 4. Succeeded: RunAgain secondary, EditRunAgain in overflow.
        let succeeded = sample_detail("r-ok", "Succeeded");
        let p4 = action_plan(&succeeded);
        assert_eq!(p4.primary, None);
        assert_eq!(p4.secondary, Some(PlannedAction::RunAgain));
        assert_eq!(p4.more, vec![PlannedAction::EditRunAgain]);
    }

    #[test]
    fn drawer_burst_disclosure_persists_across_tabs_and_expand_to_workspace() {
        let (mut rt, _rx) = setup_drawer_runtime(sample_detail("run-persist", "Running"));
        let tool_key =
            serde_json::to_string(&("att-run-persist-1", "sess-1", "call-read-1")).unwrap();
        let burst_key = format!("burst:{tool_key}");
        let burst_toggle = format!("burst-toggle-{burst_key}");
        let tool_toggle = format!("tool-toggle-{tool_key}");

        // Drawer transcript must not show outline, error controls, or session composer
        click(&mut rt, "run-drawer-tab-transcript");
        assert!(rt.find("run-outline").is_none());
        assert!(rt.find("outline-error-controls").is_none());
        assert!(rt.find("session-composer").is_none());

        // Expand burst inside RunDrawer
        click(&mut rt, &burst_toggle);
        assert!(rt.find(&tool_toggle).is_some(), "Tool row should appear after opening burst");

        // Switch away to Prompt and back to Transcript -> disclosure persists
        click(&mut rt, "run-drawer-tab-prompt");
        click(&mut rt, "run-drawer-tab-transcript");
        assert!(
            rt.find(&tool_toggle).is_some(),
            "Burst disclosure must persist across drawer tab switches"
        );

        // Expand drawer into full-page RunWorkspace -> disclosure persists
        click(&mut rt, "run-drawer-expand");
        assert!(rt.state.run_drawer.is_none());
        assert!(rt.find("run-outline").is_some(), "RunWorkspace outline should mount");
        assert!(
            rt.find(&tool_toggle).is_some(),
            "Burst disclosure must persist when expanding RunDrawer into RunWorkspace"
        );
    }

    #[test]
    fn drawer_live_result_renders_current_activity_and_transcript_unread_pill() {
        let mut detail = sample_detail("run-drawer-live", "Running");
        detail.run.attempts[0].outcome = None;
        detail.run.attempts[0].ended_at = None;
        detail.duration.running_since = Some("2026-12-08T21:35:00Z".to_owned());

        let (mut rt, _rx) = setup_drawer_runtime(detail.clone());

        // Live Result tab renders the shared rich CurrentActivity card.
        assert!(
            rt.find("current-activity-att-run-drawer-live-1").is_some(),
            "RunDrawer Result tab for a live run must render shared current_activity_el"
        );

        // Switch to Transcript tab: starts at_bottom == true with zero unread.
        click(&mut rt, "run-drawer-tab-transcript");
        let drawer = rt.state.run_drawer.as_ref().expect("drawer");
        assert!(drawer.at_bottom);
        assert_eq!(drawer.unread_count, 0);
        assert!(rt.find("drawer-transcript-new-updates").is_none());

        // Tail append while at_bottom == true -> zero false unread.
        let mut tail_pinned = detail.clone();
        tail_pinned.transcript = vec![TranscriptEventView {
            sequence: 10,
            attempt_id: "att-run-drawer-live-1".to_owned(),
            received_at: "2026-12-08T21:36:00Z".to_owned(),
            direction: "outbound".to_owned(),
            target: None,
            operator: None,
            payload: json!({
                "_tag": "SessionEvent",
                "event": { "_tag": "TextOutput", "text": "Streaming while pinned in drawer." }
            }),
        }];
        let mut tx = rune::Tx::default();
        rt.state.apply_backend_event(
            usine_rune_core::commands::BackendEvent::RunLoaded {
                detail: tail_pinned,
                append_tail: true,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let drawer = rt.state.run_drawer.as_ref().expect("drawer");
        assert_eq!(drawer.unread_count, 0);
        assert!(rt.find("drawer-transcript-new-updates").is_none());

        // Scrolled up with zero unread -> renders "Jump to latest".
        rt.state.run_drawer.as_mut().expect("drawer").at_bottom = false;
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(rt.find("drawer-transcript-new-updates").is_some());
        assert!(collect_text(&rt).iter().any(|t| t == "Jump to latest"));

        // Tail append of 2 events while scrolled up -> "2 new updates".
        let mut tail_away = detail;
        tail_away.transcript = vec![
            TranscriptEventView {
                sequence: 11,
                attempt_id: "att-run-drawer-live-1".to_owned(),
                received_at: "2026-12-08T21:36:10Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": { "_tag": "TextOutput", "text": "Drawer update one." }
                }),
            },
            TranscriptEventView {
                sequence: 12,
                attempt_id: "att-run-drawer-live-1".to_owned(),
                received_at: "2026-12-08T21:36:12Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": { "_tag": "TextOutput", "text": "Drawer update two." }
                }),
            },
        ];
        rt.state.apply_backend_event(
            usine_rune_core::commands::BackendEvent::RunLoaded {
                detail: tail_away,
                append_tail: true,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut tx,
        );
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let drawer = rt.state.run_drawer.as_ref().expect("drawer");
        assert_eq!(drawer.unread_count, 2);
        assert!(collect_text(&rt).iter().any(|t| t == "2 new updates"));

        // Clicking the pill resets at_bottom = true, unread_count = 0, and hides the pill.
        let scroll_h_with_pill = rt
            .presented("run-drawer-transcript-scroll")
            .expect("drawer scroll rect with pill")
            .0[3];
        click(&mut rt, "drawer-transcript-new-updates");
        let drawer = rt.state.run_drawer.as_ref().expect("drawer");
        assert!(drawer.at_bottom);
        assert_eq!(drawer.unread_count, 0);
        assert!(rt.find("drawer-transcript-new-updates").is_none());
        let scroll_h_without_pill = rt
            .presented("run-drawer-transcript-scroll")
            .expect("drawer scroll rect without pill")
            .0[3];
        assert!(
            (scroll_h_with_pill - scroll_h_without_pill).abs() < 0.5,
            "drawer updates overlay pill must not resize scroll viewport ({scroll_h_with_pill} vs {scroll_h_without_pill})"
        );
    }

    #[test]
    fn live_result_tab_latest_message_renders_framed_code_block_within_drawer_bounds() {
        let mut detail = sample_detail("run-code-frame", "Running");
        detail.transcript = vec![TranscriptEventView {
            sequence: 1,
            attempt_id: "att-run-code-frame-1".to_owned(),
            received_at: "2026-12-08T21:31:00Z".to_owned(),
            direction: "outbound".to_owned(),
            target: None,
            operator: None,
            payload: json!({
                "_tag": "SessionEvent",
                "event": {
                    "_tag": "TextOutput",
                    "session": { "_tag": "ParentSession", "id": "p1", "agent": "coding-agent" },
                    "text": "Updated reducer:\n\n```rust\nmerged.dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);\n```"
                }
            }),
        }];

        let mut state = AppState::new(PathBuf::from("/tmp/usine-drawer-code"), None);
        state.server.phase = usine_rune_core::commands::ServerPhase::Ready;
        state.route = Route::Overview;
        state.open_run_drawer("run-code-frame".to_owned());
        state.active_run = Some(RunState::from_detail(detail));

        let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let drawer_rect = rt.presented("run-drawer").expect("run-drawer rect").0;
        let frame_rect = rt
            .presented("md-code-header-0")
            .expect("code frame header in RunDrawer Result tab")
            .0;
        assert!(
            rt.find("md-code-copy-0").is_some(),
            "code frame must expose Copy button"
        );
        assert!(
            collect_text(&rt).iter().any(|t| t == "rust"),
            "code frame header must display the fence language"
        );
        assert!(
            frame_rect[0] + frame_rect[2] <= drawer_rect[0] + drawer_rect[2] + 0.5,
            "code frame right edge ({}) must stay inside drawer right edge ({})",
            frame_rect[0] + frame_rect[2],
            drawer_rect[0] + drawer_rect[2]
        );
    }
}
