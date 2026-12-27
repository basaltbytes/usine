use rune::{El, InlineAlign, InlineBox, col, row, text};

use crate::state::AppState;
use crate::theme::UsineTheme;

/// A leading mark occupies the start of the first line, including when the title wraps.
pub fn page_heading(
    title: El,
    mark: Option<(El, f32)>,
    subtitle: Option<El>,
    actions: Option<El>,
    theme: &UsineTheme,
) -> El {
    let style = theme.heading_xl();
    let mut title = title
        .key("page-title")
        .role("heading")
        .font(style)
        .color(theme.colors.text)
        .grow(1.0)
        .shrink()
        .min_w(0.0);
    if let Some((mark, width)) = mark {
        title = title.inline(
            0,
            InlineBox::new(width + 10.0, 20.0).align(InlineAlign::TextCenter),
            row().center_y().child(mark),
        );
    }
    let mut line = row().w_full().gap(12.0).items_start().child(title);
    if let Some(actions) = actions {
        line = line.child(
            row()
                .key("page-actions")
                .min_h(style.line_height)
                .center_y()
                .shrink()
                .min_w(0.0)
                .child(actions),
        );
    }
    let mut header = col().key("page-header").w_full().gap(4.0).child(line);
    if let Some(subtitle) = subtitle {
        header = header.child(col().key("page-subtitle").w_full().child(subtitle));
    }
    header
}

pub(super) fn page_status(state: &AppState, theme: &UsineTheme) -> El {
    let time = match &state.refresh.last_updated {
        Some(time) => format!("Last updated {time}"),
        None => "Waiting for the first refresh".to_owned(),
    };
    let parts: Vec<String> = [time].into_iter().chain(warnings(state)).collect();
    status(parts.join(" · "), theme)
}

/// What is wrong with the updates of a page that doesn't say when it was last updated.
pub(crate) fn refresh_warning(state: &AppState, theme: &UsineTheme) -> Option<El> {
    let warnings: Vec<String> = warnings(state).collect();
    (!warnings.is_empty()).then(|| status(warnings.join(" · "), theme))
}

fn warnings(state: &AppState) -> impl Iterator<Item = String> {
    let disconnected =
        (!state.sse_live).then(|| "Live updates disconnected. Checking every minute.".to_owned());
    let failing = state.refresh.warning().map(|error| {
        format!(
            "Refresh failing for over a minute: {}. Showing last available data.",
            error.trim_end_matches('.')
        )
    });
    disconnected.into_iter().chain(failing)
}

fn status(line: String, theme: &UsineTheme) -> El {
    text(line)
        .key("refresh-status")
        .role("status")
        .font(theme.kit.ty.small)
        .color(theme.colors.text_muted)
        .wrap()
}
