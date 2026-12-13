//! Deterministic Flow canvas layout engine and geometry helpers.

mod geometry;
mod routing;

pub use geometry::{
    arrowhead_triangle, hit_test_edges, sample_rounded_polyline, split_dashed,
};
pub use routing::layout_flow_inputs;

use crate::flow::graph::{FlowLabel, layout_loops};
use crate::flow::model::{FlowLoop, MomentRef};

/// Pixel metrics shared by the Flow canvas layout engine and Rune UI node rendering.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FlowSizes {
    /// Width of one loop column including its flanking half-gutters.
    pub column: f32,
    /// Width of a loop card.
    pub loop_width: f32,
    /// Half-gutter margin on each side of a loop card inside its column.
    pub half_gutter: f32,
    /// Width of a label node.
    pub label_width: f32,
    /// Height of a label node.
    pub label_height: f32,
    /// X coordinate of the label column, centered over the first loop column.
    pub label_x: f32,
    /// Horizontal center of the label column.
    pub label_center: f32,
    /// Height of the connector corridor between a label and the loops that start on it.
    pub connect: f32,
    /// Height of the routing corridor below each band of loops.
    pub corridor: f32,
    /// Header height of a loop node.
    pub loop_head: f32,
    /// Height added per chip line in a loop header (extra start labels / `without` labels).
    pub loop_chips: f32,
    /// Padding above the first moment row inside a loop card.
    pub loop_top: f32,
    /// Padding below the last moment row inside a loop card.
    pub loop_bottom: f32,
    /// Height of one moment row inside a loop card.
    pub row_height: f32,
    /// Corner radius used when rounding orthogonal edge bends.
    pub radius: f32,
    /// Spacing between parallel tracks in gutters and corridors.
    pub track_spacing: f32,
    /// Vertical gap between the bottom of the layout and the "new label" slot.
    pub slot_gap: f32,
}

/// Exact Flow canvas dimensions matching `apps/web/src/features/configuration/lib/flow/layout.ts`.
pub const FLOW_SIZES: FlowSizes = FlowSizes {
    column: 376.0,
    loop_width: 336.0,
    half_gutter: 20.0,
    label_width: 200.0,
    label_height: 52.0,
    label_x: 88.0,
    label_center: 188.0,
    connect: 44.0,
    corridor: 76.0,
    loop_head: 54.0,
    loop_chips: 26.0,
    loop_top: 6.0,
    loop_bottom: 5.0,
    row_height: 28.0,
    radius: 10.0,
    track_spacing: 8.0,
    slot_gap: 20.0,
};

/// One trigger start connector input for [`layout_flow_inputs`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LayoutStartInput {
    pub id: String,
    pub label: usize,
}

/// One outgoing add-label line input inside a [`LayoutRowInput`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LayoutLineInput {
    pub id: String,
    pub target: usize,
}

/// One visible moment row of a loop node for [`layout_flow_inputs`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LayoutRowInput {
    pub id: String,
    pub moment: MomentRef,
    pub lines: Vec<LayoutLineInput>,
}

/// Low-level loop layout descriptor consumed by [`layout_flow_inputs`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LayoutLoopInput {
    pub id: String,
    pub starts: Vec<LayoutStartInput>,
    pub chip_lines: usize,
    pub rows: Vec<LayoutRowInput>,
}

/// Visual role of a routed Flow edge.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum EdgeKind {
    /// Dashed connector from a trigger start label into the top of a loop header.
    Start,
    /// Solid line from a loop moment row into a label added at that moment.
    Adds,
}

/// Positioned label or loop box inside a [`FlowLayout`].
#[derive(Clone, Debug, PartialEq)]
pub enum LayoutNode {
    Label {
        id: String,
        label_name: String,
        x: f32,
        y: f32,
        width: f32,
        height: f32,
    },
    Loop {
        id: String,
        loop_id: String,
        home_label_index: Option<usize>,
        x: f32,
        y: f32,
        width: f32,
        height: f32,
        /// World Y coordinate where the first moment row begins.
        rows_top: f32,
        /// Per-row top Y offsets relative to `y`, paired with their [`MomentRef`].
        row_y_offsets: Vec<(MomentRef, f32)>,
    },
}

impl LayoutNode {
    /// Returns the bounding rectangle `[x, y, width, height]` of this node.
    pub fn rect(&self) -> [f32; 4] {
        match self {
            Self::Label {
                x,
                y,
                width,
                height,
                ..
            }
            | Self::Loop {
                x,
                y,
                width,
                height,
                ..
            } => [*x, *y, *width, *height],
        }
    }

    /// Returns the canonical node ID (`label:...` or `loop:...`).
    pub fn id(&self) -> &str {
        match self {
            Self::Label { id, .. } | Self::Loop { id, .. } => id,
        }
    }
}

/// Routed orthogonal polyline edge between a label and a loop.
#[derive(Clone, Debug, PartialEq)]
pub struct LayoutEdge {
    pub id: String,
    pub kind: EdgeKind,
    pub loop_id: String,
    pub label_name: String,
    pub moment: Option<MomentRef>,
    pub points: Vec<[f32; 2]>,
    /// Unlifted six-digit accent hex of the associated label; use
    /// [`crate::flow::graph::label_text_color_rgb`] for dark-theme strokes.
    pub accent_hex: String,
}

/// Complete computed positions and routed orthogonal edges for the Flow canvas.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FlowLayout {
    pub width: f32,
    pub height: f32,
    pub nodes: Vec<LayoutNode>,
    pub edges: Vec<LayoutEdge>,
}

/// Computes the deterministic Flow canvas layout for `labels` and `loops`.
///
/// Pass `open_row` when an inline row editor is open so that row stays visible even while its last
/// label is removed.
pub fn layout_flow(
    labels: &[FlowLabel],
    loops: &[FlowLoop],
    open_row: Option<(&str, &MomentRef)>,
) -> FlowLayout {
    let inputs = layout_loops(labels, loops, open_row);
    layout_flow_inputs(labels, &inputs)
}

/// Returns `[x, y, width, height]` for the "new label" slot placed below the Flow layout.
pub fn label_slot(layout: &FlowLayout) -> [f32; 4] {
    [
        FLOW_SIZES.label_x,
        layout.height + FLOW_SIZES.slot_gap,
        FLOW_SIZES.label_width,
        FLOW_SIZES.label_height,
    ]
}
