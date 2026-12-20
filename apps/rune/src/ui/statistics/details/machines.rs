use super::detail_card;
use crate::theme::UsineTheme;
use crate::ui::components::{table_right_head_cell, table_right_value_cell};
use crate::ui::statistics::{count_label, format_int, span_label};
use rune::{El, col, el, row, text};
use usine_rune_core::api::types::{RunStatisticsView, WorkerUtilizationView};

pub(super) fn render_utilization_meters(
    workers: &[WorkerUtilizationView],
    theme: &UsineTheme,
) -> El {
    let mut list = col().key("stats-worker-utilization").w_full().gap(10.0);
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
                        .radius(3.0)
                        .fill(theme.colors.surface)
                        .clip_soft(0.0)
                        .child(
                            el().grow(share.max(if share > 0.0 { 0.02 } else { 0.0 }))
                                .h_full()
                                .radius(3.0)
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

pub(super) fn render_machine_starts_card(runs: &RunStatisticsView, theme: &UsineTheme) -> El {
    let total = runs.machine_starts.len();
    let omitted = total.saturating_sub(MAX_VISIBLE_MACHINE_STARTS);
    let visible = &runs.machine_starts[omitted..];

    let header = row()
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(10.0)
        .center_y()
        .fill(theme.colors.surface.alpha(0.32))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            text("Day")
                .w(110.0)
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.text_muted),
        )
        .child(
            row().grow(1.0).min_w(120.0).child(
                text("Worker")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text_muted),
            ),
        )
        .child(
            row().grow(1.0).min_w(100.0).child(
                text("Provider")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text_muted),
            ),
        )
        .child(table_right_head_cell("Starts", 72.0, theme));

    let mut table = col()
        .key("stats-machine-starts-table")
        .w_full()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.sunken.alpha(0.42))
        .border(1.0, theme.colors.border_subtle)
        .clip_soft(0.0)
        .child(header);

    for (idx, entry) in visible.iter().enumerate() {
        let mut r = row()
            .w_full()
            .px(12.0)
            .py(7.0)
            .gap(10.0)
            .center_y()
            .child(
                text(entry.day.clone())
                    .w(110.0)
                    .font(theme.mono_sm())
                    .color(theme.colors.text_secondary),
            )
            .child(
                row().grow(1.0).min_w(120.0).child(
                    text(entry.worker.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.text)
                        .truncate(),
                ),
            )
            .child(
                row().grow(1.0).min_w(100.0).child(
                    text(entry.provider.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted)
                        .truncate(),
                ),
            )
            .child(table_right_value_cell(
                format_int(entry.count),
                72.0,
                theme.colors.text,
                theme,
            ));
        if idx + 1 < visible.len() {
            r = r.border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
        }
        table = table.child(r);
    }

    let body = if omitted > 0 {
        let note = if omitted == 1 {
            "+1 earlier entry".to_owned()
        } else {
            format!("+{} earlier entries", format_int(omitted as u64))
        };
        col().w_full().gap(6.0).child(table).child(
            text(note)
                .key("stats-machine-starts-omitted")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_faint),
        )
    } else {
        table
    };

    detail_card("Machine starts per day (UTC)", None, body, theme)
}
