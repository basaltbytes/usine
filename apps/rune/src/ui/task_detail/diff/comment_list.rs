//! The buttons at the end of the diff's toolbar that list and send the comments, and the list.

use rune::{Cursor, El, ScrollSpec, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Placement, Popover, ScrollBar};
use uuid::Uuid;

use super::comments::{
    delete_button, deleted_text, destination_label, edit_button, problems, send_button,
    state_label, undo_button,
};
use super::review::comment_box;
use crate::commands::diff::{COMMENT_LIST, listed_row};
use crate::commands::ids;
use crate::state::AppState;
use crate::state::review::comments::{CommentState, DiffComment};
use crate::state::review::{DraftTarget, Quote, ReviewPlan, destination_name};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{tone_pill, with_shortcut_help};

const LIST: &str = "review-comments";
/// The most height of a quote before it scrolls.
const QUOTE_H: f32 = 120.0;

/// The buttons, while the pull request has comments that aren't sent.
pub(super) fn buttons(state: &AppState, plan: &ReviewPlan, theme: &UsineTheme) -> Option<El> {
    let waiting = plan.rows.iter().filter(|row| !row.deleted);
    let comments: Vec<_> = state
        .comments_on_screen()
        .map(|review| waiting.filter_map(|row| review.get(row.id)).collect())
        .unwrap_or_default();
    let count = comments.len() + usize::from(plan.box_in_list);
    let open = state.diff_comments.list_open;
    if count == 0 && !(open && !plan.rows.is_empty()) {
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
    let send = (!comments.is_empty()).then(|| send_all(state, plan, &comments, theme));
    Some(row().gap(8.0).center_y().child(list).children(send))
}

/// The button that sends all `comments`. It counts those that go out, or while none can, all.
fn send_all(
    state: &AppState,
    plan: &ReviewPlan,
    comments: &[&DiffComment],
    theme: &UsineTheme,
) -> El {
    let going: Vec<_> = plan
        .messages()
        .map(|message| (&message.destination, message.comments.len()))
        .collect();
    let all = || comments.iter().map(|comment| (&comment.destination, 1));
    let going = if going.is_empty() {
        all().collect()
    } else {
        going
    };
    let count: usize = going.iter().map(|(_, count)| count).sum();
    let label = match going.first() {
        Some((first, _)) if going.iter().all(|(to, _)| to == first) => {
            format!("Send to {} ({count})", destination_name(first))
        }
        _ => format!("Send all ({count})"),
    };
    let send = Button::new(label.clone())
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Small)
        .disabled(!plan.can_send_all())
        .help(label)
        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::DIFF_SEND, tx);
        })
        .build(&theme.kit)
        .key("review-send");
    with_shortcut_help(send, state.chord(ids::DIFF_SEND))
}

/// Mounts the open list over the page.
pub(super) fn mount(
    state: &AppState,
    plan: &ReviewPlan,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let Some(review) = state.comments_on_screen() else {
        return;
    };
    if !state.diff_comments.list_open || plan.rows.is_empty() && !plan.box_in_list {
        return;
    }
    let edited = review.edited().map(|comment| comment.id);
    let new = review.draft.as_ref().filter(|_| plan.box_in_list);
    let new = new.map(|draft| {
        let quote = match &draft.target {
            DraftTarget::Lines(Ok(quote)) => Some(quote),
            _ => None,
        };
        displaced_box(state, quote, plan, theme)
    });
    let rows = plan.rows.iter().filter_map(|row| {
        if row.deleted {
            return Some(deleted_row(row.id, theme));
        }
        let comment = review.get(row.id)?;
        Some(if row.outdated && edited == Some(row.id) {
            displaced_box(state, Some(&comment.quote), plan, theme)
        } else {
            list_row(comment, row.outdated, plan, theme)
        })
    });
    let list = col()
        .key(COMMENT_LIST)
        .role("list")
        .label("Comments")
        .w_full()
        .max_h(420.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .directional_focus()
        .children(new)
        .children(rows)
        .scroll_bar_styled(theme.scroll_bar())
        .shrink()
        .min_h(0.0);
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

/// The box, with the quote that the diff doesn't show.
fn displaced_box(
    state: &AppState,
    quote: Option<&Quote>,
    plan: &ReviewPlan,
    theme: &UsineTheme,
) -> El {
    let quote = quote.map(|quote| {
        let head = row()
            .w_full()
            .center_y()
            .gap(8.0)
            .child(place(quote, theme))
            .child(tone_pill("Outdated", theme.colors.warning, theme));
        col()
            .w_full()
            .gap(2.0)
            .px(12.0)
            .pt(8.0)
            .child(head)
            .child(whole_quote(quote, "review-box-quote".to_owned(), theme))
    });
    col()
        .role("listitem")
        .w_full()
        .shrink_by(0.0)
        .children(quote)
        .child(comment_box(state, plan, theme))
}

/// The file and the lines of a quote.
fn place(quote: &Quote, theme: &UsineTheme) -> El {
    let range = &quote.range;
    let file = range.path.rsplit('/').next().unwrap_or(&range.path);
    let lines = if range.from == range.to {
        range.from.to_string()
    } else {
        format!("{}–{}", range.from, range.to)
    };
    text(format!("{file}:{lines}"))
        .font(theme.mono_sm())
        .color(theme.colors.text_secondary)
        .min_w(0.0)
        .truncate_middle()
}

/// All lines of a quote, without the indentation that they share. Only the list has them once the
/// diff doesn't.
fn whole_quote(quote: &Quote, key: String, theme: &UsineTheme) -> El {
    let lines = || quote.text.split('\n');
    let indents = lines().filter(|line| !line.trim().is_empty());
    let shared = indents
        .map(|line| line.len() - line.trim_start().len())
        .min()
        .unwrap_or_default();
    let shown: Vec<_> = lines()
        .map(|line| line.get(shared..).unwrap_or_default())
        .collect();
    col()
        .key(key)
        .role("group")
        .label("Quoted lines")
        .w_full()
        .max_h(QUOTE_H)
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(
            text(shown.join("\n"))
                .font(theme.mono_sm())
                .color(theme.colors.text_muted)
                .w_full()
                .wrap_anywhere(),
        )
        .scroll_bar_styled(theme.scroll_bar())
}

fn band(id: Uuid) -> El {
    row()
        .key(listed_row(id))
        .role("listitem")
        .w_full()
        .items_start()
        .gap(8.0)
        .px(8.0)
        .py(6.0)
        .shrink_by(0.0)
}

fn deleted_row(id: Uuid, theme: &UsineTheme) -> El {
    band(id)
        .center_y()
        .child(deleted_text(theme))
        .child(undo_button(theme))
}

fn list_row(comment: &DiffComment, outdated: bool, plan: &ReviewPlan, theme: &UsineTheme) -> El {
    let mut head = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .child(place(&comment.quote, theme));
    if outdated {
        head = head.child(tone_pill("Outdated", theme.colors.warning, theme));
    }
    // This label is too long for a pill beside **Outdated**, so it stands under the text.
    let says_below = outdated && matches!(comment.state, CommentState::Unconfirmed(_));
    if let Some((label, tone)) = state_label(&comment.state, theme)
        && comment.state != CommentState::Pending
        && !says_below
    {
        head = head.child(tone_pill(label, tone, theme));
    }
    head = head.child(destination_label(&comment.destination, theme));
    let first_line = text(comment.first_line().to_owned())
        .font(theme.kit.ty.small_medium)
        .color(theme.colors.text)
        .w_full()
        .truncate();
    let main = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(2.0)
        .px(4.0)
        .py(2.0)
        .radius(theme.kit.radius.sm)
        .child(head);
    let buttons = comment.is_open().then(|| {
        row()
            .center_y()
            .gap(8.0)
            .shrink_by(0.0)
            .child(edit_button(comment, plan, theme))
            .child(delete_button(comment, plan, theme))
    });
    if outdated {
        let key = format!("review-quote-{}", comment.id);
        let problems = col()
            .grow(1.0)
            .min_w(0.0)
            .gap(2.0)
            .children(problems(comment, plan, theme));
        let buttons = buttons.map(|row| row.child(send_button(comment, plan, theme)));
        let end = row()
            .w_full()
            .center_y()
            .gap(8.0)
            .child(problems)
            .children(buttons);
        return band(comment.id).child(
            main.child(whole_quote(&comment.quote, key, theme))
                .child(first_line)
                .child(end),
        );
    }
    let show = ids::DIFF_SHOW_COMMENT.on(comment.id);
    let main = main
        .child(first_line)
        .role("button")
        .label(comment.first_line().to_owned())
        .cursor(Cursor::Pointer)
        .hover(theme.colors.surface_hover)
        .focusable(true)
        .press_on_return()
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(show.clone(), tx);
        });
    band(comment.id).child(main).children(buttons)
}
