use super::table_card;
use crate::theme::icons;
use crate::ui::components::inset_header_corners;
use crate::ui::task_detail::file_mark::file_mark;
use crate::ui::task_detail::walkthrough::{WalkthroughCtx, inline};
use rune::{Align, El, col, icon, row, text};
use usine_rune_core::walkthrough::{I18nRow, Inline, MatrixRow};

const MATRIX_LABEL_W: f32 = 200.0;
const MATRIX_CELL_MIN_W: f32 = 54.0;
const TABLE_CELL_MIN_W: f32 = 90.0;
const I18N_FILE_MIN_W: f32 = 160.0;
const I18N_LANG_W: f32 = 84.0;
const I18N_LINES_W: f32 = 96.0;
const I18N_ENTRIES_MIN_W: f32 = 120.0;

pub(super) fn render_matrix(
    ctx: &WalkthroughCtx<'_>,
    head: &[String],
    rows: &[MatrixRow],
    block_key: &str,
) -> El {
    let theme = ctx.theme;
    let head_font = theme.kit.ty.small_medium;
    // Laid out at no width, a heading is as wide as its longest part that `wrap` keeps on a line.
    let cell_min_w = head
        .iter()
        .map(|title| {
            rune::text::measure(title, &[], head_font, Some(0.0))
                .0
                .ceil()
        })
        .fold(MATRIX_CELL_MIN_W, f32::max);
    let mut header = row()
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(12.0)
        .corners(inset_header_corners(theme.kit.radius.md))
        .fill(theme.colors.panel)
        .child(col().w(MATRIX_LABEL_W));
    for col_title in head {
        header = header.child(
            row().grow(1.0).shrink().min_w(cell_min_w).center().child(
                text(col_title.clone())
                    .font(head_font)
                    .color(theme.colors.text_muted)
                    .align(Align::Center)
                    .wrap()
                    .shrink(),
            ),
        );
    }

    let mut table = vec![header];

    for (r_idx, mrow) in rows.iter().enumerate() {
        let mut r = row()
            .key(format!("{block_key}-m-{r_idx}"))
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(12.0)
            .center_y()
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
            .child(
                col().w(MATRIX_LABEL_W).child(
                    text(mrow.label.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .truncate(),
                ),
            );

        for &val in &mrow.cells {
            r = r.child(
                row()
                    .grow(1.0)
                    .shrink()
                    .min_w(cell_min_w)
                    .center()
                    .child(if val {
                        icon(&icons::CHECK, 14.0).color(theme.colors.run_succeeded)
                    } else {
                        icon(&icons::MINUS, 13.0).color(theme.colors.text_faint)
                    }),
            );
        }

        table.push(r);
    }

    let columns = std::iter::once(MATRIX_LABEL_W).chain(head.iter().map(|_| cell_min_w));
    table_card(ctx, block_key, columns, table)
}

pub(super) fn render_table(
    ctx: &WalkthroughCtx<'_>,
    head: &[Vec<Inline>],
    rows: &[Vec<Vec<Inline>>],
    first_col_mono: bool,
    block_key: &str,
) -> El {
    let theme = ctx.theme;
    let mut table = Vec::with_capacity(rows.len() + 1);

    if !head.is_empty() {
        let mut hdr = row()
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(12.0)
            .corners(inset_header_corners(theme.kit.radius.md))
            .fill(theme.colors.panel);
        for cell in head {
            hdr = hdr.child(col().grow(1.0).shrink().min_w(TABLE_CELL_MIN_W).child(
                inline::render_inlines_styled(
                    cell,
                    theme.kit.ty.small_medium,
                    theme.colors.text_muted,
                    theme,
                ),
            ));
        }
        table.push(hdr);
    }

    for (r_idx, row_cells) in rows.iter().enumerate() {
        let mut r = row()
            .key(format!("{block_key}-tr-{r_idx}"))
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(12.0)
            .items_start()
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);

        for (c_idx, cell) in row_cells.iter().enumerate() {
            let (font, color) = if first_col_mono && c_idx == 0 {
                (theme.mono_sm(), theme.colors.text)
            } else {
                (theme.kit.ty.ui, theme.colors.text_secondary)
            };
            r = r.child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(TABLE_CELL_MIN_W)
                    .child(inline::render_inlines_styled(cell, font, color, theme)),
            );
        }
        table.push(r);
    }

    let columns = rows.iter().map(Vec::len).fold(head.len(), usize::max);
    table_card(
        ctx,
        block_key,
        std::iter::repeat_n(TABLE_CELL_MIN_W, columns),
        table,
    )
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
        .corners(inset_header_corners(theme.kit.radius.md))
        .fill(theme.colors.panel)
        .child(
            col().grow(2.0).shrink().min_w(I18N_FILE_MIN_W).child(
                text(h_file)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text_muted),
            ),
        )
        .child(
            col().w(I18N_LANG_W).shrink_by(0.0).clip_soft(0.0).child(
                text(h_lang)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text_muted),
            ),
        )
        .child(
            col().w(I18N_LINES_W).shrink_by(0.0).clip_soft(0.0).child(
                text(h_lines)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text_muted),
            ),
        )
        .child(
            col().grow(1.0).shrink().min_w(I18N_ENTRIES_MIN_W).child(
                text(h_entries)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text_muted),
            ),
        );

    let mut table = vec![header];

    for (idx, item) in rows.iter().enumerate() {
        let mut file_cell = col()
            .grow(2.0)
            .shrink()
            .min_w(I18N_FILE_MIN_W)
            .gap(2.0)
            .child(
                row()
                    .gap(6.0)
                    .center_y()
                    .child(file_mark(item.status, theme))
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
                    .color(theme.colors.text_muted)
                    .wrap_anywhere(),
            );
        }

        let lang_cell = col().w(I18N_LANG_W).shrink_by(0.0).clip_soft(0.0).children(
            item.lang
                .as_deref()
                .map(|l| row().child(inline::tag_pill(l, theme))),
        );

        let lines_cell = row()
            .w(I18N_LINES_W)
            .shrink_by(0.0)
            .clip_soft(0.0)
            .gap(6.0)
            .center_y()
            .child(
                text(format!("+{}", item.additions))
                    .font(theme.mono_sm())
                    .color(theme.ink(theme.colors.run_succeeded)),
            )
            .child(
                text(format!("−{}", item.deletions))
                    .font(theme.mono_sm())
                    .color(theme.ink(theme.colors.run_failed)),
            );

        let mut entries_cell = row()
            .grow(1.0)
            .shrink()
            .min_w(I18N_ENTRIES_MIN_W)
            .gap(8.0)
            .flex_wrap();
        if let Some(n) = item.entries.new
            && n > 0
        {
            entries_cell = entries_cell.child(
                text(format!("{n} {lbl_new}"))
                    .font(theme.tabular_xs())
                    .color(theme.ink(theme.colors.run_succeeded)),
            );
        }
        if let Some(u) = item.entries.updated
            && u > 0
        {
            entries_cell = entries_cell.child(
                text(format!("{u} {lbl_upd}"))
                    .font(theme.tabular_xs())
                    .color(theme.ink(theme.colors.warning)),
            );
        }
        if let Some(r) = item.entries.removed
            && r > 0
        {
            entries_cell = entries_cell.child(
                text(format!("{r} {lbl_rem}"))
                    .font(theme.tabular_xs())
                    .color(theme.ink(theme.colors.run_failed)),
            );
        }

        table.push(
            row()
                .key(format!("{block_key}-i18n-{idx}"))
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(12.0)
                .items_start()
                .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                .child(file_cell)
                .child(lang_cell)
                .child(lines_cell)
                .child(entries_cell),
        );
    }

    let mut wrap = col().key(block_key).w_full().gap(8.0).child(table_card(
        ctx,
        &format!("{block_key}-table"),
        [
            I18N_FILE_MIN_W,
            I18N_LANG_W,
            I18N_LINES_W,
            I18N_ENTRIES_MIN_W,
        ],
        table,
    ));
    if let Some(caption) = note
        && !caption.is_empty()
    {
        wrap = wrap.child(inline::render_inlines_styled(
            caption,
            theme.kit.ty.small,
            theme.colors.text_muted,
            theme,
        ));
    }
    wrap
}
