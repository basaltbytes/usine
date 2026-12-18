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
    ActivityStep, ConversationTurn, ConversationUsage, TurnPrompt, build_conversation_timeline,
    conversation_usage, failure_reason,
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
use crate::ui::transcript::burst::conversation_burst_el;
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
    left = left.child(usine_mark_running_el(14.0, theme)).child(
        text("Loading conversation…")
            .font(theme.heading_lg())
            .color(theme.colors.text),
    );

    let mut header = row()
        .w_full()
        .min_h(super::header_min_h(in_panel))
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
        .find(|t| t.state_tag() == "Running")
        .map(|t| t.id.as_str());

    let usage = conversation_usage(&conv.turns);
    let header = thread_header(
        state,
        conv,
        in_panel,
        header_controls,
        usage.as_ref(),
        theme,
    );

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
                    .map(|t| Cow::Owned(format!("conv-turn-{}", sanitize_key_segment(&t.turn_id))))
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
            prev_at != s.conversation_ui.at_bottom
                || prev_unread != s.conversation_ui.unread_updates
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

    if let Some(footer) = composer::thread_composer_footer(
        state,
        conv,
        running_turn_id,
        in_panel,
        usage.as_ref(),
        theme,
    ) {
        root = root.child(footer);
    }

    root
}

fn thread_header(
    state: &AppState,
    conv: &ConversationView,
    in_panel: bool,
    header_controls: Option<El>,
    usage: Option<&ConversationUsage>,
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

    if let Some(usage) = usage {
        facts = facts.child(super::usage::trigger(conv, usage, theme));
    }

    if let (Some(kind), Some(reference)) = (
        conv.conversation.anchor_kind(),
        conv.conversation.anchor_reference(),
    ) {
        let short_ref = short_anchor_reference(reference);
        let mut badge = row()
            .key(format!("conv-anchor-{}", sanitize_key_segment(reference)))
            .h(20.0)
            .px(7.0)
            .gap(4.0)
            .center_y()
            .radius(999.0)
            .fill(theme.colors.surface0.alpha(0.55))
            .border(1.0, theme.colors.border_input)
            .help(format!("{kind} {reference}"))
            .child(
                icon(&icons::LINK, 11.0)
                    .color(theme.colors.subtext0)
                    .a11y_hidden(),
            )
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
        .min_h(super::header_min_h(in_panel))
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

mod version;
use version::*;

mod turn;
use turn::*;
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
            row().radius(999.0).fill(theme.colors.mantle).child(pill),
        ))
}

#[cfg(test)]
mod tests;
