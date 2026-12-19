//! Floating non-modal `RunDrawer` overlay (`Result`, `Transcript`, `Prompt`, `Trigger`, and
//! supervisor `Steer` footer).

use rune::{Color, Cursor, El, ScrollSpec, Spring, SpringPair, Transition, Tx, col, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, ScrollBar, TextArea};
use usine_rune_core::api::types::{ConversationAnchorPayload, RunDetailView};
use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin};

use crate::state::{
    AppState, Route, RunDrawerState, RunDrawerTab, RunState, day_time_label, full_time_label,
};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    item_mark_el, loading_skeleton_panel, usine_mark_running_el, with_raised_shadow,
};
use crate::ui::run::parts::{
    ResolvedTaskHeading, RunTarget, contextual_actions_el, duration_fact_el, edit_and_retry_el,
    event_document_el, latest_run_message_el, personal_token_badge_el, provider_retry_banner_el,
    resolve_run_task_heading, result_message_el, run_issues_strip_el, run_item_ref_el,
    run_markdown_el, run_summary_el, run_verdict_el, run_who_el, short_loop_name, usage_fact_el,
    verdict_for_run,
};
use crate::ui::transcript::{
    ConversationParams, conversation_view, current_activity_el, reader_document_for,
    session_composer_view, update_navigation_el,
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
        _ => loading_drawer_card(run_state.and_then(|r| r.preview.as_deref()), theme),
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
            .border(1.0, theme.colors.border_overlay)
            // Children lay out inside the border, so a filled child can't paint over it.
            .border_layout()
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

fn loading_drawer_card(preview: Option<&str>, theme: &UsineTheme) -> El {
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
                .shrink()
                .min_w(0.0)
                .child(usine_mark_running_el(14.0, theme))
                .child(
                    text(preview.unwrap_or("Loading run…").to_owned())
                        .wrap()
                        .shrink()
                        .min_w(0.0)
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
                    "Loading transcript…",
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
        facts = facts.child(personal_token_badge_el(
            pt,
            "run-drawer-personal-token",
            theme,
        ));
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
        header = header.child(
            col()
                .key("run-drawer-actions")
                .w_full()
                .gap(8.0)
                .child(actions.bar.w_full())
                .children(actions.details),
        );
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

    let supervisor_unblocked = state
        .conversation_status
        .as_ref()
        .is_none_or(|st| st.refusal.is_none());
    if state.shows_conversations()
        && let Some(project) = state.project_for_repository(&run.repository)
    {
        if let Some(reason) =
            crate::ui::conversations::composer::read_only_reason(state, Some(&project))
        {
            card = card.child(
                text(reason)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .wrap()
                    .w_full()
                    .px(16.0)
                    .py(10.0),
            );
        } else if supervisor_unblocked {
            let item_number = task_heading.as_ref().map(|t| t.number);
            card = card.child(steer_footer(drawer, detail, &project, item_number, theme));
        }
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

fn clickable_task_heading(task: &ResolvedTaskHeading, state: &AppState, theme: &UsineTheme) -> El {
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
        .child(item_mark_el(
            &task.kind,
            &task.state,
            task.number,
            None,
            theme,
        ))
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
    } else if run.state == "Running" && run.upgrade_wait.is_none() && run.machine_wait.is_none() {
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

    let selection = super::detail::resolve_effective_selection(run_state, &document);
    let composer = session_composer_view(run_state, &document, &selection, theme);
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
                .children(composer.map(|input| input.px(18.0).py(12.0)))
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
    let md = run_markdown_el(
        task,
        repository,
        state,
        "run-drawer-prompt-md",
        false,
        theme,
    );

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

    use crate::state::Composer;
    use crate::ui::conversations::attachments::with_files;
    let empty_draft = !drawer.steer_files.can_send(&drawer.steer_input.text);
    let target = Composer::Steer(drawer.run_id.clone());
    let paste = target.clone();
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
        .on_input_paste(move |s, content, tx| paste.paste(s, content, tx))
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
        .corners([0.0, 0.0, 11.0, 11.0])
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .child(with_files(
            composer,
            target,
            &drawer.steer_files,
            sending,
            theme,
        ))
        .child(crate::ui::transcript::composer::shortcut_hint(theme))
}

fn submit_drawer_steer(
    state: &mut AppState,
    project: &str,
    run_id: &str,
    loop_name: &str,
    repository: &str,
    item_number: Option<u64>,
) {
    if !state.can_converse(Some(project)) {
        return;
    }
    let Some(drawer) = state.run_drawer.as_mut() else {
        return;
    };
    if drawer.steer_sending {
        return;
    }
    let draft = drawer.steer_input.text.trim().to_owned();
    if !drawer.steer_files.can_send(&draft) {
        return;
    }
    let uploads = drawer.steer_files.files.clone();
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
        uploads,
        origin: ConversationCreateOrigin::RunDrawer,
    });
}

#[cfg(test)]
mod tests;
