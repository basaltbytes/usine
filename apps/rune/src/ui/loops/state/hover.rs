use super::{
    FlowLabel, FlowLoop, Focus, HashMap, HashSet, LayoutEdge, LinkedSet, Live, LiveRev, Rc,
    RefCell, canonical_label_name, linked, same_label,
};

#[derive(Clone, Debug, Default)]
struct LoopsHoverGraph {
    labels: Vec<FlowLabel>,
    loops: Vec<FlowLoop>,
    edges: Vec<LayoutEdge>,
    selected: Option<Focus>,
}

/// Zero-rebuild hover controller for the Loops Flow canvas.
///
/// Hover state lives behind `Rc<RefCell<...>>` and drives node `Live<f32>` opacities plus a
/// `LiveRev`-backed edge canvas so pointer hover triggers zero `view()` rebuilds.
#[derive(Clone, Debug)]
pub struct LoopsLiveHover {
    hovered: Rc<RefCell<Option<Focus>>>,
    pub edges_rev: LiveRev,
    graph: Rc<RefCell<LoopsHoverGraph>>,
    label_opacities: Rc<RefCell<HashMap<String, Live<f32>>>>,
    loop_opacities: Rc<RefCell<HashMap<String, Live<f32>>>>,
}

impl Default for LoopsLiveHover {
    fn default() -> Self {
        Self::new()
    }
}

impl LoopsLiveHover {
    const DIMMED_OPACITY: f32 = 0.15;

    pub fn new() -> Self {
        Self {
            hovered: Rc::new(RefCell::new(None)),
            edges_rev: LiveRev::new(),
            graph: Rc::new(RefCell::new(LoopsHoverGraph::default())),
            label_opacities: Rc::new(RefCell::new(HashMap::new())),
            loop_opacities: Rc::new(RefCell::new(HashMap::new())),
        }
    }

    pub fn hovered(&self) -> Option<Focus> {
        self.hovered.borrow().clone()
    }

    /// Refreshes the cached graph topology and `selected` focus during `view()`, pruning stale
    /// opacity handles and synchronizing every live opacity from `(selected, hovered)`.
    pub fn sync_scene(
        &self,
        labels: &[FlowLabel],
        loops: &[FlowLoop],
        edges: &[LayoutEdge],
        selected: Option<&Focus>,
    ) {
        {
            let mut g = self.graph.borrow_mut();
            g.labels.clear();
            g.labels.extend_from_slice(labels);
            g.loops.clear();
            g.loops.extend_from_slice(loops);
            g.edges.clear();
            g.edges.extend_from_slice(edges);
            g.selected = selected.cloned();
        }
        {
            let valid_labels: HashSet<String> = labels
                .iter()
                .map(|l| canonical_label_name(&l.name))
                .collect();
            let mut ops = self.label_opacities.borrow_mut();
            ops.retain(|k, _| valid_labels.contains(k));
            for key in valid_labels {
                ops.entry(key).or_insert_with(|| Live::new(1.0));
            }
        }
        {
            let valid_loops: HashSet<&str> = loops.iter().map(|lp| lp.id.as_str()).collect();
            let mut ops = self.loop_opacities.borrow_mut();
            ops.retain(|k, _| valid_loops.contains(k.as_str()));
            for lp in loops {
                ops.entry(lp.id.clone()).or_insert_with(|| Live::new(1.0));
            }
        }
        self.apply_opacities();
    }

    pub fn label_opacity(&self, label_name: &str) -> Live<f32> {
        let key = canonical_label_name(label_name);
        self.label_opacities
            .borrow_mut()
            .entry(key)
            .or_insert_with(|| Live::new(1.0))
            .clone()
    }

    pub fn loop_opacity(&self, loop_id: &str) -> Live<f32> {
        self.loop_opacities
            .borrow_mut()
            .entry(loop_id.to_owned())
            .or_insert_with(|| Live::new(1.0))
            .clone()
    }

    pub fn set_hover(&self, next: Option<Focus>) {
        if *self.hovered.borrow() == next {
            return;
        }
        *self.hovered.borrow_mut() = next;
        self.apply_opacities();
        self.edges_rev.bump();
    }

    pub fn set_hover_for(&self, target: Focus, inside: bool) {
        if inside {
            self.set_hover(Some(target));
        } else if self.hovered.borrow().as_ref() == Some(&target) {
            self.set_hover(None);
        }
    }

    /// Sets edge hover unless the pointer is currently hovering a node card layered above edges.
    pub fn set_line_hover(&self, edge_id: String) {
        if matches!(
            *self.hovered.borrow(),
            Some(Focus::Label(_) | Focus::Loop(_))
        ) {
            return;
        }
        self.set_hover(Some(Focus::Line(edge_id)));
    }

    pub fn clear_line_hover(&self) {
        if matches!(*self.hovered.borrow(), Some(Focus::Line(_))) {
            self.set_hover(None);
        }
    }

    pub fn clear(&self) {
        self.set_hover(None);
    }

    /// Computes the active linked neighborhood for `(hovered, selected)` against the current graph.
    pub fn active_linked(&self) -> Option<LinkedSet> {
        let graph = self.graph.borrow();
        let hovered = self.hovered.borrow();
        let active = resolve_active_focus(hovered.as_ref(), graph.selected.as_ref(), &graph)?;
        Some(linked(&active, &graph.loops, &graph.labels, &graph.edges))
    }

    /// Visits every edge belonging to `lit_layer` (`true` = lit, `false` = dimmed).
    pub fn for_each_edge(&self, lit_layer: bool, mut f: impl FnMut(&LayoutEdge)) {
        let graph = self.graph.borrow();
        let hovered = self.hovered.borrow();
        let lit = resolve_active_focus(hovered.as_ref(), graph.selected.as_ref(), &graph)
            .map(|focus| linked(&focus, &graph.loops, &graph.labels, &graph.edges));
        for edge in &graph.edges {
            let is_lit = lit.as_ref().is_none_or(|set| set.contains_edge(&edge.id));
            if is_lit == lit_layer {
                f(edge);
            }
        }
    }

    fn apply_opacities(&self) {
        let lit = self.active_linked();
        {
            let ops = self.label_opacities.borrow();
            for (canon_name, live_op) in ops.iter() {
                let is_lit = lit
                    .as_ref()
                    .is_none_or(|set| set.contains_label(canon_name));
                live_op.set(if is_lit { 1.0 } else { Self::DIMMED_OPACITY });
            }
        }
        {
            let ops = self.loop_opacities.borrow();
            for (loop_id, live_op) in ops.iter() {
                let is_lit = lit.as_ref().is_none_or(|set| set.contains_loop(loop_id));
                live_op.set(if is_lit { 1.0 } else { Self::DIMMED_OPACITY });
            }
        }
    }
}

fn resolve_active_focus(
    hovered: Option<&Focus>,
    selected: Option<&Focus>,
    graph: &LoopsHoverGraph,
) -> Option<Focus> {
    let is_present = |focus: &Focus| -> bool {
        match focus {
            Focus::Label(name) => graph.labels.iter().any(|l| same_label(&l.name, name)),
            Focus::Loop(id) => graph.loops.iter().any(|lp| lp.id == *id),
            Focus::Line(id) => graph.edges.iter().any(|e| e.id == *id),
        }
    };
    hovered
        .filter(|f| is_present(f))
        .or_else(|| selected.filter(|f| is_present(f)))
        .cloned()
}
