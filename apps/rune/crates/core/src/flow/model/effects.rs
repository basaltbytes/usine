//! The label changes that a loop declares as `github.labels` entries of `effects`, and the rows of
//! the Flow canvas that they add to those of its `labels` block.

use serde_json::Value;

use super::{FlowLoop, FlowStream, LabelChange, Moment, MomentRef, moments};
use crate::flow::graph::includes_label;

/// What a `github.labels` effect changes the labels of.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EffectTarget {
    /// The item that started the run.
    Item,
    /// The pull request of an issue loop's run.
    PullRequest,
    /// Each issue that the run opened.
    OpenedIssue,
}

/// One `github.labels` entry of a loop's `effects`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LabelEffect {
    /// The moments as declared, such as `ci_green` or `outcome.passed`.
    pub on: Vec<String>,
    pub target: EffectTarget,
    /// The declared labels, which can be none.
    pub change: LabelChange,
}

impl LabelEffect {
    /// Returns `true` when this effect adds or removes at least one label.
    pub fn changes_labels(&self) -> bool {
        !self.change.is_empty()
    }

    /// Returns the stream of the items whose labels this effect of `flow` changes.
    pub fn item_stream(&self, flow: &FlowLoop) -> FlowStream {
        match self.target {
            EffectTarget::Item => flow.stream.clone(),
            EffectTarget::PullRequest => FlowStream::Pr,
            EffectTarget::OpenedIssue => FlowStream::Issue,
        }
    }

    /// Returns the canvas row of this effect at the declared moment `on`, or `None` for a moment
    /// without a row, such as `succeeded` or `outcome`.
    pub fn row(&self, on: &str) -> Option<MomentRef> {
        match (on, self.target) {
            ("start", _) => Some(MomentRef::Start),
            ("question", _) => Some(MomentRef::Question),
            ("blocked", _) => Some(MomentRef::Blocked),
            ("ci_green", EffectTarget::PullRequest) => Some(MomentRef::GreenPr),
            ("ci_green", _) => Some(MomentRef::Green),
            _ => {
                let name = on.strip_prefix("outcome.")?.to_owned();
                Some(if self.target == EffectTarget::OpenedIssue {
                    MomentRef::OpenedIssue(name)
                } else {
                    MomentRef::Outcome(name)
                })
            }
        }
    }
}

/// Returns every `github.labels` effect that `flow` declares, also one without labels.
pub fn label_effects(flow: &FlowLoop) -> Vec<LabelEffect> {
    let entries = flow.raw.get("effects").and_then(Value::as_array);
    entries
        .into_iter()
        .flatten()
        .filter_map(read_label_effect)
        .collect()
}

fn read_label_effect(entry: &Value) -> Option<LabelEffect> {
    if entry.get("use")?.as_str()? != "github.labels" {
        return None;
    }
    let with = entry.get("with")?;
    let change = LabelChange {
        add: strings(with.get("add")),
        remove: strings(with.get("remove")),
    };
    let target = match with.get("target").and_then(Value::as_str) {
        Some("pull_request") => EffectTarget::PullRequest,
        Some("opened_issue") => EffectTarget::OpenedIssue,
        _ => EffectTarget::Item,
    };
    Some(LabelEffect {
        on: strings(entry.get("on")),
        target,
        change,
    })
}

fn strings(value: Option<&Value>) -> Vec<String> {
    let entries = value.and_then(Value::as_array).into_iter().flatten();
    entries
        .filter_map(Value::as_str)
        .map(ToOwned::to_owned)
        .collect()
}

/// Returns whether the canvas has a node for `flow`: it starts on a label, or changes one.
pub fn is_on_canvas(flow: &FlowLoop) -> bool {
    !flow.label.is_empty()
        || moments(flow).iter().any(Moment::changes_labels)
        || label_effects(flow).iter().any(LabelEffect::changes_labels)
}

/// One row of a loop's node on the canvas.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlowRow {
    /// The moment, with the changes of the `labels` block and of the effects together.
    pub moment: Moment,
    /// Whether the row's editor can open. It edits the `labels` block, so a row that only effects
    /// fill has none.
    pub editable: bool,
}

/// Returns the visible rows of `flow`'s node: moments that change at least one label, plus
/// `open_moment` when its inline editor is open.
pub fn rows(flow: &FlowLoop, open_moment: Option<&MomentRef>) -> Vec<FlowRow> {
    let mut out: Vec<FlowRow> = moments(flow)
        .into_iter()
        .map(|moment| FlowRow {
            editable: moment.changes_labels() || open_moment == Some(&moment.kind),
            moment,
        })
        .collect();
    for effect in label_effects(flow) {
        for kind in effect.on.iter().filter_map(|on| effect.row(on)) {
            let index = out
                .iter()
                .position(|row| row.moment.kind == kind)
                .unwrap_or_else(|| {
                    let index = insertion_index(&out, &kind);
                    out.insert(
                        index,
                        FlowRow {
                            moment: Moment {
                                id: kind.id(),
                                kind,
                                outcome: None,
                                change: LabelChange::default(),
                            },
                            editable: false,
                        },
                    );
                    index
                });
            let change = &mut out[index].moment.change;
            extend(&mut change.add, &effect.change.add);
            extend(&mut change.remove, &effect.change.remove);
        }
    }
    out.retain(|row| row.editable || row.moment.changes_labels());
    out
}

/// Returns where a row for `kind` goes in `rows`, which are in canvas order. The opened issues of an
/// outcome come after the outcome itself.
fn insertion_index(rows: &[FlowRow], kind: &MomentRef) -> usize {
    if let MomentRef::OpenedIssue(name) = kind {
        let outcome = MomentRef::Outcome(name.clone());
        if let Some(index) = rows.iter().position(|row| row.moment.kind == outcome) {
            return index + 1;
        }
    }
    if let MomentRef::Outcome(name) = kind {
        let opened = MomentRef::OpenedIssue(name.clone());
        if let Some(index) = rows.iter().position(|row| row.moment.kind == opened) {
            return index;
        }
    }
    let rank = canvas_rank(kind);
    rows.iter()
        .position(|row| canvas_rank(&row.moment.kind) > rank)
        .unwrap_or(rows.len())
}

fn canvas_rank(kind: &MomentRef) -> u8 {
    match kind {
        MomentRef::Start => 0,
        MomentRef::Outcome(_) | MomentRef::OpenedIssue(_) => 1,
        MomentRef::Green => 2,
        MomentRef::GreenPr => 3,
        MomentRef::Question => 4,
        MomentRef::Blocked => 5,
    }
}

fn extend(names: &mut Vec<String>, more: &[String]) {
    for name in more {
        if !includes_label(names, name) {
            names.push(name.clone());
        }
    }
}
