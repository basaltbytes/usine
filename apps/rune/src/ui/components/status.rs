use rune::{El, text};

use crate::state::AppState;
use crate::theme::UsineTheme;

pub fn page_status(state: &AppState, theme: &UsineTheme) -> El {
    let mut line = match &state.refresh.last_updated {
        Some(time) => format!("Last updated {time}"),
        None => "Waiting for the first refresh".to_owned(),
    };
    if !state.sse_live {
        line.push_str(" · Live updates disconnected. Checking every minute.");
    }
    if let Some(error) = state.refresh.warning() {
        line.push_str(&format!(
            " · Refresh failing for over a minute: {}. Showing last available data.",
            error.trim_end_matches('.')
        ));
    }
    text(line)
        .key("refresh-status")
        // The previous page's timestamp must disappear as soon as navigation commits.
        .instant_changes()
        .role("status")
        .font(theme.kit.ty.small)
        .color(theme.colors.subtext0)
        .wrap()
}

pub fn status_band(state: &AppState, theme: &UsineTheme) -> El {
    rune::col()
        .key("page-status")
        .w_full()
        .px(24.0)
        .pt(10.0)
        .child(page_status(state, theme))
}
