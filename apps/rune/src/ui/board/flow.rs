//! Lane-to-lane flow derivation and vector `FlowArrow` rendering matching
//! `apps/web/src/features/projects/components/flow.tsx`.

use std::collections::{HashMap, HashSet};

use rune::{El, LineCap, Shape, canvas, row, text};
use usine_rune_core::api::types::{BoardLaneView, LoopView};

use crate::theme::UsineTheme;

/// Visual state of a writable lane's flow indicator toward the next writable lane.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlowTone {
    /// At least one matching loop has a `Queued` or `Running` run on the lane's tasks.
    Active,
    /// All open matching runs on the lane's tasks are `Waiting` for operator approval.
    Waiting,
    /// No open matching runs exist on the lane's tasks.
    Idle,
}

/// A loop whose trigger currently matches one or more tasks in a writable lane.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WatchingLoop {
    pub name: String,
    pub paused: bool,
}

/// Flow summary linking one authored writable lane to its immediate right writable neighbor.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaneFlow {
    pub next_lane_name: String,
    pub loops: Vec<WatchingLoop>,
    pub tone: FlowTone,
}

/// Returns whether a run state counts as actively working on a task for flow tone computation.
fn is_at_work_state(state: &str) -> bool {
    matches!(state, "Waiting" | "Queued" | "Running")
}

/// Computes the [`LaneFlow`] for each writable lane whose immediate right neighbor is also
/// writable, matching `apps/web/src/features/projects/components/flow.tsx::laneFlows`.
pub fn lane_flows(lanes: &[BoardLaneView], loops: &[LoopView]) -> HashMap<String, LaneFlow> {
    let mut flows = HashMap::new();
    for (idx, lane) in lanes.iter().enumerate() {
        let Some(next) = lanes.get(idx + 1) else {
            continue;
        };
        if !lane.is_writable() || !next.is_writable() {
            continue;
        }

        let watching: HashSet<&str> = lane
            .items()
            .iter()
            .flat_map(|task| task.loops.iter().map(String::as_str))
            .collect();

        let mut has_non_waiting = false;
        let mut has_open = false;
        for task in lane.items() {
            for run in task.board_task_runs() {
                if is_at_work_state(run.state.as_str())
                    && watching.contains(run.loop_name.as_str())
                {
                    has_open = true;
                    if run.state != "Waiting" {
                        has_non_waiting = true;
                    }
                }
            }
        }

        let matching_loops: Vec<WatchingLoop> = loops
            .iter()
            .filter(|lp| watching.contains(lp.name.as_str()))
            .map(|lp| WatchingLoop {
                name: lp.name.clone(),
                paused: lp.paused,
            })
            .collect();

        let tone = if has_non_waiting {
            FlowTone::Active
        } else if has_open {
            FlowTone::Waiting
        } else {
            FlowTone::Idle
        };

        flows.insert(
            lane.id().to_owned(),
            LaneFlow {
                next_lane_name: next.name().to_owned(),
                loops: matching_loops,
                tone,
            },
        );
    }
    flows
}

fn loops_tooltip_list(loops: &[WatchingLoop]) -> String {
    loops
        .iter()
        .map(|lp| {
            if lp.paused {
                format!("{} (paused)", lp.name)
            } else {
                lp.name.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Renders the right-aligned vector `22x8` flow arrow and optional matching loop names.
pub fn flow_arrow(lane_id: &str, flow: &LaneFlow, theme: &UsineTheme) -> El {
    let (text_tone, arrow_tone) = match flow.tone {
        FlowTone::Active => (theme.colors.run_active, theme.colors.run_active),
        FlowTone::Waiting => (theme.colors.run_waiting, theme.colors.run_waiting),
        FlowTone::Idle => (theme.colors.subtext0, theme.colors.overlay0),
    };

    let arrow_shape = Shape::new()
        .view_box(22.0, 8.0)
        .stroke_svg(
            "M0.5 4 L18.5 4 M15.5 1 L18.5 4 L15.5 7",
            1.1,
            LineCap::Round,
            arrow_tone,
        );
    let arrow_canvas = canvas(arrow_shape).size(22.0, 8.0).a11y_hidden();

    let mut container = row()
        .key(format!("flow-arrow-{lane_id}"))
        .gap(6.0)
        .pl(6.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .offset(10.0, 0.0);

    if !flow.loops.is_empty() {
        let mut names = row().center_y().shrink().min_w(0.0);
        for (idx, lp) in flow.loops.iter().enumerate() {
            if idx > 0 {
                names = names.child(
                    text(", ")
                        .font(theme.kit.ty.small)
                        .color(text_tone),
                );
            }
            names = names.child(
                text(lp.name.clone())
                    .font(theme.kit.ty.small)
                    .color(text_tone)
                    .truncate(),
            );
            if lp.paused {
                names = names.child(
                    text(" paused")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                );
            }
        }
        let tip = format!(
            "Loops matching this lane: {}. Flows to {}",
            loops_tooltip_list(&flow.loops),
            flow.next_lane_name
        );
        container = container.help(tip).child(names);
    }

    container.child(arrow_canvas)
}
