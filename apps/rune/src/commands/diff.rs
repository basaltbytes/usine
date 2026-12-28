//! The commands of the diff in the **Files** tab: what writes, sends, and lists its comments.

use rune::{Chord, ChordKey, ChordMod, Tx};
use usine_rune_core::config::Destination;
use uuid::Uuid;

use super::{
    Command, CommandCall, CommandId, KeyContext, Section, first_party::no_surface_over_page, ids,
};
use crate::state::AppState;
use crate::state::review::comments::PullComments;
use crate::state::review::{COMMENT_BOX, destination_target};

/// The text field of the open box.
pub const COMMENT_INPUT: &str = "review-input";
/// The list of comments while it is open.
pub const COMMENT_LIST: &str = "review-comments-list";

pub(super) fn commands() -> Vec<Command> {
    vec![
        Command::on_target(ids::DIFF_COMMENT, comment)
            .titled(|_| "Comment on the selected lines".into())
            .default_target(|s| {
                let destination = s.default_destination()?;
                Some(destination_target(&destination).to_owned())
            })
            .section(Section::Page)
            .chord(Chord::new(ChordKey::Char('c')))
            .available(can_comment)
            .when(diff_has_keys),
        page_command(ids::DIFF_ADD_COMMENT, "Add comment", |s, tx| {
            s.add_comment() && leave_box(s, tx)
        })
        .unlisted()
        .available(|s| s.diff_on_screen().is_some() && s.can_add_comment()),
        page_command(ids::DIFF_CANCEL, "Cancel comment", |s, tx| {
            s.cancel_comment() && leave_box(s, tx)
        })
        .unlisted()
        .available(|s| shown(s, |review| review.draft.is_some())),
        page_command(ids::DIFF_SEND, "Send comments", send)
            .chord(Chord::new(ChordKey::Enter).with(ChordMod::Primary))
            .available(|s| {
                s.diff_on_screen().is_some()
                    && (s.can_add_comment() || s.review_plan().can_send_all())
            })
            .when(|s, keys| {
                diff_has_keys(s, keys)
                    || no_surface_over_page(s, keys) && keys.focus_within(COMMENT_BOX)
            }),
        on_comment(ids::DIFF_SEND_COMMENT, |s, id, tx| {
            s.send_comment(id) && focus_diff(s, tx)
        }),
        on_comment(ids::DIFF_EDIT_COMMENT, |s, id, tx| {
            // A row of the list can be about lines far from those on screen.
            let listed = s.diff_comments.list_open;
            s.edit_comment(id) && (!listed || s.reveal_box(tx)) && focus_box(s, tx)
        }),
        on_comment(ids::DIFF_DELETE_COMMENT, |s, id, tx| {
            s.delete_comment(id) && leave_box(s, tx)
        }),
        page_command(ids::DIFF_UNDO_DELETE, "Undo delete", |s, tx| {
            s.undo_delete() && leave_box(s, tx)
        })
        .unlisted()
        .available(|s| shown(s, |review| review.deleted.is_some())),
        page_command(ids::DIFF_SHOW_COMMENTS, "Show comments", |s, tx| {
            let open = !s.diff_comments.list_open;
            s.show_comment_list(open);
            if open {
                focus_list(s, tx);
            }
        })
        .available(AppState::has_listed),
        on_comment(ids::DIFF_SHOW_COMMENT, |s, id, tx| {
            s.show_comment(id, tx) && focus_diff(s, tx)
        }),
    ]
}

fn page_command<R: super::Outcome>(
    id: CommandId,
    title: &'static str,
    run: impl Fn(&mut AppState, &mut Tx) -> R + 'static,
) -> Command {
    Command::new(id, title, run).section(Section::Page)
}

/// A command on one comment. A row, not the palette, says which one.
fn on_comment(
    id: CommandId,
    run: impl Fn(&mut AppState, Uuid, &mut Tx) -> bool + 'static,
) -> Command {
    Command::on_target(id, move |s, target, tx| {
        Uuid::parse_str(target).is_ok_and(|id| run(s, id, tx))
    })
    .target_form(|target| Uuid::parse_str(target).is_ok())
    .section(Section::Page)
    .unlisted()
    .available(|s| shown(s, |_| true))
}

/// Whether the diff on screen has comments for which `holds` is true.
fn shown(state: &AppState, holds: impl Fn(&PullComments) -> bool) -> bool {
    state.diff_on_screen().is_some() && state.comments_on_screen().is_some_and(holds)
}

fn can_comment(state: &AppState) -> bool {
    let selected = |shown: crate::state::review::ShownDiff<'_>| shown.diff.selection().is_some();
    (state.diff_on_screen().is_some_and(selected) || shown(state, |review| review.draft.is_some()))
        && !state.diff_destinations().is_empty()
}

/// Whether a plain key means the diff on screen: nothing covers the page, and the focus is nowhere,
/// or in the diff but not in the box, where the key is text.
fn diff_has_keys(state: &AppState, keys: &KeyContext<'_>) -> bool {
    let Some(key) = state.pull_on_screen() else {
        return false;
    };
    let in_diff = keys.focus_within(&viewport(key.pull)) && !keys.focus_within(COMMENT_BOX);
    no_surface_over_page(state, keys) && (!keys.has_focus() || in_diff)
}

/// The key of the scrolling part of a pull request's diff.
pub fn viewport(pull: u64) -> String {
    format!("pr-diff-viewport-{pull}")
}

fn focus_diff(state: &AppState, tx: &mut Tx) -> bool {
    if let Some(key) = state.pull_on_screen() {
        tx.focus(viewport(key.pull), false);
    }
    true
}

/// Moves the focus on from a box or a row that closed: to the list while it's open, else to the
/// diff.
pub fn leave_box(state: &AppState, tx: &mut Tx) -> bool {
    if state.diff_comments.list_open {
        focus_list(state, tx);
        return true;
    }
    focus_diff(state, tx)
}

/// The key of a comment's entry in the list.
pub fn listed_row(id: Uuid) -> String {
    format!("review-listed-{id}")
}

/// The key of the button that runs `call` in the row of a comment.
pub fn row_button_key(call: &CommandCall) -> String {
    call.to_string().replace([':', '.'], "-")
}

/// Focuses the first control of the open list.
fn focus_list(state: &AppState, tx: &mut Tx) {
    let plan = state.review_plan();
    let ring = tx.focus_visible();
    if plan.box_in_list {
        tx.focus_when_shown(COMMENT_INPUT, ring);
    } else if let Some(first) = plan.rows.first() {
        tx.focus_when_shown(listed_row(first.id), ring);
    }
}

fn focus_box(_: &AppState, tx: &mut Tx) -> bool {
    tx.scroll_into_view(COMMENT_BOX);
    tx.focus_when_shown(COMMENT_INPUT, false);
    true
}

fn comment(state: &mut AppState, target: &str, tx: &mut Tx) -> bool {
    let named = |destination: &Destination| destination_target(destination) == target;
    let destination = state.diff_destinations().into_iter().find(named);
    destination.is_some_and(|destination| state.open_comment_box(destination))
        && focus_box(state, tx)
}

/// Sends all pending comments. From the box, its comment goes out with them. Elsewhere it stays,
/// because the operator can still be writing it: without any other comment, the box gets the focus.
fn send(state: &mut AppState, tx: &mut Tx) -> bool {
    let added = tx.focus_within(COMMENT_BOX) && state.add_comment();
    if state.send_comments() || added {
        return focus_diff(state, tx);
    }
    state.reveal_box(tx) && focus_box(state, tx)
}
