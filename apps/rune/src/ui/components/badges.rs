//! Shared semantic badges, status indicators, pills, mono chips, metric pills, keycaps, and
//! GitHub item marks.

use rune::{Color, Cursor, El, Icon, Tx, el, icon, row, text};

use crate::state::AppState;
use crate::theme::{RADIUS_XXS, UsineTheme, icons, tone_border};
use crate::ui::components::brand::usine_mark_running_el;
use crate::ui::components::link_routing::{is_http_or_https_url, open_external_url};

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

    let num_el = text(format!("#{number}")).font(ITEM_MARK_FONT).color(tone);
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

/// One bar per worker slot, the used ones filled. `None` when there are too many to tell apart.
pub fn slot_bars(used: u64, capacity: u64, theme: &UsineTheme) -> Option<El> {
    const MAX_BARS: u64 = 24;
    let bars = capacity.max(used);
    (bars <= MAX_BARS).then(|| {
        row()
            .gap(2.0)
            .center_y()
            .shrink_by(0.0)
            .a11y_hidden()
            .children((0..bars).map(|slot| {
                el().size(5.0, 11.0)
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

/// Renders a compact status pill with a semantic dot (or animated running mark) and readable
/// sentence-case label.
pub fn status_badge(state: &str, label: Option<&str>, theme: &UsineTheme) -> El {
    let tone = theme.colors.state_tone(state);
    let text_label = match label.unwrap_or(state) {
        "AwaitingCi" => "Waiting for CI",
        "HandedOff" => "Handed off",
        "needs-you" | "needs_you" => "Needs attention",
        "live" => "Active",
        "paused" => "Paused",
        other => other,
    };
    let indicator = if state.eq_ignore_ascii_case("running") {
        usine_mark_running_el(12.0, theme)
    } else {
        el().size(6.0, 6.0)
            .radius(999.0)
            .shrink_by(0.0)
            .fill(tone)
            .a11y_hidden()
    };
    row()
        .h(22.0)
        .px(8.0)
        .gap(6.0)
        .center_y()
        .radius(999.0)
        .fill(tone.alpha(0.13))
        .border(1.0, tone_border(tone))
        .child(indicator)
        .child(
            text(text_label.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(tone),
        )
}

/// Renders a status pill tinted with the state color.
pub fn tone_pill(label: &str, tone: Color, theme: &UsineTheme) -> El {
    row()
        .h(22.0)
        .px(8.0)
        .center_y()
        .shrink_by(0.0)
        .radius(999.0)
        .fill(tone.alpha(0.14))
        .border(1.0, tone_border(tone))
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(tone)
                .single_line(),
        )
}

pub fn compact_pill(label: &str, tone: Color, theme: &UsineTheme) -> El {
    tone_pill(label, tone, theme).h(20.0).px(6.0)
}

/// Renders a compact numeric count badge for toolbar icons and headers.
pub fn count_pill(count: usize, tone: Color, solid: bool, theme: &UsineTheme) -> El {
    let (fill, fg) = if solid {
        (tone, theme.colors.ink_on_accent)
    } else {
        (tone.alpha(0.15), tone)
    };
    row()
        .h(18.0)
        .px(6.0)
        .center()
        .shrink_by(0.0)
        .radius(999.0)
        .fill(fill)
        .child(text(count.to_string()).font(theme.tabular_sm()).color(fg))
}

/// Renders a compact monospace square chip for file paths, revision numbers, and identifiers.
pub fn mono_chip(label: impl Into<String>, theme: &UsineTheme) -> El {
    row()
        .h(22.0)
        .px(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .radius(theme.kit.radius.xs)
        .fill(theme.colors.surface)
        .border(1.0, theme.colors.border_subtle)
        .child(
            text(label.into())
                .font(theme.mono_sm())
                .color(theme.colors.text_secondary)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
}

/// Compact key/value metric pill with tabular numerals.
pub fn metric_pill(
    label: &str,
    value: impl Into<String>,
    tone: Option<Color>,
    theme: &UsineTheme,
) -> El {
    let value_color = tone.unwrap_or(theme.colors.text);
    row()
        .h(26.0)
        .px(8.0)
        .gap(6.0)
        .center_y()
        .radius(999.0)
        .fill(theme.colors.panel)
        .border(1.0, theme.colors.border_subtle)
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        )
        .child(text(value.into()).font(theme.mono_sm()).color(value_color))
}

/// Subtle keyboard shortcut badge.
pub fn keycap(label: &str, theme: &UsineTheme) -> El {
    row()
        .h(20.0)
        .px(6.0)
        .center()
        .radius(theme.kit.radius.xs)
        .fill(theme.colors.surface)
        .border(1.0, theme.colors.border_subtle)
        .child(
            text(label.to_owned())
                .font(theme.mono_sm())
                .color(theme.colors.text_muted),
        )
}
