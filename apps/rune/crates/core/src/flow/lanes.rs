//! Project lane parsing, serialization, and label-to-lane placement operations.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::api::types::{ConfigLaneSourceView, ConfigLaneView};
use crate::flow::graph::same_label;

/// A source of a project lane: items matching a GitHub label or items in a lifecycle state.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(untagged)]
pub enum FlowLaneSource {
    Label {
        label: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    State {
        state: String,
        #[serde(flatten)]
        extra: Map<String, Value>,
    },
    Other(Map<String, Value>),
}

impl FlowLaneSource {
    pub fn label(label: String) -> Self {
        Self::Label {
            label,
            extra: Map::new(),
        }
    }

    pub fn state(state: String) -> Self {
        Self::State {
            state,
            extra: Map::new(),
        }
    }
}

/// A board lane declared on a project, in board order.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct FlowLane {
    pub name: String,
    pub sources: Vec<FlowLaneSource>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl From<&ConfigLaneView> for FlowLane {
    fn from(view: &ConfigLaneView) -> Self {
        Self {
            name: view.name.clone(),
            extra: Map::new(),
            sources: view
                .sources
                .iter()
                .map(|src| match src {
                    ConfigLaneSourceView::Label { label } => FlowLaneSource::label(label.clone()),
                    ConfigLaneSourceView::State { state } => FlowLaneSource::state(state.clone()),
                })
                .collect(),
        }
    }
}

/// Reads the `lanes` array of a project entity's form JSON, or returns `None` if malformed.
pub fn read_lanes(project: &Value) -> Option<Vec<FlowLane>> {
    let obj = project.as_object()?;
    let Some(raw_lanes) = obj.get("lanes") else {
        return Some(Vec::new());
    };
    let lanes = Vec::<FlowLane>::deserialize(raw_lanes).ok()?;
    for lane in &lanes {
        for source in &lane.sources {
            if let FlowLaneSource::Label { label, .. } = source
                && (label.trim().is_empty()
                    || label.trim() != label
                    || label.encode_utf16().count() > 50)
            {
                return None;
            }
        }
    }
    Some(lanes)
}

/// Serializes `lanes` into a JSON array suitable for a project entity's `lanes` property.
pub fn lanes_array_json(lanes: &[FlowLane]) -> Value {
    json!(lanes)
}

/// Returns a copy of `project` form JSON with its `lanes` field updated to `lanes`.
pub fn lanes_json(project: &Value, lanes: &[FlowLane]) -> Value {
    let mut map = project.as_object().cloned().unwrap_or_default();
    map.insert("lanes".to_owned(), lanes_array_json(lanes));
    Value::Object(map)
}

fn source_has_label(source: &FlowLaneSource, name: &str) -> bool {
    matches!(source, FlowLaneSource::Label { label, .. } if same_label(label, name))
}

fn lane_index(lanes: &[FlowLane], name: &str) -> Option<usize> {
    lanes
        .iter()
        .position(|lane| lane.sources.iter().any(|src| source_has_label(src, name)))
}

/// Returns the name of the lane containing label `name` (case-insensitive), or `None`.
pub fn lane_of(lanes: &[FlowLane], name: &str) -> Option<String> {
    lane_index(lanes, name).map(|idx| lanes[idx].name.clone())
}

/// Returns all labels referenced across `lanes`, in board order.
pub fn lane_labels(lanes: &[FlowLane]) -> Vec<String> {
    let mut out = Vec::new();
    for lane in lanes {
        for source in &lane.sources {
            if let FlowLaneSource::Label { label, .. } = source {
                out.push(label.clone());
            }
        }
    }
    out
}

/// Returns the names of lanes that have at least one label source, in board order.
pub fn label_lane_names(lanes: &[FlowLane]) -> Vec<String> {
    lanes
        .iter()
        .filter(|lane| {
            lane.sources
                .iter()
                .any(|src| matches!(src, FlowLaneSource::Label { .. }))
        })
        .map(|lane| lane.name.clone())
        .collect()
}

/// Returns `lanes` with label `name` removed. Any lane left with no sources is dropped.
pub fn without_lane_label(lanes: &[FlowLane], name: &str) -> Vec<FlowLane> {
    let mut out = Vec::with_capacity(lanes.len());
    for lane in lanes {
        let sources: Vec<FlowLaneSource> = lane
            .sources
            .iter()
            .filter(|src| !source_has_label(src, name))
            .cloned()
            .collect();
        if sources.len() == lane.sources.len() {
            out.push(lane.clone());
        } else if !sources.is_empty() {
            out.push(FlowLane {
                sources,
                ..lane.clone()
            });
        }
    }
    out
}

/// Returns `lanes` with label `from` renamed to `to` in whichever lane contains it.
pub fn rename_lane_label(lanes: &[FlowLane], from: &str, to: &str) -> Vec<FlowLane> {
    let mut renamed = lanes.to_vec();
    for source in renamed.iter_mut().flat_map(|lane| &mut lane.sources) {
        if let FlowLaneSource::Label { label, .. } = source
            && same_label(label, from)
        {
            *label = to.to_owned();
        }
    }
    renamed
}

/// Places label `name` into `lane` (or removes it from lanes when `lane` is `None`).
///
/// An existing lane receives the label at the end of its sources. A new lane takes the place of
/// the label's previous lane if that lane became empty, comes right after it if that lane kept
/// other sources, or appears after the last lane with a label source.
pub fn with_lane_label(lanes: &[FlowLane], name: &str, lane: Option<&str>) -> Vec<FlowLane> {
    let idx = lane_index(lanes, name);
    let current = idx.map(|i| lanes[i].name.as_str());
    if current == lane {
        return lanes.to_vec();
    }
    let mut rest = without_lane_label(lanes, name);
    let Some(target_lane) = lane else {
        return rest;
    };
    let source = lanes
        .iter()
        .flat_map(|lane| &lane.sources)
        .find(|src| source_has_label(src, name))
        .cloned()
        .unwrap_or_else(|| FlowLaneSource::label(name.to_owned()));
    if let Some(existing) = rest.iter_mut().find(|other| other.name == target_lane) {
        existing.sources.push(source);
        return rest;
    }
    let kept = current.is_some_and(|cur| rest.iter().any(|other| other.name == cur));
    let last_with_label = rest
        .iter()
        .enumerate()
        .rev()
        .find(|(_, l)| {
            l.sources
                .iter()
                .any(|s| matches!(s, FlowLaneSource::Label { .. }))
        })
        .map(|(pos, _)| pos);
    let insert_at = match idx {
        None => last_with_label.map_or(0, |pos| pos + 1),
        Some(prev) => {
            if kept {
                (prev + 1).min(rest.len())
            } else {
                prev.min(rest.len())
            }
        }
    };
    rest.insert(
        insert_at,
        FlowLane {
            name: target_lane.to_owned(),
            sources: vec![source],
            ..FlowLane::default()
        },
    );
    rest
}
