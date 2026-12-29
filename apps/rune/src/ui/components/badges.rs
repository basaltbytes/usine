//! Status indicators, GitHub item marks, and the named uses of [`Pill`].

use rune::{Color, Cursor, El, Icon, Tx, el, icon, row, text};

use crate::state::AppState;
use crate::theme::{RADIUS_XXS, UsineTheme, icons};
use crate::ui::components::brand::usine_mark_running_el;
use crate::ui::components::link_routing::{is_http_or_https_url, open_external_url};
use crate::ui::components::pill::{Pill, state_mark};

/// Returns the state-specific GitHub issue/PR icon matching `apps/web/src/components/item/mark.tsx`.
pub fn item_state_icon(kind: &str, state: &str) -> &'static Icon {
    match (kind, state) {
        (_, "issue-closed") => &icons::ISSUE_CLOSED,
        (_, "pr-merged") => &icons::PR_MERGED,
        (_, "pr-closed") => &icons::PR_CLOSED,
        ("pr" | "pull_request", _) | (_, "pr-open") => &icons::PULL_REQUEST,
        _ => &icons::ISSUE,
    }
}

pub const MONO_CHIP_MAX_W: f32 = 340.0;
const ITEM_MARK_ICON: f32 = 14.0;
const ITEM_MARK_GAP: f32 = 4.0;
const ITEM_MARK_FONT: rune::TextStyle = rune::TextStyle::new(12.0, 400.0)
    .mono()
    .lh(16.0)
    .features("'tnum' 1");

pub fn item_mark_width(number: u64) -> f32 {
    let (width, _) = rune::text::measure(&format!("#{number}"), &[], ITEM_MARK_FONT, None);
    ITEM_MARK_ICON + ITEM_MARK_GAP + width.ceil()
}

/// Renders a GitHub item mark (`icon + #number`) colored by exact item state, optionally clickable
/// to open its GitHub URL.
pub fn item_mark_el(
    kind: &str,
    state: &str,
    number: u64,
    url: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let glyph = item_state_icon(kind, state);
    let tone = theme.colors.item_state_tone(state);
    let state_word = match state {
        "issue-open" | "pr-open" | "open" => "open",
        "pr-merged" | "merged" => "merged",
        "issue-closed" | "pr-closed" | "closed" => "closed",
        other => other,
    };
    let kind_word = if kind == "pr" || kind == "pull_request" || state.starts_with("pr-") {
        "Pull request"
    } else {
        "Issue"
    };
    let tip = format!("{kind_word} #{number}, {state_word}");
    let href = url.filter(|u| is_http_or_https_url(u));

    let num_el = text(format!("#{number}"))
        .font(ITEM_MARK_FONT)
        .color(theme.ink(tone));
    let num_wrap = if href.is_some() {
        el().child(num_el).child(
            el().pin(Some(0.0), None, Some(0.0), Some(0.0))
                .h(1.0)
                .fill(tone)
                .group_opacity(0.0, 1.0)
                .a11y_hidden(),
        )
    } else {
        num_el
    };

    let mut chip = row()
        .gap(ITEM_MARK_GAP)
        .center_y()
        .shrink_by(0.0)
        .help(tip)
        .child(icon(glyph, ITEM_MARK_ICON).color(tone).a11y_hidden())
        .child(num_wrap);

    if let Some(href) = href {
        let href = href.to_owned();
        chip = chip
            .radius(theme.kit.radius.xs)
            .hover_group()
            .cursor(Cursor::Pointer)
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                open_external_url(s, &href, tx);
            });
    }
    chip
}

/// Renders a semantic status indicator in a uniform `12×12` slot: animated 7-tile `UsineMark` for
/// `"Running"`, or a centered 7px circular dot for settled/waiting states.
pub fn state_dot(state: &str, theme: &UsineTheme) -> El {
    if state.eq_ignore_ascii_case("running") {
        return usine_mark_running_el(12.0, theme);
    }
    let color = theme.colors.state_tone(state);
    tone_dot(color)
}

/// Renders a centered 7px circular status dot in a uniform `12x12` slot for an explicit color.
pub fn tone_dot(color: Color) -> El {
    row()
        .size(12.0, 12.0)
        .shrink_by(0.0)
        .center()
        .a11y_hidden()
        .child(
            el().size(7.0, 7.0)
                .radius(999.0)
                .shrink_by(0.0)
                .fill(color)
                .a11y_hidden(),
        )
}

const BAR_WIDTH: f32 = 5.0;
const BAR_GAP: f32 = 2.0;

/// The number of bars of [`slot_bars`].
fn bar_count(used: u64, capacity: u64) -> Option<u64> {
    const MAX_BARS: u64 = 24;
    Some(capacity.max(used)).filter(|bars| *bars <= MAX_BARS)
}

/// The width that [`slot_bars`] takes.
pub fn slot_bars_width(used: u64, capacity: u64) -> Option<f32> {
    let bars = bar_count(used, capacity)? as f32;
    Some((bars * (BAR_WIDTH + BAR_GAP) - BAR_GAP).max(0.0))
}

/// One bar per worker slot, the used ones filled. `None` when there are too many to tell apart.
pub fn slot_bars(used: u64, capacity: u64, theme: &UsineTheme) -> Option<El> {
    bar_count(used, capacity).map(|bars| {
        row()
            .gap(BAR_GAP)
            .center_y()
            .shrink_by(0.0)
            .a11y_hidden()
            .children((0..bars).map(|slot| {
                el().size(BAR_WIDTH, 11.0)
                    .shrink_by(0.0)
                    .radius(RADIUS_XXS)
                    .fill(if slot < used {
                        theme.colors.run_active
                    } else {
                        theme.colors.surface_hover
                    })
            }))
    })
}

/// Renders the pill of a run, loop, or task state: its dot (or animated running mark) and its name.
pub fn status_badge(state: &str, label: Option<&str>, theme: &UsineTheme) -> El {
    let label = match label.unwrap_or(state) {
        "AwaitingCi" => "Waiting for CI",
        "HandedOff" => "Handed off",
        "needs-you" | "needs_you" => "Needs attention",
        "live" => "Active",
        "paused" => "Paused",
        other => other,
    };
    Pill::new(label)
        .tone(theme.colors.state_tone(state))
        .lead(state_mark(state, theme))
        .build(theme)
}

/// Renders a pill tinted with `tone`.
pub fn tone_pill(label: &str, tone: Color, theme: &UsineTheme) -> El {
    Pill::new(label).tone(tone).build(theme)
}

/// Renders a numeric count next to a toolbar icon or a sidebar row.
pub fn count_pill(count: usize, tone: Color, solid: bool, theme: &UsineTheme) -> El {
    let pill = Pill::new(count.to_string()).tone(tone).compact();
    if solid { pill.solid() } else { pill }.build(theme)
}

/// Renders a file path, identifier, or name from configuration.
pub fn mono_chip(label: impl Into<String>, theme: &UsineTheme) -> El {
    Pill::code(label).max_w(MONO_CHIP_MAX_W).build(theme)
}

/// Renders the worker that runs an attempt.
pub fn worker_pill(worker: &str, theme: &UsineTheme) -> El {
    Pill::new(worker)
        .lead(
            text("Worker")
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.text_muted)),
        )
        .ink(theme.colors.info)
        .build(theme)
}
