//! Table card for project runs whose item has no card on the board, matching
//! `apps/web/src/features/projects/components/uncarded-runs.tsx`.

use crate::commands::{OpensPage, ids};
use crate::ui::components::read::DetailPrefetch;
use std::collections::HashSet;

use rune::{Cursor, El, Tx, col, el, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::{ProjectView, RunSummaryView};

use crate::state::{AppState, RowItem, RunList};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    HasRowMenu, keep_scroll, lit_row, section_heading, standard_card, status_badge,
};

/// Returns the project's runs whose `item_key` is not represented by any card on the board.
pub fn runs_without_card(project: &ProjectView) -> Vec<&RunSummaryView> {
    let carded: HashSet<&str> = match &project.board.carded_item_keys {
        Some(keys) => keys.iter().map(String::as_str).collect(),
        None => project
            .board
            .lanes
            .iter()
            .flat_map(|lane| lane.items().iter())
            .flat_map(|task| {
                task.items
                    .iter()
                    .map(|member| member.item_key.as_str())
                    .chain(std::iter::once(task.item_key.as_str()))
            })
            .collect(),
    };

    project
        .runs
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|run| !carded.contains(run.item_key.as_str()))
        .collect()
}

/// Renders the `Runs without a card` panel below the board lanes strip.
pub fn view(runs: &[&RunSummaryView], state: &AppState, theme: &UsineTheme) -> El {
    let header = section_heading("Runs without a card", Some(runs.len()), None, theme);

    let table_head = row()
        .w_full()
        .px(8.0)
        .py(8.0)
        .gap(12.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            text("Loop")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_muted)
                .w(180.0)
                .shrink_by(0.0),
        )
        .child(
            text("Agent")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_muted)
                .w(140.0)
                .shrink_by(0.0),
        )
        .child(
            text("Item")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_muted)
                .grow(1.0)
                .shrink()
                .min_w(140.0),
        )
        .child(
            text("State")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_muted)
                .w(148.0)
                .shrink_by(0.0),
        )
        .child(el().w(28.0).shrink_by(0.0));

    let mut rows_col = col().w_full().min_w(680.0).child(table_head);

    for (idx, run) in runs.iter().enumerate() {
        let run_id_row = run.id.clone();
        let open_run = ids::RUN_OPEN.on(run.id.as_str());
        let of = RowItem::Run {
            id: run.id.clone(),
            list: RunList::Uncarded,
        };
        let mut r = lit_row(state.row_menu_open(&of), theme)
            .key(format!("uncarded-run-row-{}", run.id))
            .row_menu(of)
            .w_full()
            .px(8.0)
            .py(8.0)
            .gap(12.0)
            .center_y()
            .radius(theme.kit.radius.sm)
            .hover(theme.colors.hover_subtle)
            .cursor(Cursor::Pointer)
            .prefetch_run(&run_id_row)
            .opens_page(ids::RUN_OPEN.on(run_id_row.as_str()))
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.follow_link(ids::RUN_OPEN.on(run_id_row.as_str()), tx);
            })
            .child(
                text(run.loop_name.clone())
                    .font(theme.kit.ty.ui_medium)
                    .color(theme.colors.text)
                    .w(180.0)
                    .shrink_by(0.0)
                    .truncate(),
            )
            .child(
                text(run.agent.clone())
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.text_secondary)
                    .w(140.0)
                    .shrink_by(0.0)
                    .truncate(),
            )
            .child(
                text(run.item_key.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.text_muted)
                    .grow(1.0)
                    .shrink()
                    .min_w(140.0)
                    .truncate(),
            )
            .child(row().w(148.0).shrink_by(0.0).center_y().child(status_badge(
                run.state.as_str(),
                Some(&run.state.label_text()),
                theme,
            )))
            .child(
                row().w(28.0).shrink_by(0.0).justify_end().child(
                    IconButton::new(&icons::ARROW_UP_RIGHT)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label(format!("Open run {}", run.id))
                        .on_press_tx({
                            let open_run = open_run.clone();
                            move |s: &mut AppState, tx: &mut Tx| {
                                s.follow_link(open_run.clone(), tx);
                            }
                        })
                        .build(&theme.kit)
                        .opens_page(open_run)
                        .key(format!("uncarded-open-run-{}", run.id)),
                ),
            );

        if idx > 0 {
            r = r.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
        }
        rows_col = rows_col.child(r);
    }

    standard_card(theme)
        .key("board-uncarded-runs")
        .max_w(1024.0)
        .clip_soft(0.0)
        .child(header)
        .child(keep_scroll(
            col()
                .key("uncarded-x-scroll")
                .w_full()
                .scroll_x()
                .child(rows_col),
            "uncarded-x-scroll",
            state,
        ))
}
