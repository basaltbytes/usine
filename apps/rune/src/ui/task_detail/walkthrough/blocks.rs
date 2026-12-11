//! Renderer for all 16 core `@balade/core` section blocks plus the unknown-preset placeholder.

use rune::{El, TextStyle, col, el, icon, row, text};
use usine_rune_core::walkthrough::{
    Block, CalloutTone, CardItem, FieldRow, I18nRow, Inline, MatrixRow, PatternItem, TestCaseItem,
    TestKind, WalkthroughSection,
};

use crate::theme::{UsineTheme, icons};
use crate::ui::task_detail::walkthrough::{
    WalkthroughCtx, code, diagram, file_status_tone, files, inline, mermaid, walkthrough_icon,
};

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
            .padding(14.0)
            .gap(8.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.mauve.alpha(0.10))
            .border(1.0, theme.colors.mauve.alpha(0.35))
            .child(
                row()
                    .gap(7.0)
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
            .padding(14.0)
            .gap(8.0)
            .radius(theme.kit.radius.md)
            .fill(theme.colors.warning.alpha(0.10))
            .border(1.0, theme.colors.warning.alpha(0.35))
            .child(
                row()
                    .gap(7.0)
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
            .padding(14.0)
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
        .border(1.0, theme.colors.border_subtle)
        .child(header);

    for (idx, field) in rows.iter().enumerate() {
        let mut name_col = col()
            .w(176.0)
            .shrink_by(0.0)
            .clip_soft(0.0)
            .gap(4.0)
            .child(
                text(field.name.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.text)
                    .truncate(),
            );
        if !field.badges.is_empty() {
            let mut badges_row = row().gap(5.0).flex_wrap();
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

        let mut note_col = col()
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
            let mut tag_row = row().gap(5.0).flex_wrap();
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
                .py(9.0)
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
        .padding(14.0)
        .gap(8.0)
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

    let mut sig_row = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(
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

fn render_tests(items: &[TestCaseItem], block_key: &str, theme: &UsineTheme) -> El {
    let mut grid = col().key(block_key).w_full().gap(12.0);
    for (row_idx, pair) in items.chunks(2).enumerate() {
        let mut r = row().w_full().gap(12.0).items_stretch();
        for (c_idx, item) in pair.iter().enumerate() {
            r = r.child(render_test_card(
                item,
                &format!("{block_key}-t-{row_idx}-{c_idx}"),
                theme,
            ));
        }
        if pair.len() == 1 {
            r = r.child(el().grow(1.0).shrink().min_w(0.0));
        }
        grid = grid.child(r);
    }
    grid
}

fn render_test_card(item: &TestCaseItem, key: &str, theme: &UsineTheme) -> El {
    let (kind_glyph, kind_tone) = match item.kind {
        TestKind::Unit => (&icons::TERMINAL, theme.colors.mauve),
        TestKind::Tour => (&icons::EYE, theme.colors.sapphire),
        TestKind::Http => (&icons::GREEN_CHECK, theme.colors.run_succeeded),
    };

    let mut card = col()
        .key(key)
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .padding(14.0)
        .gap(8.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .justify_between()
                .child(
                    row()
                        .gap(7.0)
                        .center_y()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .clip_soft(0.0)
                        .child(icon(kind_glyph, 13.5).color(kind_tone))
                        .child(
                            text(item.name.clone())
                                .font(TextStyle::new(12.5, 600.0).mono().lh(17.0))
                                .color(theme.colors.text)
                                .truncate()
                                .grow(1.0)
                                .shrink()
                                .min_w(0.0),
                        ),
                )
                .child(
                    row()
                        .shrink_by(0.0)
                        .h(19.0)
                        .px(7.0)
                        .center_y()
                        .radius(999.0)
                        .fill(kind_tone.alpha(0.14))
                        .child(
                            text(item.kind.as_str())
                                .font(TextStyle::new(10.5, 600.0).lh(13.0))
                                .color(kind_tone),
                        ),
                ),
        );

    if !item.scenario.is_empty() {
        card = card.child(inline::render_inlines_styled(
            &item.scenario,
            theme.kit.ty.ui,
            theme.colors.subtext1,
            theme,
        ));
    }

    if !item.asserts.is_empty() {
        let mut asserts = col().w_full().gap(5.0);
        for assertion in &item.asserts {
            asserts = asserts.child(
                row()
                    .w_full()
                    .gap(7.0)
                    .items_start()
                    .child(
                        row()
                            .pt(2.0)
                            .child(icon(&icons::CHECK, 12.0).color(theme.colors.run_succeeded)),
                    )
                    .child(
                        col()
                            .grow(1.0)
                            .shrink()
                            .min_w(0.0)
                            .child(inline::render_inlines_styled(
                                assertion,
                                theme.kit.ty.small,
                                theme.colors.subtext1,
                                theme,
                            )),
                    ),
            );
        }
        card = card.child(asserts);
    }

    if let Some(reference) = &item.r#ref {
        card = card.child(
            text(reference.clone())
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .truncate(),
        );
    }

    card
}

fn render_matrix(
    head: &[String],
    rows: &[MatrixRow],
    block_key: &str,
    theme: &UsineTheme,
) -> El {
    let mut header = row()
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(10.0)
        .fill(theme.colors.mantle)
        .child(col().w(200.0));
    for col_title in head {
        header = header.child(
            row().grow(1.0).shrink().min_w(54.0).center().child(
                text(col_title.clone())
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        );
    }

    let mut table = col()
        .key(block_key)
        .w_full()
        .radius(theme.kit.radius.md)
        .clip_rounded(theme.kit.radius.md)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_subtle)
        .child(header);

    for (r_idx, mrow) in rows.iter().enumerate() {
        let mut r = row()
            .key(format!("{block_key}-m-{r_idx}"))
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(10.0)
            .center_y()
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
            .child(
                col().w(200.0).child(
                    text(mrow.label.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .truncate(),
                ),
            );

        for &val in &mrow.cells {
            r = r.child(
                row().grow(1.0).shrink().min_w(54.0).center().child(
                    if val {
                        icon(&icons::CHECK, 14.0).color(theme.colors.run_succeeded)
                    } else {
                        icon(&icons::MINUS, 13.0).color(theme.colors.overlay0)
                    },
                ),
            );
        }

        table = table.child(r);
    }

    col().w_full().scroll_x().child(table)
}

fn render_table(
    head: &[Vec<Inline>],
    rows: &[Vec<Vec<Inline>>],
    first_col_mono: bool,
    block_key: &str,
    theme: &UsineTheme,
) -> El {
    let mut table = col()
        .key(block_key)
        .w_full()
        .radius(theme.kit.radius.md)
        .clip_rounded(theme.kit.radius.md)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_subtle);

    if !head.is_empty() {
        let mut hdr = row()
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(12.0)
            .fill(theme.colors.mantle);
        for cell in head {
            hdr = hdr.child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(90.0)
                    .child(inline::render_inlines_styled(
                        cell,
                        theme.kit.ty.small_medium,
                        theme.colors.subtext0,
                        theme,
                    )),
            );
        }
        table = table.child(hdr);
    }

    for (r_idx, row_cells) in rows.iter().enumerate() {
        let mut r = row()
            .key(format!("{block_key}-tr-{r_idx}"))
            .w_full()
            .px(12.0)
            .py(9.0)
            .gap(12.0)
            .items_start()
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);

        for (c_idx, cell) in row_cells.iter().enumerate() {
            let (font, color) = if first_col_mono && c_idx == 0 {
                (theme.mono_sm(), theme.colors.text)
            } else {
                (theme.kit.ty.ui, theme.colors.subtext1)
            };
            r = r.child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(90.0)
                    .child(inline::render_inlines_styled(cell, font, color, theme)),
            );
        }
        table = table.child(r);
    }

    col().w_full().scroll_x().child(table)
}

fn render_i18n(
    ctx: &WalkthroughCtx<'_>,
    rows: &[I18nRow],
    note: Option<&[Inline]>,
    block_key: &str,
) -> El {
    let theme = ctx.theme;
    let [h_file, h_lang, h_lines, h_entries] = ctx.strings.i18n_head();
    let (lbl_new, lbl_upd, lbl_rem) = ctx.strings.i18n_entries();

    let header = row()
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(12.0)
        .fill(theme.colors.mantle)
        .child(
            col().grow(2.0).shrink().min_w(160.0).child(
                text(h_file)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            col().w(84.0).shrink_by(0.0).clip_soft(0.0).child(
                text(h_lang)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            col().w(96.0).shrink_by(0.0).clip_soft(0.0).child(
                text(h_lines)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        )
        .child(
            col().grow(1.0).shrink().min_w(120.0).child(
                text(h_entries)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            ),
        );

    let mut table = col()
        .w_full()
        .radius(theme.kit.radius.md)
        .clip_rounded(theme.kit.radius.md)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_subtle)
        .child(header);

    for (idx, item) in rows.iter().enumerate() {
        let tone = file_status_tone(item.status, theme);
        let mut file_cell = col()
            .grow(2.0)
            .shrink()
            .min_w(160.0)
            .gap(3.0)
            .child(
                row()
                    .gap(7.0)
                    .center_y()
                    .child(
                        row()
                            .size(18.0, 18.0)
                            .center()
                            .radius(4.0)
                            .fill(tone.alpha(0.14))
                            .border(1.0, tone.alpha(0.35))
                            .child(
                                text(item.status.as_str())
                                    .font(TextStyle::new(10.5, 600.0).mono().lh(13.0))
                                    .color(tone),
                            ),
                    )
                    .child(
                        text(item.path.clone())
                            .font(theme.mono_sm())
                            .color(theme.colors.text)
                            .truncate()
                            .shrink(),
                    ),
            );
        if let Some(row_note) = &item.note {
            file_cell = file_cell.child(
                text(row_note.clone())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0)
                    .wrap(),
            );
        }

        let lang_cell = col().w(84.0).shrink_by(0.0).clip_soft(0.0).children(
            item.lang
                .as_deref()
                .map(|l| row().child(inline::tag_pill(l, theme))),
        );

        let lines_cell = row()
            .w(96.0)
            .shrink_by(0.0)
            .clip_soft(0.0)
            .gap(6.0)
            .center_y()
            .child(
                text(format!("+{}", item.additions))
                    .font(theme.mono_sm())
                    .color(theme.colors.run_succeeded),
            )
            .child(
                text(format!("−{}", item.deletions))
                    .font(theme.mono_sm())
                    .color(theme.colors.run_failed),
            );

        let mut entries_cell = row().grow(1.0).shrink().min_w(120.0).gap(8.0).flex_wrap();
        if let Some(n) = item.entries.new
            && n > 0
        {
            entries_cell = entries_cell.child(
                text(format!("{n} {lbl_new}"))
                    .font(theme.tabular_xs())
                    .color(theme.colors.run_succeeded),
            );
        }
        if let Some(u) = item.entries.updated
            && u > 0
        {
            entries_cell = entries_cell.child(
                text(format!("{u} {lbl_upd}"))
                    .font(theme.tabular_xs())
                    .color(theme.colors.warning),
            );
        }
        if let Some(r) = item.entries.removed
            && r > 0
        {
            entries_cell = entries_cell.child(
                text(format!("{r} {lbl_rem}"))
                    .font(theme.tabular_xs())
                    .color(theme.colors.run_failed),
            );
        }

        table = table.child(
            row()
                .key(format!("{block_key}-i18n-{idx}"))
                .w_full()
                .px(12.0)
                .py(9.0)
                .gap(12.0)
                .items_start()
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(file_cell)
                .child(lang_cell)
                .child(lines_cell)
                .child(entries_cell),
        );
    }

    let mut wrap = col()
        .key(block_key)
        .w_full()
        .gap(8.0)
        .child(col().w_full().scroll_x().child(table));
    if let Some(caption) = note
        && !caption.is_empty()
    {
        wrap = wrap.child(inline::render_inlines_styled(
            caption,
            theme.kit.ty.small,
            theme.colors.subtext0,
            theme,
        ));
    }
    wrap
}

fn render_cards(cols: u8, items: &[CardItem], block_key: &str, theme: &UsineTheme) -> El {
    let per_row = usize::from(cols.clamp(1, 3));
    let mut grid = col().key(block_key).w_full().gap(12.0);

    for (r_idx, chunk) in items.chunks(per_row).enumerate() {
        let mut r = row().w_full().gap(12.0).items_stretch();
        for (c_idx, item) in chunk.iter().enumerate() {
            let mut card = col()
                .key(format!("{block_key}-c-{r_idx}-{c_idx}"))
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .padding(14.0)
                .gap(8.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.mantle)
                .border(1.0, theme.colors.border_subtle);

            if item.icon.is_some() || item.title.is_some() {
                let mut hdr = row().gap(8.0).center_y();
                if item.icon.is_some() {
                    hdr = hdr.child(
                        icon(walkthrough_icon(item.icon.as_deref()), 14.5)
                            .color(theme.colors.mauve),
                    );
                }
                if let Some(title) = &item.title {
                    hdr = hdr.child(
                        text(title.clone())
                            .font(theme.kit.ty.body_medium)
                            .color(theme.colors.text)
                            .wrap()
                            .shrink(),
                    );
                }
                card = card.child(hdr);
            }

            for para in &item.body {
                card = card.child(inline::render_inlines_styled(
                    para,
                    theme.kit.ty.ui,
                    theme.colors.subtext1,
                    theme,
                ));
            }
            r = r.child(card);
        }
        for _ in chunk.len()..per_row {
            r = r.child(el().grow(1.0).shrink().min_w(0.0));
        }
        grid = grid.child(r);
    }

    grid
}

fn render_patterns(items: &[PatternItem], block_key: &str, theme: &UsineTheme) -> El {
    let mut grid = col().key(block_key).w_full().gap(12.0);
    for (r_idx, chunk) in items.chunks(2).enumerate() {
        let mut r = row().w_full().gap(12.0).items_stretch();
        for (c_idx, item) in chunk.iter().enumerate() {
            let mut card = col()
                .key(format!("{block_key}-pat-{r_idx}-{c_idx}"))
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .padding(14.0)
                .gap(7.0)
                .radius(theme.kit.radius.md)
                .fill(theme.colors.mantle)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    row()
                        .gap(7.0)
                        .center_y()
                        .child(
                            icon(walkthrough_icon(item.icon.as_deref()), 14.0)
                                .color(theme.colors.sapphire),
                        )
                        .child(
                            text(item.term.clone())
                                .font(theme.kit.ty.body_medium)
                                .color(theme.colors.text)
                                .wrap()
                                .shrink(),
                        ),
                )
                .child(inline::render_inlines_styled(
                    &item.body,
                    theme.kit.ty.ui,
                    theme.colors.subtext1,
                    theme,
                ));

            if let Some(reference) = &item.r#ref {
                card = card.child(
                    text(reference.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.overlay0)
                        .truncate(),
                );
            }
            r = r.child(card);
        }
        if chunk.len() == 1 {
            r = r.child(el().grow(1.0).shrink().min_w(0.0));
        }
        grid = grid.child(r);
    }
    grid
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
                .radius(6.0)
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
                .py(1.0)
                .pr(12.0)
                .gap(10.0)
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
        .border(1.0, theme.colors.border_subtle);

    if !lang.is_empty() {
        card = card.child(
            row()
                .w_full()
                .px(12.0)
                .py(5.0)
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

fn render_preset_placeholder(
    ctx: &WalkthroughCtx<'_>,
    kind: &str,
    block_key: &str,
) -> El {
    let theme = ctx.theme;
    row()
        .key(block_key)
        .w_full()
        .px(14.0)
        .py(12.0)
        .gap(10.0)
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
                .px(7.0)
                .center_y()
                .radius(4.0)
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
