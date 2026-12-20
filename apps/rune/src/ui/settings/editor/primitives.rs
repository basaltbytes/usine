//! Settings page framing and editor layout helpers built directly on `crate::ui::components`.

use rune::{El, col, row, text};

use crate::theme::UsineTheme;
use crate::ui::components::page_scroll;
pub use crate::ui::components::{
    choice_pills, divider as field_divider, fact_row, field_block, field_row, page_header_text,
    titled_card as settings_card, toggle_switch, tone_pill as status_pill, two_step_danger_button,
};
use crate::ui::markdown::sanitize_key_segment;

/// Semantic category for a settings page. All settings pages use the same full-width page frame
/// so headers, tabs, and action buttons align across every route.
pub enum PageKind {
    List,
    Form,
}

pub fn settings_page(key: &str, _kind: PageKind, content: El, theme: &UsineTheme) -> El {
    let safe_key = sanitize_key_segment(key);
    let inner = col()
        .key(format!("{safe_key}-inner"))
        .w_full()
        .child(content.w_full().gap(theme.layout.page_gap));
    page_scroll(&safe_key, inner, theme)
}

pub fn settings_page_header(
    title: &str,
    subtitle: Option<&str>,
    trailing_actions: Option<El>,
    theme: &UsineTheme,
) -> El {
    page_header_text(title, subtitle, trailing_actions, theme)
}

/// Embedded editors share their host page's title. Standalone editors place tabs or navigation
/// controls directly under their header (above editor revision metadata) so tab bars stay
/// stationary when switching tabs.
pub enum EditorLayout {
    Page(Vec<El>),
    Embedded(Vec<El>),
}

impl EditorLayout {
    pub(super) fn header(
        self,
        title: &str,
        subtitle: Option<&str>,
        actions: Option<El>,
        badges: Option<El>,
        theme: &UsineTheme,
    ) -> El {
        let (heading, below) = match self {
            Self::Page(below) => (settings_page_header(title, subtitle, actions, theme), below),
            Self::Embedded(below) => (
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
                    .children(subtitle.filter(|s| !s.trim().is_empty()).map(|s| {
                        text(s.to_owned())
                            .font(theme.kit.ty.ui)
                            .color(theme.colors.text_muted)
                            .wrap()
                    })),
                below,
            ),
        };
        let mut header_stack = col().w_full().gap(theme.layout.page_gap).child(heading);
        if !below.is_empty() {
            header_stack = header_stack.children(below);
        }
        if let Some(meta) = badges {
            header_stack = header_stack.child(meta);
        }
        header_stack
    }
}
