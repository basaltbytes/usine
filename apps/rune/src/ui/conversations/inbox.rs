//! Conversations inbox list of the slide-over `ConversationPanel`.

use rune::{Color, Cursor, El, ScrollSpec, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, ScrollBar};
use usine_rune_core::api::types::{ConversationListEntry, TurnStateView};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::conversations::computers::waiting_line;

use crate::state::{AppState, ConversationList, ConversationPanelView, age_label, full_time_label};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{
    Callout, empty_state, loading_skeleton_row, state_dot, tone_pill, usine_mark_running_el,
};
use crate::ui::conversations::composer::setup_required_card;
use crate::ui::conversations::{menu, scope_display_name, scope_mark_el};
use crate::ui::markdown::sanitize_key_segment;

/// The least width of the time of a row, which leaves room for the archive button.
const ARCHIVE_WIDTH: f32 = 24.0;

/// The key of the part of the inbox that scrolls.
pub(super) const LIST_SCROLL: &str = "panel-conv-list-scroll";

/// Stable DOM key for an inbox row.
pub fn inbox_row_key(conversation_id: &str) -> String {
    format!("panel-conv-row-{}", sanitize_key_segment(conversation_id))
}

/// Renders the Conversations inbox list pane (the slide-over panel root).
pub fn inbox_list_pane(state: &AppState, header_controls: Option<El>, theme: &UsineTheme) -> El {
    let unread = state.unread_conversations_count();
    let can_start = state.can_start_conversation();

    let new_btn = can_start.then(|| {
        IconButton::new(&icons::PLUS)
            .variant(IconButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .help("New conversation")
            .label("New conversation")
            .on_press(|s: &mut AppState| s.start_new_conversation_view(true))
            .build(&theme.kit)
            .key("panel-conv-new-btn")
    });

    let unread_pill = (unread > 0).then(|| {
        tone_pill(&format!("{unread} unread"), theme.colors.accent, theme)
            .self_start()
            .key("panel-conv-unread-pill")
    });

    let filter = menu::filter_button(state, ConversationList::Inbox, ControlSize::Regular);
    let mut actions_group = row().gap(6.0).center_y().shrink_by(0.0).child(filter);
    if let Some(btn) = new_btn {
        actions_group = actions_group.child(btn);
    }
    if let Some(ctrl) = header_controls {
        actions_group = actions_group.child(ctrl);
    }

    let header = super::panel_header(
        "Conversations",
        None,
        unread_pill,
        Some(actions_group),
        theme,
    );

    let active_id = match &state.conversation_panel.view {
        ConversationPanelView::Thread(id) => Some(id.as_str()),
        _ => None,
    };

    let listed = state.listed_conversations();
    let mut list = col().w_full().padding(8.0).gap(4.0);

    if let Some(status) = &state.conversation_status
        && status.state == "setup-required"
    {
        list = list.child(col().w_full().px(4.0).pb(6.0).child(setup_required_card(
            status.reason.as_deref().unwrap_or(""),
            theme,
        )));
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
        list = list.child(
            col()
                .key("loading-skeleton")
                .w_full()
                .gap(12.0)
                .padding(12.0)
                .children((0..3).map(|idx| {
                    loading_skeleton_row(2, theme).key(format!("conv-inbox-skel-{idx}"))
                })),
        );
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
                        .on_press(|s: &mut AppState| s.start_new_conversation_view(true))
                        .build(&theme.kit)
                        .key("panel-conv-empty-new")
                }),
                theme,
            )),
        );
    } else if listed.is_empty() {
        list = list.child(
            row().w_full().px(8.0).py(8.0).child(
                text("No conversations")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text_muted),
            ),
        );
    } else {
        for (idx, entry) in listed.into_iter().enumerate() {
            let selected = active_id == Some(entry.conversation.id.as_str());
            let kb_focused = state.conversation_ui.inbox_focused_index == Some(idx);
            list = list.child(inbox_row(state, entry, idx, selected, kb_focused, theme));
        }
    }

    let scroll = col()
        .key(LIST_SCROLL)
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(list)
        .scroll_bar_styled(theme.scroll_bar());

    col()
        .key("panel-conv-list-pane")
        .h_full()
        .min_h(0.0)
        .w_full()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(header)
        .child(scroll)
}

fn inbox_row(
    state: &AppState,
    entry: &ConversationListEntry,
    idx: usize,
    selected: bool,
    kb_focused: bool,
    theme: &UsineTheme,
) -> El {
    let cid = entry.conversation.id.clone();
    let unread = entry.unread == Some(true);
    let project_scope = entry.conversation.project_scope();
    let scope_name = scope_display_name(state, project_scope);
    let title_font = if unread {
        theme.kit.ty.ui_medium
    } else {
        theme.kit.ty.ui
    };

    let dot_slot = row()
        .w(8.0)
        .h(19.0)
        .center()
        .shrink_by(0.0)
        .children(unread.then(|| {
            el().size(7.0, 7.0)
                .radius(999.0)
                .fill(theme.colors.accent)
                .a11y_hidden()
        }));

    let time = text(age_label(&entry.last_activity))
        .font(theme.mono_sm())
        .color(if unread {
            theme.colors.text
        } else {
            theme.detail_ink
        })
        .shrink_by(0.0)
        .help(full_time_label(&entry.last_activity));
    let time = match menu::archive_button(state, entry, ConversationList::Inbox) {
        // The arrow keys move over the rows without the focus that lights a hover group.
        Some(archive) => menu::swap_on_hover(time, archive, kb_focused, 0.0).min_w(ARCHIVE_WIDTH),
        None => time,
    };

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
                    theme.colors.text_secondary
                })
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .child(time);

    let preview_text = if entry.preview.trim().is_empty() {
        " ".to_owned()
    } else {
        entry.preview.clone()
    };
    let preview_line = text(preview_text)
        .font(theme.kit.ty.small)
        .color(theme.colors.text_muted)
        .truncate()
        .w_full();

    let state_badge = last_turn_badge(entry, theme);

    let mut footer_line = row().w_full().center_y().justify_between().gap(8.0).child(
        row()
            .gap(4.0)
            .center_y()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .child(scope_mark_el(state, project_scope, 14.0, theme))
            .child(
                text(format!("{scope_name} · {}", entry.conversation.created_by))
                    .font(theme.kit.ty.small)
                    .color(theme.detail_ink)
                    .truncate()
                    .shrink(),
            ),
    );

    if let Some(badge) = state_badge {
        footer_line = footer_line.child(badge);
    }

    let bg = if selected {
        theme.colors.surface
    } else if kb_focused || state.row_menu_open(&menu::row_item(entry)) {
        // As under the pointer, also while the row's menu is open.
        theme.colors.hover_subtle
    } else {
        Color::TRANSPARENT
    };

    let mut row_el = row()
        .key(inbox_row_key(&entry.conversation.id))
        .w_full()
        .px(8.0)
        .py(8.0)
        .gap(8.0)
        .items_start()
        .radius(theme.kit.radius.sm)
        .fill(bg)
        .hover(theme.colors.hover_subtle)
        // Shows the archive button for the pointer or the keyboard.
        .hover_group()
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            s.conversation_ui.inbox_focused_index = Some(idx);
            s.open_conversation_thread(cid.clone(), true);
        })
        .child(dot_slot)
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(2.0)
                .child(top_line)
                .child(preview_line)
                .child(footer_line),
        );

    if kb_focused && !selected {
        row_el = row_el.border(1.0, tone_border(theme.colors.accent));
    }

    menu::with_menu(row_el, entry)
}

fn last_turn_badge(entry: &ConversationListEntry, theme: &UsineTheme) -> Option<El> {
    if entry.is_running() {
        return Some(
            row()
                .gap(4.0)
                .center_y()
                .shrink_by(0.0)
                .child(usine_mark_running_el(11.0, theme))
                .child(
                    text("Running")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.ink(theme.colors.run_active)),
                ),
        );
    }
    let turn = entry.last_turn.as_ref()?;
    let unstarted = |label: String| {
        row()
            .gap(4.0)
            .center_y()
            .shrink_by(0.0)
            .child(state_dot("Queued", theme))
            .child(
                text(label)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            )
    };
    match turn.parsed_state() {
        TurnStateView::Queued => Some(unstarted("Queued".to_owned())),
        TurnStateView::Waiting { name, full, .. } => Some(unstarted(waiting_line(&name, full))),
        TurnStateView::Failed { .. } => Some(
            row()
                .gap(4.0)
                .center_y()
                .shrink_by(0.0)
                .child(state_dot("Failed", theme))
                .child(
                    text("Failed")
                        .font(theme.kit.ty.small_medium)
                        .color(theme.ink(theme.colors.run_failed)),
                ),
        ),
        TurnStateView::Running { .. }
        | TurnStateView::Succeeded { .. }
        | TurnStateView::Canceled { .. }
        | TurnStateView::Unknown(_) => None,
    }
}
