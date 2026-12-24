use super::detail_card;
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{Column, data_table};
use crate::ui::statistics::right_cell;
use crate::ui::statistics::{count_label, format_int, span_label};
use rune::{El, col, el, row, text};
use usine_rune_core::api::types::{RunStatisticsView, WorkerUtilizationView};

pub(super) fn render_utilization_meters(
    workers: &[WorkerUtilizationView],
    theme: &UsineTheme,
) -> El {
    let mut list = col().key("stats-worker-utilization").w_full().gap(12.0);
    for w in workers {
        let share = w.share.clamp(0.0, 1.0) as f32;
        let pct = (w.share.clamp(0.0, 1.0) * 100.0).round() as u64;
        list = list.child(
            col()
                .w_full()
                .gap(4.0)
                .child(
                    row()
                        .w_full()
                        .justify_between()
                        .center_y()
                        .gap(8.0)
                        .child(
                            text(w.worker.clone())
                                .font(theme.mono_sm())
                                .color(theme.colors.text)
                                .truncate(),
                        )
                        .child(
                            text(format!("{pct}%"))
                                .font(theme.tabular_sm())
                                .color(theme.colors.text),
                        ),
                )
                .child(
                    row()
                        .w_full()
                        .h(6.0)
                        .radius(999.0)
                        .fill(theme.colors.surface)
                        .clip_soft(0.0)
                        .child(
                            el().grow(share.max(if share > 0.0 { 0.02 } else { 0.0 }))
                                .h_full()
                                .radius(999.0)
                                .fill(theme.colors.accent),
                        )
                        .child(el().grow((1.0 - share).max(0.0)).h_full()),
                )
                .child(
                    text(format!(
                        "{}, {} held",
                        count_label(w.slots, "slot", "slots"),
                        span_label(w.occupied_millis)
                    ))
                    .font(theme.tabular_xs())
                    .color(theme.colors.text_muted),
                ),
        );
    }
    list
}

const MAX_VISIBLE_MACHINE_STARTS: usize = 30;

pub(super) fn render_machine_starts_card(
    state: &AppState,
    runs: &RunStatisticsView,
    theme: &UsineTheme,
) -> El {
    let total = runs.machine_starts.len();
    let omitted = total.saturating_sub(MAX_VISIBLE_MACHINE_STARTS);
    let visible = &runs.machine_starts[omitted..];

    let table = data_table(
        "stats-machine-starts",
        [
            Column::Left("Day", 110.0),
            Column::Flex("Worker", 120.0),
            Column::Left("Provider", 140.0),
            Column::Right("Starts", 72.0),
        ],
    )
    .nested();
    let mut rows = Vec::new();
    for entry in visible {
        let r = table.row(
            row().py(6.0).center_y(),
            [
                text(entry.day.clone())
                    .font(theme.mono_sm())
                    .color(theme.colors.text_secondary),
                row().child(
                    text(entry.worker.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .truncate(),
                ),
                row().child(
                    text(entry.provider.clone())
                        .font(theme.body_sm())
                        .color(theme.colors.text_muted)
                        .truncate(),
                ),
                right_cell(format_int(entry.count), theme.colors.text, theme),
            ],
        );
        rows.push(r);
    }
    let table = table.build(rows, state, theme);
    let body = if omitted > 0 {
        let note = if omitted == 1 {
            "+1 earlier entry".to_owned()
        } else {
            format!("+{} earlier entries", format_int(omitted as u64))
        };
        col().w_full().gap(6.0).child(table).child(
            text(note)
                .key("stats-machine-starts-omitted")
                .font(theme.body_sm())
                .color(theme.colors.text_faint),
        )
    } else {
        table
    };

    detail_card("Machine starts per day (UTC)", None, body, theme)
}
