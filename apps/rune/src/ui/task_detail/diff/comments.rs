//! The rows of the comments that the operator wrote, under the lines of the diff.

use rune::{Color, Cursor, El, Icon, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::config::{CommentState, Destination};
use uuid::Uuid;

use super::review::{BAND_H, GUTTER};
use crate::commands::diff::row_button_key;
use crate::commands::{CommandCall, ids};
use crate::state::AppState;
use crate::state::review::comments::{DiffComment, Listed, PullComments};
use crate::state::review::{COMMENT_ROW, DELETED_ROW, Outgoing, destination_name};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::tone_pill;

const MAX_LINES: usize = 8;

/// What the rows, the box, the toolbar, and the list show. It is worked out once for each build of
/// the diff, because every row with a comment builds again then.
pub struct Reviewing {
    pub destinations: Vec<Destination>,
    /// Why the comments to a run can't go out, for each comment.
    problems: Vec<(Uuid, String)>,
    /// The comments that can go out now on their own.
    sendable: Vec<Uuid>,
    can_edit: bool,
    pub outgoing: Vec<Outgoing>,
    pub can_send: bool,
}

impl Reviewing {
    pub fn new(state: &AppState) -> Self {
        let comments = state
            .comments_on_screen()
            .map_or(&[][..], |review| &review.comments);
        let open = || comments.iter().filter(|comment| comment.is_open());
        Self {
            destinations: state.diff_destinations(),
            problems: open()
                .filter_map(|c| Some((c.id, state.destination_problem(&c.destination)?)))
                .collect(),
            sendable: open()
                .map(|comment| comment.id)
                .filter(|id| state.can_send_comment(*id))
                .collect(),
            can_edit: state.can_edit_comment(),
            outgoing: state.outgoing(),
            can_send: state.can_send_comments(),
        }
    }

    fn problem(&self, id: Uuid) -> Option<&str> {
        let mut problems = self.problems.iter();
        let (_, problem) = problems.find(|(comment, _)| *comment == id)?;
        Some(problem)
    }
}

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

pub fn edit_button(comment: &DiffComment, reviewing: &Reviewing, theme: &UsineTheme) -> El {
    let call = ids::DIFF_EDIT_COMMENT.on(comment.id);
    row_button("Edit", call, reviewing.can_edit, theme)
}

pub fn delete_button(comment: &DiffComment, theme: &UsineTheme) -> El {
    row_button(
        "Delete",
        ids::DIFF_DELETE_COMMENT.on(comment.id),
        true,
        theme,
    )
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
        CommentState::Sending => ("Sending…", colors.run_active),
        CommentState::Failed(_) => ("Couldn't send", colors.run_failed),
        CommentState::Unconfirmed => ("Couldn't confirm that this was sent", colors.warning),
        CommentState::Sent(_) => return None,
    })
}

pub(super) fn comment_row(comment: &DiffComment, reviewing: &Reviewing, theme: &UsineTheme) -> El {
    let Some((label, tone)) = state_label(&comment.state, theme) else {
        return sent_row(comment, theme);
    };
    // A row has no room for this label beside its text, so it stands under the text.
    let doubt = comment.state == CommentState::Unconfirmed;
    let below = match &comment.state {
        CommentState::Failed(error) => Some(error.as_str()),
        CommentState::Unconfirmed => Some(label),
        _ => None,
    };
    let problem = if doubt {
        below
    } else {
        reviewing.problem(comment.id).or(below)
    };
    let mut body = col().grow(1.0).min_w(0.0).py(8.0).gap(4.0).child(
        text(comment.text.clone())
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text)
            .w_full()
            .wrap_anywhere()
            .max_lines(MAX_LINES),
    );
    if let Some(problem) = problem {
        body = body.child(
            text(problem.to_owned())
                .font(theme.kit.ty.small)
                .color(if doubt { tone } else { theme.colors.run_failed })
                .w_full()
                .wrap_anywhere(),
        );
    }
    let mut end = first_line()
        .children((!doubt).then(|| tone_pill(label, tone, theme)))
        .child(destination_label(&comment.destination, theme));
    if comment.is_open() {
        let send = match comment.state {
            CommentState::Pending => "Send now",
            _ => "Retry",
        };
        let send = row_button(
            send,
            ids::DIFF_SEND_COMMENT.on(comment.id),
            reviewing.sendable.contains(&comment.id),
            theme,
        );
        end = end.child(
            row()
                .center_y()
                .child(edit_button(comment, reviewing, theme))
                .child(delete_button(comment, theme))
                .child(send),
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
    band(theme)
        .key(format!("{COMMENT_ROW}{}", comment.id))
        .center_y()
        .hover(theme.colors.surface_hover)
        .cursor(Cursor::Pointer)
        .role("button")
        .focusable(true)
        .press_on_return()
        .label(comment.first_line().to_owned())
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(open.clone(), tx);
        })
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

/// The rows that the list shows, in its order.
pub fn listed(state: &AppState) -> Vec<Listed<'_>> {
    let Some(shown) = state.diff_on_screen() else {
        return Vec::new();
    };
    state
        .comments_on_screen()
        .map(|review: &PullComments| review.listed(shown.diff))
        .unwrap_or_default()
}
