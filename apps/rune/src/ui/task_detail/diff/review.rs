use rune::{Cursor, El, Key, KeyEvent, ScrollSpec, Tx, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Menu, MenuItem, Placement, Popover, ScrollBar, TextArea,
};
use usine_rune_core::api::types::TurnStateView;
use usine_rune_core::config::Destination;
use usine_rune_core::conversations::waiting_for_computer_label;
use uuid::Uuid;

use super::comment_list;
use super::comments::{self, destination_icon, destination_label};
use crate::commands::diff::{COMMENT_INPUT, leave_box};
use crate::commands::{CommandId, before_fields, ids};
use crate::state::review::{
    COMMENT_BOX, COMMENT_ROW, DELETED_ROW, Note, ReviewPlan, destination_name, destination_target,
};
use crate::state::{AppState, TaskState, relative_time};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::status_badge;
use crate::ui::markdown::plain_markdown_el;

/// The height of a row under a line while its text has one line.
pub(super) const BAND_H: f32 = 34.0;
/// The space at the sides of a row and of the box.
pub(super) const GUTTER: f32 = 12.0;

/// What stands under a line for an annotation of the diff.
pub(super) fn annotation(state: &AppState, id: &str, plan: &ReviewPlan, theme: &UsineTheme) -> El {
    if id == COMMENT_BOX {
        return comment_box(state, plan, theme);
    }
    if id == DELETED_ROW {
        return comments::deleted_row(theme);
    }
    if let Some(id) = id.strip_prefix(COMMENT_ROW) {
        let review = state.comments_on_screen();
        let comment = Uuid::parse_str(id).ok();
        return match review.zip(comment).and_then(|(review, id)| review.get(id)) {
            Some(comment) => comments::comment_row(comment, plan, theme),
            None => col(),
        };
    }
    let mut notes = state.active_task.iter().flat_map(|task| &task.review.notes);
    match notes.find(|note| note.id.key() == id) {
        Some(note) => note_row(note, theme),
        None => col(),
    }
}

fn note_row(note: &Note, theme: &UsineTheme) -> El {
    let id = note.id;
    row()
        .key(id.key())
        .w_full()
        .h(BAND_H)
        .center_y()
        .gap(8.0)
        .px(GUTTER)
        .fill(theme.colors.panel)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .role("button")
        .focusable(true)
        .press_on_return()
        .label(note.question.clone())
        .on_press(move |s: &mut AppState| {
            if let Some(task) = &mut s.active_task {
                task.review.open = Some(id);
            }
        })
        .child(icon(&icons::SPARKLES, 14.0).color(theme.colors.accent))
        .child(
            text(note.question.lines().next().unwrap_or_default().to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text)
                .grow(1.0)
                .min_w(0.0)
                .truncate(),
        )
        .child(status(note, theme))
}

fn status(note: &Note, theme: &UsineTheme) -> El {
    let (tone, label) = match &note.state {
        TurnStateView::Running { .. } => ("Running", "Answering".to_owned()),
        TurnStateView::Succeeded { .. } => ("Succeeded", "Answered".to_owned()),
        TurnStateView::Waiting { name, .. } => ("Queued", waiting_for_computer_label(name)),
        state => (state.tag(), state.tag().to_owned()),
    };
    row()
        .center_y()
        .gap(8.0)
        .child(status_badge(tone, Some(&label), theme))
        .child(
            text(relative_time(&note.time))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        )
}

fn command_button(
    label: &str,
    variant: ButtonVariant,
    command: CommandId,
    enabled: bool,
    theme: &UsineTheme,
) -> El {
    Button::new(label)
        .variant(variant)
        .control_size(ControlSize::Small)
        .disabled(!enabled)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(command.clone(), tx);
        })
        .build(&theme.kit)
}

/// The box in which the operator writes a comment.
pub(super) fn comment_box(state: &AppState, plan: &ReviewPlan, theme: &UsineTheme) -> El {
    let review = state.comments_on_screen();
    let Some((review, draft)) = review.and_then(|r| Some((r, r.draft.as_ref()?))) else {
        return col();
    };
    let input = TextArea::new(&draft.input)
        .placeholder("Add a comment…")
        .width(None)
        .auto_grow(2, 6)
        .scroll_bar_styled(theme.scroll_bar())
        .on_edit_opt(AppState::comment_input)
        .on_change(|s: &mut AppState, _| s.comment_typed())
        .on_key_preview(|s: &mut AppState, ev: &KeyEvent, tx| {
            if ev.key != Key::Escape {
                return false;
            }
            let in_list = s.diff_comments.list_open;
            if s.dismiss_comment() {
                leave_box(s, tx);
            } else if in_list {
                return false;
            }
            true
        })
        .on_submit(|s: &mut AppState, tx| {
            s.run_command(ids::DIFF_ADD_COMMENT, tx);
        })
        .build(&theme.kit)
        .key(COMMENT_INPUT);
    let add = if review.edited().is_some() {
        "Save"
    } else {
        "Add comment"
    };
    let content = col()
        .key(COMMENT_BOX)
        .w_full()
        .px(GUTTER)
        .py(12.0)
        .gap(8.0)
        .fill(theme.colors.panel)
        .child(input)
        .children(draft.problem().map(|message| {
            text(message)
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.run_failed))
                .wrap_anywhere()
        }))
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(destination_button(state, &draft.destination, plan, theme))
                .child(el().grow(1.0))
                .child(
                    command_button(
                        "Cancel",
                        ButtonVariant::GhostMuted,
                        ids::DIFF_CANCEL,
                        true,
                        theme,
                    )
                    .key("review-cancel"),
                )
                .child(
                    command_button(
                        add,
                        ButtonVariant::Neutral,
                        ids::DIFF_ADD_COMMENT,
                        state.can_add_comment(),
                        theme,
                    )
                    .key("review-add"),
                ),
        );
    before_fields(content, [ids::DIFF_SEND])
}

const DESTINATIONS: &str = "review-destination";

/// Shows who gets the comment, and opens the menu of the others if there are any.
fn destination_button(
    state: &AppState,
    current: &Destination,
    plan: &ReviewPlan,
    theme: &UsineTheme,
) -> El {
    let name = destination_name(current);
    let label = format!("Send to {name}");
    let choice = plan.destinations.iter().any(|other| other != current);
    if !choice {
        return row()
            .key(DESTINATIONS)
            .role("note")
            .label(label)
            .px(8.0)
            .child(destination_label(current, theme).a11y_hidden());
    }
    let open = state.diff_comments.destinations_open;
    let button = Button::new(name)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .trailing(icon(&icons::CHEVRON_DOWN, 12.0).color(theme.colors.text_muted))
        .expanded(open)
        .on_press(|s: &mut AppState| s.diff_comments.destinations_open ^= true)
        .build(&theme.kit)
        .label(label)
        .key("review-destination-button");
    Menu::new(DESTINATIONS)
        .trigger(button)
        .open(open)
        .build_trigger(&theme.kit)
        .shrink_by(0.0)
}

fn mount_destinations(
    state: &AppState,
    plan: &ReviewPlan,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    if !state.diff_comments.destinations_open {
        return;
    }
    let Some(draft) = state.comments_on_screen().and_then(|r| r.draft.as_ref()) else {
        return;
    };
    let menu = Menu::new(DESTINATIONS)
        .placement(Placement::TopStart)
        .open(true)
        .on_close_tx(|s: &mut AppState, _| s.diff_comments.destinations_open = false);
    plan.destinations
        .iter()
        .fold(menu, |menu, destination| {
            let call = ids::DIFF_COMMENT.on(destination_target(destination));
            menu.item(
                MenuItem::new(destination_name(destination))
                    .key(destination_target(destination))
                    .icon(destination_icon(destination))
                    .checked(*destination == draft.destination)
                    .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                        s.diff_comments.destinations_open = false;
                        s.select_box_lines();
                        s.run_command(call.clone(), tx);
                    }),
            )
        })
        .mount(theme, overlays);
}

fn close(s: &mut AppState) {
    if let Some(task) = &mut s.active_task {
        task.review.open = None;
    }
}

/// Mounts what is open over the diff: a note, the list of comments, or the menu of the box.
pub(in crate::ui::task_detail) fn mount(
    state: &AppState,
    plan: &ReviewPlan,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    comment_list::mount(state, plan, theme, overlays);
    mount_destinations(state, plan, theme, overlays);
    let Some(TaskState { review, .. }) = &state.active_task else {
        return;
    };
    let (Some(open), Some(id)) = (review.open, review.conversation.clone()) else {
        return;
    };
    let Some(note) = review.notes.iter().find(|note| note.id == open) else {
        return;
    };
    let shown = state
        .diff_on_screen()
        .filter(|shown| shown.pull == note.quote.range.pull);
    let moved = shown.and_then(|shown| note.quote.place_in(shown.diff));
    let quote = moved.map_or_else(|| note.quote.range.clone(), |(_, lines)| lines);
    let mut body = col()
        .w_full()
        .gap(12.0)
        .padding(10.0)
        .child(
            text(format!(
                "{} · {} lines {}–{}",
                quote.path,
                quote.side_name(),
                quote.from,
                quote.to
            ))
            .font(theme.mono_sm())
            .color(theme.colors.text_secondary)
            .wrap(),
        )
        .child(
            text(note.question.clone())
                .font(theme.kit.ty.body)
                .color(theme.colors.text)
                .wrap(),
        )
        .child(status(note, theme));
    if !note.state.is_active() && !note.answer.is_empty() {
        body = body.child(
            col()
                .key("review-answer")
                .w_full()
                .max_h(320.0)
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(plain_markdown_el(
                    &note.answer,
                    &note.turn,
                    false,
                    false,
                    theme,
                ))
                .scroll_bar_styled(theme.scroll_bar()),
        );
    }
    body = body.child(
        row().w_full().justify_end().child(
            Button::new("Open conversation")
                .control_size(ControlSize::Small)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    close(s);
                    s.follow_link(ids::SUPERVISOR_OPEN.on(id.as_str()), tx);
                })
                .build(&theme.kit)
                .key("review-open-conversation"),
        ),
    );
    Popover::new("review-note-popover")
        .anchor_key(note.id.key())
        .placement(Placement::BottomStart)
        .width(theme.layout.modal_md_w)
        .open(true)
        .on_close(close)
        .child(body)
        .mount(theme, overlays);
}
