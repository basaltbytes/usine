//! Flow graph derivation: label ordering, usage analysis, color luminance/lifting, and layout inputs.

use std::collections::HashSet;

use serde_json::Value;

use crate::api::types::{
    ConfigurationView, DeclaredLabelView, LoopFileView, QuarantinedLoopView,
};
use crate::flow::lanes::{FlowLane, FlowLaneSource};
use crate::flow::layout::{LayoutLineInput, LayoutLoopInput, LayoutRowInput, LayoutStartInput};
use crate::flow::model::{
    FlowLoop, FlowStream, LabelChange, Moment, MomentRef, line_id, moments, rows, start_id,
};

/// Default accent colors for labels without a declared color, cycled by label order so neighbors differ.
pub const ACCENT_PALETTE: [&str; 8] = [
    "0969da", "bf3989", "1a7f37", "bc4c00", "8250df", "1b7c83", "9a6700", "cf222e",
];

/// GitHub's 16 standard label color swatches (six-digit hex without `#`).
pub const GITHUB_LABEL_SWATCHES: [&str; 16] = [
    "b60205", "d93f0b", "fbca04", "0e8a16", "006b75", "1d76db", "0052cc", "5319e7", "e99695",
    "f9d0c4", "fef2c0", "c2e0c6", "bfdadc", "c5def5", "bfd4f2", "d4c5f9",
];

/// Default color assigned to a newly created label until the operator selects another.
pub const DEFAULT_LABEL_COLOR: &str = "1d76db";

/// Explanatory note shown on a label node when no loop adds it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LabelNote {
    /// No loop starts on, adds, or removes this label.
    Unused,
    /// Loops start on this label, so people apply it manually to kick off work.
    ByHand,
}

impl LabelNote {
    /// Returns the short UI copy for this note.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unused => "Unused",
            Self::ByHand => "Added by hand",
        }
    }
}

/// Declared fields of a project label entity.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LabelFields {
    pub name: String,
    pub color: Option<String>,
    pub description: Option<String>,
}

impl From<&DeclaredLabelView> for LabelFields {
    fn from(view: &DeclaredLabelView) -> Self {
        Self {
            name: view.name.clone(),
            color: view.color.clone(),
            description: view.description.clone(),
        }
    }
}

/// Derived label node data for the Flow canvas label column.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlowLabel {
    pub name: String,
    pub color: Option<String>,
    pub description: Option<String>,
    pub declared: bool,
    /// Declared color or palette fallback as six hex digits without `#`.
    pub accent_hex: String,
    /// Dark-theme-lifted variant of `accent_hex` as six hex digits without `#`.
    pub lifted_hex: String,
    pub lane: Option<String>,
    pub items: Vec<FlowStream>,
    pub note: Option<LabelNote>,
}

/// One moment of one loop that adds or removes a given label.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LabelMomentUse {
    pub loop_id: String,
    pub moment: Moment,
}

/// One `effects` entry (`use: "github.labels"`) of one loop that adds or removes a given label.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LabelEffectUse {
    pub loop_id: String,
    pub on: Vec<String>,
    pub change: LabelChange,
}

/// How the loops of a project reference a single label.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LabelUsage {
    pub starts: Vec<String>,
    pub skips: Vec<String>,
    pub adds: Vec<LabelMomentUse>,
    pub removes: Vec<LabelMomentUse>,
    pub effect_adds: Vec<LabelEffectUse>,
    pub effect_removes: Vec<LabelEffectUse>,
}

struct GitHubLabelEffect {
    on: Vec<String>,
    target: Option<String>,
    change: LabelChange,
}

fn github_label_effects(flow: &FlowLoop) -> Vec<GitHubLabelEffect> {
    let Some(effects) = flow.raw.get("effects").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in effects {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        if obj.get("use").and_then(Value::as_str) != Some("github.labels") {
            continue;
        }
        let Some(with_obj) = obj.get("with").and_then(Value::as_object) else {
            continue;
        };
        let read_strings = |key: &str| -> Vec<String> {
            with_obj
                .get(key)
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_default()
        };
        let add = read_strings("add");
        let remove = read_strings("remove");
        if add.is_empty() && remove.is_empty() {
            continue;
        }
        let on = obj
            .get("on")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let target = with_obj
            .get("target")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        out.push(GitHubLabelEffect {
            on,
            target,
            change: LabelChange { add, remove },
        });
    }
    out
}

/// Returns the canonical lowercase comparison key for a GitHub label name.
pub fn canonical_label_name(name: &str) -> String {
    name.to_lowercase()
}

/// Returns whether two GitHub label names identify the same label (case-insensitive).
pub fn same_label(a: &str, b: &str) -> bool {
    canonical_label_name(a) == canonical_label_name(b)
}

/// Returns whether `labels` contains `name` under case-insensitive comparison.
pub fn includes_label(labels: &[String], name: &str) -> bool {
    labels.iter().any(|label| same_label(label, name))
}

/// Parses a six-digit hex string (with or without leading `#`) into `(r, g, b)`.
pub fn parse_hex_rgb(hex: &str) -> Option<(u8, u8, u8)> {
    let raw = hex.strip_prefix('#').unwrap_or(hex);
    if raw.len() != 6 || !raw.is_ascii() {
        return None;
    }
    let r = u8::from_str_radix(&raw[0..2], 16).ok()?;
    let g = u8::from_str_radix(&raw[2..4], 16).ok()?;
    let b = u8::from_str_radix(&raw[4..6], 16).ok()?;
    Some((r, g, b))
}

/// Computes the WCAG relative luminance of an sRGB color, from `0.0` (black) to `1.0` (white).
pub fn luminance(r: u8, g: u8, b: u8) -> f32 {
    let linear = |channel: u8| -> f32 {
        let scaled = f32::from(channel) / 255.0;
        if scaled <= 0.03928 {
            scaled / 12.92
        } else {
            ((scaled + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

/// Computes the dark-theme legible text/stroke RGB for a GitHub label hex color.
///
/// Mirrors `labelTextColor` in `apps/web/src/components/label-badge.tsx`: colors with relative
/// luminance below `0.55` are lifted toward white while preserving hue.
pub fn label_text_color_rgb(hex: &str) -> (u8, u8, u8) {
    let Some((r, g, b)) = parse_hex_rgb(hex) else {
        return (180, 180, 180);
    };
    let lum = luminance(r, g, b);
    let lift = (0.55_f32 - lum).max(0.0) / 0.55;
    if lift == 0.0 {
        return (r, g, b);
    }
    let mix = |channel: u8| -> u8 {
        let c = f32::from(channel);
        (c + (255.0 - c) * lift * 0.7).round().clamp(0.0, 255.0) as u8
    };
    (mix(r), mix(g), mix(b))
}

/// Returns [`label_text_color_rgb`] formatted as six lowercase hex digits without `#`.
pub fn label_text_color_hex(hex: &str) -> String {
    let (r, g, b) = label_text_color_rgb(hex);
    format!("{r:02x}{g:02x}{b:02x}")
}

/// Builds the ordered label row of a project: lane labels in board order, remaining declared
/// labels, then undeclared labels used by `loops`.
///
/// Lane labels that are neither declared nor used by any loop are omitted.
pub fn label_row(
    lanes: &[FlowLane],
    declared: &[LabelFields],
    loops: &[FlowLoop],
) -> Vec<FlowLabel> {
    let mut lane_entries: Vec<(String, String)> = Vec::new();
    for lane in lanes {
        for source in &lane.sources {
            if let FlowLaneSource::Label(label) = source {
                lane_entries.push((label.clone(), lane.name.clone()));
            }
        }
    }

    let mut used: Vec<String> = Vec::new();
    for flow in loops {
        used.extend(flow.label.iter().cloned());
        for moment in rows(flow, None) {
            used.extend(moment.change.add);
        }
        for effect in github_label_effects(flow) {
            used.extend(
                effect
                    .change
                    .add
                    .into_iter()
                    .chain(effect.change.remove)
                    .filter(|name| !name.contains("{{")),
            );
        }
    }

    let mut ordered_names: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let candidates = lane_entries
        .iter()
        .map(|(label, _)| label.as_str())
        .chain(declared.iter().map(|label| label.name.as_str()))
        .chain(used.iter().map(String::as_str));

    for name in candidates {
        let key = canonical_label_name(name);
        if seen.insert(key) {
            ordered_names.push(name.to_owned());
        }
    }

    let kept_names: Vec<String> = ordered_names
        .into_iter()
        .filter(|name| {
            declared.iter().any(|label| same_label(&label.name, name))
                || includes_label(&used, name)
        })
        .collect();

    kept_names
        .into_iter()
        .enumerate()
        .map(|(idx, name)| {
            let decl = declared.iter().find(|entry| same_label(&entry.name, &name));
            let color = decl.and_then(|entry| entry.color.clone());
            let accent_hex = color
                .clone()
                .unwrap_or_else(|| ACCENT_PALETTE[idx % ACCENT_PALETTE.len()].to_owned());
            let lifted_hex = label_text_color_hex(&accent_hex);
            let lane = lane_entries
                .iter()
                .find(|(label, _)| same_label(label, &name))
                .map(|(_, lane_name)| lane_name.clone());
            let items = label_items(&name, loops);
            let note = label_note(&name, loops);
            FlowLabel {
                name,
                color,
                description: decl.and_then(|entry| entry.description.clone()),
                declared: decl.is_some(),
                accent_hex,
                lifted_hex,
                lane,
                items,
                note,
            }
        })
        .collect()
}

/// Summarizes how `loops` start on, skip, add, or remove `name` (including `github.labels`
/// entries inside `effects`).
pub fn label_usage(name: &str, loops: &[FlowLoop]) -> LabelUsage {
    let mut starts = Vec::new();
    let mut skips = Vec::new();
    let mut adds = Vec::new();
    let mut removes = Vec::new();
    let mut effect_adds = Vec::new();
    let mut effect_removes = Vec::new();

    for flow in loops {
        if includes_label(&flow.label, name) {
            starts.push(flow.id.clone());
        }
        if includes_label(&flow.without, name) {
            skips.push(flow.id.clone());
        }
        for moment in moments(flow) {
            if includes_label(&moment.change.add, name) {
                adds.push(LabelMomentUse {
                    loop_id: flow.id.clone(),
                    moment: moment.clone(),
                });
            }
            if includes_label(&moment.change.remove, name) {
                removes.push(LabelMomentUse {
                    loop_id: flow.id.clone(),
                    moment,
                });
            }
        }
        for effect in github_label_effects(flow) {
            if includes_label(&effect.change.add, name) {
                effect_adds.push(LabelEffectUse {
                    loop_id: flow.id.clone(),
                    on: effect.on.clone(),
                    change: effect.change.clone(),
                });
            }
            if includes_label(&effect.change.remove, name) {
                effect_removes.push(LabelEffectUse {
                    loop_id: flow.id.clone(),
                    on: effect.on,
                    change: effect.change,
                });
            }
        }
    }

    LabelUsage {
        starts,
        skips,
        adds,
        removes,
        effect_adds,
        effect_removes,
    }
}

/// Returns unique loop IDs referenced by `usage`, preserving discovery order.
pub fn usage_loops(usage: &LabelUsage) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let iter = usage
        .starts
        .iter()
        .chain(usage.skips.iter())
        .chain(usage.adds.iter().map(|u| &u.loop_id))
        .chain(usage.removes.iter().map(|u| &u.loop_id))
        .chain(usage.effect_adds.iter().map(|u| &u.loop_id))
        .chain(usage.effect_removes.iter().map(|u| &u.loop_id));
    for id in iter {
        if seen.insert(id.clone()) {
            out.push(id.clone());
        }
    }
    out
}

/// Returns the status note for label `name`, or `None` when loops add or remove it.
pub fn label_note(name: &str, loops: &[FlowLoop]) -> Option<LabelNote> {
    let mut added = false;
    let mut removed = false;
    let mut started = false;

    for flow in loops {
        if includes_label(&flow.label, name) {
            started = true;
        }
        for moment in rows(flow, None) {
            if includes_label(&moment.change.add, name) {
                added = true;
            }
            if includes_label(&moment.change.remove, name) {
                removed = true;
            }
        }
        for effect in github_label_effects(flow) {
            if includes_label(&effect.change.add, name) {
                added = true;
            }
            if includes_label(&effect.change.remove, name) {
                removed = true;
            }
        }
    }

    if added {
        None
    } else if started {
        Some(LabelNote::ByHand)
    } else if removed {
        None
    } else {
        Some(LabelNote::Unused)
    }
}

/// Returns the item streams (`Issue`, `Pr`) that carry `name`, with `Issue` before `Pr`.
pub fn label_items(name: &str, loops: &[FlowLoop]) -> Vec<FlowStream> {
    let mut has_issue = false;
    let mut has_pr = false;

    for flow in loops {
        if includes_label(&flow.label, name) {
            match flow.stream {
                FlowStream::Issue => has_issue = true,
                FlowStream::Pr => has_pr = true,
                FlowStream::Schedule | FlowStream::Plugin(_) => {}
            }
        }
        for moment in moments(flow) {
            if includes_label(&moment.change.add, name)
                || includes_label(&moment.change.remove, name)
            {
                match moment.item_stream(flow.stream.clone()) {
                    FlowStream::Issue => has_issue = true,
                    FlowStream::Pr => has_pr = true,
                    FlowStream::Schedule | FlowStream::Plugin(_) => {}
                }
            }
        }
        for effect in github_label_effects(flow) {
            if includes_label(&effect.change.add, name)
                || includes_label(&effect.change.remove, name)
            {
                let stream = if effect.target.as_deref() == Some("pull_request") {
                    FlowStream::Pr
                } else {
                    flow.stream.clone()
                };
                match stream {
                    FlowStream::Issue => has_issue = true,
                    FlowStream::Pr => has_pr = true,
                    FlowStream::Schedule | FlowStream::Plugin(_) => {}
                }
            }
        }
    }

    let mut out = Vec::new();
    if has_issue {
        out.push(FlowStream::Issue);
    }
    if has_pr {
        out.push(FlowStream::Pr);
    }
    out
}

fn home_index(row: &[FlowLabel], flow: &FlowLoop) -> Option<usize> {
    row.iter()
        .position(|label| includes_label(&flow.label, &label.name))
}

/// Returns the start labels of `flow` other than the home label it sits beneath.
pub fn other_start_labels(row: &[FlowLabel], flow: &FlowLoop) -> Vec<String> {
    let home_name = home_index(row, flow).map(|idx| row[idx].name.as_str());
    flow.label
        .iter()
        .filter(|label| home_name.is_none_or(|home| !same_label(label, home)))
        .cloned()
        .collect()
}

/// Returns the visible rows of `flow` when `open_row` identifies an expanded row editor.
pub fn node_rows(flow: &FlowLoop, open_row: Option<(&str, &MomentRef)>) -> Vec<Moment> {
    let open = open_row.and_then(|(loop_id, moment)| (loop_id == flow.id).then_some(moment));
    rows(flow, open)
}

/// Builds the layout engine inputs for `loops` relative to the label column `row`.
pub fn layout_loops(
    row: &[FlowLabel],
    loops: &[FlowLoop],
    open_row: Option<(&str, &MomentRef)>,
) -> Vec<LayoutLoopInput> {
    loops
        .iter()
        .map(|flow| {
            let starts = row
                .iter()
                .enumerate()
                .filter_map(|(index, entry)| {
                    flow.label
                        .iter()
                        .find(|own| same_label(own, &entry.name))
                        .map(|own| LayoutStartInput {
                            id: start_id(&flow.id, own),
                            label: index,
                        })
                })
                .collect();

            let chip_lines = usize::from(!other_start_labels(row, flow).is_empty())
                + usize::from(!flow.without.is_empty());

            let visible_rows = node_rows(flow, open_row)
                .into_iter()
                .map(|moment| {
                    let lines = moment
                        .change
                        .add
                        .iter()
                        .filter_map(|label| {
                            row.iter()
                                .position(|entry| same_label(&entry.name, label))
                                .map(|target| LayoutLineInput {
                                    id: line_id(&flow.id, &moment.id, label),
                                    target,
                                })
                        })
                        .collect();
                    LayoutRowInput {
                        id: moment.id,
                        moment: moment.kind,
                        lines,
                    }
                })
                .collect();

            LayoutLoopInput {
                id: flow.id.clone(),
                starts,
                chip_lines,
                rows: visible_rows,
            }
        })
        .collect()
}

/// Returns all loaded loops in `configuration` belonging to `project_id`.
pub fn project_loops<'a>(
    configuration: &'a ConfigurationView,
    project_id: &str,
) -> Vec<&'a LoopFileView> {
    let prefix = format!("{project_id}/");
    configuration
        .loops
        .iter()
        .filter(|lp| lp.name.starts_with(&prefix))
        .collect()
}

/// Returns all quarantined loops in `configuration` belonging to `project_id`.
pub fn project_quarantined<'a>(
    configuration: &'a ConfigurationView,
    project_id: &str,
) -> Vec<&'a QuarantinedLoopView> {
    let project_prefix = format!("projects/{project_id}/");
    let legacy_prefix = format!("loops/{project_id}/");
    configuration
        .quarantined_loops
        .iter()
        .filter(|lp| lp.file.starts_with(&project_prefix) || lp.file.starts_with(&legacy_prefix))
        .collect()
}
