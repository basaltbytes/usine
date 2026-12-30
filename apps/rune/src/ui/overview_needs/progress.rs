//! How much the pull request of a used-up cycle budget grew, and its newest review.

use rune::{Cursor, El, Tx, row, text};
use usine_rune_core::api::types::{NeedView, PullRequestSize};

use crate::state::{AppState, format_int};
use crate::theme::UsineTheme;
use crate::ui::components::open_external_url;

fn size_el(size: PullRequestSize, theme: &UsineTheme) -> El {
    let count = |sign: char, lines: u64, color| {
        text(format!("{sign}{}", format_int(lines)))
            .font(theme.tabular_sm())
            .color(theme.ink(color))
    };
    row()
        .gap(4.0)
        .child(count('+', size.additions, theme.colors.run_succeeded))
        .child(count('−', size.deletions, theme.colors.run_failed))
}

/// The size of the pull request at the first run of the cycle and now, the factor that the server
/// reports, and a link to the newest review. `None` for an entry without these facts.
pub(super) fn pull_request_progress(need: &NeedView, key: &str, theme: &UsineTheme) -> Option<El> {
    let growth = need.growth();
    let review = need.latest_review_url();
    if growth.is_none() && review.is_none() {
        return None;
    }
    let mut facts = row().gap(12.0).center_y().flex_wrap();
    if let Some(growth) = growth {
        let arrow = text("→")
            .font(theme.tabular_sm())
            .color(theme.colors.text_muted);
        facts = facts.child(
            row()
                .gap(6.0)
                .center_y()
                .child(size_el(growth.first, theme))
                .child(arrow)
                .child(size_el(growth.current, theme)),
        );
        facts = facts.children(growth.factor.map(|factor| {
            text(format!("{factor:.1}×"))
                .font(theme.tabular_sm())
                .color(theme.colors.text)
        }));
    }
    Some(facts.children(review.map(|url| {
        let url = url.to_owned();
        text("Latest review")
            .font(theme.kit.ty.small)
            .key(format!("{key}-latest-review"))
            .role("link")
            .color(theme.ink(theme.colors.info))
            .cursor(Cursor::Pointer)
            .help(url.clone())
            .on_press(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx))
    })))
}
