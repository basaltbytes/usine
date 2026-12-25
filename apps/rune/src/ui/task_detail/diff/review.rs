use rune::{Cursor, El, Key, KeyEvent, ScrollSpec, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Placement, Popover, ScrollBar, TextArea};
use usine_rune_core::api::types::TurnStateView;
use usine_rune_core::conversations::waiting_for_computer_label;

use crate::commands::ids;
use crate::state::review::{Note, QUESTION, TaskReview};
use crate::state::{AppState, TaskState, relative_time};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::status_badge;
use crate::ui::markdown::plain_markdown_el;

pub(super) fn annotation(state: &AppState, id: &str, theme: &UsineTheme) -> El {
    let Some(task) = &state.active_task else {
        return col();
    };
    let review = &task.review;
    if id == QUESTION {
        return question_box(review, state.can_ask_about_lines(), theme);
    }
    let Some(sequence) = id
        .strip_prefix("review-note-")
        .and_then(|id| id.parse().ok())
    else {
        return col();
    };
    let Some(note) = review.notes.iter().find(|note| note.sequence == sequence) else {
        return col();
    };
    row()
        .key(id.to_owned())
        .w_full()
        .h(34.0)
        .center_y()
        .gap(8.0)
        .px(12.0)
        .fill(theme.colors.panel)
        .hover(theme.colors.surface_hover)
        .cursor(Cursor::Pointer)
        .role("button")
        .label(note.question.clone())
        .on_press(move |s: &mut AppState| {
            if let Some(task) = &mut s.active_task {
                task.review.open = Some(sequence);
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

fn cancel(s: &mut AppState) {
    if let Some(task) = &mut s.active_task {
        task.cancel_question();
    }
}

fn question_box(review: &TaskReview, allowed: bool, theme: &UsineTheme) -> El {
    let pending = review.sending().is_some();
    let Some(editor) = review.input() else {
        return col();
    };
    let input = TextArea::new(editor)
        .placeholder("Ask the supervisor about these lines…")
        .width(None)
        .auto_grow(2, 6)
        .scroll_bar_styled(theme.scroll_bar())
        .read_only(pending)
        .on_edit_opt(|s: &mut AppState| s.active_task.as_mut()?.review.edit_input())
        .on_key_preview(|s: &mut AppState, ev: &KeyEvent, _| {
            if ev.key != Key::Escape {
                return false;
            }
            if let Some(task) = &mut s.active_task {
                task.dismiss_review();
            }
            true
        })
        .on_submit(|s: &mut AppState, _| s.send_question())
        .build(&theme.kit)
        .key("review-input");
    col()
        .key(QUESTION)
        .w_full()
        .padding(12.0)
        .gap(8.0)
        .fill(theme.colors.panel)
        .child(input)
        .children(review.problem().map(|message| {
            text(message.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.run_failed))
                .wrap_anywhere()
        }))
        .child(
            row()
                .w_full()
                .justify_end()
                .center_y()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .disabled(pending)
                        .on_press(cancel)
                        .build(&theme.kit)
                        .key("review-cancel"),
                )
                .child(
                    Button::new("Send")
                        .control_size(ControlSize::Small)
                        .disabled(!allowed || !review.can_send())
                        .on_press(AppState::send_question)
                        .build(&theme.kit)
                        .key("review-send"),
                ),
        )
}

fn close(s: &mut AppState) {
    if let Some(task) = &mut s.active_task {
        task.review.open = None;
    }
}

pub(in crate::ui::task_detail) fn mount(
    task: &TaskState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let review = &task.review;
    let (Some(sequence), Some(id)) = (review.open, review.conversation.clone()) else {
        return;
    };
    let Some(note) = review.notes.iter().find(|n| n.sequence == sequence) else {
        return;
    };
    let quote = &note.quote.range;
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
        .anchor_key(note.key())
        .placement(Placement::BottomStart)
        .width(theme.layout.modal_md_w)
        .open(true)
        .on_close(close)
        .child(body)
        .mount(theme, overlays);
}
