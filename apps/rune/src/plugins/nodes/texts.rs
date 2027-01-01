//! The nodes for long texts: a report, code, and a patch.

use std::borrow::Cow;
use std::rc::Rc;

use rune::{El, GrowthSpec, ScrollSpec, col};
use rune_kit::ScrollBar;
use rune_psychoscript::NodeArgs;
use usine_rune_core::transcript::{DiffLine, parse_unified_diff};

use super::{flag, text};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::code_lines::{MAX_CODE_PANEL_HEIGHT, code_view};
use crate::ui::components::diff_lines::DiffLines;
use crate::ui::components::surface_card;
use crate::ui::markdown::markdown_with_html_el;

/// The height of a line of a patch before it was drawn.
const DIFF_LINE_HEIGHT: f32 = 24.0;

/// Whether the script set `h` or `maxH`, which the engine applies to the node itself.
fn has_height(args: &NodeArgs) -> Result<bool, String> {
    flag(args, "hasHeight")
}

/// Scrolls `body` when the script gives it less height than it needs.
pub(super) fn in_height(args: &NodeArgs, body: El, theme: &UsineTheme) -> Result<El, String> {
    if !has_height(args)? {
        return Ok(body);
    }
    let area = area().scroll(ScrollSpec::default()).child(body);
    let area = area.scroll_bar_styled(theme.scroll_bar());
    Ok(col().w_full().min_w(0.0).child(area))
}

/// A scrolling area that is as high as what is in it, or as the room that its frame leaves.
fn area() -> El {
    col().key("area").w_full().min_h(0.0).shrink()
}

/// The frame of code around a scrolling `area`.
fn code_card(args: &NodeArgs, area: El, theme: &UsineTheme) -> Result<El, String> {
    let card = surface_card(col(), theme)
        .w_full()
        .min_w(0.0)
        .border_layout()
        .clip_rounded(theme.kit.radius.sm)
        .child(area);
    Ok(if has_height(args)? {
        card
    } else {
        card.max_h(MAX_CODE_PANEL_HEIGHT)
    })
}

pub(super) fn markdown(
    args: &NodeArgs,
    _: Vec<El>,
    source: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let body = markdown_with_html_el(source, "plugin-markdown", theme);
    in_height(args, body, theme)
}

pub(super) fn code(
    args: &NodeArgs,
    _: Vec<El>,
    source: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    code_lines(args, source, text(args, "language")?, theme)
}

fn code_lines(
    args: &NodeArgs,
    source: &str,
    language: Option<String>,
    theme: &UsineTheme,
) -> Result<El, String> {
    let lines = code_view(source, language, theme)
        .by_line(true)
        .internal_scroll(false)
        .build(&theme.detail_kit());
    let bar = theme.scroll_bar();
    let area = area().scroll_xy().child(lines);
    let area = area.scroll_bars_xy_styled(bar, bar.horizontal());
    code_card(args, area, theme)
}

/// A text without a hunk is no patch, and shows as code.
pub(super) fn diff(
    args: &NodeArgs,
    _: Vec<El>,
    patch: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let lines = parse_unified_diff(patch);
    let is_hunk = |line: &DiffLine| matches!(line, DiffLine::HunkHeader { .. });
    if !lines.iter().any(is_hunk) {
        return code_lines(args, patch, None, theme);
    }
    let lines = Rc::new(DiffLines::in_files(lines, theme));
    let rows = col()
        .key("plugin-diff-lines")
        .w_full()
        .py(4.0)
        .growth(GrowthSpec::default())
        .instant_changes()
        .virtual_rows(
            lines.len(),
            DIFF_LINE_HEIGHT,
            |_: &AppState, at| Cow::Owned(at.to_string()),
            move |state: &AppState, at| lines.row(at, &state.theme).unwrap_or_else(rune::el),
        );
    let area = area().scroll(ScrollSpec::default()).child(rows);
    code_card(args, area.scroll_bar_styled(theme.scroll_bar()), theme)
}
