use std::collections::{BTreeSet, HashMap};

use super::*;
use crate::flow::*;

struct Mulberry32(u32);

impl Mulberry32 {
    fn next_f64(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x6d2b_79f5);
        let mut mixed = (self.0 ^ (self.0 >> 15)).wrapping_mul(1 | self.0);
        mixed = (mixed.wrapping_add((mixed ^ (mixed >> 7)).wrapping_mul(61 | mixed))) ^ mixed;
        f64::from(mixed ^ (mixed >> 14)) / 4_294_967_296.0
    }

    fn pick(&mut self, count: usize) -> usize {
        (self.next_f64() * count as f64).floor() as usize
    }
}

fn crowded(seed: u32) -> (Vec<FlowLabel>, Vec<LayoutLoopInput>) {
    let mut rng = Mulberry32(seed);
    let label_count = 2 + rng.pick(7);
    let labels: Vec<FlowLabel> = (0..label_count)
        .map(|idx| FlowLabel {
            name: format!("label-{idx}"),
            color: None,
            description: None,
            declared: true,
            accent_hex: ACCENT_PALETTE[idx % ACCENT_PALETTE.len()].to_owned(),
            lifted_hex: label_text_color_hex(ACCENT_PALETTE[idx % ACCENT_PALETTE.len()]),
            lane: None,
            items: Vec::new(),
            note: None,
        })
        .collect();

    let loop_count = 1 + rng.pick(7);
    let mut loops = Vec::with_capacity(loop_count);
    for idx in 0..loop_count {
        let starts = if rng.next_f64() < 0.15 {
            Vec::new()
        } else {
            let n = 1 + rng.pick(3);
            let mut set = BTreeSet::new();
            for _ in 0..n {
                set.insert(rng.pick(label_count));
            }
            set.into_iter()
                .map(|label| LayoutStartInput {
                    id: format!("loop-{idx}|trigger|{label}"),
                    label,
                })
                .collect()
        };
        let chip_lines = rng.pick(3);
        let row_count = rng.pick(7);
        let mut rows = Vec::with_capacity(row_count);
        for row in 0..row_count {
            let line_count = rng.pick(4);
            let mut targets = BTreeSet::new();
            for _ in 0..line_count {
                targets.insert(rng.pick(label_count));
            }
            rows.push(LayoutRowInput {
                id: format!("row-{row}"),
                moment: MomentRef::Outcome(format!("r-{row}")),
                lines: targets
                    .into_iter()
                    .map(|target| LayoutLineInput {
                        id: format!("loop-{idx}|row-{row}|{target}"),
                        target,
                    })
                    .collect(),
            });
        }
        loops.push(LayoutLoopInput {
            id: format!("loop-{idx}"),
            starts,
            chip_lines,
            rows,
        });
    }
    (labels, loops)
}

#[derive(Clone, Copy)]
struct Seg<'a> {
    edge_id: &'a str,
    from: [f32; 2],
    to: [f32; 2],
}

fn all_segments(layout: &FlowLayout) -> Vec<Seg<'_>> {
    let mut out = Vec::new();
    for edge in &layout.edges {
        for pair in edge.points.windows(2) {
            out.push(Seg {
                edge_id: &edge.id,
                from: pair[0],
                to: pair[1],
            });
        }
    }
    out
}

fn crosses(seg: Seg<'_>, rect: [f32; 4]) -> bool {
    let [rx, ry, rw, rh] = rect;
    let left = seg.from[0].min(seg.to[0]);
    let right = seg.from[0].max(seg.to[0]);
    let top = seg.from[1].min(seg.to[1]);
    let bottom = seg.from[1].max(seg.to[1]);
    if (seg.from[1] - seg.to[1]).abs() < 1e-4 {
        let y = seg.from[1];
        y > ry && y < ry + rh && left < rx + rw && right > rx
    } else {
        let x = seg.from[0];
        x > rx && x < rx + rw && top < ry + rh && bottom > ry
    }
}

fn share_track(a: Seg<'_>, b: Seg<'_>) -> bool {
    let horiz_a = (a.from[1] - a.to[1]).abs() < 1e-4;
    let horiz_b = (b.from[1] - b.to[1]).abs() < 1e-4;
    if horiz_a != horiz_b {
        return false;
    }
    let (axis, along) = if horiz_a { (1, 0) } else { (0, 1) };
    if (a.from[axis] - b.from[axis]).abs() > 0.5 {
        return false;
    }
    let a_from = a.from[along].min(a.to[along]);
    let a_to = a.from[along].max(a.to[along]);
    let b_from = b.from[along].min(b.to[along]);
    let b_to = b.from[along].max(b.to[along]);
    a_to.min(b_to) - a_from.max(b_from) > 0.5
}

fn dogfood_layout(loops: &[FlowLoop]) -> FlowLayout {
    let row = label_row(&dogfood_lanes(), &dogfood_declared_labels(), loops);
    layout_flow(&row, loops, None)
}

#[test]
fn routes_no_edge_through_any_node_and_no_shared_tracks_across_200_crowded_seeds() {
    let mut layouts = vec![dogfood_layout(&dogfood_loops())];
    for seed in 1..=200 {
        let (labels, inputs) = crowded(seed);
        layouts.push(layout_flow_inputs(&labels, &inputs));
    }

    for (idx, layout) in layouts.iter().enumerate() {
        let segs = all_segments(layout);
        for seg in &segs {
            for node in &layout.nodes {
                assert!(
                    !crosses(*seg, node.rect()),
                    "layout {idx}: edge {} crossed node {}",
                    seg.edge_id,
                    node.id()
                );
            }
        }
        for i in 0..segs.len() {
            for j in (i + 1)..segs.len() {
                if segs[i].edge_id != segs[j].edge_id {
                    assert!(
                        !share_track(segs[i], segs[j]),
                        "layout {idx}: edges {} and {} share a track",
                        segs[i].edge_id,
                        segs[j].edge_id
                    );
                }
            }
        }
    }
}

#[test]
fn preserves_horizontal_positions_and_upper_bands_when_removing_rows() {
    let loops = dogfood_loops();
    let before = dogfood_layout(&loops);
    let pos_map = |l: &FlowLayout| -> HashMap<String, (f32, f32)> {
        l.nodes
            .iter()
            .map(|n| {
                let [x, y, _, _] = n.rect();
                (n.id().to_owned(), (x, y))
            })
            .collect()
    };
    let before_pos = pos_map(&before);

    for target in &loops {
        if let Some(labels) = &target.labels {
            for outcome in &labels.outcomes {
                let after_loops: Vec<FlowLoop> = loops
                    .iter()
                    .map(|lp| {
                        if lp.id == target.id {
                            apply_edit(
                                lp,
                                &LoopEdit::RemoveOutcome {
                                    name: outcome.name.clone(),
                                },
                            )
                        } else {
                            lp.clone()
                        }
                    })
                    .collect();
                let after = dogfood_layout(&after_loops);
                let after_pos = pos_map(&after);
                let (_, target_y) = before_pos[&loop_node_id(&target.id)];
                for (id, (bx, by)) in &before_pos {
                    let (ax, ay) = after_pos[id];
                    assert_eq!(*bx, ax, "x moved for {id}");
                    if *by < target_y + 1.0 {
                        assert_eq!(*by, ay, "upper y moved for {id}");
                    }
                }
            }
        }
    }
}

#[test]
fn dogfood_layout_edges_slot_and_geometry_helpers() {
    let layout = dogfood_layout(&dogfood_loops());
    let slot = label_slot(&layout);
    assert_eq!(slot[0], FLOW_SIZES.label_x);
    assert_eq!(slot[2], FLOW_SIZES.label_width);
    assert_eq!(slot[3], FLOW_SIZES.label_height);
    assert!(slot[1] > layout.height);

    // Downward edge enters target label's top; return edge enters right side via side gutter.
    let down = layout
        .edges
        .iter()
        .find(|e| e.id == "usine/start-dev|start|agent-in-progress")
        .expect("down edge");
    assert_eq!(down.kind, EdgeKind::Adds);
    let down_end = *down.points.last().expect("end");
    let target_node = layout
        .nodes
        .iter()
        .find(|n| n.id() == "label:agent-in-progress")
        .expect("label");
    assert_eq!(down_end[1], target_node.rect()[1]);

    let back = layout
        .edges
        .iter()
        .find(|e| e.id == "usine/act-on-findings|green|ready-for-review")
        .expect("return edge");
    let rev_node = layout
        .nodes
        .iter()
        .find(|n| n.id() == "label:ready-for-review")
        .expect("review label");
    let back_end = *back.points.last().expect("end");
    assert_eq!(back_end[0], rev_node.rect()[0] + rev_node.rect()[2]);

    // Rounding polyline preserves start and trims end.
    let rounded = sample_rounded_polyline(&back.points, FLOW_SIZES.radius, 6.0);
    assert!(rounded.len() > back.points.len());
    assert_eq!(rounded[0], back.points[0]);
    let trimmed_end = *rounded.last().expect("trimmed");
    assert!((trimmed_end[0] - (back_end[0] + 6.0)).abs() < 1e-3);

    // Dashed splitting produces non-empty segments matching dash/gap pattern.
    let dashes = split_dashed(&[[0.0, 0.0], [23.0, 0.0]], 5.0, 3.0);
    assert_eq!(dashes.len(), 3);
    assert!((dashes[0].1[0] - 5.0).abs() < 1e-3);
    assert!((dashes[1].0[0] - 8.0).abs() < 1e-3);
    assert!((dashes[2].1[0] - 21.0).abs() < 1e-3);

    // Arrowhead triangle points at the final vertex.
    let tri = arrowhead_triangle(&[[10.0, 0.0], [10.0, 40.0]], 7.0, 8.0).expect("arrow");
    assert_eq!(tri[0], [10.0, 40.0]);
    assert!((tri[1][1] - 33.0).abs() < 1e-3);
    assert!((tri[2][1] - 33.0).abs() < 1e-3);
    assert!((tri[1][0] - tri[2][0]).abs() - 8.0 < 1e-3);

    // Hit-testing finds the edge near its midpoint and misses far away.
    let mid = [
        (down.points[0][0] + down.points[1][0]) * 0.5,
        (down.points[0][1] + down.points[1][1]) * 0.5,
    ];
    let hit = hit_test_edges(&layout.edges, mid, 6.0).expect("hit");
    assert_eq!(hit.id, down.id);
    assert!(hit_test_edges(&layout.edges, [-500.0, -500.0], 6.0).is_none());
}
