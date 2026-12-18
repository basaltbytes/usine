//! Conversations inbox list pane shared by `Route::Conversations` and the slide-over `ConversationPanel`.

use rune::{Color, Cursor, El, ScrollSpec, TextStyle, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, ScrollBar, Skeleton};
use usine_rune_core::api::types::{ConversationListEntry, TurnStateView};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, ConversationPanelView, elapsed_label, full_time_label};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, state_dot, usine_mark_running_el};
use crate::ui::conversations::composer::setup_required_card;
use crate::ui::conversations::{scope_display_name, scope_mark_el};
use crate::ui::markdown::sanitize_key_segment;

/// Stable DOM key for an inbox row (distinct between full page and slide-over panel).
pub fn inbox_row_key(conversation_id: &str, in_panel: bool) -> String {
    let prefix = if in_panel { "panel-conv-row" } else { "conv-thread" };
    format!("{prefix}-{}", sanitize_key_segment(conversation_id))
}

/// Renders the Conversations inbox list pane (full-page left column or slide-over panel root).
pub fn inbox_list_pane(
    state: &AppState,
    in_panel: bool,
    header_controls: Option<El>,
    theme: &UsineTheme,
) -> El {
    let unread = state.unread_conversations_count();
    let can_start = state
        .conversation_status
        .as_ref()
        .is_none_or(|st| st.state != "setup-required" && st.refusal.is_none());

    let new_btn = can_start.then(|| {
        row()
            .key(if in_panel {
                "panel-conv-new-btn"
            } else {
                "conv-new-btn"
            })
            .size(28.0, 28.0)
            .center()
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.mauve)
            .hover(theme.colors.mauve.alpha(0.88))
            .cursor(Cursor::Pointer)
            .help("New conversation")
            .label("New conversation")
            .on_press(move |s: &mut AppState| s.start_new_conversation_view(in_panel))
            .child(icon(&icons::PLUS, 14.0).color(theme.colors.crust))
    });

    let mut title_group = row().gap(8.0).center_y().shrink().min_w(0.0).child(
        text("Conversations")
            .font(theme.heading_lg())
            .color(theme.colors.text),
    );
    if unread > 0 {
        title_group = title_group.child(
            row()
                .key(if in_panel {
                    "panel-conv-unread-pill"
                } else {
                    "conv-unread-pill"
                })
                .h(20.0)
                .px(7.0)
                .center_y()
                .radius(999.0)
                .fill(theme.colors.mauve.alpha(0.14))
                .border(1.0, theme.colors.mauve.alpha(0.32))
                .child(
                    text(format!("{unread} unread"))
                        .font(theme.tabular_sm())
                        .color(theme.colors.mauve),
                ),
        );
    }

    let mut actions_group = row().gap(6.0).center_y().shrink_by(0.0);
    if let Some(btn) = new_btn {
        actions_group = actions_group.child(btn);
    }
    if let Some(ctrl) = header_controls {
        actions_group = actions_group.child(ctrl);
    }

    let header = row()
        .w_full()
        .min_h(super::header_min_h(in_panel))
        .px(16.0)
        .py(11.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(title_group)
        .child(actions_group);

    let active_id = if in_panel {
        match &state.conversation_panel.view {
            ConversationPanelView::Thread(id) => Some(id.as_str()),
            _ => None,
        }
    } else if !state.creating_conversation {
        state
            .active_conversation
            .as_ref()
            .map(|c| c.conversation.id.as_str())
    } else {
        None
    };

    let mut list = col().w_full().padding(8.0).gap(4.0);

    if let Some(status) = &state.conversation_status
        && status.state == "setup-required"
    {
        list = list.child(
            col().w_full().px(4.0).pb(6.0).child(setup_required_card(
                status.reason.as_deref().unwrap_or(""),
                theme,
            )),
        );
    }

    if let Some(err) = &state.conversation_ui.inbox_error {
        list = list.child(
            col().w_full().px(4.0).pb(6.0).child(
                Callout::danger()
                    .role("alert")
                    .title("Could not load conversations")
                    .description(err.clone())
                    .action(
                        Button::new("Retry")
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Small)
                            .on_press(|s: &mut AppState| {
                                s.conversation_ui.inbox_error = None;
                                s.conversation_ui.inbox_loading = true;
                                s.send(AppCommand::RefreshConversations);
                            })
                            .build(&theme.kit)
                            .key("conv-inbox-retry"),
                    )
                    .build(&theme.kit)
                    .key("conv-inbox-error"),
            ),
        );
    } else if state.conversation_ui.inbox_loading && state.conversations.is_empty() {
        list = list.child(loading_skeleton_rows(theme));
    } else if state.conversations.is_empty() {
        list = list.child(
            col().w_full().px(4.0).py(8.0).child(empty_state(
                &icons::CONVERSATIONS,
                "No conversations yet",
                "A conversation asks the supervisor about runs, tasks, and the source. A change runs only after a member allows it.",
                can_start.then(|| {
                    Button::new("New conversation")
                        .icon(&icons::PLUS)
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| s.start_new_conversation_view(in_panel))
                        .build(&theme.kit)
                        .key(if in_panel {
                            "panel-conv-empty-new"
                        } else {
                            "conv-list-empty-new"
                        })
                }),
                theme,
            )),
        );
    } else {
        for (idx, entry) in state.conversations.iter().enumerate() {
            let selected = active_id == Some(entry.conversation.id.as_str());
            let kb_focused = state.conversation_ui.inbox_focused_index == Some(idx);
            list = list.child(inbox_row(state, entry, idx, selected, kb_focused, in_panel, theme));
        }
    }

    let scroll = col()
        .key(if in_panel {
            "panel-conv-list-scroll"
        } else {
            "conv-list-scroll"
        })
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(list)
        .scroll_bar(&theme.kit);

    let mut pane = col()
        .key(if in_panel {
            "panel-conv-list-pane"
        } else {
            "conv-list-pane"
        })
        .h_full()
        .min_h(0.0)
        .child(header)
        .child(scroll);

    if in_panel {
        pane = pane.w_full().grow(1.0).shrink().min_w(0.0);
    } else {
        pane = pane
            .w(316.0)
            .shrink_by(0.0)
            .fill(theme.colors.mantle)
            // The sidebar has the same fill, so the pane needs a line on both sides.
            .border_sides([0.0, 1.0, 0.0, 1.0], theme.colors.border_subtle);
    }

    pane
}

fn inbox_row(
    state: &AppState,
    entry: &ConversationListEntry,
    idx: usize,
    selected: bool,
    kb_focused: bool,
    in_panel: bool,
    theme: &UsineTheme,
) -> El {
    let cid = entry.conversation.id.clone();
    let unread = entry.unread == Some(true);
    let project_scope = entry.conversation.project_scope();
    let scope_name = scope_display_name(state, project_scope);
    let title_font = if unread {
        TextStyle::new(13.0, 600.0).lh(19.0)
    } else {
        theme.kit.ty.ui
    };

    let dot_slot = row().w(8.0).h(19.0).center().shrink_by(0.0).children(
        unread.then(|| {
            el().size(7.0, 7.0)
                .radius(3.5)
                .fill(theme.colors.mauve)
                .a11y_hidden()
        }),
    );

    let top_line = row()
        .w_full()
        .center_y()
        .justify_between()
        .gap(8.0)
        .child(
            text(entry.conversation.title.clone())
                .font(title_font)
                .color(if unread {
                    theme.colors.text
                } else {
                    theme.colors.subtext1
                })
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .child(
            text(elapsed_label(&entry.last_activity))
                .font(theme.mono_sm())
                .color(if unread {
                    theme.colors.text
                } else {
                    theme.colors.overlay0
                })
                .help(full_time_label(&entry.last_activity)),
        );

    let preview_text = if entry.preview.trim().is_empty() {
        " ".to_owned()
    } else {
        entry.preview.clone()
    };
    let preview_line = text(preview_text)
        .font(theme.kit.ty.small)
        .color(theme.colors.subtext0)
        .truncate()
        .w_full();

    let state_badge = last_turn_badge(entry, theme);

    let mut footer_line = row()
        .w_full()
        .center_y()
        .justify_between()
        .gap(8.0)
        .child(
            row()
                .gap(5.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(scope_mark_el(state, project_scope, 14.0, theme))
                .child(
                    text(format!("{scope_name} · {}", entry.conversation.created_by))
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0)
                        .truncate()
                        .shrink(),
                ),
        );

    if let Some(badge) = state_badge {
        footer_line = footer_line.child(badge);
    }

    let bg = if selected {
        theme.colors.surface0
    } else if kb_focused {
        theme.colors.surface0.alpha(0.55)
    } else {
        Color::TRANSPARENT
    };

    let mut row_el = row()
        .key(inbox_row_key(&entry.conversation.id, in_panel))
        .w_full()
        .px(10.0)
        .py(9.0)
        .gap(8.0)
        .items_start()
        .radius(theme.kit.radius.sm)
        .fill(bg)
        .hover(theme.colors.surface0.alpha(0.75))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            s.conversation_ui.inbox_focused_index = Some(idx);
            s.open_conversation_thread(cid.clone(), in_panel);
        })
        .child(dot_slot)
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(3.0)
                .child(top_line)
                .child(preview_line)
                .child(footer_line),
        );

    if kb_focused && !selected {
        row_el = row_el.border(1.0, theme.colors.mauve.alpha(0.45));
    }

    row_el
}

fn last_turn_badge(entry: &ConversationListEntry, theme: &UsineTheme) -> Option<El> {
    let turn = entry.last_turn.as_ref()?;
    match turn.parsed_state() {
        TurnStateView::Queued => Some(
            row()
                .gap(4.0)
                .center_y()
                .shrink_by(0.0)
                .child(state_dot("Queued", theme))
                .child(
                    text("Queued")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                ),
        ),
        TurnStateView::Running { .. } => Some(
            row()
                .gap(5.0)
                .center_y()
                .shrink_by(0.0)
                .child(usine_mark_running_el(11.0, theme))
                .child(
                    text("Running")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_active),
                ),
        ),
        TurnStateView::Failed { .. } => Some(
            row()
                .gap(4.0)
                .center_y()
                .shrink_by(0.0)
                .child(state_dot("Failed", theme))
                .child(
                    text("Failed")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_failed),
                ),
        ),
        TurnStateView::Succeeded { .. }
        | TurnStateView::Canceled { .. }
        | TurnStateView::Unknown(_) => None,
    }
}

fn loading_skeleton_rows(theme: &UsineTheme) -> El {
    let shimmer = theme.colors.surface0.alpha(0.68);
    let mut stack = col().key("conv-inbox-skeletons").w_full().gap(6.0);
    for idx in 0..3 {
        stack = stack.child(
            col()
                .key(format!("conv-inbox-skel-{idx}"))
                .w_full()
                .px(12.0)
                .py(10.0)
                .gap(7.0)
                .child(
                    Skeleton::new()
                        .width(180.0)
                        .height(13.0)
                        .color(shimmer)
                        .build(&theme.kit)
                        .key(format!("conv-skel-title-{idx}")),
                )
                .child(
                    Skeleton::new()
                        .width(240.0)
                        .height(11.0)
                        .color(shimmer)
                        .build(&theme.kit)
                        .key(format!("conv-skel-prev-{idx}")),
                )
                .child(
                    Skeleton::new()
                        .width(96.0)
                        .height(10.0)
                        .color(shimmer)
                        .build(&theme.kit)
                        .key(format!("conv-skel-meta-{idx}")),
                ),
        );
    }
    stack
}
