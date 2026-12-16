//! Mantle table card for project runs whose item has no card on the board, matching
//! `apps/web/src/features/projects/components/uncarded-runs.tsx`.

use std::collections::HashSet;

use rune::{Cursor, El, col, el, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::{ProjectView, RunSummaryView};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::status_badge;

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

/// Renders the `Runs without a card` Mantle panel below the board lanes strip.
pub fn view(runs: &[&RunSummaryView], theme: &UsineTheme) -> El {
    let subtitle = format!(
        "{} {} with no card on this board",
        runs.len(),
        if runs.len() == 1 { "run" } else { "runs" }
    );

    let header = col()
        .w_full()
        .gap(2.0)
        .child(
            text("Runs without a card")
                .font(theme.heading_lg())
                .color(theme.colors.text),
        )
        .child(
            text(subtitle)
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        );

    let table_head = row()
        .w_full()
        .px(10.0)
        .py(8.0)
        .gap(12.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            text("Loop")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext0)
                .w(180.0)
                .shrink_by(0.0),
        )
        .child(
            text("Agent")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext0)
                .w(140.0)
                .shrink_by(0.0),
        )
        .child(
            text("Item")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext0)
                .grow(1.0)
                .shrink()
                .min_w(140.0),
        )
        .child(
            text("State")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.subtext0)
                .w(148.0)
                .shrink_by(0.0),
        )
        .child(el().w(28.0).shrink_by(0.0));

    let mut rows_col = col().w_full().min_w(680.0).child(table_head);

    for (idx, run) in runs.iter().enumerate() {
        let run_id_row = run.id.clone();
        let run_id_btn = run.id.clone();
        let mut r = row()
            .key(format!("uncarded-run-row-{}", run.id))
            .w_full()
            .px(10.0)
            .py(8.0)
            .gap(12.0)
            .center_y()
            .radius(6.0)
            .hover(theme.colors.surface0.alpha(0.55))
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut AppState| {
                s.open_run_drawer(run_id_row.clone());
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
                    .color(theme.colors.subtext1)
                    .w(140.0)
                    .shrink_by(0.0)
                    .truncate(),
            )
            .child(
                text(run.item_key.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext0)
                    .grow(1.0)
                    .shrink()
                    .min_w(140.0)
                    .truncate(),
            )
            .child(
                row()
                    .w(148.0)
                    .shrink_by(0.0)
                    .center_y()
                    .child(status_badge(
                        run.state.as_str(),
                        Some(&run.state.label_text()),
                        theme,
                    )),
            )
            .child(
                row().w(28.0).shrink_by(0.0).justify_end().child(
                    IconButton::new(&icons::ARROW_UP_RIGHT)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label(format!("Open run {}", run.id))
                        .on_press(move |s: &mut AppState| {
                            s.open_run_drawer(run_id_btn.clone());
                        })
                        .build(&theme.kit)
                        .key(format!("uncarded-open-run-{}", run.id)),
                ),
            );

        if idx > 0 {
            r = r.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
        }
        rows_col = rows_col.child(r);
    }

    col()
        .key("board-uncarded-runs")
        .w_full()
        .max_w(1024.0)
        .padding(16.0)
        .gap(12.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .clip_soft(0.0)
        .child(header)
        .child(col().w_full().scroll_x().child(rows_col))
}
