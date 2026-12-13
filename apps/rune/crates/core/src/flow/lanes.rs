//! Project lane parsing, serialization, and label-to-lane placement operations.

use serde_json::{Value, json};

use crate::api::types::{ConfigLaneSourceView, ConfigLaneView};
use crate::flow::graph::same_label;

/// A source of a project lane: items matching a GitHub label or items in a lifecycle state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FlowLaneSource {
    Label(String),
    State(String),
}

/// A board lane declared on a project, in board order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlowLane {
    pub name: String,
    pub sources: Vec<FlowLaneSource>,
}

impl From<&ConfigLaneView> for FlowLane {
    fn from(view: &ConfigLaneView) -> Self {
        Self {
            name: view.name.clone(),
            sources: view
                .sources
                .iter()
                .map(|src| match src {
                    ConfigLaneSourceView::Label { label } => FlowLaneSource::Label(label.clone()),
                    ConfigLaneSourceView::State { state } => FlowLaneSource::State(state.clone()),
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
    let arr = raw_lanes.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let lane_obj = entry.as_object()?;
        let name = lane_obj.get("name")?.as_str()?.to_owned();
        let raw_sources = lane_obj.get("sources")?.as_array()?;
        let mut sources = Vec::with_capacity(raw_sources.len());
        for src in raw_sources {
            let src_obj = src.as_object()?;
            if let Some(label) = src_obj.get("label").and_then(Value::as_str) {
                let trimmed = label.trim();
                if trimmed.is_empty()
                    || trimmed != label
                    || label.encode_utf16().count() > 50
                {
                    return None;
                }
                sources.push(FlowLaneSource::Label(label.to_owned()));
            } else {
                let state = src_obj.get("state").and_then(Value::as_str)?;
                sources.push(FlowLaneSource::State(state.to_owned()));
            }
        }
        out.push(FlowLane { name, sources });
    }
    Some(out)
}

/// Serializes `lanes` into a JSON array suitable for a project entity's `lanes` property.
pub fn lanes_array_json(lanes: &[FlowLane]) -> Value {
    Value::Array(
        lanes
            .iter()
            .map(|lane| {
                let sources: Vec<Value> = lane
                    .sources
                    .iter()
                    .map(|src| match src {
                        FlowLaneSource::Label(label) => json!({ "label": label }),
                        FlowLaneSource::State(state) => json!({ "state": state }),
                    })
                    .collect();
                json!({
                    "name": lane.name,
                    "sources": sources,
                })
            })
            .collect(),
    )
}

/// Returns a copy of `project` form JSON with its `lanes` field updated to `lanes`.
pub fn lanes_json(project: &Value, lanes: &[FlowLane]) -> Value {
    let mut map = project.as_object().cloned().unwrap_or_default();
    map.insert("lanes".to_owned(), lanes_array_json(lanes));
    Value::Object(map)
}

fn source_has_label(source: &FlowLaneSource, name: &str) -> bool {
    matches!(source, FlowLaneSource::Label(label) if same_label(label, name))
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
            if let FlowLaneSource::Label(label) = source {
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
                .any(|src| matches!(src, FlowLaneSource::Label(_)))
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
                name: lane.name.clone(),
                sources,
            });
        }
    }
    out
}

/// Returns `lanes` with label `from` renamed to `to` in whichever lane contains it.
pub fn rename_lane_label(lanes: &[FlowLane], from: &str, to: &str) -> Vec<FlowLane> {
    if lane_index(lanes, from).is_none() {
        return lanes.to_vec();
    }
    lanes
        .iter()
        .map(|lane| FlowLane {
            name: lane.name.clone(),
            sources: lane
                .sources
                .iter()
                .map(|src| {
                    if source_has_label(src, from) {
                        FlowLaneSource::Label(to.to_owned())
                    } else {
                        src.clone()
                    }
                })
                .collect(),
        })
        .collect()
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
    let source = FlowLaneSource::Label(name.to_owned());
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
                .any(|s| matches!(s, FlowLaneSource::Label(_)))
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
        },
    );
    rest
}
