//! Kanban board columns: transparent `BoardColumn`, `LaneSources`, inline 40px folded
//! `LaneRail`, paginated history, and `on_layout_tx` drop rect tracking
//! matching `apps/web/src/features/projects/components/column.tsx`.

use std::collections::HashMap;
use std::f32::consts::FRAC_PI_2;

use rune::{Cursor, El, IntersectionSpec, ScrollSpec, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, ScrollBar};
use usine_rune_core::api::types::{BoardLaneSource, BoardLaneView, LabelView, ProjectView};
use usine_rune_core::commands::{AppCommand, ServerPhase};
use usine_rune_core::config::lane_fold_key;

use crate::commands::ids;
use crate::commands::page::PageControl;
use crate::state::{AppState, LanePage, TrackedBoardMove};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::board::card::{BoardCardParams, board_card, task_stall};
use crate::ui::board::flow::{LaneFlow, flow_arrow};
use crate::ui::components::{
    Pill, compact_empty_state, keep_scroll, panel_card, project_label_chip, usine_mark_running_el,
};

/// Fixed logical width of an expanded Kanban column. Four of them and a folded rail fit a 1440 pt
/// window beside the sidebar.
pub const COLUMN_WIDTH: f32 = 266.0;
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

/// Renders either an inline folded 40px `LaneRail` or an expanded transparent `BoardColumn`.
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
                        .color(theme.colors.text_muted),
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
                .page_press(
                    ids::LANE_FOLD.on(lane.id()),
                    fold_tip,
                    move |s: &mut AppState, _: &mut Tx| {
                        let key = lane_fold_key(&proj, &lid);
                        s.board_ui.fold_overrides.insert(key, true);
                        s.send(AppCommand::SetLaneFolded {
                            project: proj.clone(),
                            lane_id: lid.clone(),
                            folded: true,
                        });
                    },
                )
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
    let page = match history_state {
        Some(history) => history.page,
        None if count > lane.items().len() => LanePage::Next(0),
        None => LanePage::Complete,
    };
    let is_loading_history = matches!(page, LanePage::Loading(_));

    let mut cards_col = col().w_full().gap(8.0).pb(4.0);
    if count == 0 && !is_loading_history {
        cards_col = cards_col.child(
            panel_card(col(), theme)
                .key(format!("lane-empty-{}", lane.id()))
                .w_full()
                .padding(8.0)
                .child(compact_empty_state("No tasks", theme)),
        );
    }

    for item in lane.items() {
        let phase = active_moves
            .iter()
            .find(|mv| mv.item_key == item.item_key)
            .map(|mv| mv.phase);
        let move_refused = item.can.as_ref().is_some_and(|can| !can.move_lane.allowed);
        let move_disabled = read_only || move_refused || pending || phase.is_some();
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

    let scroll_key = format!("lane-scroll-{}", lane.id());
    if lane.total_items().is_some() && state.server.phase == ServerPhase::Ready {
        let project = pid.to_owned();
        let lane = lane.id().to_owned();
        cards_col = match page {
            LanePage::Complete => cards_col,
            LanePage::Loading(_) => cards_col.child(
                row()
                    .key(format!("lane-loading-{lane}"))
                    .w_full()
                    .center()
                    .gap(6.0)
                    .py(4.0)
                    .child(usine_mark_running_el(16.0, theme))
                    .child(
                        text("Loading tasks…")
                            .font(theme.kit.ty.small)
                            .color(theme.colors.text_muted),
                    ),
            ),
            LanePage::Retry(_) => {
                let retry_key = format!("lane-retry-{lane}");
                cards_col.child(
                    Button::new("Retry")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.load_lane_page(&project, &lane, page);
                        })
                        .build(&theme.kit)
                        .key(retry_key),
                )
            }
            LanePage::Next(0) => cards_col.on_mount(move |s: &mut AppState, _| {
                s.load_lane_page(&project, &lane, page);
            }),
            LanePage::Next(offset) => {
                // A new marker per offset also loads another page when the first is too short to scroll.
                let spec = IntersectionSpec::new()
                    .root(scroll_key.clone())
                    .root_margin([0.0, 0.0, 400.0, 0.0]);
                cards_col.pb(0.0).child(
                    el().key(format!("lane-end-{lane}-{offset}"))
                        .w_full()
                        .h(1.0)
                        .on_intersection(spec, move |s: &mut AppState, entry, tx| {
                            if !entry.is_intersecting || !s.load_lane_page(&project, &lane, page) {
                                tx.live_only();
                            }
                        }),
                )
            }
        };
    }

    let cards_scroll = keep_scroll(
        col()
            .key(scroll_key.clone())
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .scroll_edge_fade(20.0)
            .child(cards_col),
        &scroll_key,
        state,
    )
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
            .fill(theme.colors.surface.alpha(0.40))
            .border(2.0, tone_border(theme.colors.accent));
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
                    Pill::new(state.clone())
                        .outline()
                        .ink(theme.colors.text_muted)
                        .build(theme),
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
        .fill(theme.colors.panel.alpha(0.60))
        .border(1.0, theme.colors.border_subtle)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .help(open_tip.clone())
        .page_press(
            ids::LANE_UNFOLD.on(lane.id()),
            open_tip,
            move |s: &mut AppState, tx: &mut Tx| {
                let fold_key = lane_fold_key(&pid, &lid);
                s.board_ui.fold_overrides.insert(fold_key, false);
                tx.scroll_into_view(format!("lane-col-{lid}"));
                s.send(AppCommand::SetLaneFolded {
                    project: pid.clone(),
                    lane_id: lid.clone(),
                    folded: false,
                });
            },
        )
        .child(
            text(lane.total_count().to_string())
                .font(theme.tabular_sm())
                .color(theme.colors.text_muted),
        )
        .child(vertical_name)
}
