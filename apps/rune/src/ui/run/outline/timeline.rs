use crate::state::{AppState, OutlineSelection, RunState};
use crate::theme::{UsineTheme, icons};
use crate::ui::transcript::{apply_navigable_error, find_navigable_location};
use rune::{Color, Cursor, El, MotionIntent, Tx, col, icon, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::RunDetailView;
use usine_rune_core::transcript::{
    Chapter, Checkpoint, NavigableRow, NoticeTone, OutlineEntry, ReaderDocument, error_tally,
};

fn current_location() -> El {
    rune::el()
        .key("outline-current")
        .pin(Some(0.), Some(0.), Some(0.), Some(0.))
        .inert()
        .on_mount(|_: &mut AppState, tx| {
            tx.scroll_into_view_in("run-outline-scroll", "outline-current");
        })
}

pub(super) fn timeline_el(
    chapter: &Chapter,
    run_state: &RunState,
    is_latest: bool,
    active_anchor: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let mut rail = col()
        .key(format!("outline-timeline-{}", chapter.attempt_id))
        .self_stretch()
        .mt(4.0)
        .ml(6.0)
        .pl(6.0)
        .gap(2.0)
        .border_sides([0.0, 0.0, 0.0, 1.0], theme.colors.border_subtle);

    for entry in &chapter.outline_entries {
        match entry {
            OutlineEntry::Mark(cp) => {
                rail = rail.child(checkpoint_button_el(
                    &chapter.attempt_id,
                    cp,
                    is_latest,
                    active_anchor,
                    true,
                    theme,
                ));
            }
            OutlineEntry::Turns {
                key,
                speaker,
                turns,
                ..
            } => {
                let open = run_state.opened_turns.contains(key);
                let contains_active =
                    active_anchor.is_some_and(|a| turns.iter().any(|t| t.key == a));
                let holds_location = !open && contains_active;
                let count = if turns.len() == 1 {
                    "1 msg".to_owned()
                } else {
                    format!("{} msgs", turns.len())
                };
                let tkey = key.clone();
                let fold_btn = row()
                    .key(format!("outline-turns-{key}"))
                    .w_full()
                    .h(24.0)
                    .px(4.0)
                    .gap(4.0)
                    .center_y()
                    .justify_between()
                    .radius(theme.kit.radius.xs)
                    .children(holds_location.then(current_location))
                    .fill(if holds_location {
                        theme.colors.hover_subtle
                    } else {
                        Color::TRANSPARENT
                    })
                    .hover(theme.colors.hover_subtle)
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        if let Some(rs) = s.active_run.as_mut()
                            && !rs.opened_turns.remove(&tkey)
                        {
                            rs.opened_turns.insert(tkey.clone());
                        }
                    })
                    .child(
                        row()
                            .gap(4.0)
                            .center_y()
                            .grow(1.0)
                            .shrink()
                            .min_w(0.0)
                            .child(
                                icon(
                                    if open {
                                        &icons::CHEVRON_DOWN
                                    } else {
                                        &icons::CHEVRON_RIGHT
                                    },
                                    10.0,
                                )
                                .color(theme.colors.text_faint),
                            )
                            .child(
                                text(speaker.clone())
                                    .font(theme.kit.ty.small)
                                    .color(theme.colors.text_secondary)
                                    .truncate()
                                    .shrink(),
                            ),
                    )
                    .child(
                        text(count)
                            .font(theme.tabular_xs())
                            .color(theme.row_detail_ink(holds_location))
                            .motion_intent(MotionIntent::CUT),
                    );

                let mut group = col().w_full().gap(2.0).child(fold_btn);
                if open {
                    let mut list = col().w_full().pl(12.0).gap(2.0);
                    for turn in turns {
                        list = list.child(checkpoint_button_el(
                            &chapter.attempt_id,
                            turn,
                            is_latest,
                            active_anchor,
                            false,
                            theme,
                        ));
                    }
                    group = group.child(list);
                }
                rail = rail.child(group);
            }
        }
    }

    rail
}

fn checkpoint_button_el(
    attempt_id: &str,
    cp: &Checkpoint,
    is_latest: bool,
    active_anchor: Option<&str>,
    show_speaker: bool,
    theme: &UsineTheme,
) -> El {
    let is_active = active_anchor == Some(cp.key.as_str());
    let ink = match cp.tone {
        NoticeTone::Failed => theme.ink(theme.colors.run_failed),
        NoticeTone::Warning => theme.ink(theme.colors.warning),
        NoticeTone::Plain => {
            if is_active {
                theme.colors.text
            } else {
                theme.colors.text_muted
            }
        }
    };

    let aid = attempt_id.to_owned();
    let cp_key = cp.key.clone();
    let is_failed = cp.tone == NoticeTone::Failed;

    row()
        .key(format!("outline-cp-{}", cp.key))
        .w_full()
        .h(24.0)
        .px(4.0)
        .gap(4.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .children(is_active.then(current_location))
        .fill(if is_active {
            theme.colors.surface.alpha(0.75)
        } else {
            Color::TRANSPARENT
        })
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .help(cp.text.clone())
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            if let Some(rs) = s.active_run.as_mut() {
                tx.scroll_key_to(
                    crate::ui::transcript::conversation::virtual_key(&cp_key),
                    0.,
                );
                rs.reader.cancel_restore();
                rs.following_latest_attempt = is_latest;
                rs.selected_attempt = Some(aid.clone());
                rs.selection = Some(OutlineSelection::Attempt {
                    attempt_id: aid.clone(),
                    anchor: Some(cp_key.clone()),
                });
                if is_failed {
                    rs.selected_error = Some(cp_key.clone());
                }
            }
        })
        .children((show_speaker && cp.speaker.is_some()).then(|| {
            text(cp.speaker.clone().unwrap_or_default())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_secondary)
        }))
        .child(
            text(cp.label.clone())
                .font(if is_active {
                    theme.kit.ty.small_medium
                } else {
                    theme.kit.ty.small
                })
                .color(ink)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
}

pub(super) fn error_controls_footer(
    detail: &RunDetailView,
    run_state: &RunState,
    document: &ReaderDocument,
    theme: &UsineTheme,
) -> Option<El> {
    let tally = error_tally(document);
    if tally.errors.is_empty() && tally.recovered.is_empty() {
        return None;
    }

    let earlier = !detail.earlier_transcript.is_empty();
    let mut footer = col()
        .key("outline-error-controls")
        .fill(theme.colors.panel)
        .w_full()
        .px(8.0)
        .py(8.0)
        .gap(4.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);

    if !tally.errors.is_empty() {
        footer = footer.child(error_stepper_row(
            &tally.errors,
            false,
            earlier,
            run_state.selected_error.as_deref(),
            document,
            theme,
        ));
    }
    if !tally.recovered.is_empty() {
        footer = footer.child(error_stepper_row(
            &tally.recovered,
            true,
            earlier,
            run_state.selected_error.as_deref(),
            document,
            theme,
        ));
    }

    Some(footer)
}

fn error_stepper_row(
    items: &[NavigableRow],
    is_recovered: bool,
    earlier: bool,
    selected_error: Option<&str>,
    document: &ReaderDocument,
    theme: &UsineTheme,
) -> El {
    let (Some(first), Some(last)) = (items.first(), items.last()) else {
        return row();
    };
    let total = items.len();
    let current_idx = selected_error.and_then(|sel| items.iter().position(|e| e.key == sel));

    let prev_item = current_idx
        .and_then(|idx| idx.checked_sub(1).and_then(|i| items.get(i)))
        .unwrap_or(last);
    let next_item = current_idx
        .and_then(|idx| items.get(idx + 1))
        .unwrap_or(first);

    let status_text = if is_recovered {
        let suffix = if earlier { "+ recovered" } else { " recovered" };
        match current_idx {
            Some(i) => format!("{} / {total}{suffix}", i + 1),
            None => format!("{total}{suffix}"),
        }
    } else {
        let noun = if total == 1 { "error" } else { "errors" };
        let loaded = if earlier { "loaded " } else { "" };
        match current_idx {
            Some(i) => format!("{} / {total} {loaded}{noun}", i + 1),
            None => format!("{total} {loaded}{noun}"),
        }
    };

    let prev_target = prev_item.clone();
    let prev_loc = find_navigable_location(document, &prev_target.key)
        .map(|(aid, burst)| (aid.to_owned(), burst.map(ToOwned::to_owned)));

    let next_target = next_item.clone();
    let next_loc = find_navigable_location(document, &next_target.key)
        .map(|(aid, burst)| (aid.to_owned(), burst.map(ToOwned::to_owned)));

    let (prev_key, next_key, prev_label, next_label, ink) = if is_recovered {
        (
            "outline-recovered-prev",
            "outline-recovered-next",
            "Previous recovered tool failure",
            "Next recovered tool failure",
            theme.colors.text_muted,
        )
    } else {
        (
            "outline-errors-prev",
            "outline-errors-next",
            "Previous error",
            "Next error",
            theme.ink(theme.colors.run_failed),
        )
    };

    row()
        .key(if is_recovered {
            "outline-recovered-row"
        } else {
            "outline-errors-row"
        })
        .w_full()
        .gap(4.0)
        .center_y()
        .justify_between()
        .child(
            text(status_text)
                .font(theme.tabular_sm())
                .color(ink)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .child(
            row()
                .gap(2.0)
                .center_y()
                .child(
                    IconButton::new(&icons::CHEVRON_UP)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label(prev_label)
                        .help(prev_label)
                        .on_press(move |s: &mut AppState| {
                            apply_navigable_error(s, &prev_target, prev_loc.as_ref());
                        })
                        .build(&theme.kit)
                        .key(prev_key),
                )
                .child(
                    IconButton::new(&icons::CHEVRON_DOWN)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label(next_label)
                        .help(next_label)
                        .on_press(move |s: &mut AppState| {
                            apply_navigable_error(s, &next_target, next_loc.as_ref());
                        })
                        .build(&theme.kit)
                        .key(next_key),
                ),
        )
}
