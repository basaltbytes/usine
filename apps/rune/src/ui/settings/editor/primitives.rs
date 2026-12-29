//! Settings page framing and editor navigation.
use crate::state::AppState;
use crate::theme::UsineTheme;
pub use crate::ui::components::{
    fact_row, field_block, field_divider, field_row, titled_card as settings_card,
    tone_pill as status_pill, two_step_danger_button,
};
use crate::ui::components::{page_header, page_scroll};
use crate::ui::markdown::sanitize_key_segment;
use rune::{El, col, row, text};

pub fn settings_page(state: &AppState, key: &str, content: El, theme: &UsineTheme) -> El {
    let safe_key = sanitize_key_segment(key);
    let inner = col()
        .key(format!("{safe_key}-inner"))
        .w_full()
        .child(content.w_full().gap(theme.layout.page_gap));
    page_scroll(state, &safe_key, inner, theme)
}

pub fn settings_page_header(
    state: &AppState,
    title: &str,
    subtitle: Option<&str>,
    trailing_actions: Option<El>,
    theme: &UsineTheme,
) -> El {
    let subtitle = subtitle.filter(|s| !s.trim().is_empty()).map(|s| {
        text(s.to_owned())
            .font(theme.kit.ty.ui)
            .color(theme.colors.text_muted)
            .wrap()
    });
    page_header(
        state,
        text(title.to_owned()).wrap(),
        None,
        subtitle,
        trailing_actions,
        theme,
    )
}

/// Embedded editors share their host page's title. Standalone editors can place tabs or
/// navigation controls between their header and their fields.
pub enum EditorLayout {
    Page(Vec<El>),
    Embedded(Vec<El>),
    /// Embedded in a card of the host page, so the save bar is a nested card.
    InCard(Vec<El>),
}

impl EditorLayout {
    pub(super) fn header(
        self,
        state: &AppState,
        title: &str,
        subtitle: Option<&str>,
        actions: Option<El>,
        badges: Option<El>,
        theme: &UsineTheme,
    ) -> El {
        let (heading, below) = match self {
            Self::Page(below) => (
                settings_page_header(state, title, subtitle, actions, theme),
                below,
            ),
            Self::Embedded(below) | Self::InCard(below) => (
                col()
                    .w_full()
                    .gap(4.0)
                    .child(
                        row()
                            .w_full()
                            .center_y()
                            .gap(8.0)
                            .child(
                                text(title.to_owned())
                                    .font(theme.heading_lg())
                                    .color(theme.colors.text)
                                    .grow(1.0)
                                    .wrap(),
                            )
                            .children(actions),
                    )
                    .children(subtitle.map(|s| {
                        text(s.to_owned())
                            .font(theme.kit.ty.ui)
                            .color(theme.colors.text_muted)
                            .wrap()
                    })),
                below,
            ),
        };
        col()
            .w_full()
            .gap(theme.layout.page_gap)
            .child(heading)
            .children(below)
            .children(badges)
    }
}
