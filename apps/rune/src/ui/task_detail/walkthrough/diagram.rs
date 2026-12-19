//! Native GPU Grid UML Card Diagram (`Block::Diagram`) with deterministic grid layout,
//! zero-rebuild vector `rune::Shape` edges, live hover neighbourhood isolation, and section-jump cards.

use crate::ui::components::inset_header_corners;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use rune::{
    Color, Cursor, El, LineCap, Live, LiveRev, Shape, TextStyle, Tx, canvas_with_live, col, el,
    icon, row, text,
};
use usine_rune_core::flow::{arrowhead_triangle, sample_rounded_polyline, split_dashed};
use usine_rune_core::walkthrough::{
    DiagramChange, DiagramEdge, DiagramEdgeKind, DiagramNode, Inline, inline_plain_text,
};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::task_detail::walkthrough::{WalkthroughCtx, inline, jump_to_section};

const CARD_W: f32 = 204.0;
const COL_STEP: f32 = 240.0;
const ROW_GAP: f32 = 42.0;
const CANVAS_PAD: f32 = 24.0;
const DIMMED_OPACITY: f32 = 0.30;

#[derive(Clone, Debug)]
struct DiagramEdgeGeom {
    from: String,
    to: String,
    color: Color,
    stroke_w: f32,
    derived: bool,
    is_self_loop: bool,
    points: Vec<[f32; 2]>,
    arrow: Option<[[f32; 2]; 3]>,
}

#[derive(Clone, Debug, Default)]
struct DiagramHoverGraph {
    canvas_w: f32,
    total_h: f32,
    node_ids: Vec<String>,
    edges: Vec<DiagramEdgeGeom>,
    edge_label_endpoints: Vec<(String, String)>,
}

/// Zero-rebuild hover controller for one walkthrough UML grid diagram (`Block::Diagram`).
///
/// Hover state is held behind `Rc<RefCell<...>>` and drives node/label `Live<f32>` opacities plus
/// a `LiveRev`-backed edge canvas so pointer hover triggers zero `view()` rebuilds.
#[derive(Clone, Debug)]
pub struct DiagramLiveHover {
    hovered: Rc<RefCell<Option<String>>>,
    edges_rev: LiveRev,
    graph: Rc<RefCell<DiagramHoverGraph>>,
    node_opacities: Rc<RefCell<HashMap<String, Live<f32>>>>,
    edge_label_opacities: Rc<RefCell<Vec<Live<f32>>>>,
}

impl Default for DiagramLiveHover {
    fn default() -> Self {
        Self::new()
    }
}

impl DiagramLiveHover {
    pub fn new() -> Self {
        Self {
            hovered: Rc::new(RefCell::new(None)),
            edges_rev: LiveRev::new(),
            graph: Rc::new(RefCell::new(DiagramHoverGraph::default())),
            node_opacities: Rc::new(RefCell::new(HashMap::new())),
            edge_label_opacities: Rc::new(RefCell::new(Vec::new())),
        }
    }

    pub fn hovered(&self) -> Option<String> {
        self.hovered.borrow().clone()
    }

    #[cfg(test)]
    pub fn node_opacity_value(&self, node_id: &str) -> Option<f32> {
        self.node_opacities.borrow().get(node_id).map(Live::get)
    }

    #[cfg(test)]
    pub fn edge_label_opacity_value(&self, idx: usize) -> Option<f32> {
        self.edge_label_opacities.borrow().get(idx).map(Live::get)
    }

    pub fn set_hovered_for(&self, node_id: &str, entering: bool) {
        let next = if entering {
            Some(node_id.to_owned())
        } else if self.hovered.borrow().as_deref() == Some(node_id) {
            None
        } else {
            return;
        };
        if *self.hovered.borrow() == next {
            return;
        }
        *self.hovered.borrow_mut() = next;
        self.apply_opacities();
        self.edges_rev.bump();
    }

    pub fn clear(&self) {
        let had_hover = self.hovered.borrow_mut().take().is_some();
        self.apply_opacities();
        if had_hover {
            self.edges_rev.bump();
        }
    }

    fn sync_diagram(&self, next_graph: DiagramHoverGraph) {
        let cleared_stale = {
            let mut hovered = self.hovered.borrow_mut();
            if hovered
                .as_ref()
                .is_some_and(|id| !next_graph.node_ids.contains(id))
            {
                *hovered = None;
                true
            } else {
                false
            }
        };
        if cleared_stale {
            self.edges_rev.bump();
        }
        {
            let mut ops = self.node_opacities.borrow_mut();
            let valid: HashSet<&str> = next_graph.node_ids.iter().map(String::as_str).collect();
            ops.retain(|id, _| valid.contains(id.as_str()));
            for id in &next_graph.node_ids {
                ops.entry(id.clone()).or_insert_with(|| Live::new(1.0));
            }
        }
        {
            let mut label_ops = self.edge_label_opacities.borrow_mut();
            let target_len = next_graph.edge_label_endpoints.len();
            if label_ops.len() < target_len {
                label_ops.resize_with(target_len, || Live::new(1.0));
            } else {
                label_ops.truncate(target_len);
            }
        }
        *self.graph.borrow_mut() = next_graph;
        self.apply_opacities();
    }

    fn node_opacity(&self, node_id: &str) -> Live<f32> {
        self.node_opacities
            .borrow_mut()
            .entry(node_id.to_owned())
            .or_insert_with(|| Live::new(1.0))
            .clone()
    }

    fn edge_label_opacity(&self, idx: usize) -> Live<f32> {
        self.edge_label_opacities
            .borrow()
            .get(idx)
            .cloned()
            .unwrap_or_else(|| Live::new(1.0))
    }

    fn apply_opacities(&self) {
        let hovered = self.hovered.borrow();
        let hovered_id = hovered.as_deref();
        let graph = self.graph.borrow();

        let mut focus_nodes: HashSet<&str> = HashSet::new();
        if let Some(hid) = hovered_id {
            focus_nodes.insert(hid);
            for edge in &graph.edges {
                if edge.from == hid {
                    focus_nodes.insert(edge.to.as_str());
                } else if edge.to == hid {
                    focus_nodes.insert(edge.from.as_str());
                }
            }
        }

        let node_ops = self.node_opacities.borrow();
        for (id, live_op) in node_ops.iter() {
            let dimmed = hovered_id.is_some() && !focus_nodes.contains(id.as_str());
            live_op.set(if dimmed { DIMMED_OPACITY } else { 1.0 });
        }

        let label_ops = self.edge_label_opacities.borrow();
        for ((from, to), live_op) in graph.edge_label_endpoints.iter().zip(label_ops.iter()) {
            let is_lit = hovered_id.is_none_or(|hid| from == hid || to == hid);
            live_op.set(if is_lit { 1.0 } else { DIMMED_OPACITY });
        }
    }

    fn draw_edges(&self, buf: Shape, lit_layer: bool) -> Shape {
        let graph = self.graph.borrow();
        let hovered = self.hovered.borrow();
        let hovered_id = hovered.as_deref();
        let mut shape = buf.view_box(graph.canvas_w, graph.total_h);

        for edge in &graph.edges {
            let is_lit = hovered_id.is_none_or(|hid| edge.from == hid || edge.to == hid);
            if is_lit != lit_layer {
                continue;
            }
            if edge.derived {
                for (a, b) in split_dashed(&edge.points, 6.0, 4.0) {
                    shape = shape.line(a, b, edge.stroke_w, LineCap::Butt, edge.color);
                }
            } else if edge.is_self_loop {
                shape = shape.stroke_with(
                    edge.points.clone(),
                    false,
                    edge.stroke_w,
                    LineCap::Round,
                    edge.color,
                );
            } else if edge.points.len() >= 2 {
                shape = shape.line(
                    edge.points[0],
                    edge.points[1],
                    edge.stroke_w,
                    LineCap::Round,
                    edge.color,
                );
            }
            if let Some(tri) = edge.arrow {
                shape = shape.fill(tri.to_vec(), edge.color);
            }
        }
        shape
    }
}

/// Collection of per-diagram zero-rebuild hover controllers keyed by `diagram_key`.
#[derive(Clone, Debug, Default)]
pub struct DiagramHoverStore {
    diagrams: Rc<RefCell<HashMap<String, DiagramLiveHover>>>,
}

impl DiagramHoverStore {
    pub fn for_diagram(&self, diagram_key: &str) -> DiagramLiveHover {
        self.diagrams
            .borrow_mut()
            .entry(diagram_key.to_owned())
            .or_default()
            .clone()
    }

    pub fn hovered_node(&self, diagram_key: &str) -> Option<String> {
        self.diagrams
            .borrow()
            .get(diagram_key)
            .and_then(DiagramLiveHover::hovered)
    }

    pub fn has_any_hover(&self) -> bool {
        self.diagrams
            .borrow()
            .values()
            .any(|d| d.hovered().is_some())
    }

    pub fn clear(&self) {
        let mut map = self.diagrams.borrow_mut();
        for diagram in map.values() {
            diagram.clear();
        }
        map.clear();
    }
}

fn estimate_wrapped_lines(text: &str, inner_w: f32, char_w: f32) -> usize {
    let chars_per_line = (inner_w / char_w).floor().max(1.0) as usize;
    if text.is_empty() {
        return 1;
    }
    text.split('\n')
        .map(|segment| {
            let count = segment.chars().count();
            if count == 0 {
                1
            } else {
                count.div_ceil(chars_per_line)
            }
        })
        .sum::<usize>()
        .max(1)
}

fn estimate_node_height(node: &DiagramNode) -> f32 {
    let inner_w = (CARD_W - 24.0).max(60.0);
    let mut h = 50.0_f32;
    if node.nlabel.is_some() {
        h += 18.0;
    }
    for comp in &node.compartments {
        // Compartment padding (12) + border (1) + uppercase label (12) + gap (4).
        h += 29.0;
        for row_inlines in &comp.rows {
            let plain = inline_plain_text(row_inlines);
            // Conservative 7.2px char width accounts for mixed mono/code/body spans.
            let wrapped = estimate_wrapped_lines(&plain, inner_w, 7.2);
            h += (wrapped as f32 * 16.0) + 4.0;
        }
    }
    // Generous safety margin so wrapped compartment text never overflows row r + 1.
    (h + 12.0).max(80.0)
}

fn edge_color(kind: DiagramEdgeKind, theme: &UsineTheme) -> Color {
    match kind {
        DiagramEdgeKind::New => theme.colors.run_succeeded,
        DiagramEdgeKind::Mod => theme.colors.warning,
        DiagramEdgeKind::Ctx => theme.colors.overlay0,
        DiagramEdgeKind::Derived => theme.colors.mauve,
    }
}

fn change_tone(change: DiagramChange, theme: &UsineTheme) -> Color {
    match change {
        DiagramChange::New => theme.colors.run_succeeded,
        DiagramChange::Mod => theme.colors.warning,
        DiagramChange::Ctx => theme.colors.subtext0,
    }
}

/// Renders a `Block::Diagram` UML grid card diagram with vector connections and hover focus.
pub fn render_diagram_block(
    ctx: &WalkthroughCtx<'_>,
    intro: Option<&[Inline]>,
    hint: Option<&[Inline]>,
    nodes: &[DiagramNode],
    edges: &[DiagramEdge],
    diagram_key: &str,
) -> El {
    let theme = ctx.theme;
    let mut outer = col().key(diagram_key).w_full().gap(10.0);

    if let Some(intro_inlines) = intro
        && !intro_inlines.is_empty()
    {
        outer = outer.child(
            col()
                .w_full()
                .max_w(720.0)
                .child(inline::render_inlines(intro_inlines, theme)),
        );
    }

    if nodes.is_empty() {
        return outer;
    }

    // Resolve colliding `(col, row)` coordinates by shifting duplicates into the next free slot.
    let mut occupied: HashSet<(i64, i64)> = HashSet::with_capacity(nodes.len());
    let mut placed_coords: Vec<(i64, i64)> = Vec::with_capacity(nodes.len());
    for node in nodes {
        let mut c = node.col;
        let r = node.row;
        while !occupied.insert((c, r)) {
            c = c.saturating_add(1);
        }
        placed_coords.push((c, r));
    }

    let min_col = placed_coords.iter().map(|&(c, _)| c).min().unwrap_or(0);
    let max_col = placed_coords.iter().map(|&(c, _)| c).max().unwrap_or(0);
    let min_row = placed_coords.iter().map(|&(_, r)| r).min().unwrap_or(0);
    let max_row = placed_coords.iter().map(|&(_, r)| r).max().unwrap_or(0);

    let cols = (max_col - min_col + 1).max(1) as usize;
    let rows = (max_row - min_row + 1).max(1) as usize;

    let has_self_loop = edges.iter().any(|e| e.from == e.to);
    let top_pad = if has_self_loop { 34.0 } else { CANVAS_PAD };

    let mut row_heights = vec![84.0_f32; rows];
    for (node, &(_, r)) in nodes.iter().zip(placed_coords.iter()) {
        let r_idx = (r - min_row).max(0) as usize;
        if let Some(slot) = row_heights.get_mut(r_idx) {
            *slot = slot.max(estimate_node_height(node));
        }
    }

    let mut row_tops = vec![top_pad; rows];
    for r in 1..rows {
        row_tops[r] = row_tops[r - 1] + row_heights[r - 1] + ROW_GAP;
    }

    let right_extra = if has_self_loop { 88.0 } else { CANVAS_PAD };
    let natural_w =
        CANVAS_PAD + ((cols.saturating_sub(1)) as f32) * COL_STEP + CARD_W + right_extra;
    let canvas_w = natural_w.max(480.0);
    let total_h = row_tops.last().copied().unwrap_or(top_pad)
        + row_heights.last().copied().unwrap_or(84.0)
        + CANVAS_PAD;

    let mut rects_by_idx: Vec<[f32; 4]> = Vec::with_capacity(nodes.len());
    let mut rects: HashMap<&str, [f32; 4]> = HashMap::with_capacity(nodes.len());
    for (node, &(c, r)) in nodes.iter().zip(placed_coords.iter()) {
        let c_idx = (c - min_col).max(0) as usize;
        let r_idx = (r - min_row).max(0) as usize;
        let x = CANVAS_PAD + (c_idx as f32) * COL_STEP;
        let y = row_tops.get(r_idx).copied().unwrap_or(top_pad);
        let h = estimate_node_height(node);
        let rect = [x, y, CARD_W, h];
        rects_by_idx.push(rect);
        rects.entry(node.id.as_str()).or_insert(rect);
    }

    let mut edge_geoms: Vec<DiagramEdgeGeom> = Vec::with_capacity(edges.len());
    let mut edge_labels: Vec<(String, f32, f32, Color)> = Vec::new();
    let mut edge_label_endpoints: Vec<(String, String)> = Vec::new();

    for edge in edges {
        let (Some(&from_r), Some(&to_r)) =
            (rects.get(edge.from.as_str()), rects.get(edge.to.as_str()))
        else {
            continue;
        };
        let color = edge_color(edge.kind, theme);
        let stroke_w = if edge.thick { 2.4 } else { 1.4 };
        let derived = edge.kind == DiagramEdgeKind::Derived;

        if edge.from == edge.to {
            // Self-loop: rounded polyline exiting the top-right edge and re-entering the right edge.
            let rx = from_r[0] + from_r[2];
            let ry = from_r[1];
            let loop_top = (ry - 22.0).max(6.0);
            let loop_right = rx + 26.0;
            let reentry_y = ry + 22.0;
            let pts = [
                [rx - 24.0, ry],
                [rx - 24.0, loop_top],
                [loop_right, loop_top],
                [loop_right, reentry_y],
                [rx + 2.0, reentry_y],
            ];
            let sampled = sample_rounded_polyline(&pts, 7.0, 4.0);
            let arrow =
                arrowhead_triangle(&[[loop_right, reentry_y], [rx + 2.0, reentry_y]], 7.0, 7.0);
            edge_geoms.push(DiagramEdgeGeom {
                from: edge.from.clone(),
                to: edge.to.clone(),
                color,
                stroke_w,
                derived,
                is_self_loop: true,
                points: sampled,
                arrow,
            });

            if let Some(label) = &edge.label
                && !label.is_empty()
            {
                edge_labels.push((
                    label.clone(),
                    loop_right + 28.0,
                    (loop_top + reentry_y) * 0.5,
                    color,
                ));
                edge_label_endpoints.push((edge.from.clone(), edge.to.clone()));
            }
            continue;
        }

        let p0 = [from_r[0] + from_r[2] * 0.5, from_r[1] + from_r[3] * 0.5];
        let p1 = [to_r[0] + to_r[2] * 0.5, to_r[1] + to_r[3] * 0.5];

        // Draw subtle directional arrow midway towards target so it isn't hidden under target card.
        let tip = [
            p0[0] + (p1[0] - p0[0]) * 0.56,
            p0[1] + (p1[1] - p0[1]) * 0.56,
        ];
        let arrow = arrowhead_triangle(&[p0, tip], 7.0, 7.0);
        edge_geoms.push(DiagramEdgeGeom {
            from: edge.from.clone(),
            to: edge.to.clone(),
            color,
            stroke_w,
            derived,
            is_self_loop: false,
            points: vec![p0, p1],
            arrow,
        });

        if let Some(label) = &edge.label
            && !label.is_empty()
        {
            edge_labels.push((
                label.clone(),
                (p0[0] + p1[0]) * 0.5,
                (p0[1] + p1[1]) * 0.5,
                color,
            ));
            edge_label_endpoints.push((edge.from.clone(), edge.to.clone()));
        }
    }

    let hover = ctx
        .task_state
        .walkthrough
        .diagram_hover
        .for_diagram(diagram_key);
    hover.sync_diagram(DiagramHoverGraph {
        canvas_w,
        total_h,
        node_ids: nodes.iter().map(|n| n.id.clone()).collect(),
        edges: edge_geoms,
        edge_label_endpoints,
    });

    let mut stage = el().size(canvas_w, total_h);

    let hover_dim = hover.clone();
    stage = stage.child(
        canvas_with_live(&hover.edges_rev, move |_, _, buf| {
            hover_dim.draw_edges(buf, false)
        })
        .key(format!("{diagram_key}-edges-dimmed"))
        .absolute(0.0, 0.0)
        .size(canvas_w, total_h)
        .layer_opacity(0.25)
        .a11y_hidden(),
    );

    let hover_lit = hover.clone();
    stage = stage.child(
        canvas_with_live(&hover.edges_rev, move |_, _, buf| {
            hover_lit.draw_edges(buf, true)
        })
        .key(format!("{diagram_key}-edges-lit"))
        .absolute(0.0, 0.0)
        .size(canvas_w, total_h)
        .a11y_hidden(),
    );

    // Node cards layered above edges.
    for (idx, (node, &rect)) in nodes.iter().zip(rects_by_idx.iter()).enumerate() {
        let opacity = hover.node_opacity(&node.id);
        stage = stage.child(render_node_card(
            diagram_key,
            idx,
            node,
            rect,
            hover.clone(),
            &opacity,
            theme,
        ));
    }

    // Edge midpoint label pills on top of lines.
    for (idx, (label, mx, my, color)) in edge_labels.into_iter().enumerate() {
        let est_w = ((label.chars().count() as f32) * 6.5 + 14.0).clamp(32.0, 180.0);
        let pill_x = (mx - est_w * 0.5).clamp(4.0, (canvas_w - est_w - 4.0).max(4.0));
        let pill_y = (my - 10.0).clamp(4.0, (total_h - 22.0).max(4.0));
        let opacity = hover.edge_label_opacity(idx);
        let pill = row()
            .key(format!("{diagram_key}-edge-lbl-{idx}"))
            .absolute(pill_x, pill_y)
            .h(20.0)
            .px(6.0)
            .center()
            .radius(999.0)
            .fill(theme.colors.base)
            .border(1.0, tone_border(color))
            .live_opacity(&opacity)
            .child(
                text(label)
                    .font(TextStyle::new(10.5, 500.0).lh(13.0))
                    .color(color),
            );
        stage = stage.child(pill);
    }

    let frame = col()
        .w_full()
        .radius(theme.kit.radius.md)
        .clip_rounded(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .scroll_x()
        .child(stage);

    outer = outer.child(frame);

    if let Some(hint_inlines) = hint
        && !hint_inlines.is_empty()
    {
        outer = outer.child(col().w_full().child(inline::render_inlines_styled(
            hint_inlines,
            theme.kit.ty.small,
            theme.colors.subtext0,
            theme,
        )));
    }

    outer
}

fn render_node_card(
    diagram_key: &str,
    idx: usize,
    node: &DiagramNode,
    rect: [f32; 4],
    hover: DiagramLiveHover,
    opacity: &Live<f32>,
    theme: &UsineTheme,
) -> El {
    let tone = change_tone(node.change, theme);
    let border_color = match node.change {
        DiagramChange::New => tone_border(theme.colors.run_succeeded),
        DiagramChange::Mod => tone_border(theme.colors.warning),
        DiagramChange::Ctx => theme.colors.border_input,
    };

    let mut header = row().w_full().gap(6.0).center_y().justify_between().child(
        text(node.model.clone())
            .font(TextStyle::new(12.0, 600.0).mono().lh(16.0))
            .color(theme.colors.text)
            .truncate()
            .grow(1.0)
            .shrink()
            .min_w(0.0),
    );

    if let Some(badge) = &node.badge {
        header = header.child(
            row()
                .h(17.0)
                .px(5.0)
                .center()
                .radius(999.0)
                .fill(tone.alpha(0.15))
                .child(
                    text(badge.clone())
                        .font(TextStyle::new(10.0, 600.0).lh(12.0))
                        .color(tone),
                ),
        );
    }

    if node.r#ref.is_some() {
        header = header.child(icon(&icons::ARROW_UP_RIGHT, 11.5).color(theme.colors.mauve));
    }

    let mut top = col()
        .w_full()
        .px(10.0)
        .py(8.0)
        .gap(2.0)
        .corners(inset_header_corners(theme.kit.radius.sm))
        .fill(match node.change {
            DiagramChange::New => theme.colors.run_succeeded.alpha(0.08),
            DiagramChange::Mod => theme.colors.warning.alpha(0.08),
            DiagramChange::Ctx => theme.colors.surface0.alpha(0.55),
        })
        .child(header);

    if let Some(nlabel) = &node.nlabel {
        top = top.child(
            text(nlabel.clone())
                .font(TextStyle::new(11.0, 400.0).lh(14.0))
                .color(theme.colors.subtext0)
                .truncate(),
        );
    }

    let nid = node.id.clone();

    let mut card = col()
        .key(format!("{diagram_key}-node-{idx}-{}", node.id))
        .absolute(rect[0], rect[1])
        .w(rect[2])
        .radius(theme.kit.radius.sm)
        .clip_rounded(theme.kit.radius.sm)
        .fill(theme.colors.base)
        .border_layout()
        .border(1.0, border_color)
        .hover_border(tone_border(theme.colors.mauve))
        .live_opacity(opacity)
        .on_hover_change(move |_s: &mut AppState, entering: bool, tx: &mut Tx| {
            hover.set_hovered_for(&nid, entering);
            tx.live_only();
        })
        .child(top);

    for comp in &node.compartments {
        let mut comp_col = col()
            .w_full()
            .px(10.0)
            .py(6.0)
            .gap(3.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
            .child(
                text(comp.label.to_ascii_uppercase())
                    .font(TextStyle::new(9.5, 600.0).lh(12.0).tracking(0.5))
                    .color(theme.colors.overlay0),
            );
        for row_inlines in &comp.rows {
            comp_col = comp_col.child(inline::render_inlines_styled(
                row_inlines,
                TextStyle::new(11.0, 400.0).lh(15.0),
                theme.colors.subtext1,
                theme,
            ));
        }
        card = card.child(comp_col);
    }

    if let Some(target_ref) = &node.r#ref {
        let target = target_ref.clone();
        card = card
            .cursor(Cursor::Pointer)
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                jump_to_section(s, target.clone(), tx);
            });
    }

    card
}
