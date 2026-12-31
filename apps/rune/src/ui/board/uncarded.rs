//! Table card for project runs whose item has no card on the board, matching
//! `apps/web/src/features/projects/components/uncarded-runs.tsx`.

use crate::commands::{OpensPage, ids, task_target};
use crate::ui::components::read::DetailPrefetch;
use std::collections::HashMap;

use rune::{Cursor, El, Tx, el, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};
use usine_rune_core::api::types::{
    BoardItemLink, ItemRef, ProjectView, RunSummaryView, UncardedRunView,
};

use crate::state::{AppState, RowItem, RunList};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    HasRowMenu, item_mark_el, keep_scroll, lit_row, section_heading, standard_card, status_badge,
    table_content, with_shortcut_help,
};

/// A run whose item has no card on the board.
pub struct UncardedRun<'a> {
    pub run: &'a RunSummaryView,
    /// The item of the run, or `None` if its source gives it no name.
    pub item: Option<&'a ItemRef>,
    /// The issues that the run opened.
    pub issues: &'a [BoardItemLink],
}

/// Returns the runs that the server lists as having no card on the board, in the order of
/// the runs of the project.
pub fn runs_without_card(project: &ProjectView) -> Vec<UncardedRun<'_>> {
    let listed = project.uncarded_runs.as_deref().unwrap_or(&[]);
    let by_id: HashMap<&str, &UncardedRunView> = listed
        .iter()
        .map(|uncarded| (uncarded.run_id.as_str(), uncarded))
        .collect();
    let runs = project.runs.as_deref().unwrap_or(&[]).iter();
    runs.filter_map(|run| {
        let uncarded = by_id.get(run.id.as_str())?;
        Some(UncardedRun {
            run,
            item: uncarded.item.as_ref(),
            issues: &uncarded.issues,
        })
    })
    .collect()
}

/// Renders the name of the run's item, and a link to the task of each issue that the run opened.
fn item_cell(
    uncarded: &UncardedRun<'_>,
    project_id: &str,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let name = match uncarded.item {
        Some(item) => text(item.label.clone())
            .color(theme.colors.text_secondary)
            .help(item.label.clone()),
        None => text("None").color(theme.colors.text_muted),
    };
    let run = uncarded.run;
    row()
        .grow(1.0)
        .shrink()
        .min_w(140.0)
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(name.font(theme.kit.ty.ui).shrink().min_w(0.0).truncate())
        .children(uncarded.issues.iter().map(|issue| {
            let command = task_target(project_id, &run.repository, issue.number);
            let chord = state.chord(command.clone());
            let link = item_mark_el(&issue.kind, &issue.state, issue.number, None, theme)
                .key(format!("uncarded-issue-{}-{}", run.id, issue.number))
                .radius(theme.kit.radius.xs)
                .hover(theme.colors.hover_subtle)
                .cursor(Cursor::Pointer)
                .role("link")
                .label(format!("#{}", issue.number))
                .prefetch_task(&run.repository, issue.number)
                .opens_page(command.clone())
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    s.follow_link(command.clone(), tx);
                });
            with_shortcut_help(link, chord)
        }))
}

/// Renders the `Runs without a card` panel below the board lanes strip.
pub fn view(
    runs: &[UncardedRun<'_>],
    project_id: &str,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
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

    let mut rows_col = table_content([180.0, 140.0, 140.0, 148.0, 28.0]).child(table_head);

    for (idx, uncarded) in runs.iter().enumerate() {
        let run = uncarded.run;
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
            .on_press(move |s: &mut AppState, tx: &mut Tx| {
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
            .child(item_cell(uncarded, project_id, state, theme))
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
                        .on_press({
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
            row()
                .key("uncarded-x-scroll")
                .w_full()
                .scroll_x()
                .child(rows_col),
            "uncarded-x-scroll",
            state,
        ))
}
