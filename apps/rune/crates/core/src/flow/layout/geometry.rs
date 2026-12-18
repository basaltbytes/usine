//! Rendering and pointer hit-testing geometry helpers for routed Flow edges.

use super::LayoutEdge;

/// Flattens a polyline with quadratic rounded corners of `radius`, optionally trimming `trim_end`
/// pixels off the final segment so strokes stop cleanly inside arrowheads.
pub fn sample_rounded_polyline(points: &[[f32; 2]], radius: f32, trim_end: f32) -> Vec<[f32; 2]> {
    if points.len() < 2 {
        return points.to_vec();
    }

    let mut pts = points.to_vec();
    if trim_end > 0.0 {
        let len = pts.len();
        let before = pts[len - 2];
        let last = pts[len - 1];
        let dx = last[0] - before[0];
        let dy = last[1] - before[1];
        let seg_len = dx.hypot(dy);
        if seg_len > 1e-4 {
            let cut = trim_end.min(seg_len);
            pts[len - 1] = [
                last[0] - (dx / seg_len) * cut,
                last[1] - (dy / seg_len) * cut,
            ];
        }
    }

    const CORNER_STEPS: usize = 6;
    let mut sampled: Vec<[f32; 2]> = Vec::with_capacity(pts.len() * CORNER_STEPS);
    sampled.push(pts[0]);

    for idx in 1..pts.len() - 1 {
        let before = pts[idx - 1];
        let cur = pts[idx];
        let after = pts[idx + 1];
        if radius <= 0.0 {
            push_if_distinct(&mut sampled, cur);
            continue;
        }
        let in_pt = toward(cur, before, radius);
        let out_pt = toward(cur, after, radius);
        push_if_distinct(&mut sampled, in_pt);
        for step in 1..=CORNER_STEPS {
            let t = step as f32 / CORNER_STEPS as f32;
            let inv = 1.0 - t;
            let x = inv * inv * in_pt[0] + 2.0 * inv * t * cur[0] + t * t * out_pt[0];
            let y = inv * inv * in_pt[1] + 2.0 * inv * t * cur[1] + t * t * out_pt[1];
            push_if_distinct(&mut sampled, [x, y]);
        }
    }

    if let Some(&last) = pts.last() {
        push_if_distinct(&mut sampled, last);
    }
    sampled
}

/// Splits a polyline into alternating dash segments of length `dash` separated by `gap`.
pub fn split_dashed(points: &[[f32; 2]], dash: f32, gap: f32) -> Vec<([f32; 2], [f32; 2])> {
    if points.len() < 2 || dash <= 0.0 {
        return Vec::new();
    }
    if gap <= 0.0 {
        return points.windows(2).map(|w| (w[0], w[1])).collect();
    }

    let cycle = dash + gap;
    let mut segments = Vec::new();
    let mut phase: f32 = 0.0;

    for pair in points.windows(2) {
        let a = pair[0];
        let b = pair[1];
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let seg_len = dx.hypot(dy);
        if seg_len <= 1e-4 {
            continue;
        }
        let mut cursor: f32 = 0.0;
        while cursor < seg_len - 1e-4 {
            let remaining_seg = seg_len - cursor;
            if phase < dash {
                let take = (dash - phase).min(remaining_seg);
                let t0 = cursor / seg_len;
                let t1 = (cursor + take) / seg_len;
                let p0 = [a[0] + dx * t0, a[1] + dy * t0];
                let p1 = [a[0] + dx * t1, a[1] + dy * t1];
                segments.push((p0, p1));
                cursor += take;
                phase += take;
            } else {
                let skip = (cycle - phase).min(remaining_seg);
                cursor += skip;
                phase += skip;
            }
            if phase >= cycle - 1e-4 {
                phase -= cycle;
                if phase < 0.0 {
                    phase = 0.0;
                }
            }
        }
    }

    segments
}

/// Computes the filled triangle vertices `[tip, left_base, right_base]` for an arrowhead at the
/// end of `points`.
pub fn arrowhead_triangle(points: &[[f32; 2]], length: f32, width: f32) -> Option<[[f32; 2]; 3]> {
    if points.len() < 2 || length <= 0.0 || width <= 0.0 {
        return None;
    }
    let tip = *points.last()?;
    let before = points[..points.len() - 1]
        .iter()
        .rev()
        .copied()
        .find(|pt| (tip[0] - pt[0]).hypot(tip[1] - pt[1]) > 1e-4)?;

    let dx = tip[0] - before[0];
    let dy = tip[1] - before[1];
    let seg_len = dx.hypot(dy);
    let ux = dx / seg_len;
    let uy = dy / seg_len;

    let base_x = tip[0] - ux * length;
    let base_y = tip[1] - uy * length;
    let half_w = width * 0.5;

    Some([
        tip,
        [base_x - uy * half_w, base_y + ux * half_w],
        [base_x + uy * half_w, base_y - ux * half_w],
    ])
}

/// Returns the closest edge in `edges` within `max_dist` pixels of `world_pt`, or `None`.
pub fn hit_test_edges<'a>(
    edges: &'a [LayoutEdge],
    world_pt: [f32; 2],
    max_dist: f32,
) -> Option<&'a LayoutEdge> {
    if max_dist < 0.0 {
        return None;
    }
    let max_dist_sq = max_dist * max_dist;
    let mut best: Option<(&'a LayoutEdge, f32)> = None;
    for edge in edges {
        let mut min_sq = f32::INFINITY;
        for pair in edge.points.windows(2) {
            let d_sq = point_segment_dist_sq(world_pt, pair[0], pair[1]);
            if d_sq < min_sq {
                min_sq = d_sq;
            }
        }
        if min_sq <= max_dist_sq {
            let is_closer = best.is_none_or(|(_, prev_sq)| min_sq < prev_sq);
            if is_closer {
                best = Some((edge, min_sq));
            }
        }
    }
    best.map(|(edge, _)| edge)
}

fn toward(corner: [f32; 2], target: [f32; 2], radius: f32) -> [f32; 2] {
    let dx = target[0] - corner[0];
    let dy = target[1] - corner[1];
    let len = dx.hypot(dy);
    if len <= 1e-4 {
        return corner;
    }
    let reach = radius.min(len * 0.5);
    [
        corner[0] + (dx / len) * reach,
        corner[1] + (dy / len) * reach,
    ]
}

fn push_if_distinct(pts: &mut Vec<[f32; 2]>, pt: [f32; 2]) {
    if let Some(&prev) = pts.last()
        && (prev[0] - pt[0]).hypot(prev[1] - pt[1]) <= 1e-4
    {
        return;
    }
    pts.push(pt);
}

fn point_segment_dist_sq(p: [f32; 2], a: [f32; 2], b: [f32; 2]) -> f32 {
    let abx = b[0] - a[0];
    let aby = b[1] - a[1];
    let len_sq = abx * abx + aby * aby;
    if len_sq <= 1e-8 {
        let dx = p[0] - a[0];
        let dy = p[1] - a[1];
        return dx * dx + dy * dy;
    }
    let t = (((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / len_sq).clamp(0.0, 1.0);
    let proj_x = a[0] + abx * t;
    let proj_y = a[1] + aby * t;
    let dx = p[0] - proj_x;
    let dy = p[1] - proj_y;
    dx * dx + dy * dy
}
