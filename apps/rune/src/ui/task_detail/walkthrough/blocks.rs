//! Renderer for all 16 core `@balade/core` section blocks plus the unknown-preset placeholder.

mod cards;
mod tables;

use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::inset_header_corners;
use crate::ui::task_detail::walkthrough::{WalkthroughCtx, code, diagram, files, inline, mermaid};
use cards::{render_cards, render_patterns, render_tests};
use rune::{El, TextStyle, col, icon, row, text};
use tables::{render_i18n, render_matrix, render_table};
use usine_rune_core::walkthrough::{Block, CalloutTone, FieldRow, Inline, WalkthroughSection};

/// Dispatches one section [`Block`] to its native GPU widget.
pub fn render_block(
    ctx: &WalkthroughCtx<'_>,
    section: &WalkthroughSection,
    block: &Block,
    s_idx: usize,
    b_idx: usize,
) -> El {
    let block_key = format!("wt-block-{s_idx}-{b_idx}");
    let theme = ctx.theme;

    match block {
        Block::Md { nodes } => inline::render_md_nodes(nodes, &block_key, theme),
        Block::Callout { tone, body } => render_callout(ctx, *tone, body, &block_key),
        Block::Fields { rows } => render_fields(ctx, rows, &block_key),
        Block::Method {
            sig,
            decorator,
            chips,
            body,
        } => render_method(sig, decorator.as_deref(), chips, body, &block_key, theme),
        Block::Tests { items } => render_tests(items, &block_key, theme),
        Block::Matrix { head, rows } => render_matrix(head, rows, &block_key, theme),
        Block::Table {
            head,
            rows,
            first_col_mono,
        } => render_table(head, rows, *first_col_mono, &block_key, theme),
        Block::I18n { rows, note } => render_i18n(ctx, rows, note.as_deref(), &block_key),
        Block::Cards { cols, items } => render_cards(*cols, items, &block_key, theme),
        Block::Patterns { items } => render_patterns(items, &block_key, theme),
        Block::Attrs { items } => render_attrs(items, &block_key, theme),
        Block::Fence { lang, source } => render_fence(lang, source, &block_key, theme),
        Block::Code(cb) => code::render_code_block(ctx, cb, &block_key),
        Block::Files { paths, groups } => {
            files::render_files_block(ctx, &section.id, paths, groups, &block_key)
        }
        Block::Diagram {
            intro,
            hint,
            nodes,
            edges,
        } => diagram::render_diagram_block(
            ctx,
            intro.as_deref(),
            hint.as_deref(),
            nodes,
            edges,
            &block_key,
        ),
        Block::Mermaid { source } => mermaid::render_mermaid_block(ctx, source, &block_key),
        Block::Preset { kind } => render_preset_placeholder(ctx, kind, &block_key),
    }
}

fn render_callout(
    ctx: &WalkthroughCtx<'_>,
    tone: Option<CalloutTone>,
    body: &[Inline],
    block_key: &str,
) -> El {
    let theme = ctx.theme;
    match tone {
        Some(CalloutTone::Key) => col()
            .key(block_key)
            .w_full()
            .padding(16.0)
            .gap(12.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mauve.alpha(0.10))
            .border(1.0, tone_border(theme.colors.mauve))
            .child(
                row()
                    .gap(6.0)
                    .center_y()
                    .child(icon(&icons::SPARKLES, 14.0).color(theme.colors.mauve))
                    .child(
                        text(ctx.strings.callout_key())
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.mauve),
                    ),
            )
            .child(inline::render_inlines(body, theme)),
        Some(CalloutTone::Warn) => col()
            .key(block_key)
            .w_full()
            .padding(16.0)
            .gap(12.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.warning.alpha(0.10))
            .border(1.0, tone_border(theme.colors.warning))
            .child(
                row()
                    .gap(6.0)
                    .center_y()
                    .child(icon(&icons::ALERT, 14.0).color(theme.colors.warning))
                    .child(
                        text(ctx.strings.callout_warn())
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.warning),
                    ),
            )
            .child(inline::render_inlines(body, theme)),
        None => col()
            .key(block_key)
            .w_full()
            .padding(16.0)
            .gap(6.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle)
            .child(inline::render_inlines(body, theme)),
    }
}

fn render_fields(ctx: &WalkthroughCtx<'_>, rows: &[FieldRow], block_key: &str) -> El {
    let theme = ctx.theme;
    let [h_field, h_kind, h_note] = ctx.strings.fields_head();

    let header = row()
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(12.0)
        .corners(inset_header_corners(theme.kit.radius.md))
        .fill(theme.colors.mantle)
        .child(
            col().w(176.0).shrink_by(0.0).clip_soft(0.0).child(
                text(h_field)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            col().w(196.0).shrink_by(0.0).clip_soft(0.0).child(
                text(h_kind)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            col().grow(1.0).shrink().min_w(220.0).child(
                text(h_note)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        );

    let mut table = col()
        .key(block_key)
        .w_full()
        .radius(theme.kit.radius.md)
        .clip_rounded(theme.kit.radius.md)
        .fill(theme.colors.base)
        .border_layout()
        .border(1.0, theme.colors.border_subtle)
        .child(header);

    for (idx, field) in rows.iter().enumerate() {
        let mut name_col = col().w(176.0).shrink_by(0.0).clip_soft(0.0).gap(4.0).child(
            text(field.name.clone())
                .font(theme.mono_sm())
                .color(theme.colors.text)
                .truncate(),
        );
        if !field.badges.is_empty() {
            let mut badges_row = row().gap(4.0).flex_wrap();
            for badge in &field.badges {
                badges_row = badges_row.child(inline::tag_pill(badge, theme));
            }
            name_col = name_col.child(badges_row);
        }

        let kind_col = col().w(196.0).shrink_by(0.0).clip_soft(0.0).child(
            text(field.kind.clone())
                .font(theme.mono_sm())
                .color(theme.colors.sapphire)
                .truncate(),
        );

        let mut note_col =
            col()
                .grow(1.0)
                .shrink()
                .min_w(220.0)
                .gap(6.0)
                .child(inline::render_inlines_styled(
                    &field.note,
                    theme.kit.ty.ui,
                    theme.colors.subtext1,
                    theme,
                ));
        if !field.tags.is_empty() {
            let mut tag_row = row().gap(4.0).flex_wrap();
            for tag in &field.tags {
                tag_row = tag_row.child(inline::tag_pill(tag, theme));
            }
            note_col = note_col.child(tag_row);
        }

        table = table.child(
            row()
                .key(format!("{block_key}-f-{idx}"))
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(12.0)
                .items_start()
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(name_col)
                .child(kind_col)
                .child(note_col),
        );
    }

    col().w_full().scroll_x().child(table)
}

fn render_method(
    sig: &str,
    decorator: Option<&str>,
    chips: &[String],
    body: &[Inline],
    block_key: &str,
    theme: &UsineTheme,
) -> El {
    let mut card = col()
        .key(block_key)
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle);

    if let Some(dec) = decorator {
        card = card.child(
            text(dec.to_owned())
                .font(theme.mono_sm())
                .color(theme.colors.mauve),
        );
    }

    let mut sig_row = row().w_full().gap(8.0).center_y().flex_wrap().child(
        text(sig.to_owned())
            .font(TextStyle::new(13.0, 600.0).mono().lh(19.0))
            .color(theme.colors.text)
            .wrap()
            .shrink(),
    );
    for chip in chips {
        sig_row = sig_row.child(inline::tag_pill(chip, theme));
    }
    card = card.child(sig_row);

    if !body.is_empty() {
        card = card.child(inline::render_inlines(body, theme));
    }

    card
}

fn render_attrs(items: &[String], block_key: &str, theme: &UsineTheme) -> El {
    let mut wrap = row().key(block_key).w_full().gap(6.0).flex_wrap();
    for (idx, attr) in items.iter().enumerate() {
        wrap = wrap.child(
            row()
                .key(format!("{block_key}-a-{idx}"))
                .h(22.0)
                .px(8.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.surface0)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text(attr.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext1),
                ),
        );
    }
    wrap
}

fn render_fence(lang: &str, source: &str, block_key: &str, theme: &UsineTheme) -> El {
    let mut rows = col().w_full().py(8.0);
    for (idx, line) in source.lines().enumerate() {
        rows = rows.child(
            row()
                .w_full()
                .py(2.0)
                .pr(12.0)
                .gap(12.0)
                .child(
                    row().w(44.0).justify_end().child(
                        text((idx + 1).to_string())
                            .font(theme.mono_sm())
                            .color(theme.colors.overlay0),
                    ),
                )
                .child(
                    text(line.to_owned())
                        .font(theme.kit.ty.mono)
                        .color(theme.colors.text),
                ),
        );
    }

    let mut card = col()
        .key(block_key)
        .w_full()
        .radius(theme.kit.radius.md)
        .clip_rounded(theme.kit.radius.md)
        .fill(theme.colors.crust)
        .border_layout()
        .border(1.0, theme.colors.border_subtle);

    if !lang.is_empty() {
        card = card.child(
            row()
                .w_full()
                .px(12.0)
                .py(4.0)
                .corners(inset_header_corners(theme.kit.radius.md))
                .fill(theme.colors.mantle)
                .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
                .child(
                    text(lang.to_owned())
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext0),
                ),
        );
    }

    card.child(col().w_full().scroll_x().child(rows))
}

fn render_preset_placeholder(ctx: &WalkthroughCtx<'_>, kind: &str, block_key: &str) -> El {
    let theme = ctx.theme;
    row()
        .key(block_key)
        .w_full()
        .px(12.0)
        .py(12.0)
        .gap(12.0)
        .center_y()
        .flex_wrap()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle.alpha(0.60))
        .border(1.0, theme.colors.border_strong)
        .border_dash(5.0, 4.0)
        .child(icon(&icons::LAYERS, 15.0).color(theme.colors.overlay0))
        .child(
            row()
                .h(20.0)
                .px(6.0)
                .center_y()
                .radius(theme.kit.radius.xs)
                .fill(theme.colors.surface0)
                .child(
                    text(kind.to_owned())
                        .font(theme.mono_sm())
                        .color(theme.colors.subtext1),
                ),
        )
        .child(
            text(ctx.strings.unknown_block(kind))
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap()
                .shrink(),
        )
}
