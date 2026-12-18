//! Conversation thread timeline view (facts header, interleaved turns/activity/permission cards,
//! turn state footers, auto-scroll, and pinned Jump-to-latest overlay).

use std::borrow::Cow;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::rc::Rc;

use rune::{Color, Cursor, El, GrowthSpec, ScrollSpec, Tx, col, el, icon, memo, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, ScrollBar};
use usine_rune_core::api::types::{
    ConversationView, OperatorView, RequestStateView, TurnStateView,
};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::conversations::{
    ActivityStep, ConversationTurn, TurnPrompt, build_conversation_timeline, failure_reason,
};
use usine_rune_core::references::ReferenceScope;
use usine_rune_core::transcript::ToolState;

use crate::state::{AppState, DisclosureState, day_time_label, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    loading_skeleton_panel, state_dot, usine_mark_running_el, with_raised_shadow,
};
use crate::ui::conversations::{
    composer, permission, scope_display_name, scope_mark_el, scope_repository,
};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::markdown::{sanitize_key_segment, usine_markdown_el};
use crate::ui::transcript::burst::tool_burst_el;
use crate::ui::transcript::tool::DisclosureScope;

/// Loading placeholder rendered while fetching an individual conversation thread.
pub fn loading_thread_view(
    conversation_id: &str,
    in_panel: bool,
    header_controls: Option<El>,
    theme: &UsineTheme,
) -> El {
    let mut left = row().gap(8.0).center_y().grow(1.0).shrink().min_w(0.0);
    if in_panel {
        left = left.child(back_to_inbox_button(theme));
    }
    left = left
        .child(usine_mark_running_el(14.0, theme))
        .child(
            text("Loading conversation…")
                .font(theme.heading_lg())
                .color(theme.colors.text),
        );

    let mut header = row()
        .w_full()
        .min_h(52.0)
        .px(18.0)
        .py(11.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(left);
    if let Some(ctrl) = header_controls {
        header = header.child(ctrl);
    }

    col()
        .key(format!(
            "{}-conv-loading-{}",
            if in_panel { "panel" } else { "page" },
            sanitize_key_segment(conversation_id)
        ))
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .h_full()
        .min_h(0.0)
        .child(header)
        .child(
            col()
                .w_full()
                .grow(1.0)
                .padding(20.0)
                .child(loading_skeleton_panel(
                    "Loading conversation…",
                    "Fetching messages, supervisor turns, and permission requests.",
                    4,
                    theme,
                )),
        )
}

/// Renders one loaded conversation thread (shared by `Route::Conversations` and `ConversationPanel`).
pub fn thread_view(
    state: &AppState,
    conv: &ConversationView,
    in_panel: bool,
    header_controls: Option<El>,
    theme: &UsineTheme,
) -> El {
    let project_scope = conv.conversation.project_scope();
    let repo_scope = scope_repository(state, project_scope);
    let safe_cid = sanitize_key_segment(&conv.conversation.id);
    let prefix = if in_panel { "panel" } else { "page" };
    let scroll_key = format!("{prefix}-conv-scroll-{safe_cid}");

    let pending = state
        .conversation_ui
        .posting_pending
        .get(&conv.conversation.id);

    let conv_events = state
        .conversation_events
        .get(&conv.conversation.id)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let turns = build_conversation_timeline(
        conv,
        conv_events,
        state.server.member_login.as_deref(),
        pending,
    );

    let running_turn_id = conv
        .turns
        .iter()
        .rev()
        .find(|t| t.parsed_state().is_running())
        .map(|t| t.id.as_str());

    let header = thread_header(state, conv, in_panel, header_controls, theme);

    let feed = if turns.is_empty() {
        col()
            .key(format!("{prefix}-conv-feed-{safe_cid}"))
            .w_full()
            .max_w(760.0)
            .self_center()
            .px(18.0)
            .py(18.0)
            .gap(20.0)
            .child(
                text("No messages yet")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.subtext0),
            )
    } else {
        // Pre-bind active tool clocks during `view()` (before `live_clocks.end_frame()`) so lazy
        // or memoized virtualized turns never lose their `LiveText` handles across commits.
        prebind_turn_live_clocks(state, &turns, prefix);

        let feed_version = conversation_feed_version(
            state,
            conv,
            &turns,
            conv_events.len(),
            pending.is_some(),
            in_panel,
        );
        let turns = Rc::new(turns);
        let turns_count = turns.len();
        let turns_for_key = Rc::clone(&turns);
        let turns_for_build = Rc::clone(&turns);
        let conv_id = conv.conversation.id.clone();
        let project_scope_owned = project_scope.map(ToOwned::to_owned);
        let repo_scope_owned = repo_scope.map(ToOwned::to_owned);
        let safe_cid_build = safe_cid.clone();

        let mut feed_list = col()
            .key(format!("{prefix}-conv-feed-{safe_cid}"))
            .w_full()
            .max_w(760.0)
            .self_center()
            .px(18.0)
            .py(18.0)
            .gap(20.0)
            .growth(GrowthSpec::default())
            .instant_changes()
            .virtual_rows_version(feed_version);
        if pending.is_none() {
            feed_list = feed_list.virtual_rows_append_only();
        }
        feed_list.virtual_rows(
                turns_count,
                120.0,
                move |_: &AppState, i| {
                    turns_for_key
                        .get(i)
                        .map(|t| {
                            Cow::Owned(format!("conv-turn-{}", sanitize_key_segment(&t.turn_id)))
                        })
                        .unwrap_or_else(|| Cow::Owned(format!("conv-turn-missing-{i}")))
                },
                move |s: &AppState, i| {
                    let Some(turn) = turns_for_build.get(i) else {
                        return el().w_full().h(120.0);
                    };
                    let safe_tid = sanitize_key_segment(&turn.turn_id);
                    let rev = turn_memo_version(
                        s,
                        &conv_id,
                        turn,
                        project_scope_owned.as_deref(),
                        repo_scope_owned.as_deref(),
                        prefix,
                    );
                    let memo_id = format!("{prefix}-{safe_cid_build}-conv-turn-{safe_tid}");
                    memo(memo_id, rev, || {
                        render_turn(
                            s,
                            &conv_id,
                            turn,
                            project_scope_owned.as_deref(),
                            repo_scope_owned.as_deref(),
                            in_panel,
                            &s.theme,
                        )
                    })
                },
            )
    };

    let scroll = col()
        .key(scroll_key.clone())
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: true })
        .scroll_anchor()
        .on_at_bottom_if(|s: &mut AppState, at_bottom| {
            let prev_at = s.conversation_ui.at_bottom;
            let prev_unread = s.conversation_ui.unread_updates;
            s.conversation_ui.at_bottom = at_bottom;
            if at_bottom {
                s.conversation_ui.unread_updates = 0;
            }
            prev_at != s.conversation_ui.at_bottom || prev_unread != s.conversation_ui.unread_updates
        })
        .child(feed)
        .scroll_bar(&theme.kit);

    let mut scroll_wrap = col()
        .key(format!("{prefix}-conv-viewport-{safe_cid}"))
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(scroll);

    if !state.conversation_ui.at_bottom {
        scroll_wrap = scroll_wrap.child(jump_to_latest_pill(
            scroll_key,
            state.conversation_ui.unread_updates,
            in_panel,
            theme,
        ));
    }

    let mut root = col()
        .key(format!("{prefix}-conv-thread-{safe_cid}"))
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .h_full()
        .min_h(0.0)
        .child(header)
        .child(scroll_wrap);

    if let Some(footer) =
        composer::thread_composer_footer(state, conv, running_turn_id, in_panel, theme)
    {
        root = root.child(footer);
    }

    root
}

fn thread_header(
    state: &AppState,
    conv: &ConversationView,
    in_panel: bool,
    header_controls: Option<El>,
    theme: &UsineTheme,
) -> El {
    let project_scope = conv.conversation.project_scope();
    let scope_name = scope_display_name(state, project_scope);

    let mut title_left = row().gap(8.0).center_y().grow(1.0).shrink().min_w(0.0);
    if in_panel {
        title_left = title_left.child(back_to_inbox_button(theme));
    }
    title_left = title_left.child(
        text(conv.conversation.title.clone())
            .font(theme.heading_lg())
            .color(theme.colors.text)
            .truncate()
            .grow(1.0)
            .shrink()
            .min_w(0.0),
    );

    let mut top_row = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .justify_between()
        .child(title_left);
    if let Some(ctrl) = header_controls {
        top_row = top_row.child(ctrl);
    }

    let mut facts = row()
        .w_full()
        .gap(12.0)
        .center_y()
        .flex_wrap()
        .child(
            row()
                .gap(5.0)
                .center_y()
                .child(scope_mark_el(state, project_scope, 14.0, theme))
                .child(
                    text(scope_name)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                ),
        )
        .child(
            row()
                .gap(4.0)
                .center_y()
                .child(
                    icon(&icons::USER, 12.0)
                        .color(theme.colors.overlay0)
                        .a11y_hidden(),
                )
                .child(
                    text(conv.conversation.created_by.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                ),
        )
        .child(
            text(day_time_label(&conv.conversation.created_at))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(full_time_label(&conv.conversation.created_at)),
        );

    if let (Some(kind), Some(reference)) = (
        conv.conversation.anchor_kind(),
        conv.conversation.anchor_reference(),
    ) {
        let short_ref = short_anchor_reference(reference);
        let mut badge = row()
            .key(format!(
                "conv-anchor-{}",
                sanitize_key_segment(reference)
            ))
            .h(20.0)
            .px(7.0)
            .gap(4.0)
            .center_y()
            .radius(999.0)
            .fill(theme.colors.surface0.alpha(0.55))
            .border(1.0, theme.colors.border_input)
            .help(format!("{kind} {reference}"))
            .child(icon(&icons::LINK, 11.0).color(theme.colors.subtext0).a11y_hidden())
            .child(
                text(format!("{kind} {short_ref}"))
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext1),
            );
        if kind == "run" {
            let run_id = reference.to_owned();
            badge = badge
                .hover(theme.colors.surface0)
                .cursor(Cursor::Pointer)
                .on_press(move |s: &mut AppState| {
                    s.open_run_drawer(run_id.clone());
                });
        }
        facts = facts.child(badge);
    }

    col()
        .key(format!(
            "{}-conv-header-{}",
            if in_panel { "panel" } else { "page" },
            sanitize_key_segment(&conv.conversation.id)
        ))
        .w_full()
        .shrink_by(0.0)
        .px(18.0)
        .py(12.0)
        .gap(6.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(top_row)
        .child(facts)
}

/// Truncates an anchor reference to 8 Unicode scalar values + `"…"` when longer than 12 chars.
pub(crate) fn short_anchor_reference(reference: &str) -> String {
    if reference.chars().count() > 12 {
        let prefix: String = reference.chars().take(8).collect();
        format!("{prefix}…")
    } else {
        reference.to_owned()
    }
}

fn back_to_inbox_button(theme: &UsineTheme) -> El {
    IconButton::new(&icons::ARROW_LEFT)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Back to conversations")
        .help("Back to conversations")
        .on_press(|s: &mut AppState| {
            s.return_panel_to_inbox();
        })
        .build(&theme.kit)
        .key("panel-thread-back")
}

fn prebind_turn_live_clocks(state: &AppState, turns: &[ConversationTurn], prefix: &str) {
    for turn in turns {
        for step in &turn.activity {
            if let ActivityStep::ToolGroup(group) = step {
                let safe_group = sanitize_key_segment(&group.key);
                let burst_key = format!("{prefix}-conv-{safe_group}");
                let open =
                    DisclosureScope::Conversation.get(state, &burst_key) != DisclosureState::Closed;
                if !open {
                    if let Some(running_tool) =
                        group.calls.iter().rev().find(|t| t.state.is_running())
                    {
                        let since = running_tool
                            .start
                            .as_ref()
                            .map(|s| s.received_at.as_str())
                            .filter(|s| !s.is_empty())
                            .unwrap_or(running_tool.received_at.as_str());
                        if !since.is_empty() {
                            let _ = state.live_clocks.bind(
                                format!("burst-elapsed-{burst_key}"),
                                since,
                                LiveClockKind::ToolElapsed,
                                state.deterministic_now_ms,
                            );
                        }
                    }
                } else {
                    for tool in &group.calls {
                        if tool.state.is_running() {
                            let since = tool
                                .start
                                .as_ref()
                                .map(|s| s.received_at.as_str())
                                .filter(|s| !s.is_empty())
                                .unwrap_or(tool.received_at.as_str());
                            if !since.is_empty() {
                                let _ = state.live_clocks.bind(
                                    format!("tool-elapsed-{}", tool.key),
                                    since,
                                    LiveClockKind::ToolElapsed,
                                    state.deterministic_now_ms,
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

fn text_fingerprint(raw: &str) -> (usize, &[u8], &[u8]) {
    let bytes = raw.as_bytes();
    let head = &bytes[..bytes.len().min(16)];
    let tail = &bytes[bytes.len().saturating_sub(16)..];
    (bytes.len(), head, tail)
}

fn tool_state_tag(state: &ToolState) -> u8 {
    match state {
        ToolState::Running => 0,
        ToolState::Finished { .. } => 1,
        ToolState::Error { .. } => 2,
        ToolState::Stopped => 3,
    }
}

fn disclosure_tag(state: DisclosureState) -> u8 {
    match state {
        DisclosureState::Closed => 0,
        DisclosureState::Open => 1,
        DisclosureState::Raw => 2,
    }
}

fn conversation_feed_version(
    state: &AppState,
    conv: &ConversationView,
    turns: &[ConversationTurn],
    event_count: usize,
    has_pending: bool,
    in_panel: bool,
) -> u64 {
    let mut hasher = DefaultHasher::new();
    conv.conversation.id.hash(&mut hasher);
    in_panel.hash(&mut hasher);
    turns.first().map(|t| t.turn_id.as_str()).hash(&mut hasher);
    has_pending.hash(&mut hasher);
    if has_pending {
        turns.last().map(|t| t.turn_id.as_str()).hash(&mut hasher);
    }
    event_count.hash(&mut hasher);
    conv.requests.len().hash(&mut hasher);
    state.conversation_ui.disclosures.len().hash(&mut hasher);
    let mut disc_xor = 0u64;
    for (k, v) in &state.conversation_ui.disclosures {
        let mut entry_h = DefaultHasher::new();
        k.hash(&mut entry_h);
        disclosure_tag(*v).hash(&mut entry_h);
        disc_xor ^= entry_h.finish();
    }
    disc_xor.hash(&mut hasher);
    state.conversation_ui.answering_requests.len().hash(&mut hasher);
    state.conversation_ui.request_errors.len().hash(&mut hasher);
    state.conversation_ui.confirm_cancel_turn.hash(&mut hasher);
    state.conversation_ui.canceling_turns.len().hash(&mut hasher);
    hasher.finish()
}

fn turn_memo_version(
    state: &AppState,
    conversation_id: &str,
    turn: &ConversationTurn,
    project_scope: Option<&str>,
    repo_scope: Option<&str>,
    prefix: &str,
) -> u64 {
    let mut hasher = DefaultHasher::new();
    conversation_id.hash(&mut hasher);
    prefix.hash(&mut hasher);
    project_scope.hash(&mut hasher);
    repo_scope.hash(&mut hasher);
    state.capabilities_revision.hash(&mut hasher);
    state
        .shows_view(OperatorView::Configuration)
        .hash(&mut hasher);
    state.projects.len().hash(&mut hasher);
    state.projects_full.len().hash(&mut hasher);
    state.configuration.is_some().hash(&mut hasher);

    turn.turn_id.hash(&mut hasher);
    turn.message_sequence.hash(&mut hasher);
    turn.queued_at.hash(&mut hasher);
    turn.optimistic.hash(&mut hasher);
    turn.queued_after_earlier.hash(&mut hasher);
    (state.conversation_ui.confirm_cancel_turn.as_deref() == Some(turn.turn_id.as_str()))
        .hash(&mut hasher);
    state
        .conversation_ui
        .canceling_turns
        .contains(&turn.turn_id)
        .hash(&mut hasher);

    if let Some(prompt) = &turn.prompt {
        match prompt {
            TurnPrompt::Member {
                author,
                own,
                body,
                markdown,
                created_at,
                ..
            } => {
                0u8.hash(&mut hasher);
                author.hash(&mut hasher);
                own.hash(&mut hasher);
                created_at.hash(&mut hasher);
                text_fingerprint(body).hash(&mut hasher);
                markdown.as_deref().map(text_fingerprint).hash(&mut hasher);
            }
            TurnPrompt::Outcomes {
                body,
                markdown,
                created_at,
                ..
            } => {
                1u8.hash(&mut hasher);
                created_at.hash(&mut hasher);
                text_fingerprint(body).hash(&mut hasher);
                markdown.as_deref().map(text_fingerprint).hash(&mut hasher);
            }
        }
    }

    match &turn.state {
        TurnStateView::Queued => 0u8.hash(&mut hasher),
        TurnStateView::Running { .. } => 1u8.hash(&mut hasher),
        TurnStateView::Succeeded { .. } => 2u8.hash(&mut hasher),
        TurnStateView::Failed { failure, .. } => {
            3u8.hash(&mut hasher);
            text_fingerprint(&failure_reason(failure)).hash(&mut hasher);
        }
        TurnStateView::Canceled { by, .. } => {
            4u8.hash(&mut hasher);
            by.hash(&mut hasher);
        }
        TurnStateView::Unknown(raw) => {
            5u8.hash(&mut hasher);
            raw.hash(&mut hasher);
        }
    }

    turn.activity.len().hash(&mut hasher);
    for step in &turn.activity {
        match step {
            ActivityStep::Text { key, body } => {
                0u8.hash(&mut hasher);
                key.hash(&mut hasher);
                text_fingerprint(body).hash(&mut hasher);
            }
            ActivityStep::ToolGroup(group) => {
                1u8.hash(&mut hasher);
                group.key.hash(&mut hasher);
                let safe_group = sanitize_key_segment(&group.key);
                let burst_key = format!("{prefix}-conv-{safe_group}");
                disclosure_tag(DisclosureScope::Conversation.get(state, &burst_key))
                    .hash(&mut hasher);
                group.calls.len().hash(&mut hasher);
                for call in &group.calls {
                    call.key.hash(&mut hasher);
                    call.latest_sequence.hash(&mut hasher);
                    tool_state_tag(&call.state).hash(&mut hasher);
                    disclosure_tag(DisclosureScope::Conversation.get(state, &call.key))
                        .hash(&mut hasher);
                }
            }
            ActivityStep::Request(req) => {
                2u8.hash(&mut hasher);
                req.id.hash(&mut hasher);
                req.project.hash(&mut hasher);
                req.summary.hash(&mut hasher);
                req.target.hash(&mut hasher);
                req.answerable.hash(&mut hasher);
                req.grantable.hash(&mut hasher);
                match req.parsed_state() {
                    RequestStateView::Waiting => 0u8.hash(&mut hasher),
                    RequestStateView::Allowed { .. } => 1u8.hash(&mut hasher),
                    RequestStateView::Ran { result, .. } => {
                        2u8.hash(&mut hasher);
                        text_fingerprint(&result).hash(&mut hasher);
                    }
                    RequestStateView::Failed { error, .. } => {
                        3u8.hash(&mut hasher);
                        text_fingerprint(&error).hash(&mut hasher);
                    }
                    RequestStateView::Denied { .. } => 4u8.hash(&mut hasher),
                    RequestStateView::Interrupted { .. } => 5u8.hash(&mut hasher),
                    RequestStateView::Unknown(raw) => {
                        6u8.hash(&mut hasher);
                        raw.hash(&mut hasher);
                    }
                }
                let safe_id = sanitize_key_segment(&req.id);
                disclosure_tag(
                    DisclosureScope::Conversation.get(state, &format!("perm-args:{safe_id}")),
                )
                .hash(&mut hasher);
                disclosure_tag(
                    DisclosureScope::Conversation.get(state, &format!("perm-result:{safe_id}")),
                )
                .hash(&mut hasher);
                state
                    .conversation_ui
                    .answering_requests
                    .contains(&req.id)
                    .hash(&mut hasher);
                state
                    .conversation_ui
                    .request_errors
                    .get(&req.id)
                    .hash(&mut hasher);
            }
        }
    }

    if let Some(reply) = &turn.reply {
        true.hash(&mut hasher);
        reply.created_at.hash(&mut hasher);
        reply.sources.len().hash(&mut hasher);
        text_fingerprint(&reply.body).hash(&mut hasher);
        reply
            .markdown
            .as_deref()
            .map(text_fingerprint)
            .hash(&mut hasher);
    } else {
        false.hash(&mut hasher);
    }

    hasher.finish()
}

fn render_turn(
    state: &AppState,
    conversation_id: &str,
    turn: &ConversationTurn,
    project_scope: Option<&str>,
    repo_scope: Option<&str>,
    in_panel: bool,
    theme: &UsineTheme,
) -> El {
    let prefix = if in_panel { "panel" } else { "page" };
    let safe_tid = sanitize_key_segment(&turn.turn_id);
    let mut turn_col = col().w_full().gap(12.0);

    let prompt_scope = ReferenceScope {
        project: project_scope,
        repository: repo_scope,
        sources: &[],
    };

    if let Some(prompt) = &turn.prompt {
        turn_col = turn_col.child(render_prompt(
            state,
            prompt,
            prompt_scope,
            turn.optimistic,
            &format!("{prefix}-prompt-{safe_tid}"),
            theme,
        ));
    }

    if !turn.optimistic {
        let has_supervisor_body = !turn.activity.is_empty()
            || turn.reply.is_some()
            || matches!(
                turn.state,
                TurnStateView::Queued
                    | TurnStateView::Running { .. }
                    | TurnStateView::Failed { .. }
                    | TurnStateView::Canceled { .. }
            );
        if has_supervisor_body {
            turn_col = turn_col.child(render_supervisor_section(
                state,
                conversation_id,
                turn,
                project_scope,
                repo_scope,
                prefix,
                &safe_tid,
                theme,
            ));
        }
    }

    turn_col
}

fn render_prompt(
    state: &AppState,
    prompt: &TurnPrompt,
    scope: ReferenceScope<'_>,
    optimistic: bool,
    key_prefix: &str,
    theme: &UsineTheme,
) -> El {
    match prompt {
        TurnPrompt::Member {
            author,
            own,
            body,
            markdown,
            created_at,
            ..
        } => {
            let content = if let Some(md) = markdown {
                usine_markdown_el(md, scope, state, &format!("{key_prefix}-md"), false, false, theme)
            } else {
                text(body.clone())
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text)
                    .selectable(true)
                    .wrap()
            };

            let speaker_row = row()
                .gap(6.0)
                .center_y()
                .child(
                    text(author.clone())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext1),
                )
                .children((!created_at.is_empty() && !optimistic).then(|| {
                    text(day_time_label(created_at))
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0)
                        .help(full_time_label(created_at))
                }));

            let bubble_fill = if *own {
                theme.colors.surface0.alpha(0.68)
            } else {
                theme.colors.mantle
            };

            let mut bubble_col = col()
                .max_w(560.0)
                .gap(4.0)
                .child(speaker_row)
                .child(
                    col()
                        .px(14.0)
                        .py(10.0)
                        .radius(12.0)
                        .fill(bubble_fill)
                        .border(1.0, theme.colors.border_subtle)
                        .child(content),
                );

            if *own {
                bubble_col = bubble_col.items_end();
            }
            if optimistic {
                bubble_col = bubble_col.opacity(0.60).child(
                    text("Not sent")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                );
            }

            let mut outer = row().key(key_prefix.to_owned()).w_full();
            if *own {
                outer = outer.justify_end();
            }
            outer.child(bubble_col)
        }
        TurnPrompt::Outcomes {
            body,
            markdown,
            created_at,
            ..
        } => {
            let content = if let Some(md) = markdown {
                usine_markdown_el(md, scope, state, &format!("{key_prefix}-out"), false, true, theme)
            } else {
                text(body.clone())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .selectable(true)
                    .wrap()
            };

            col()
                .key(key_prefix.to_owned())
                .w_full()
                .px(12.0)
                .py(10.0)
                .gap(6.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.surface0.alpha(0.28))
                .border(1.0, theme.colors.border_subtle)
                .child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .child(
                            text("usine")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        )
                        .children((!created_at.is_empty()).then(|| {
                            text(day_time_label(created_at))
                                .font(theme.mono_sm())
                                .color(theme.colors.overlay0)
                                .help(full_time_label(created_at))
                        })),
                )
                .child(content)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn render_supervisor_section(
    state: &AppState,
    conversation_id: &str,
    turn: &ConversationTurn,
    project_scope: Option<&str>,
    repo_scope: Option<&str>,
    prefix: &str,
    safe_tid: &str,
    theme: &UsineTheme,
) -> El {
    let timestamp = turn
        .reply
        .as_ref()
        .map(|r| r.created_at.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(turn.queued_at.as_str());

    let speaker_header = row()
        .gap(8.0)
        .center_y()
        .child(
            text("Supervisor")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.mauve),
        )
        .children((!timestamp.is_empty()).then(|| {
            text(day_time_label(timestamp))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(full_time_label(timestamp))
        }));

    let mut section = col()
        .key(format!("{prefix}-sup-{safe_tid}"))
        .w_full()
        .gap(10.0)
        .child(speaker_header);

    let step_scope = ReferenceScope {
        project: project_scope,
        repository: repo_scope,
        sources: turn
            .reply
            .as_ref()
            .map(|r| r.sources.as_slice())
            .unwrap_or(&[]),
    };

    for step in &turn.activity {
        match step {
            ActivityStep::Text { key, body } => {
                let safe_step = sanitize_key_segment(key);
                section = section.child(usine_markdown_el(
                    body,
                    step_scope,
                    state,
                    &format!("{prefix}-step-{safe_step}"),
                    false,
                    true,
                    theme,
                ));
            }
            ActivityStep::ToolGroup(group) => {
                let safe_group = sanitize_key_segment(&group.key);
                let burst_key = format!("{prefix}-conv-{safe_group}");
                section = section.child(tool_burst_el(
                    &burst_key,
                    &group.calls,
                    None,
                    DisclosureScope::Conversation,
                    state,
                    theme,
                ));
            }
            ActivityStep::Request(req) => {
                section = section.child(permission::permission_request_card(req, state, theme));
            }
        }
    }

    if let Some(reply) = &turn.reply {
        let reply_scope = ReferenceScope {
            project: project_scope,
            repository: repo_scope,
            sources: &reply.sources,
        };
        let reply_el = if let Some(md) = &reply.markdown {
            usine_markdown_el(
                md,
                reply_scope,
                state,
                &format!("{prefix}-reply-{safe_tid}"),
                false,
                false,
                theme,
            )
        } else {
            text(reply.body.clone())
                .font(theme.kit.ty.ui)
                .color(theme.colors.text)
                .selectable(true)
                .wrap()
        };
        section = section.child(reply_el);
    }

    if let Some(state_footer) =
        render_turn_state_footer(state, conversation_id, turn, safe_tid, theme)
    {
        section = section.child(state_footer);
    }

    section
}

fn render_turn_state_footer(
    state: &AppState,
    conversation_id: &str,
    turn: &ConversationTurn,
    safe_tid: &str,
    theme: &UsineTheme,
) -> Option<El> {
    match &turn.state {
        TurnStateView::Queued => {
            let label = if turn.queued_after_earlier {
                "Queued after the turn before it"
            } else {
                "Queued"
            };
            let confirming =
                state.conversation_ui.confirm_cancel_turn.as_deref() == Some(turn.turn_id.as_str());
            let canceling = state.conversation_ui.canceling_turns.contains(&turn.turn_id);

            let mut line = row()
                .key(format!("turn-queued-{safe_tid}"))
                .w_full()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(state_dot("Queued", theme))
                .child(
                    text(label)
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                );

            if confirming {
                let cid = conversation_id.to_owned();
                let tid = turn.turn_id.clone();
                let keep_btn = Button::new("Keep queued")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .disabled(canceling)
                    .on_press(|s: &mut AppState| {
                        s.conversation_ui.confirm_cancel_turn = None;
                    })
                    .build(&theme.kit)
                    .key(format!("turn-keep-queued-{safe_tid}"));

                let mut confirm_btn = Button::new(if canceling {
                    "Canceling…"
                } else {
                    "Confirm cancel"
                })
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Small)
                .disabled(canceling);
                if !canceling {
                    confirm_btn = confirm_btn.on_press(move |s: &mut AppState| {
                        s.conversation_ui.confirm_cancel_turn = None;
                        s.conversation_ui.cancel_errors.remove(&tid);
                        s.conversation_ui.canceling_turns.insert(tid.clone());
                        s.send(AppCommand::CancelConversationTurn {
                            conversation_id: cid.clone(),
                            turn_id: tid.clone(),
                        });
                    });
                }

                line = line.child(keep_btn).child(
                    confirm_btn
                        .build(&theme.kit)
                        .key(format!("turn-confirm-cancel-{safe_tid}")),
                );
            } else {
                let tid = turn.turn_id.clone();
                let cancel_btn = Button::new(if canceling {
                    "Canceling…"
                } else {
                    "Cancel turn"
                })
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(canceling)
                .on_press(move |s: &mut AppState| {
                    s.conversation_ui.confirm_cancel_turn = Some(tid.clone());
                })
                .build(&theme.kit)
                .key(format!("turn-cancel-{safe_tid}"));
                line = line.child(cancel_btn);
            }

            Some(line)
        }
        TurnStateView::Running { .. } => Some(
            row()
                .key(format!("turn-running-{safe_tid}"))
                .gap(6.0)
                .center_y()
                .child(usine_mark_running_el(12.0, theme))
                .child(
                    text("Running")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_active),
                ),
        ),
        TurnStateView::Failed { failure, .. } => {
            let reason = failure_reason(failure);
            Some(
                col()
                    .key(format!("turn-failed-{safe_tid}"))
                    .w_full()
                    .px(12.0)
                    .py(10.0)
                    .gap(4.0)
                    .radius(theme.kit.radius.sm)
                    .fill(theme.colors.run_failed.alpha(0.08))
                    .border(1.0, theme.colors.run_failed.alpha(0.30))
                    .child(
                        row()
                            .gap(6.0)
                            .center_y()
                            .child(state_dot("Failed", theme))
                            .child(
                                text("Failed")
                                    .font(theme.kit.ty.small_medium)
                                    .color(theme.colors.run_failed),
                            ),
                    )
                    .children((!reason.trim().is_empty()).then(|| {
                        text(reason)
                            .font(theme.kit.ty.small)
                            .color(theme.colors.run_failed)
                            .selectable(true)
                            .wrap()
                            .w_full()
                    })),
            )
        }
        TurnStateView::Canceled { by, .. } => Some(
            text(format!("Canceled by {by}"))
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        ),
        TurnStateView::Succeeded { .. } | TurnStateView::Unknown(_) => None,
    }
}

fn jump_to_latest_pill(
    scroll_key: String,
    unread_updates: usize,
    in_panel: bool,
    theme: &UsineTheme,
) -> El {
    let has_new = unread_updates > 0;
    let label = if unread_updates == 1 {
        "1 new update".to_owned()
    } else if unread_updates > 1 {
        format!("{unread_updates} new updates")
    } else {
        "Jump to latest".to_owned()
    };

    let (fill, border, hover, ink): (Color, Color, Color, Color) = if has_new {
        (
            theme.colors.mauve.alpha(0.22),
            theme.colors.mauve.alpha(0.50),
            theme.colors.mauve.alpha(0.32),
            theme.colors.mauve,
        )
    } else {
        (
            theme.colors.surface0.alpha(0.92),
            theme.colors.border_strong,
            theme.colors.surface1,
            theme.colors.text,
        )
    };

    let pill = row()
        .key(if in_panel {
            "panel-conv-jump-latest"
        } else {
            "conv-jump-latest"
        })
        .h(28.0)
        .px(12.0)
        .gap(6.0)
        .center_y()
        .radius(999.0)
        .fill(fill)
        .border(1.0, border)
        .hover(hover)
        .wheel_passes_below()
        .cursor(Cursor::Pointer)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.conversation_ui.at_bottom = true;
            s.conversation_ui.unread_updates = 0;
            tx.scroll_to_bottom(&scroll_key);
        })
        .child(icon(&icons::ARROW_DOWN, 12.0).color(ink))
        .child(text(label).font(theme.kit.ty.small_medium).color(ink));

    // Pinned over the bottom of the scroll viewport so it NEVER resizes the viewport.
    row()
        .key(if in_panel {
            "panel-conv-jump-bar"
        } else {
            "conv-jump-bar"
        })
        .pin(Some(0.0), None, Some(0.0), Some(12.0))
        .justify_center()
        .child(with_raised_shadow(
            row()
                .radius(999.0)
                .fill(theme.colors.mantle)
                .child(pill),
        ))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Env, Runtime};
    use serde_json::json;
    use usine_rune_core::api::types::{
        AuthMember, ConversationMessageView, ConversationRecord, ConversationStatusView,
        ConversationView, TurnView,
    };

    use super::short_anchor_reference;
    use crate::state::{AppState, Route};
    use crate::ui::view;

    #[test]
    fn short_anchor_reference_truncates_multibyte_french_and_emoji_by_char_boundary() {
        assert_eq!(short_anchor_reference("abcdef123456"), "abcdef123456");
        assert_eq!(short_anchor_reference("abcdef1234567890"), "abcdef12…");

        // Multi-byte French string whose UTF-8 byte length exceeds 12 (15 bytes) while char count is 10.
        let short_french = "café-éàü-é";
        assert!(short_french.len() > 12 && short_french.chars().count() <= 12);
        assert_eq!(short_anchor_reference(short_french), short_french);

        // Long multi-byte French string (byte index 8 splits 'é' in "référence-éàü-longue").
        let long_french = "référence-éàü-longue";
        assert_eq!(short_anchor_reference(long_french), "référenc…");

        // Pure 4-byte emoji reference (> 12 chars).
        let emojis = "🚀✨🔥🎉🐛💡🔧🧪🎯⚡🌟🎨🚀";
        assert_eq!(short_anchor_reference(emojis), "🚀✨🔥🎉🐛💡🔧🧪…");
    }

    #[test]
    fn conversation_thread_virtualizes_80_turns_and_preserves_scroll_anchor_with_zero_paint_keep_mismatches()
    {
        let mut messages = Vec::new();
        let mut turns = Vec::new();
        for i in 1..=80u64 {
            let prompt_seq = i * 2 - 1;
            let reply_seq = i * 2;
            let tid = format!("turn-{i}");
            messages.push(ConversationMessageView {
                automatic: None,
                conversation: "conv-long".to_owned(),
                sequence: prompt_seq,
                turn: tid.clone(),
                format: "text".to_owned(),
                body: json!(format!("Question #{i}: check status of pipeline step {i}.")),
                created_at: "2026-12-08T21:00:00Z".to_owned(),
                role: "member".to_owned(),
                author: Some("operator".to_owned()),
                sources: Vec::new(),
                reports: None,
            });
            messages.push(ConversationMessageView {
                automatic: None,
                conversation: "conv-long".to_owned(),
                sequence: reply_seq,
                turn: tid.clone(),
                format: "text".to_owned(),
                body: json!(format!(
                    "Answer #{i}: verified pipeline step {i} and confirmed all checks completed cleanly."
                )),
                created_at: "2026-12-08T21:00:05Z".to_owned(),
                role: "supervisor".to_owned(),
                author: Some("supervisor".to_owned()),
                sources: Vec::new(),
                reports: None,
            });
            turns.push(TurnView {
                id: tid,
                conversation: "conv-long".to_owned(),
                member: AuthMember {
                    id: 1,
                    login: "operator".to_owned(),
                },
                message: prompt_seq,
                reply: reply_seq.to_string(),
                queued_at: "2026-12-08T21:00:00Z".to_owned(),
                state: json!({ "_tag": "Succeeded" }),
            });
        }

        let mut state = AppState::new(PathBuf::from("/tmp/usine-conv-virtual"), None);
        state.server.phase = usine_rune_core::commands::ServerPhase::Ready;
        state.route = Route::Conversations;
        state.conversation_status = Some(ConversationStatusView {
            state: "ready".to_owned(),
            reason: None,
            placement: Some("container".to_owned()),
            tools: Some("read-only".to_owned()),
            refusal: None,
        });
        state.active_conversation = Some(ConversationView {
            conversation: ConversationRecord {
                id: "conv-long".to_owned(),
                title: "Long supervisor session".to_owned(),
                scope: json!({ "_tag": "Instance" }),
                anchor: None,
                created_by: "operator".to_owned(),
                created_at: "2026-12-08T21:00:00Z".to_owned(),
            },
            messages,
            turns,
            requests: Vec::new(),
        });

        let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
        rt.set_paint_keep_strict(true);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let mounted_turns: Vec<String> = rt
            .elements()
            .into_iter()
            .filter_map(|e| e.key)
            .filter(|k| k.starts_with("conv-turn-"))
            .collect();
        assert!(
            !mounted_turns.is_empty() && mounted_turns.len() < 45,
            "80-turn conversation should lazily mount far fewer than 80 turns, got {}",
            mounted_turns.len()
        );
        assert!(
            mounted_turns.iter().any(|k| k == "conv-turn-turn-80"),
            "stick_bottom thread must mount latest turn conv-turn-turn-80"
        );
        assert!(
            !mounted_turns.iter().any(|k| k == "conv-turn-turn-1"),
            "offscreen first turn conv-turn-turn-1 must stay unmounted while pinned at bottom"
        );

        // Scroll up and append a new turn -> scroll_anchor preserves reading position.
        let (sx, sy) = rt
            .find("page-conv-scroll-conv-long")
            .expect("conversation scroll viewport");
        for _ in 0..16 {
            rt.wheel(sx, sy, 260.0);
            rt.frame(1.0 / 60.0);
        }
        for _ in 0..20 {
            rt.frame(1.0 / 60.0);
        }
        assert_eq!(
            rt.scroll_pinned("page-conv-scroll-conv-long"),
            Some(false),
            "wheeling up must unpin stick_bottom conversation viewport"
        );

        let anchor_key = rt
            .elements()
            .into_iter()
            .find(|e| {
                e.visible[3] > 0.0
                    && e.key.as_deref().is_some_and(|k| k.starts_with("conv-turn-"))
            })
            .and_then(|e| e.key)
            .expect("visible anchor turn after scrolling up");
        let before_y = rt.presented(&anchor_key).expect("anchor rect before").0[1];

        if let Some(conv) = rt.state.active_conversation.as_mut() {
            conv.messages.push(ConversationMessageView {
                automatic: None,
                conversation: "conv-long".to_owned(),
                sequence: 161,
                turn: "turn-81".to_owned(),
                format: "text".to_owned(),
                body: json!("Question #81 appended while reading history."),
                created_at: "2026-12-08T21:31:00Z".to_owned(),
                role: "member".to_owned(),
                author: Some("operator".to_owned()),
                sources: Vec::new(),
                reports: None,
            });
            conv.turns.push(TurnView {
                id: "turn-81".to_owned(),
                conversation: "conv-long".to_owned(),
                member: AuthMember {
                    id: 1,
                    login: "operator".to_owned(),
                },
                message: 161,
                reply: "pending".to_owned(),
                queued_at: "2026-12-08T21:31:00Z".to_owned(),
                state: json!({ "_tag": "Running" }),
            });
        }
        rt.invalidate();
        for _ in 0..10 {
            rt.frame(1.0 / 60.0);
        }

        assert_eq!(
            rt.scroll_pinned("page-conv-scroll-conv-long"),
            Some(false),
            "appending a turn while scrolled up must keep viewport unpinned"
        );
        let after_y = rt.presented(&anchor_key).expect("anchor rect after").0[1];
        assert!(
            (before_y - after_y).abs() < 1.0,
            "scroll_anchor must keep visible turn `{anchor_key}` stable ({before_y} vs {after_y})"
        );
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "virtualized conversation thread must have 0 PaintKeep mismatches"
        );
    }

    #[test]
    fn optimistic_pending_turn_with_interleaved_server_turn_bumps_version_and_renders_cleanly() {
        use usine_rune_core::conversations::{PendingMessage, build_conversation_timeline};

        use super::conversation_feed_version;

        let mut messages = Vec::new();
        let mut turns = Vec::new();
        for i in 1..=2u64 {
            let prompt_seq = i * 2 - 1;
            let reply_seq = i * 2;
            let tid = format!("turn-{i}");
            messages.push(ConversationMessageView {
                automatic: None,
                conversation: "conv-pending".to_owned(),
                sequence: prompt_seq,
                turn: tid.clone(),
                format: "text".to_owned(),
                body: json!(format!("Prompt #{i}")),
                created_at: "2026-12-08T21:00:00Z".to_owned(),
                role: "member".to_owned(),
                author: Some("operator".to_owned()),
                sources: Vec::new(),
                reports: None,
            });
            messages.push(ConversationMessageView {
                automatic: None,
                conversation: "conv-pending".to_owned(),
                sequence: reply_seq,
                turn: tid.clone(),
                format: "text".to_owned(),
                body: json!(format!("Reply #{i}")),
                created_at: "2026-12-08T21:00:05Z".to_owned(),
                role: "supervisor".to_owned(),
                author: Some("supervisor".to_owned()),
                sources: Vec::new(),
                reports: None,
            });
            turns.push(TurnView {
                id: tid,
                conversation: "conv-pending".to_owned(),
                member: AuthMember {
                    id: 1,
                    login: "operator".to_owned(),
                },
                message: prompt_seq,
                reply: reply_seq.to_string(),
                queued_at: "2026-12-08T21:00:00Z".to_owned(),
                state: json!({ "_tag": "Succeeded" }),
            });
        }

        let mut state = AppState::new(PathBuf::from("/tmp/usine-conv-pending"), None);
        state.server.phase = usine_rune_core::commands::ServerPhase::Ready;
        state.server.member_login = Some("operator".to_owned());
        state.route = Route::Conversations;
        state.conversation_status = Some(ConversationStatusView {
            state: "ready".to_owned(),
            reason: None,
            placement: Some("container".to_owned()),
            tools: Some("read-only".to_owned()),
            refusal: None,
        });
        let pending = PendingMessage {
            body: "My in-flight optimistic message".to_owned(),
            author: "operator".to_owned(),
            created_at: "2026-12-08T21:01:00Z".to_owned(),
        };
        state
            .conversation_ui
            .posting_pending
            .insert("conv-pending".to_owned(), pending.clone());
        state.active_conversation = Some(ConversationView {
            conversation: ConversationRecord {
                id: "conv-pending".to_owned(),
                title: "Pending race test".to_owned(),
                scope: json!({ "_tag": "Instance" }),
                anchor: None,
                created_by: "operator".to_owned(),
                created_at: "2026-12-08T21:00:00Z".to_owned(),
            },
            messages,
            turns,
            requests: Vec::new(),
        });

        let v_before = {
            let conv = state.active_conversation.as_ref().unwrap();
            let tl = build_conversation_timeline(conv, &[], Some("operator"), Some(&pending));
            assert_eq!(tl.last().unwrap().turn_id, "pending:5");
            conversation_feed_version(&state, conv, &tl, 0, true, false)
        };

        let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
        rt.set_paint_keep_strict(true);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(
            rt.find("conv-turn-pending_5").is_some(),
            "optimistic pending turn must mount initially"
        );

        // Before the POST completes, another server turn arrives (sequence 5 & 6), shifting the
        // optimistic tail key from `pending:5` to `pending:7` and replacing index 2 with `turn-3`.
        if let Some(conv) = rt.state.active_conversation.as_mut() {
            conv.messages.push(ConversationMessageView {
                automatic: None,
                conversation: "conv-pending".to_owned(),
                sequence: 5,
                turn: "turn-3".to_owned(),
                format: "text".to_owned(),
                body: json!("Concurrent turn from another member"),
                created_at: "2026-12-08T21:00:50Z".to_owned(),
                role: "member".to_owned(),
                author: Some("teammate".to_owned()),
                sources: Vec::new(),
                reports: None,
            });
            conv.messages.push(ConversationMessageView {
                automatic: None,
                conversation: "conv-pending".to_owned(),
                sequence: 6,
                turn: "turn-3".to_owned(),
                format: "text".to_owned(),
                body: json!("Supervisor reply to teammate"),
                created_at: "2026-12-08T21:00:55Z".to_owned(),
                role: "supervisor".to_owned(),
                author: Some("supervisor".to_owned()),
                sources: Vec::new(),
                reports: None,
            });
            conv.turns.push(TurnView {
                id: "turn-3".to_owned(),
                conversation: "conv-pending".to_owned(),
                member: AuthMember {
                    id: 2,
                    login: "teammate".to_owned(),
                },
                message: 5,
                reply: "6".to_owned(),
                queued_at: "2026-12-08T21:00:50Z".to_owned(),
                state: json!({ "_tag": "Succeeded" }),
            });
        }

        let v_interleaved = {
            let conv = rt.state.active_conversation.as_ref().unwrap();
            let tl = build_conversation_timeline(conv, &[], Some("operator"), Some(&pending));
            assert_eq!(tl.last().unwrap().turn_id, "pending:7");
            conversation_feed_version(&rt.state, conv, &tl, 0, true, false)
        };
        assert_ne!(
            v_before, v_interleaved,
            "incoming server turn while pending is active must bump conversation_feed_version"
        );

        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("conv-turn-turn-3").is_some());
        assert!(rt.find("conv-turn-pending_7").is_some());
        assert_eq!(rt.paint_keep_mismatches(), 0);

        // POST finishes and pending clears -> feed_version bumps again and append-only resumes.
        rt.state.conversation_ui.posting_pending.remove("conv-pending");
        let v_settled = {
            let conv = rt.state.active_conversation.as_ref().unwrap();
            let tl = build_conversation_timeline(conv, &[], Some("operator"), None);
            conversation_feed_version(&rt.state, conv, &tl, 0, false, false)
        };
        assert_ne!(v_interleaved, v_settled);
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("conv-turn-pending_7").is_none());
        assert_eq!(rt.paint_keep_mismatches(), 0);
    }
}
