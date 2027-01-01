//! Shared theme-driven desktop components.
mod badges;
mod brand;
mod callout;
mod cards;
mod checkbox;
pub(crate) mod code_lines;
mod controls;
pub(crate) mod diff_lines;
mod forms;
mod gate;
mod header;
mod hover_card;
mod keycap;
mod labels;
mod link_routing;
mod menu;
mod option_list;
mod page;
mod pill;
mod progress;
pub(crate) mod read;
pub(crate) mod row_menu;
mod segmented;
mod switch;
mod table;
mod tabs;
mod toasts;
mod value_select;

pub use badges::{
    MONO_CHIP_MAX_W, count_pill, item_mark_el, item_mark_width, item_state_icon, mono_chip,
    slot_bars, slot_bars_width, state_dot, status_badge, tone_dot, tone_pill, worker_pill,
};
pub(crate) use brand::USINE_MARK_TILES;
#[cfg(test)]
pub(crate) use brand::cached_brand_mark_shape;
pub use brand::{
    brand_mark_el, plugin_mark_el, repository_mark_el, repository_mark_with_pixels,
    usine_mark_badge, usine_mark_el, usine_mark_running_el, usine_mark_working_el,
};
pub use callout::Callout;
pub use cards::{
    compact_empty_state, empty_state, inset_header_corners, loading_skeleton_panel,
    loading_skeleton_row, nested_standard_card, overlay_surface, panel_card, standard_card,
    surface_card, titled_card, with_raised_shadow,
};
pub use checkbox::Checkbox;
pub(crate) use controls::SwitchRow;
pub use controls::{reveal_current_option, two_step_danger_button};
pub use forms::{dialog_footer, fact_row, field_block, field_divider, field_row, filter_field};
pub use gate::{gate_card, gate_header, gate_screen, gate_target_row};
pub use header::page_heading;
pub(crate) use header::refresh_warning;
pub(crate) use hover_card::{CardControl, mount_hover_card};
pub use keycap::{
    key_legend, keycaps, keycaps_on, keycaps_on_accent, keycaps_width, struck_keycaps,
    tooltip_look, with_shortcut_help,
};
pub use labels::{
    described_label_chip, github_label_chip, label_pill, project_label_chip, quiet_label_pill,
};
pub(crate) use menu::menu_surface;
pub use menu::{MenuItemExt, MenuRow, mount_with_pages};
pub use option_list::{ListOption, OptionList};
pub use page::{
    keep_scroll, page_frame, page_header, page_scroll, page_scroll_with, section_heading,
};
pub use pill::{
    INSPECTOR_PILL_MAX_W, PILL_GAP, Pill, PillSize, dot_mark, external_pill, floating_pill,
    jump_pill, state_mark,
};
pub use progress::{ProgressBar, ProgressRing};
pub(crate) use row_menu::{HasRowMenu, item_subject, lit_row, menu_button};
pub use segmented::SegmentedControl;
pub use switch::Switch;
pub(crate) use table::{Column, CustomColumn, DataTable, data_table, plugin_table, table_content};
pub(crate) use tabs::{page_tab, page_tabs, page_tabs_beside};
pub use toasts::mount_toasts;
pub use value_select::{TYPED_LABEL, TYPED_MODEL, TypedValue, UNSET, ValueChoice, ValueSelect};

pub use link_routing::{InAppPage, open_external_url, open_markdown_link, resolve_in_app_route};
pub(crate) use link_routing::{
    in_app_link, is_http_or_https_url, is_root_relative_link, percent_encode, web_path,
};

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
            .child(loading_skeleton_panel("Loading run…", 4, &theme))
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
