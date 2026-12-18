use crate::theme::{UsineTheme, icons};
use crate::ui::task_detail::walkthrough::{WalkthroughCtx, file_status_tone, inline};
use rune::{El, TextStyle, col, icon, row, text};
use usine_rune_core::walkthrough::{I18nRow, Inline, MatrixRow};

pub(super) fn render_matrix(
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

pub(super) fn render_table(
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

pub(super) fn render_i18n(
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
