//! Kanban board columns: transparent 272px `BoardColumn`, `LaneSources`, inline 40px folded
//! `LaneRail`, paginated history loading/retry/load-more, and `on_layout_tx` drop rect tracking
//! matching `apps/web/src/features/projects/components/column.tsx`.

use std::collections::HashMap;
use std::f32::consts::FRAC_PI_2;

use rune::{Cursor, El, ScrollSpec, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, ScrollBar};
use usine_rune_core::api::types::{BoardLaneSource, BoardLaneView, LabelView, ProjectView};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::config::lane_fold_key;

use crate::state::{AppState, TrackedBoardMove};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::board::card::{BoardCardParams, board_card, task_stall};
use crate::ui::board::flow::{LaneFlow, flow_arrow};
use crate::ui::components::project_label_chip;
use crate::ui::palette::page;

/// Fixed logical width of an expanded Kanban column (`w-68` = 272px).
pub const COLUMN_WIDTH: f32 = 272.0;
/// Fixed logical width of a folded vertical lane rail (`w-10` = 40px).
pub const RAIL_WIDTH: f32 = 40.0;

/// Parameters for rendering one [`board_column`] (or folded `LaneRail`).
pub struct BoardColumnParams<'a> {
    pub state: &'a AppState,
    pub project: &'a ProjectView,
    pub lane: &'a BoardLaneView,
    pub all_lanes: &'a [BoardLaneView],
    pub flow: Option<&'a LaneFlow>,
    pub project_labels: &'a HashMap<&'a str, &'a LabelView>,
    pub active_moves: &'a [TrackedBoardMove],
    pub pending: bool,
    pub read_only: bool,
    pub theme: &'a UsineTheme,
}

/// Renders either an inline folded 40px `LaneRail` or an expanded transparent 272px `BoardColumn`.
pub fn board_column(params: BoardColumnParams<'_>) -> El {
    let BoardColumnParams {
        state,
        project,
        lane,
        all_lanes,
        flow,
        project_labels,
        active_moves,
        pending,
        read_only,
        theme,
    } = params;

    let pid_cow = project.project_id();
    let pid = pid_cow.as_ref();
    if state.board_ui.is_lane_folded(pid, lane) {
        return lane_rail(pid, lane, theme);
    }

    let has_other_writable_targets = all_lanes
        .iter()
        .any(|other| other.is_writable() && other.id() != lane.id());
    let targeted = state.board_ui.drag.as_ref().is_some_and(|drag| {
        drag.active
            && drag.project == pid
            && drag.over_lane_id.as_deref() == Some(lane.id())
            && drag.source_lane_id != lane.id()
    }) && lane.is_writable();

    let count = lane.total_count();
    let heading_font = theme.kit.ty.body_medium;

    // Top header row: lane name + tabular count + right-aligned FlowArrow / Fold button.
    let mut title_row = row()
        .w_full()
        .h(24.0)
        .center_y()
        .gap(6.0)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .shrink()
                .min_w(0.0)
                .child(
                    text(lane.name().to_owned())
                        .font(heading_font)
                        .color(theme.colors.text)
                        .truncate(),
                )
                .child(
                    text(count.to_string())
                        .font(theme.tabular_sm())
                        .color(theme.colors.subtext0),
                ),
        )
        .child(el().grow(1.0));

    if let Some(lane_flow) = flow {
        title_row = title_row.child(flow_arrow(lane.id(), lane_flow, theme));
    }

    if lane.is_foldable() {
        let proj = pid.to_owned();
        let lid = lane.id().to_owned();
        let fold_tip = format!("Fold {}", lane.name());
        title_row = title_row.child(
            IconButton::new(&icons::FOLD_LANE)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label(fold_tip.clone())
                .help(fold_tip.clone())
                .on_press(page::action(fold_tip, move |s: &mut AppState| {
                    let key = lane_fold_key(&proj, &lid);
                    s.board_ui.fold_overrides.insert(key, true);
                    s.send(AppCommand::SetLaneFolded {
                        project: proj.clone(),
                        lane_id: lid.clone(),
                        folded: true,
                    });
                }))
                .build(&theme.kit)
                .key(format!("lane-fold-btn-{}", lane.id())),
        );
    }

    let sources_row = lane_sources(lane.sources(), project_labels, theme);

    let header = col()
        .w_full()
        .px(4.0)
        .pt(4.0)
        .pb(2.0)
        .gap(6.0)
        .child(title_row)
        .child(sources_row);

    let history_state = state
        .folded_lanes
        .get(&(pid.to_owned(), lane.id().to_owned()));
    let is_loading_history = history_state.is_some_and(|h| h.loading);

    let mut cards_col = col().w_full().gap(8.0).pb(4.0);
    if count == 0 && !is_loading_history {
        cards_col = cards_col.child(
            row()
                .key(format!("lane-empty-{}", lane.id()))
                .w_full()
                .px(12.0)
                .py(8.0)
                .radius(theme.kit.radius.md)
                .border(1.0, theme.colors.border_input)
                .child(
                    text("No tasks")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                ),
        );
    }

    for item in lane.items() {
        let phase = active_moves
            .iter()
            .find(|mv| mv.item_key == item.item_key)
            .map(|mv| mv.phase);
        let move_disabled = read_only || pending || phase.is_some();
        let stall = task_stall(&state.desk.not_moving, item);
        cards_col = cards_col.child(board_card(BoardCardParams {
            state,
            project,
            lane,
            item,
            project_labels,
            draggable: !move_disabled && has_other_writable_targets,
            phase,
            stall,
            read_only,
            theme,
        }));
    }

    // Paginated history states (when lane reports `total_items: Some(_)`).
    if lane.total_items().is_some()
        && let Some(history) = history_state
    {
        if history.loading {
            cards_col = cards_col.child(
                text("Loading tasks…")
                    .key(format!("lane-loading-{}", lane.id()))
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        } else if history.error.is_some() {
            let proj = pid.to_owned();
            let lid = lane.id().to_owned();
            let retry_offset = history.next_offset.unwrap_or(history.items.len() as u64);
            cards_col = cards_col.child(
                row()
                    .key(format!("lane-retry-{}", lane.id()))
                    .py(4.0)
                    .px(2.0)
                    .radius(theme.kit.radius.xs)
                    .hover(theme.colors.run_failed.alpha(0.10))
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        let entry = s
                            .folded_lanes
                            .entry((proj.clone(), lid.clone()))
                            .or_default();
                        entry.loading = true;
                        entry.error = None;
                        s.send(AppCommand::LoadFoldedLane {
                            project: proj.clone(),
                            lane: lid.clone(),
                            offset: retry_offset,
                        });
                    })
                    .child(
                        text("Could not load tasks. Retry")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.run_failed),
                    ),
            );
        } else if let Some(next_offset) = history.next_offset {
            let proj = pid.to_owned();
            let lid = lane.id().to_owned();
            cards_col = cards_col.child(
                Button::new("Load more")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        let entry = s
                            .folded_lanes
                            .entry((proj.clone(), lid.clone()))
                            .or_default();
                        entry.loading = true;
                        entry.error = None;
                        s.send(AppCommand::LoadFoldedLane {
                            project: proj.clone(),
                            lane: lid.clone(),
                            offset: next_offset,
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("lane-load-more-{}", lane.id())),
            );
        }
    }

    let cards_scroll = col()
        .key(format!("lane-scroll-{}", lane.id()))
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .scroll_edge_fade(20.0)
        .child(cards_col)
        .scroll_bar_styled(theme.scroll_bar());

    let lid_for_rect = lane.id().to_owned();
    let mut column = col()
        .key(format!("lane-col-{}", lane.id()))
        .w(COLUMN_WIDTH)
        .h_full()
        .min_h(0.0)
        .gap(8.0)
        .radius(theme.kit.radius.md)
        .on_layout_tx(move |s: &mut AppState, rect, tx| {
            s.board_ui.lane_rects.insert(lid_for_rect.clone(), rect);
            tx.live_only();
        })
        .child(header)
        .child(cards_scroll);

    if targeted {
        column = column
            .fill(theme.colors.surface0.alpha(0.40))
            .border(2.0, tone_border(theme.colors.mauve));
    }

    column
}

fn lane_sources(
    sources: &[BoardLaneSource],
    project_labels: &HashMap<&str, &LabelView>,
    theme: &UsineTheme,
) -> El {
    let mut list = row().w_full().min_h(20.0).gap(4.0).flex_wrap().center_y();
    for source in sources {
        match source {
            BoardLaneSource::Label { label } => {
                let metadata = project_labels.get(label.as_str()).copied();
                list = list.child(project_label_chip(label, metadata, theme));
            }
            BoardLaneSource::State { state } => {
                list = list.child(
                    row()
                        .h(20.0)
                        .px(6.0)
                        .center_y()
                        .radius(999.0)
                        .border(1.0, theme.colors.border_input)
                        .child(
                            text(state.clone())
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                );
            }
            BoardLaneSource::Unknown(_) => {}
        }
    }
    list
}

fn lane_rail(project_id: &str, lane: &BoardLaneView, theme: &UsineTheme) -> El {
    let pid = project_id.to_owned();
    let lid = lane.id().to_owned();
    let needs_paginated_load = lane.total_items().is_some();
    let open_tip = format!("Open {}", lane.name());
    let name_font = theme.kit.ty.ui_medium;
    let label_span = (lane.name().chars().count() as f32 * 8.0 + 16.0).clamp(48.0, 220.0);

    // Position the unclipped horizontal text box centered inside a 20×label_span vertical slot
    // before rotating +90 deg so flexbox width constraints never truncate the label before rotation.
    let vertical_name = el().size(20.0, label_span).child(
        text(lane.name().to_owned())
            .font(name_font)
            .color(theme.colors.text)
            .absolute((20.0 - label_span) * 0.5, (label_span - 18.0) * 0.5)
            .w(label_span)
            .h(18.0)
            .truncate()
            .origin(0.5, 0.5)
            .rotate(FRAC_PI_2),
    );

    col()
        .key(format!("lane-rail-{}", lane.id()))
        .w(RAIL_WIDTH)
        .h_full()
        .min_h(160.0)
        .py(12.0)
        .gap(12.0)
        .items_center()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle.alpha(0.60))
        .border(1.0, theme.colors.border_subtle)
        .hover(theme.colors.surface0.alpha(0.50))
        .cursor(Cursor::Pointer)
        .help(open_tip.clone())
        .on_press_tx(page::action_tx(
            open_tip,
            move |s: &mut AppState, tx: &mut rune::Tx| {
                let fold_key = lane_fold_key(&pid, &lid);
                s.board_ui.fold_overrides.insert(fold_key, false);
                tx.scroll_into_view(format!("lane-col-{lid}"));
                s.send(AppCommand::SetLaneFolded {
                    project: pid.clone(),
                    lane_id: lid.clone(),
                    folded: false,
                });
                if needs_paginated_load {
                    let cache_key = (pid.clone(), lid.clone());
                    let should_load = s
                        .folded_lanes
                        .get(&cache_key)
                        .is_none_or(|f| !f.loading && f.items.is_empty());
                    if should_load {
                        let entry = s.folded_lanes.entry(cache_key).or_default();
                        entry.loading = true;
                        entry.error = None;
                        s.send(AppCommand::LoadFoldedLane {
                            project: pid.clone(),
                            lane: lid.clone(),
                            offset: 0,
                        });
                    }
                }
            },
        ))
        .child(
            text(lane.total_count().to_string())
                .font(theme.tabular_sm())
                .color(theme.colors.subtext0),
        )
        .child(vertical_name)
}
