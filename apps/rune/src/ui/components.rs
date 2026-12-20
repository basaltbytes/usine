//! Shared theme-driven UI primitives for `usine-rune`.
//!
//! All screens, drawers, modals, scripts, and plugin UIs compose from these primitives so layout,
//! typography, spacing, and theme tokens remain uniform across the desktop client.

mod badges;
mod brand;
mod cards;
mod controls;
mod forms;
mod gate;
mod labels;
mod link_routing;
mod page;
mod table;
mod toasts;

pub use badges::{
    compact_pill, count_pill, item_mark_el, item_mark_width, item_state_icon, keycap, metric_pill,
    mono_chip, state_dot, status_badge, tone_dot, tone_pill,
};
#[cfg(test)]
pub(crate) use brand::cached_brand_mark_shape;
pub use brand::{
    brand_mark_el, repository_mark_el, repository_mark_with_pixels, usine_mark_badge,
    usine_mark_el, usine_mark_running_el, with_raised_shadow,
};
pub use cards::{
    empty_state, error_retry_callout, inset_box, loading_skeleton_panel, panel_card, surface_card,
    titled_card,
};
pub use controls::{
    TabItem, choice_pills, disclosure_header, menu_item_row, tab_strip, toggle_switch,
    two_step_danger_button,
};
pub use forms::{dialog_footer, fact_row, field_block, field_row};
pub use gate::{gate_card, gate_header, gate_screen, gate_target_row};
pub use labels::{
    described_label_chip, github_label_chip, github_label_chip_with_max_w, project_label_chip,
};
pub(crate) use link_routing::{is_http_or_https_url, is_root_relative_link};
pub use link_routing::{open_external_url, open_markdown_link, resolve_in_app_route};
pub use page::{
    divider, floating_drawer, page_frame, page_header, page_header_text, page_scroll,
    section_heading,
};
pub use table::{
    table_card, table_data_row, table_head_cell, table_header_row, table_right_head_cell,
    table_right_value_cell,
};
pub use toasts::toast_stack_overlay;

#[cfg(test)]
mod tests {
    use rune::{Cx, El, Env, Runtime, col, row};

    use super::{
        item_mark_el, loading_skeleton_panel, repository_mark_el, repository_mark_with_pixels,
        state_dot, status_badge, usine_mark_el, usine_mark_running_el,
    };
    use crate::theme::UsineTheme;

    fn test_view(_: &(), _cx: &mut Cx<()>) -> El {
        let theme = UsineTheme::mocha();
        let px = rune::Pixels::new();
        col()
            .w(640.0)
            .h(480.0)
            .padding(16.0)
            .gap(12.0)
            .child(row().key("repo-mark-monogram").child(repository_mark_el(
                "acme/core",
                16.0,
                &theme,
            )))
            .child(
                row()
                    .key("repo-mark-pixels")
                    .child(repository_mark_with_pixels(
                        "acme/core",
                        20.0,
                        Some(&px),
                        &theme,
                    )),
            )
            .child(row().key("item-mark-linked").child(item_mark_el(
                "pr",
                "pr-open",
                188,
                Some("https://github.com/acme/core/pull/188"),
                &theme,
            )))
            .child(
                row()
                    .key("static-mark-wrap")
                    .child(usine_mark_el(24.0, &theme)),
            )
            .child(
                row()
                    .key("running-mark-wrap")
                    .child(usine_mark_running_el(24.0, &theme)),
            )
            .child(
                row()
                    .key("running-dot-wrap")
                    .child(state_dot("Running", &theme)),
            )
            .child(
                row()
                    .key("succeeded-dot-wrap")
                    .child(state_dot("Succeeded", &theme)),
            )
            .child(
                row()
                    .key("running-badge-wrap")
                    .child(status_badge("Running", None, &theme)),
            )
            .child(loading_skeleton_panel("Loading run…", "", 4, &theme))
    }

    #[test]
    fn usine_mark_running_state_dot_and_skeleton_panel_render_cleanly() {
        let mut rt = Runtime::new((), test_view, (640.0, 480.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        for idx in 0..7 {
            let tile_key = format!("running-mark-wrap/usine-tile-{idx}");
            assert!(
                rt.find(&tile_key).is_some(),
                "expected animated tile {idx} on usine_mark_running_el"
            );
            let dot_tile_key = format!("running-dot-wrap/usine-tile-{idx}");
            assert!(
                rt.find(&dot_tile_key).is_some(),
                "expected state_dot(\"Running\") to render animated tile {idx}"
            );
            let badge_tile_key = format!("running-badge-wrap/usine-tile-{idx}");
            assert!(
                rt.find(&badge_tile_key).is_some(),
                "expected status_badge(\"Running\") to render animated tile {idx}"
            );
        }
        assert!(rt.find("static-mark-wrap/usine-static-dot").is_some());
        assert!(rt.find("running-mark-wrap/usine-center-dot").is_some());
        assert!(rt.find("running-dot-wrap/usine-center-dot").is_some());
        assert!(rt.find("succeeded-dot-wrap/usine-tile-0").is_none());
        assert!(rt.find("loading-skeleton-heading").is_some());
        assert!(rt.find("loading-skeleton-lines").is_some());
    }
}
