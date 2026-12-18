//! Orthogonal Flow canvas placement and track routing engine.

use std::collections::{BTreeMap, BTreeSet};

use super::{
    EdgeKind, FLOW_SIZES, FlowLayout, LayoutEdge, LayoutLoopInput, LayoutNode, LayoutStartInput,
};
use crate::flow::graph::FlowLabel;
use crate::flow::model::MomentRef;
use crate::flow::trace::{label_node_id, loop_node_id};

const MARGIN: f32 = 8.0;
const EXIT_SPACING: f32 = 4.0;

/// Computes the Flow canvas layout directly from pre-built [`LayoutLoopInput`] descriptors.
pub fn layout_flow_inputs(labels: &[FlowLabel], inputs: &[LayoutLoopInput]) -> FlowLayout {
    let label_count = labels.len();
    let home_of = |lp: &LayoutLoopInput| -> Option<usize> {
        in_row_starts(lp, label_count)
            .into_iter()
            .map(|start| start.label)
            .min()
    };

    let mut bands: Vec<Vec<&LayoutLoopInput>> = vec![Vec::new(); label_count + 1];
    for lp in inputs {
        let band_idx = home_of(lp).unwrap_or(label_count);
        bands[band_idx].push(lp);
    }
    for band in &mut bands {
        band.sort_by(|a, b| a.id.cmp(&b.id));
    }

    let columns = bands.iter().map(Vec::len).max().unwrap_or(1).max(1);
    let side_left = columns as f32 * FLOW_SIZES.column + FLOW_SIZES.half_gutter;

    let mut label_boxes: Vec<LabelBox> = Vec::with_capacity(label_count);
    let mut placed: Vec<PlacedLoop<'_>> = Vec::with_capacity(inputs.len());
    let mut connects: BTreeMap<usize, (f32, f32)> = BTreeMap::new();
    let mut corridors: BTreeMap<usize, (f32, f32)> = BTreeMap::new();

    let mut y: f32 = 0.0;
    for (band_idx, band) in bands.iter().enumerate() {
        let has_label = band_idx < label_count;
        if has_label {
            label_boxes.push(LabelBox {
                x: FLOW_SIZES.label_x,
                y,
                width: FLOW_SIZES.label_width,
                height: FLOW_SIZES.label_height,
            });
            y += FLOW_SIZES.label_height;
        } else if band.is_empty() {
            continue;
        }

        if !band.is_empty() {
            if has_label {
                connects.insert(band_idx, (y, y + FLOW_SIZES.connect));
                y += FLOW_SIZES.connect;
            }
            let top = y;
            let mut max_h: f32 = 0.0;
            for (column, lp) in band.iter().enumerate() {
                let height = loop_height(lp);
                max_h = max_h.max(height);
                let rows_top = top
                    + FLOW_SIZES.loop_head
                    + lp.chip_lines as f32 * FLOW_SIZES.loop_chips
                    + FLOW_SIZES.loop_top;
                let row_y_offsets = lp
                    .rows
                    .iter()
                    .enumerate()
                    .map(|(row_idx, row)| {
                        (
                            row.moment.clone(),
                            (rows_top - top) + row_idx as f32 * FLOW_SIZES.row_height,
                        )
                    })
                    .collect();
                placed.push(PlacedLoop {
                    input: lp,
                    home: has_label.then_some(band_idx),
                    x: column as f32 * FLOW_SIZES.column + FLOW_SIZES.half_gutter,
                    y: top,
                    width: FLOW_SIZES.loop_width,
                    height,
                    rows_top,
                    row_y_offsets,
                    band: band_idx,
                    column,
                });
            }
            y += max_h;
        }
        corridors.insert(band_idx, (y, y + FLOW_SIZES.corridor));
        y += FLOW_SIZES.corridor;
    }

    let mut exits: Vec<Exit> = Vec::new();
    for item in &placed {
        for (row_idx, row) in item.input.rows.iter().enumerate() {
            let middle = item.rows_top
                + row_idx as f32 * FLOW_SIZES.row_height
                + FLOW_SIZES.row_height * 0.5;
            let mut targets: Vec<(String, usize, ExitKind)> = row
                .lines
                .iter()
                .filter(|line| line.target < label_count)
                .map(|line| {
                    let kind = if item.band < label_count && line.target > item.band {
                        ExitKind::Down
                    } else {
                        ExitKind::Return
                    };
                    (line.id.clone(), line.target, kind)
                })
                .collect();
            targets.sort_by_key(|(_, target, _)| *target);

            for kind in [ExitKind::Down, ExitKind::Return] {
                let out: Vec<&(String, usize, ExitKind)> =
                    targets.iter().filter(|(_, _, k)| *k == kind).collect();
                if out.is_empty() {
                    continue;
                }
                let spacing =
                    EXIT_SPACING.min((FLOW_SIZES.row_height - MARGIN) / out.len().max(1) as f32);
                let count_f = out.len() as f32;
                for (order, (id, target, _)) in out.iter().enumerate() {
                    let (gutter, edge, corridor) = match kind {
                        ExitKind::Down => (item.column, item.x, target.saturating_sub(1)),
                        ExitKind::Return => (item.column + 1, item.x + item.width, item.band),
                    };
                    exits.push(Exit {
                        id: id.clone(),
                        loop_id: item.input.id.clone(),
                        moment: row.moment.clone(),
                        target: *target,
                        kind,
                        gutter,
                        edge,
                        y: middle + (order as f32 - (count_f - 1.0) * 0.5) * spacing,
                        corridor,
                    });
                }
            }
        }
    }

    let corridor_of = |exit: &Exit| -> (f32, f32) {
        corridors
            .get(&exit.corridor)
            .copied()
            .unwrap_or((exit.y, exit.y))
    };

    let mut tracks: BTreeMap<String, f32> = BTreeMap::new();
    let gutter_indices: BTreeSet<usize> = exits.iter().map(|e| e.gutter).collect();
    for g_idx in gutter_indices {
        let (from, to) = gutter_span(g_idx);
        let down_spans: Vec<(String, (f32, f32))> = exits
            .iter()
            .filter(|e| e.gutter == g_idx && e.kind == ExitKind::Down)
            .map(|e| (e.id.clone(), (e.y, corridor_of(e).1)))
            .collect();
        let return_spans: Vec<(String, (f32, f32))> = exits
            .iter()
            .filter(|e| e.gutter == g_idx && e.kind == ExitKind::Return)
            .map(|e| (e.id.clone(), (e.y, corridor_of(e).1)))
            .collect();
        let (from_right, right_count) = assign_lanes(&down_spans);
        let (from_left, left_count) = assign_lanes(&return_spans);
        let spacing = FLOW_SIZES
            .track_spacing
            .min((to - from) / (left_count + right_count + 1) as f32);
        for (id, lane) in from_left {
            tracks.insert(id, from + (lane + 1) as f32 * spacing);
        }
        for (id, lane) in from_right {
            tracks.insert(id, to - (lane + 1) as f32 * spacing);
        }
    }
    let track_of = |exit: &Exit| -> f32 { tracks.get(&exit.id).copied().unwrap_or(exit.edge) };

    let mut entries: BTreeMap<String, f32> = BTreeMap::new();
    for (idx, lb) in label_boxes.iter().enumerate() {
        let mut incoming: Vec<&Exit> = exits
            .iter()
            .filter(|e| e.kind == ExitKind::Down && e.target == idx)
            .collect();
        incoming.sort_by(|a, b| track_of(a).total_cmp(&track_of(b)));
        let pts = spread(
            (lb.x + 2.0 * MARGIN, lb.x + lb.width - 2.0 * MARGIN),
            incoming.len(),
        );
        for (order, exit) in incoming.iter().enumerate() {
            entries.insert(exit.id.clone(), pts.get(order).copied().unwrap_or(lb.x));
        }
    }

    let mut home_starts: Vec<HomeStart<'_>> = Vec::new();
    let mut other_starts: Vec<OtherStart<'_>> = Vec::new();
    for item in &placed {
        let valid_starts = in_row_starts(item.input, label_count);
        for start in &valid_starts {
            if start.label == item.band {
                home_starts.push(HomeStart {
                    id: start.id.clone(),
                    label: start.label,
                    loop_id: item.input.id.clone(),
                    node: item,
                });
            }
        }
        let mut others: Vec<&LayoutStartInput> = valid_starts
            .into_iter()
            .filter(|start| start.label != item.band)
            .collect();
        others.sort_by_key(|start| start.label);
        let ends = spread(
            (
                item.x + item.width * 0.5,
                item.x + item.width - 2.0 * MARGIN,
            ),
            others.len(),
        );
        for (order, start) in others.iter().enumerate() {
            other_starts.push(OtherStart {
                id: start.id.clone(),
                label: start.label,
                loop_id: item.input.id.clone(),
                node: item,
                end: ends.get(order).copied().unwrap_or(item.x),
            });
        }
    }

    let mut corridor_y: BTreeMap<String, f32> = BTreeMap::new();
    for (&index, &(top, bottom)) in &corridors {
        let runs: Vec<(String, (f32, f32))> = exits
            .iter()
            .filter(|e| e.corridor == index)
            .map(|e| {
                let target_x = match e.kind {
                    ExitKind::Down => entries.get(&e.id).copied().unwrap_or(0.0),
                    ExitKind::Return => side_left,
                };
                (e.id.clone(), ordered_span((track_of(e), target_x)))
            })
            .collect();
        let (lane_map, count) = assign_lanes(&runs);
        let band_h = bottom - top - 2.0 * MARGIN;
        for (id, lane_idx) in lane_map {
            corridor_y.insert(
                id,
                top + MARGIN + ((lane_idx + 1) as f32 * band_h) / (count + 1) as f32,
            );
        }
    }

    let mut connect_y: BTreeMap<String, f32> = BTreeMap::new();
    for (&index, &(top, bottom)) in &connects {
        let mut home: Vec<&HomeStart<'_>> = home_starts
            .iter()
            .filter(|s| s.node.band == index && s.node.column > 0)
            .collect();
        home.sort_by_key(|a| std::cmp::Reverse(a.node.column));

        let mut other: Vec<&OtherStart<'_>> = other_starts
            .iter()
            .filter(|s| s.node.band == index)
            .collect();
        other.sort_by(|a, b| a.end.total_cmp(&b.end));

        let keys: Vec<&str> = home
            .iter()
            .map(|s| s.id.as_str())
            .chain(other.iter().map(|s| s.id.as_str()))
            .collect();
        let band_h = bottom - top - 2.0 * MARGIN;
        let total = keys.len();
        for (order, id) in keys.into_iter().enumerate() {
            connect_y.insert(
                id.to_owned(),
                top + MARGIN + ((order + 1) as f32 * band_h) / (total + 1) as f32,
            );
        }
    }

    let mut side_items: Vec<SideItem> = Vec::new();
    for exit in exits.iter().filter(|e| e.kind == ExitKind::Return) {
        side_items.push(SideItem {
            id: exit.id.clone(),
            label: exit.target,
            far: corridor_y.get(&exit.id).copied().unwrap_or(exit.y),
        });
    }
    for start in &other_starts {
        side_items.push(SideItem {
            id: start.id.clone(),
            label: start.label,
            far: connect_y.get(&start.id).copied().unwrap_or(start.node.y),
        });
    }

    let mut ports: BTreeMap<String, f32> = BTreeMap::new();
    for (idx, lb) in label_boxes.iter().enumerate() {
        let mut here: Vec<&SideItem> = side_items.iter().filter(|item| item.label == idx).collect();
        here.sort_by(|a, b| a.far.total_cmp(&b.far));
        let pts = spread((lb.y + MARGIN, lb.y + lb.height - MARGIN), here.len());
        for (order, item) in here.iter().enumerate() {
            ports.insert(item.id.clone(), pts.get(order).copied().unwrap_or(lb.y));
        }
    }

    let mut side_sorted: Vec<(String, f32)> = side_items
        .iter()
        .map(|item| {
            let port_y = ports.get(&item.id).copied().unwrap_or(0.0);
            (item.id.clone(), (item.far - port_y).abs())
        })
        .collect();
    side_sorted.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

    let mut side_tracks: BTreeMap<String, f32> = BTreeMap::new();
    for (order, (id, _)) in side_sorted.into_iter().enumerate() {
        side_tracks.insert(
            id,
            side_left + (order + 1) as f32 * FLOW_SIZES.track_spacing,
        );
    }

    let mut nodes: Vec<LayoutNode> = Vec::with_capacity(label_boxes.len() + placed.len());
    for (idx, lb) in label_boxes.iter().enumerate() {
        if let Some(label) = labels.get(idx) {
            nodes.push(LayoutNode::Label {
                id: label_node_id(&label.name),
                label_name: label.name.clone(),
                x: lb.x,
                y: lb.y,
                width: lb.width,
                height: lb.height,
            });
        }
    }
    for item in &placed {
        nodes.push(LayoutNode::Loop {
            id: loop_node_id(&item.input.id),
            loop_id: item.input.id.clone(),
            home_label_index: item.home,
            x: item.x,
            y: item.y,
            width: item.width,
            height: item.height,
            rows_top: item.rows_top,
            row_y_offsets: item.row_y_offsets.clone(),
        });
    }

    let mut edges: Vec<LayoutEdge> =
        Vec::with_capacity(exits.len() + home_starts.len() + other_starts.len());

    for exit in &exits {
        let Some(label) = labels.get(exit.target) else {
            continue;
        };
        let x = track_of(exit);
        let run = corridor_y.get(&exit.id).copied().unwrap_or(exit.y);
        let lb = label_boxes.get(exit.target);
        let label_y = lb.map_or(0.0, |b| b.y);
        let label_x = lb.map_or(0.0, |b| b.x);
        let raw_pts = match exit.kind {
            ExitKind::Down => {
                let entry_x = entries.get(&exit.id).copied().unwrap_or(x);
                vec![
                    [exit.edge, exit.y],
                    [x, exit.y],
                    [x, run],
                    [entry_x, run],
                    [entry_x, label_y],
                ]
            }
            ExitKind::Return => {
                let side_x = side_tracks.get(&exit.id).copied().unwrap_or(side_left);
                let port_y = ports.get(&exit.id).copied().unwrap_or(label_y);
                vec![
                    [exit.edge, exit.y],
                    [x, exit.y],
                    [x, run],
                    [side_x, run],
                    [side_x, port_y],
                    [label_x + FLOW_SIZES.label_width, port_y],
                ]
            }
        };
        edges.push(LayoutEdge {
            id: exit.id.clone(),
            kind: EdgeKind::Adds,
            loop_id: exit.loop_id.clone(),
            label_name: label.name.clone(),
            moment: Some(exit.moment.clone()),
            points: remove_collinear_points(&raw_pts),
            accent_hex: label.accent_hex.clone(),
        });
    }

    for start in &home_starts {
        let Some(label) = labels.get(start.label) else {
            continue;
        };
        let lb = label_boxes.get(start.label);
        let bottom = lb.map_or(0.0, |b| b.y) + FLOW_SIZES.label_height;
        let end = start.node.x + start.node.width * 0.5;
        let count = home_starts
            .iter()
            .filter(|other| other.node.band == start.node.band)
            .count();
        let from = if start.node.column == 0 {
            FLOW_SIZES.label_center
        } else {
            let pts = spread(
                (
                    FLOW_SIZES.label_center,
                    FLOW_SIZES.label_x + FLOW_SIZES.label_width - 2.0 * MARGIN,
                ),
                count.saturating_sub(1),
            );
            pts.get(start.node.column - 1)
                .copied()
                .unwrap_or(FLOW_SIZES.label_center)
        };
        let run = connect_y.get(&start.id).copied().unwrap_or(bottom);
        let raw_pts = if start.node.column == 0 {
            vec![[from, bottom], [end, start.node.y]]
        } else {
            vec![[from, bottom], [from, run], [end, run], [end, start.node.y]]
        };
        edges.push(LayoutEdge {
            id: start.id.clone(),
            kind: EdgeKind::Start,
            loop_id: start.loop_id.clone(),
            label_name: label.name.clone(),
            moment: None,
            points: remove_collinear_points(&raw_pts),
            accent_hex: label.accent_hex.clone(),
        });
    }

    for start in &other_starts {
        let Some(label) = labels.get(start.label) else {
            continue;
        };
        let lb = label_boxes.get(start.label);
        let label_x = lb.map_or(0.0, |b| b.x);
        let label_y = lb.map_or(0.0, |b| b.y);
        let port = ports.get(&start.id).copied().unwrap_or(label_y);
        let track = side_tracks.get(&start.id).copied().unwrap_or(side_left);
        let run = connect_y.get(&start.id).copied().unwrap_or(start.node.y);
        let raw_pts = vec![
            [label_x + FLOW_SIZES.label_width, port],
            [track, port],
            [track, run],
            [start.end, run],
            [start.end, start.node.y],
        ];
        edges.push(LayoutEdge {
            id: start.id.clone(),
            kind: EdgeKind::Start,
            loop_id: start.loop_id.clone(),
            label_name: label.name.clone(),
            moment: None,
            points: raw_pts,
            accent_hex: label.accent_hex.clone(),
        });
    }

    let mut width = columns as f32 * FLOW_SIZES.column;
    let mut height: f32 = 0.0;
    for node in &nodes {
        let [nx, ny, nw, nh] = node.rect();
        width = width.max(nx + nw);
        height = height.max(ny + nh);
    }
    for edge in &edges {
        for &[px, py] in &edge.points {
            width = width.max(px + MARGIN);
            height = height.max(py);
        }
    }

    FlowLayout {
        width,
        height,
        nodes,
        edges,
    }
}

struct LabelBox {
    x: f32,
    y: f32,
    width: f32,
    height: f32,
}

struct PlacedLoop<'a> {
    input: &'a LayoutLoopInput,
    home: Option<usize>,
    x: f32,
    y: f32,
    width: f32,
    height: f32,
    rows_top: f32,
    row_y_offsets: Vec<(MomentRef, f32)>,
    band: usize,
    column: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ExitKind {
    Down,
    Return,
}

struct Exit {
    id: String,
    loop_id: String,
    moment: MomentRef,
    target: usize,
    kind: ExitKind,
    gutter: usize,
    edge: f32,
    y: f32,
    corridor: usize,
}

struct HomeStart<'a> {
    id: String,
    label: usize,
    loop_id: String,
    node: &'a PlacedLoop<'a>,
}

struct OtherStart<'a> {
    id: String,
    label: usize,
    loop_id: String,
    node: &'a PlacedLoop<'a>,
    end: f32,
}

struct SideItem {
    id: String,
    label: usize,
    far: f32,
}

fn in_row_starts(lp: &LayoutLoopInput, label_count: usize) -> Vec<&LayoutStartInput> {
    lp.starts
        .iter()
        .filter(|start| start.label < label_count)
        .collect()
}

fn loop_height(lp: &LayoutLoopInput) -> f32 {
    FLOW_SIZES.loop_head
        + lp.chip_lines as f32 * FLOW_SIZES.loop_chips
        + FLOW_SIZES.loop_top
        + lp.rows.len().max(1) as f32 * FLOW_SIZES.row_height
        + FLOW_SIZES.loop_bottom
}

fn gutter_span(index: usize) -> (f32, f32) {
    let center = index as f32 * FLOW_SIZES.column;
    (
        center - FLOW_SIZES.half_gutter,
        center + FLOW_SIZES.half_gutter,
    )
}

fn spread((from, to): (f32, f32), count: usize) -> Vec<f32> {
    (0..count)
        .map(|idx| from + ((idx + 1) as f32 * (to - from)) / (count + 1) as f32)
        .collect()
}

fn ordered_span((a, b): (f32, f32)) -> (f32, f32) {
    (a.min(b), a.max(b))
}

fn assign_lanes(spans: &[(String, (f32, f32))]) -> (BTreeMap<String, usize>, usize) {
    let mut sorted: Vec<&(String, (f32, f32))> = spans.iter().collect();
    sorted.sort_by(|a, b| {
        a.1.0
            .total_cmp(&b.1.0)
            .then_with(|| a.1.1.total_cmp(&b.1.1))
    });
    let mut ends: Vec<f32> = Vec::new();
    let mut lane: BTreeMap<String, usize> = BTreeMap::new();
    for (key, (start, end)) in sorted {
        let free = ends
            .iter()
            .position(|lane_end| *lane_end + FLOW_SIZES.track_spacing <= *start);
        let idx = match free {
            Some(existing) => {
                ends[existing] = *end;
                existing
            }
            None => {
                ends.push(*end);
                ends.len() - 1
            }
        };
        lane.insert(key.clone(), idx);
    }
    (lane, ends.len())
}

fn remove_collinear_points(points: &[[f32; 2]]) -> Vec<[f32; 2]> {
    let mut out = Vec::with_capacity(points.len());
    for (idx, &pt) in points.iter().enumerate() {
        if idx == 0 || idx + 1 == points.len() {
            out.push(pt);
            continue;
        }
        let before = points[idx - 1];
        let after = points[idx + 1];
        let same_x = before[0] == pt[0] && pt[0] == after[0];
        let same_y = before[1] == pt[1] && pt[1] == after[1];
        if !same_x && !same_y {
            out.push(pt);
        }
    }
    out
}
