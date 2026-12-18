use crate::theme::{UsineTheme, icons};
use crate::ui::task_detail::walkthrough::{inline, walkthrough_icon};
use rune::{El, TextStyle, col, el, icon, row, text};
use usine_rune_core::walkthrough::{CardItem, PatternItem, TestCaseItem, TestKind};

pub(super) fn render_tests(items: &[TestCaseItem], block_key: &str, theme: &UsineTheme) -> El {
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

pub(super) fn render_cards(cols: u8, items: &[CardItem], block_key: &str, theme: &UsineTheme) -> El {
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

pub(super) fn render_patterns(items: &[PatternItem], block_key: &str, theme: &UsineTheme) -> El {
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
