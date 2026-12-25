//! The buttons at the end of the diff's toolbar that list and send the comments, and the list.

use rune::{Cursor, El, ScrollSpec, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Placement, Popover, ScrollBar};

use super::comments::{
    Reviewing, delete_button, deleted_text, destination_label, edit_button, listed, state_label,
    undo_button,
};
use super::review::comment_box;
use crate::commands::diff::{COMMENT_LIST, listed_row};
use crate::commands::ids;
use crate::state::AppState;
use crate::state::review::comments::Listed;
use crate::state::review::destination_name;
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{tone_pill, with_shortcut_help};

const LIST: &str = "review-comments";
const MAX_QUOTED_LINES: usize = 4;

/// The buttons, while the pull request has comments that aren't sent.
pub(super) fn buttons(state: &AppState, reviewing: &Reviewing, theme: &UsineTheme) -> Option<El> {
    let rows = listed(state);
    let count = rows.iter().filter(|row| !row.deleted).count();
    let open = state.diff_comments.list_open;
    if count == 0 && !(open && !rows.is_empty()) {
        return None;
    }
    let list = Button::new(count.to_string())
        .icon(&icons::CONVERSATIONS)
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .help("Comments")
        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::DIFF_SHOW_COMMENTS, tx);
        })
        .build(&theme.kit)
        .label(format!("Comments ({count})"))
        .key("review-show-comments");
    let list = Popover::new(LIST)
        .trigger(list)
        .open(open)
        .build_trigger(&theme.kit);

    // The comments that go out, or while none can, all of them.
    let going = |row: &&Listed<'_>| {
        let mut messages = reviewing.outgoing.iter();
        !row.deleted && messages.any(|message| message.comments.contains(&row.comment.id))
    };
    let mut sent: Vec<_> = rows.iter().filter(going).collect();
    if sent.is_empty() {
        sent = rows.iter().filter(|row| !row.deleted).collect();
    }
    let first = sent.first().map(|row| &row.comment.destination);
    let label = match first {
        Some(first) if sent.iter().all(|row| row.comment.destination == *first) => {
            format!("Send to {} ({})", destination_name(first), sent.len())
        }
        _ => format!("Send all ({})", sent.len()),
    };
    let send = Button::new(label.clone())
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Small)
        .disabled(!reviewing.can_send)
        .help(label)
        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::DIFF_SEND, tx);
        })
        .build(&theme.kit)
        .key("review-send");
    let send = with_shortcut_help(send, state.chord(ids::DIFF_SEND));
    Some(row().gap(8.0).center_y().child(list).child(send))
}

/// Mounts the open list over the page.
pub(super) fn mount(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.diff_comments.list_open {
        return;
    }
    let rows = listed(state);
    if rows.is_empty() {
        return;
    }
    let reviewing = Reviewing::new(state);
    let review = state.comments_on_screen();
    let edited = review
        .and_then(|review| review.edited())
        .map(|comment| comment.id);
    let list = col()
        .key(COMMENT_LIST)
        .role("list")
        .label("Comments")
        .w_full()
        .max_h(420.0)
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .scroll_bar_styled(theme.scroll_bar())
        .directional_focus()
        .children(rows.iter().map(|row| {
            if row.outdated && edited == Some(row.comment.id) {
                comment_box(state, &reviewing, theme)
            } else {
                list_row(row, &reviewing, theme)
            }
        }));
    Popover::new(LIST)
        .label("Comments")
        .placement(Placement::BottomEnd)
        .width(theme.layout.modal_md_w)
        .padding(4.0)
        .open(true)
        .on_close_tx(|s: &mut AppState, _: &mut Tx| s.show_comment_list(false))
        .child(list)
        .mount(theme, overlays);
}

/// The first lines of a quote, without the indentation that they share.
fn quoted_lines(quote: &str) -> impl Iterator<Item = &str> {
    let lines = || quote.lines().take(MAX_QUOTED_LINES);
    let indents = lines().filter(|line| !line.trim().is_empty());
    let shared = indents
        .map(|line| line.len() - line.trim_start().len())
        .min();
    lines().map(move |line| line.get(shared.unwrap_or(0)..).unwrap_or_default())
}

fn list_row(listed: &Listed<'_>, reviewing: &Reviewing, theme: &UsineTheme) -> El {
    let comment = listed.comment;
    let band = row()
        .key(listed_row(comment.id))
        .role("listitem")
        .w_full()
        .items_start()
        .gap(8.0)
        .px(8.0)
        .py(6.0)
        .shrink_by(0.0);
    if listed.deleted {
        return band
            .center_y()
            .child(deleted_text(theme))
            .child(undo_button(theme));
    }
    let range = &comment.quote.range;
    let file = range.path.rsplit('/').next().unwrap_or(&range.path);
    let lines = if range.from == range.to {
        range.from.to_string()
    } else {
        format!("{}–{}", range.from, range.to)
    };
    let mut head = row().w_full().center_y().gap(8.0).child(
        text(format!("{file}:{lines}"))
            .font(theme.mono_sm())
            .color(theme.colors.text_secondary)
            .min_w(0.0)
            .truncate_middle(),
    );
    if listed.outdated {
        head = head.child(tone_pill("Outdated", theme.colors.warning, theme));
    } else if let Some((label, tone)) = state_label(&comment.state, theme)
        && label != "Pending"
    {
        head = head.child(tone_pill(label, tone, theme));
    }
    head = head.child(destination_label(&comment.destination, theme));
    let mut main = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(2.0)
        .px(4.0)
        .py(2.0)
        .radius(theme.kit.radius.sm)
        .child(head);
    if listed.outdated {
        main = main.children(quoted_lines(&comment.quote.text).map(|line| {
            text(line.to_owned())
                .font(theme.mono_sm())
                .color(theme.colors.text_muted)
                .w_full()
                .truncate()
        }));
    }
    main = main.child(
        text(comment.first_line().to_owned())
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text)
            .w_full()
            .truncate(),
    );
    if !listed.outdated {
        let show = ids::DIFF_SHOW_COMMENT.on(comment.id);
        main = main
            .role("button")
            .label(comment.first_line().to_owned())
            .cursor(Cursor::Pointer)
            .hover(theme.colors.surface_hover)
            .focusable(true)
            .press_on_return()
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.run_command(show.clone(), tx);
            });
    }
    let mut band = band.child(main);
    if comment.is_open() {
        band = band
            .child(edit_button(comment, reviewing, theme))
            .child(delete_button(comment, theme));
    }
    band
}
