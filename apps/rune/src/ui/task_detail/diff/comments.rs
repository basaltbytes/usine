//! The rows of the comments that the operator wrote, under the lines of the diff.

use rune::{Color, Cursor, El, Icon, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::config::Destination;

use super::review::{BAND_H, GUTTER};
use crate::commands::diff::row_button_key;
use crate::commands::{CommandCall, OpensPage, ids};
use crate::state::AppState;
use crate::state::review::comments::{CommentState, DiffComment};
use crate::state::review::{COMMENT_ROW, DELETED_ROW, ReviewPlan, destination_name};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::tone_pill;

const MAX_LINES: usize = 8;

/// A small button of a row. It shows without hover, so that it also works without a pointer.
pub fn row_button(label: &str, call: CommandCall, enabled: bool, theme: &UsineTheme) -> El {
    let key = row_button_key(&call);
    Button::new(label)
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .disabled(!enabled)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(call.clone(), tx);
        })
        .build(&theme.kit)
        .key(key)
        .shrink_by(0.0)
}

pub fn destination_icon(destination: &Destination) -> &'static Icon {
    match destination {
        Destination::Supervisor => &icons::SPARKLES,
        Destination::Run { .. } => &icons::PLAY,
    }
}

/// Who gets the comment, as its row and the list show it.
pub fn destination_label(destination: &Destination, theme: &UsineTheme) -> El {
    text(destination_name(destination).to_owned())
        .font(theme.kit.ty.small)
        .color(theme.colors.text_muted)
        .shrink_by(0.0)
}

pub fn edit_button(comment: &DiffComment, plan: &ReviewPlan, theme: &UsineTheme) -> El {
    let call = ids::DIFF_EDIT_COMMENT.on(comment.id);
    row_button("Edit", call, plan.can_edit, theme)
}

pub fn delete_button(comment: &DiffComment, plan: &ReviewPlan, theme: &UsineTheme) -> El {
    let call = ids::DIFF_DELETE_COMMENT.on(comment.id);
    row_button("Delete", call, plan.can_delete(comment.id), theme)
}

/// Sends one comment, for the first time or again.
pub fn send_button(comment: &DiffComment, plan: &ReviewPlan, theme: &UsineTheme) -> El {
    let label = match comment.state {
        CommentState::Pending => "Send now",
        _ => "Retry",
    };
    let call = ids::DIFF_SEND_COMMENT.on(comment.id);
    row_button(label, call, plan.can_send(comment.id), theme)
}

/// What came of the last send of a comment if it failed, then why the comment can't go out now.
pub fn problems(comment: &DiffComment, plan: &ReviewPlan, theme: &UsineTheme) -> Vec<El> {
    let failed = theme.colors.run_failed;
    let last_send = match &comment.state {
        CommentState::Unconfirmed(_) => state_label(&comment.state, theme),
        CommentState::Failed(error) => Some((&error[..], failed)),
        CommentState::Pending => None,
        CommentState::Sending(_) | CommentState::Sent(_) => return Vec::new(),
    };
    let now = plan.problem(&comment.destination);
    let now = now.map(|problem| (problem, failed));
    let line = |(problem, tone): (&str, Color)| {
        text(problem.to_owned())
            .font(theme.kit.ty.small)
            .color(theme.ink(tone))
            .w_full()
            .wrap_anywhere()
    };
    last_send.into_iter().chain(now).map(line).collect()
}

pub fn undo_button(theme: &UsineTheme) -> El {
    row_button("Undo", ids::DIFF_UNDO_DELETE.into(), true, theme)
}

pub fn deleted_text(theme: &UsineTheme) -> El {
    text("Comment deleted")
        .font(theme.kit.ty.small)
        .color(theme.colors.text_muted)
        .grow(1.0)
}

/// The band of a row: as high as a note while its text has one line.
fn band(theme: &UsineTheme) -> El {
    row()
        .w_full()
        .min_h(BAND_H)
        .items_start()
        .gap(8.0)
        .px(GUTTER)
        .fill(theme.colors.panel)
}

/// The part of a band that stays on its first line.
fn first_line() -> El {
    row().h(BAND_H).center_y().gap(8.0).shrink_by(0.0)
}

pub(super) fn deleted_row(theme: &UsineTheme) -> El {
    band(theme)
        .key(DELETED_ROW)
        .center_y()
        .child(deleted_text(theme))
        .child(undo_button(theme))
}

/// The label of a state, and its colour. `None` for a comment that a run has.
pub fn state_label(state: &CommentState, theme: &UsineTheme) -> Option<(&'static str, Color)> {
    let colors = &theme.colors;
    Some(match state {
        CommentState::Pending => ("Pending", colors.text_muted),
        CommentState::Sending(_) => ("Sending…", colors.run_active),
        CommentState::Failed(_) => ("Couldn't send", colors.run_failed),
        CommentState::Unconfirmed(_) => ("Couldn't confirm that this was sent", colors.warning),
        CommentState::Sent(_) => return None,
    })
}

pub(super) fn comment_row(comment: &DiffComment, plan: &ReviewPlan, theme: &UsineTheme) -> El {
    let Some((label, tone)) = state_label(&comment.state, theme) else {
        return sent_row(comment, theme);
    };
    // A row has no room for this label beside its text, so it stands under the text.
    let doubt = matches!(comment.state, CommentState::Unconfirmed(_));
    let mut body = col().grow(1.0).min_w(0.0).py(8.0).gap(4.0).child(
        text(comment.text.clone())
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text)
            .w_full()
            .wrap_anywhere()
            .max_lines(MAX_LINES),
    );
    body = body.children(problems(comment, plan, theme));
    let mut end = first_line()
        .children((!doubt).then(|| tone_pill(label, tone, theme)))
        .child(destination_label(&comment.destination, theme));
    if comment.is_open() {
        end = end.child(
            row()
                .center_y()
                .child(edit_button(comment, plan, theme))
                .child(delete_button(comment, plan, theme))
                .child(send_button(comment, plan, theme)),
        );
    }
    band(theme)
        .key(format!("{COMMENT_ROW}{}", comment.id))
        .role("group")
        .label(comment.text.clone())
        .child(first_line().child(
            icon(destination_icon(&comment.destination), 14.0).color(theme.colors.text_muted),
        ))
        .child(body)
        .child(end)
}

/// A comment that a run has. The server accepted it; the run's transcript shows what came of it.
fn sent_row(comment: &DiffComment, theme: &UsineTheme) -> El {
    let Destination::Run { id, name } = &comment.destination else {
        return col();
    };
    let open = ids::RUN_OPEN.on(id.as_str());
    let page = open.clone();
    band(theme)
        .key(format!("{COMMENT_ROW}{}", comment.id))
        .center_y()
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .role("button")
        .focusable(true)
        .press_on_return()
        .label(comment.first_line().to_owned())
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.follow_link(open.clone(), tx);
        })
        .opens_page(page)
        .child(icon(&icons::PLAY, 14.0).color(theme.colors.text_muted))
        .child(
            text(comment.first_line().to_owned())
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text)
                .grow(1.0)
                .min_w(0.0)
                .truncate(),
        )
        .child(tone_pill(
            &format!("Sent to {name}"),
            theme.colors.run_succeeded,
            theme,
        ))
        .child(row_button(
            "Remove",
            ids::DIFF_DELETE_COMMENT.on(comment.id),
            true,
            theme,
        ))
}
