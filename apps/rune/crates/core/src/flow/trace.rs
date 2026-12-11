//! Hover and selection trace highlighting across Flow canvas nodes and edges.

use std::collections::HashSet;

use crate::flow::graph::{FlowLabel, canonical_label_name, includes_label, same_label};
use crate::flow::layout::{EdgeKind, LayoutEdge};
use crate::flow::model::FlowLoop;

/// The hovered or selected item on the Flow canvas.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Focus {
    Label(String),
    Loop(String),
    Line(String),
}

/// Canonical canvas node ID for a label.
pub fn label_node_id(name: &str) -> String {
    format!("label:{}", canonical_label_name(name))
}

/// Canonical canvas node ID for a loop.
pub fn loop_node_id(name: &str) -> String {
    format!("loop:{name}")
}

/// Nodes and edges illuminated when a label, loop, or line is focused.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LinkedSet {
    /// Canonical lowercase label names.
    pub labels: HashSet<String>,
    /// Qualified loop identifiers.
    pub loops: HashSet<String>,
    /// Edge identifiers (both `Adds` lines and `Start` connectors).
    pub edges: HashSet<String>,
}

impl LinkedSet {
    /// Returns whether label `name` (case-insensitive) is in the linked set.
    pub fn contains_label(&self, name: &str) -> bool {
        self.labels.contains(&canonical_label_name(name))
    }

    /// Returns whether loop `loop_id` is in the linked set.
    pub fn contains_loop(&self, loop_id: &str) -> bool {
        self.loops.contains(loop_id)
    }

    /// Returns whether edge `edge_id` is in the linked set.
    pub fn contains_edge(&self, edge_id: &str) -> bool {
        self.edges.contains(edge_id)
    }

    /// Checks a canonical node ID (`label:...`, `loop:...`) or an edge ID.
    pub fn contains_id(&self, id: &str) -> bool {
        if let Some(label) = id.strip_prefix("label:") {
            self.contains_label(label)
        } else if let Some(loop_id) = id.strip_prefix("loop:") {
            self.contains_loop(loop_id)
        } else {
            self.contains_edge(id)
        }
    }
}

/// Computes the set of labels, loops, and edges linked to `focus`.
///
/// - `Focus::Line`: the edge, its loop, and its label.
/// - `Focus::Loop`: the loop, its start labels, its edges, and the labels they lead to.
/// - `Focus::Label`: the label, loops that start on it with their connectors, lines into it and
///   their loops, and lines out of its starter loops with the labels those lines add.
pub fn linked(
    focus: &Focus,
    loops: &[FlowLoop],
    _labels: &[FlowLabel],
    edges: &[LayoutEdge],
) -> LinkedSet {
    let mut set = LinkedSet::default();

    match focus {
        Focus::Line(id) => {
            set.edges.insert(id.clone());
            if let Some(edge) = edges.iter().find(|edge| edge.id == *id) {
                insert_edge(&mut set, edge);
            }
        }
        Focus::Loop(name) => {
            set.loops.insert(name.clone());
            if let Some(flow) = loops.iter().find(|lp| lp.id == *name) {
                for label in &flow.label {
                    set.labels.insert(canonical_label_name(label));
                }
            }
            for edge in edges.iter().filter(|edge| edge.loop_id == *name) {
                insert_edge(&mut set, edge);
            }
        }
        Focus::Label(name) => {
            set.labels.insert(canonical_label_name(name));
            let starters: HashSet<&str> = loops
                .iter()
                .filter(|flow| includes_label(&flow.label, name))
                .map(|flow| flow.id.as_str())
                .collect();
            for starter in &starters {
                set.loops.insert((*starter).to_owned());
            }
            for edge in edges {
                match edge.kind {
                    EdgeKind::Adds => {
                        if same_label(&edge.label_name, name)
                            || starters.contains(edge.loop_id.as_str())
                        {
                            insert_edge(&mut set, edge);
                        }
                    }
                    EdgeKind::Start => {
                        if same_label(&edge.label_name, name) {
                            insert_edge(&mut set, edge);
                        }
                    }
                }
            }
        }
    }

    set
}

fn insert_edge(set: &mut LinkedSet, edge: &LayoutEdge) {
    set.edges.insert(edge.id.clone());
    set.loops.insert(edge.loop_id.clone());
    set.labels.insert(canonical_label_name(&edge.label_name));
}
