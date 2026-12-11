//! Left `.sections-rail` vertical timeline and section content cards.

use rune::{Color, Cursor, El, TextStyle, Tx, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::walkthrough::{
    BadgeTone, WalkthroughSection, is_section_reviewed, section_file_progress, section_progress,
};

use crate::state::AppState;
use crate::theme::icons;
use crate::ui::task_detail::walkthrough::{
    WalkthroughCtx, blocks, error_card_view, jump_to_section, sanitize_section_key,
    section_dom_key, toggle_section_reviewed, walkthrough_icon,
};

/// Renders the left vertical timeline rail containing all walkthrough sections.
pub fn sections_rail_view(ctx: &WalkthroughCtx<'_>) -> El {
    let theme = ctx.theme;
    let active_id = ctx
        .task_state
        .walkthrough
        .active_section
        .as_deref()
        .or_else(|| ctx.payload.sections.first().map(|s| s.id.as_str()));

    let (done, total) = section_progress(ctx.payload, ctx.review);
    let mut rail = col().key("walkthrough-sections-rail").w_full();

    if total > 0 && done == total {
        rail = rail.child(
            col().w_full().pb(16.0).child(
                row()
                    .key("walkthrough-complete-banner")
                    .w_full()
                    .px(14.0)
                    .py(10.0)
                    .gap(9.0)
                    .center_y()
                    .radius(theme.kit.radius.md)
                    .fill(theme.colors.run_succeeded.alpha(0.11))
                    .border(1.0, theme.colors.run_succeeded.alpha(0.35))
                    .child(icon(&icons::GREEN_CHECK, 15.0).color(theme.colors.run_succeeded))
                    .child(
                        text(ctx.strings.all_sections_reviewed())
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.run_succeeded),
                    ),
            ),
        );
    }

    let section_count = ctx.payload.sections.len();
    for (s_idx, section) in ctx.payload.sections.iter().enumerate() {
        let is_first = s_idx == 0;
        let is_last = s_idx + 1 == section_count;
        let is_active = active_id == Some(section.id.as_str());
        rail = rail.child(render_section(
            ctx, section, s_idx, is_active, is_first, is_last,
        ));
    }

    rail
}

fn render_section(
    ctx: &WalkthroughCtx<'_>,
    section: &WalkthroughSection,
    s_idx: usize,
    is_active: bool,
    is_first: bool,
    is_last: bool,
) -> El {
    let theme = ctx.theme;
    let reviewed = is_section_reviewed(ctx.review, &section.id);
    let collapsed = ctx.task_state.walkthrough.hide_reviewed
        && reviewed
        && !ctx
            .task_state
            .walkthrough
            .revealed_sections
            .contains(&section.id);
    let (files_done, files_total) = section_file_progress(ctx.payload, section, ctx.review);

    let is_duplicate_id = ctx.payload.sections[..s_idx]
        .iter()
        .any(|prev| prev.id == section.id);
    let safe_id = sanitize_section_key(&section.id);
    let dom_key = if is_duplicate_id {
        format!("{}-dup-{s_idx}", section_dom_key(&section.id))
    } else {
        section_dom_key(&section.id)
    };
    let child_id = if is_duplicate_id {
        format!("{safe_id}-dup-{s_idx}")
    } else {
        safe_id
    };

    // Timeline gutter: 26px wide with a crisp 1.5px vertical rail and 9px circular status dot
    // vertically centered on the 28px section title line: (28.0 - 9.0) / 2.0 = 9.5.
    let dot_color = if reviewed {
        theme.colors.run_succeeded
    } else if is_active {
        theme.colors.mauve
    } else {
        theme.colors.border_strong
    };
    let stem_color = theme.colors.surface2;

    let top_stem = el().w(1.5).h(9.5).fill(if is_first {
        Color::TRANSPARENT
    } else {
        stem_color
    });
    let dot = el()
        .key(format!("walkthrough-dot-{child_id}"))
        .size(9.0, 9.0)
        .radius(4.5)
        .fill(dot_color);
    let bottom_stem = el()
        .key(format!("walkthrough-stem-bottom-{s_idx}"))
        .w(1.5)
        .grow(1.0)
        .min_h(16.0)
        .fill(if is_last {
            Color::TRANSPARENT
        } else {
            stem_color
        });

    let gutter = col()
        .w(26.0)
        .self_stretch()
        .items_center()
        .child(top_stem)
        .child(dot)
        .child(bottom_stem);

    // Section header.
    let heading_glyph = walkthrough_icon(section.icon.as_deref());
    let mut title_group = row()
        .gap(9.0)
        .center_y()
        .flex_wrap()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(icon(heading_glyph, 16.0).color(theme.colors.subtext0))
        .child(
            text(section.title.clone())
                .font(TextStyle::new(22.0, 600.0).lh(28.0).tracking(-0.3))
                .color(theme.colors.text)
                .wrap()
                .shrink(),
        );

    if let Some(badge) = &section.badge {
        let tone = match badge.tone {
            BadgeTone::New => theme.colors.run_succeeded,
            BadgeTone::Mod => theme.colors.warning,
            BadgeTone::Del => theme.colors.run_failed,
        };
        title_group = title_group.child(
            row()
                .h(20.0)
                .px(7.0)
                .center_y()
                .radius(999.0)
                .fill(tone.alpha(0.14))
                .border(1.0, tone.alpha(0.32))
                .child(
                    text(badge.label.clone())
                        .font(TextStyle::new(11.0, 600.0).lh(14.0))
                        .color(tone),
                ),
        );
    }

    let mut header_right = row().gap(8.0).center_y();
    if files_total > 0 {
        header_right = header_right.child(
            text(ctx.strings.files_viewed(files_done, files_total))
                .font(theme.tabular_xs())
                .color(if files_done == files_total {
                    theme.colors.run_succeeded
                } else {
                    theme.colors.subtext0
                }),
        );
    }
    if reviewed {
        header_right = header_right.child(
            icon(&icons::GREEN_CHECK, 15.0).color(theme.colors.run_succeeded),
        );
    }

    let mut header_block = col()
        .key(format!("walkthrough-section-header-{child_id}"))
        .w_full()
        .gap(4.0)
        .child(
            row()
                .w_full()
                .gap(12.0)
                .center_y()
                .justify_between()
                .flex_wrap()
                .child(title_group)
                .child(header_right),
        );

    if let Some(file_path) = &section.file {
        header_block = header_block.child(
            text(file_path.clone())
                .font(theme.mono_sm())
                .color(theme.colors.subtext0)
                .truncate(),
        );
    }

    if collapsed {
        let sec_id_restore = section.id.clone();
        let show_label = if ctx.strings.is_fr() {
            "Relu · Afficher"
        } else {
            "Reviewed · Show"
        };
        header_block = header_block
            .opacity(0.55)
            .cursor(Cursor::Pointer)
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                jump_to_section(s, sec_id_restore.clone(), tx);
            });

        let sec_id_chip = section.id.clone();
        let collapsed_chip = row()
            .key(format!("walkthrough-section-collapsed-{child_id}"))
            .h(24.0)
            .px(8.0)
            .gap(6.0)
            .center_y()
            .radius(6.0)
            .fill(theme.colors.run_succeeded.alpha(0.10))
            .border(1.0, theme.colors.run_succeeded.alpha(0.28))
            .hover(theme.colors.run_succeeded.alpha(0.16))
            .cursor(Cursor::Pointer)
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                jump_to_section(s, sec_id_chip.clone(), tx);
            })
            .child(icon(&icons::CHECK, 12.0).color(theme.colors.run_succeeded))
            .child(
                text(show_label)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.run_succeeded),
            );

        let content = col()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .gap(8.0)
            .pb(if is_last { 8.0 } else { 28.0 })
            .child(header_block)
            .child(row().child(collapsed_chip));

        return row()
            .key(dom_key)
            .w_full()
            .items_stretch()
            .child(gutter)
            .child(content);
    }

    // Expanded section body.
    let mut body = col()
        .key(format!("walkthrough-section-body-{child_id}"))
        .w_full()
        .gap(16.0);

    // Related section jump chips.
    if !section.related.is_empty() {
        let mut chips = row().w_full().gap(6.0).flex_wrap().center_y();
        for (r_idx, rel_id) in section.related.iter().enumerate() {
            let label = ctx
                .payload
                .sections
                .iter()
                .find(|s| s.id == *rel_id)
                .map(|s| s.title.clone())
                .unwrap_or_else(|| rel_id.clone());
            let target = rel_id.clone();
            chips = chips.child(
                row()
                    .key(format!("walkthrough-related-{child_id}-{r_idx}"))
                    .h(24.0)
                    .px(8.0)
                    .gap(5.0)
                    .center_y()
                    .radius(999.0)
                    .fill(theme.colors.mantle)
                    .border(1.0, theme.colors.border_subtle)
                    .hover(theme.colors.surface0)
                    .cursor(Cursor::Pointer)
                    .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                        jump_to_section(s, target.clone(), tx);
                    })
                    .child(icon(&icons::ARROW_UP_RIGHT, 11.5).color(theme.colors.mauve))
                    .child(
                        text(label)
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.subtext1),
                    ),
            );
        }
        body = body.child(chips);
    }

    // Per-section error cards.
    for (e_idx, err) in ctx
        .payload
        .errors
        .iter()
        .filter(|e| e.section_id.as_deref() == Some(section.id.as_str()))
        .enumerate()
    {
        body = body.child(error_card_view(
            err,
            format!("walkthrough-section-error-{child_id}-{e_idx}"),
            ctx.strings,
            theme,
        ));
    }

    // Section blocks.
    for (b_idx, block) in section.blocks.iter().enumerate() {
        body = body.child(blocks::render_block(ctx, section, block, s_idx, b_idx));
    }

    // Bottom-right "Mark reviewed" / "Reviewed" action button.
    let mark_btn = {
        let rid = ctx.run_id.to_owned();
        let out_name = ctx.output_name.to_owned();
        let sec_id = section.id.clone();
        if reviewed {
            let mut pill = row()
                .key(format!("walkthrough-mark-reviewed-{child_id}"))
                .h(28.0)
                .px(10.0)
                .gap(6.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.run_succeeded.alpha(0.13))
                .border(1.0, theme.colors.run_succeeded.alpha(0.35))
                .child(icon(&icons::CHECK, 13.0).color(theme.colors.run_succeeded))
                .child(
                    text(ctx.strings.reviewed())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.run_succeeded),
                );
            if ctx.review_ready {
                pill = pill
                    .hover(theme.colors.run_succeeded.alpha(0.20))
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        toggle_section_reviewed(
                            s,
                            rid.clone(),
                            out_name.clone(),
                            sec_id.clone(),
                        );
                    });
            } else {
                pill = pill.opacity(0.50);
            }
            pill
        } else {
            Button::new(ctx.strings.mark_reviewed())
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .disabled(!ctx.review_ready)
                .on_press(move |s: &mut AppState| {
                    toggle_section_reviewed(s, rid.clone(), out_name.clone(), sec_id.clone());
                })
                .build(&theme.kit)
                .key(format!("walkthrough-mark-reviewed-{child_id}"))
        }
    };

    body = body.child(row().w_full().justify_end().pt(4.0).child(mark_btn));

    let content = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(16.0)
        .pb(if is_last { 8.0 } else { 40.0 })
        .child(header_block)
        .child(body);

    row()
        .key(dom_key)
        .w_full()
        .items_stretch()
        .child(gutter)
        .child(content)
}
