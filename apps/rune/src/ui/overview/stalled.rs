use rune::{Cursor, El, Tx, col, row, text};

use super::clickable_task_cell;
use crate::commands::{OpensPage, ids, task_target};
use crate::state::{AppState, TaskPreview};
use crate::theme::UsineTheme;
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::{Column, data_table, section_heading};
use crate::ui::run::parts::short_loop_name;
use crate::ui::stall::{StallActionAppearance, resolve_harness_label, stall_action_button};

pub(super) fn stalled_section(state: &AppState, theme: &UsineTheme) -> El {
    let stalled = &state.desk.not_moving;
    let section = col()
        .key("section-stalled")
        .w_full()
        .gap(12.0)
        .child(section_heading("Stalled", Some(stalled.len()), None, theme));

    if stalled.is_empty() {
        let polled = state.desk.polls.iter().any(|p| p.polled_at.is_some());
        return section.child(
            text(if polled {
                "Nothing stalled"
            } else {
                "Not checked yet"
            })
            .font(theme.kit.ty.ui)
            .color(theme.colors.text_muted),
        );
    }

    let lookup = &state.overview_origins.get(state);
    let read_only = state.in_setup();
    let table = data_table(
        "overview-stalled",
        [
            Column::Flex("Item", 232.0),
            Column::Left("Loop", 124.0),
            Column::Left("Reason", 216.0),
            Column::Right("Action", 156.0),
        ],
    );
    let mut rows = Vec::new();
    for (idx, item) in stalled.iter().enumerate() {
        let harness = item
            .stall_run()
            .and_then(|run| resolve_harness_label(state, &run.agent_brain.harness));
        let sentence = item.stall_sentence(harness);
        let known_project = lookup.project_for_repository(&item.repository);
        let action = stall_action_button(
            state,
            known_project.as_deref(),
            &item.item.item_key,
            item,
            StallActionAppearance::Row,
            read_only,
            theme,
        );

        let origin = lookup.resolve(&item.item);
        let project = known_project.unwrap_or_else(|| item.repository.clone());
        let repo = item.repository.clone();
        let origin_num = origin.number;
        let preview = TaskPreview::from_item(origin);
        let run_id = item.run_id().map(ToOwned::to_owned);

        let hover_key = run_id
            .as_ref()
            .map(|id| usine_rune_core::commands::DetailKey::Run(id.clone()))
            .unwrap_or_else(|| {
                usine_rune_core::commands::DetailKey::Task(usine_rune_core::commands::TaskKey {
                    repository: repo.clone(),
                    number: origin_num,
                })
            });
        let command = match &run_id {
            Some(run) => ids::RUN_OPEN.on(run.as_str()),
            None => task_target(&project, &repo, origin_num),
        };
        let r = table.row(
            row()
                .prefetch_detail(hover_key)
                .key(format!("stalled-{idx}-{}", item.item.item_key))
                .py(12.0)
                .items_start()
                .hover(theme.colors.hover_subtle)
                .cursor(Cursor::Pointer)
                .opens_page(command.clone())
                .on_press_tx({
                    let on_run = run_id.is_some();
                    let repo = repo.clone();
                    move |s: &mut AppState, tx: &mut Tx| {
                        if s.follow_link(command.clone(), tx) && !on_run {
                            s.supply_task_preview(&repo, origin_num, preview.clone());
                        }
                    }
                }),
            [
                row().child(clickable_task_cell(
                    lookup,
                    &item.repository,
                    Some(&item.item),
                    item.stall_run(),
                    theme,
                )),
                // On the line of the item, which is taller.
                text(short_loop_name(&item.loop_name).to_owned())
                    .pt(2.0)
                    .font(theme.body_sm())
                    .color(theme.ink(theme.colors.accent))
                    .truncate()
                    .help(item.loop_name.clone()),
                text(sentence)
                    .pt(2.0)
                    .font(theme.body_sm())
                    .color(theme.colors.text_secondary)
                    .wrap(),
                row().justify_end().children(action),
            ],
        );
        rows.push(r);
    }
    section.child(table.build(rows, state, theme))
}
