//! Core data model for the Loops Flow Canvas and Loop Editor.

pub(crate) mod codec;
mod effects;
mod trigger;

pub use codec::{encode_option, read_flow_loop, write_flow_loop, write_flow_loop_labels};
pub use effects::{EffectTarget, FlowRow, LabelEffect, is_on_canvas, label_effects, rows};

use serde_json::{Value, json};

use crate::api::types::{ConfigProblem, ConfigurationCapabilitiesView, StreamCapabilityView};

/// Built-in stream semantics or a plugin stream identified by its registered name.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum FlowStream {
    Issue,
    Pr,
    Schedule,
    Plugin(String),
}

impl FlowStream {
    /// Returns the legacy short wire string used in `trigger.on` and `LoopFileView.stream`.
    pub fn as_wire(&self) -> &str {
        match self {
            Self::Issue => "issue",
            Self::Pr => "pr",
            Self::Schedule => "schedule",
            Self::Plugin(name) => name,
        }
    }

    /// Returns the plugin-namespaced wire string used by `@usine/server` after #1648.
    pub fn as_namespaced_wire(&self) -> &str {
        match self {
            Self::Issue => "github.issue",
            Self::Pr => "github.pr",
            Self::Schedule => "schedule",
            Self::Plugin(name) => name,
        }
    }

    pub fn capability<'a>(
        &self,
        capabilities: &'a ConfigurationCapabilitiesView,
    ) -> Option<&'a StreamCapabilityView> {
        capabilities
            .stream(self.as_namespaced_wire())
            .or_else(|| capabilities.stream(self.as_wire()))
    }

    /// Resolves the wire string to emit when updating an existing loop whose stored `trigger.on`
    /// was `existing`, preserving plugin-namespaced vs legacy conventions.
    pub fn wire_for_existing(&self, existing: Option<&str>) -> String {
        if let Some(prev) = existing {
            if Self::from_wire(prev).as_ref() == Some(self) {
                return prev.to_owned();
            }
            // Schedule has no namespace. Switching away from it still needs a registered name.
            if !matches!(prev, "issue" | "pr" | "pull-request") {
                return self.as_namespaced_wire().to_owned();
            }
        }
        self.as_wire().to_owned()
    }

    /// Parses a wire stream string (either plugin-namespaced or legacy) into a [`FlowStream`].
    pub fn from_wire(raw: &str) -> Option<Self> {
        match raw {
            "issue" | "github.issue" => Some(Self::Issue),
            "pr" | "pull-request" | "github.pr" | "github.pull-request" => Some(Self::Pr),
            "schedule" | "schedule.cron" => Some(Self::Schedule),
            name if !name.trim().is_empty() => Some(Self::Plugin(name.to_owned())),
            _ => None,
        }
    }

    /// Returns the name of the plugin that has this stream: the first segment of the stream's name.
    pub fn plugin(&self) -> &str {
        let name = self.as_namespaced_wire();
        name.split_once('.').map_or(name, |(plugin, _)| plugin)
    }

    /// Returns whether this stream operates on GitHub issues or pull requests.
    pub fn is_item_stream(&self) -> bool {
        matches!(self, Self::Issue | Self::Pr)
    }
}

/// Returns a loop's name without its `<project>/` prefix.
pub fn short_name(loop_id: &str) -> &str {
    loop_id
        .split_once('/')
        .map(|(_, rest)| rest)
        .unwrap_or(loop_id)
}

/// Labels added to and removed from an item at one loop moment.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LabelChange {
    pub add: Vec<String>,
    pub remove: Vec<String>,
}

impl LabelChange {
    /// Returns `true` when neither `add` nor `remove` contains any labels.
    pub fn is_empty(&self) -> bool {
        self.add.is_empty() && self.remove.is_empty()
    }
}

/// One named successful outcome of a loop and its declared label changes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlowOutcome {
    pub(crate) extra: serde_json::Map<String, Value>,
    pub charge: Option<bool>,
    pub name: String,
    pub when: String,
    pub add: Vec<String>,
    pub remove: Vec<String>,
}

impl FlowOutcome {
    /// Extracts the [`LabelChange`] applied when a run finishes with this outcome.
    pub fn change(&self) -> LabelChange {
        LabelChange {
            add: self.add.clone(),
            remove: self.remove.clone(),
        }
    }
}

/// CI policy configured on a loop.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlowCi {
    pub fix_loop: String,
    pub timeout_seconds: u64,
}

/// Label changes declared on a loop across attempt start, outcomes, CI pass, question, and blocker.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FlowLabels {
    pub on_start: Option<LabelChange>,
    pub on_question: Option<LabelChange>,
    pub on_blocked: Option<LabelChange>,
    /// Present when the loop declares `labels.onGreen` (which coincides with a CI policy).
    pub on_green: Option<LabelChange>,
    /// Pull-request label changes inside `labels.onGreen.pullRequest` on issue loops.
    pub on_green_pr: Option<LabelChange>,
    pub outcomes: Vec<FlowOutcome>,
}

impl FlowLabels {
    /// Returns `true` when no moment or outcome is declared.
    pub fn is_empty(&self) -> bool {
        self.on_start.is_none()
            && self.on_question.is_none()
            && self.on_blocked.is_none()
            && self.on_green.is_none()
            && self.on_green_pr.is_none()
            && self.outcomes.is_empty()
    }
}

/// Repository or registry tag selector narrowing which project repositories a loop targets.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FlowSelector {
    pub repos: Option<Vec<String>>,
    pub tags: Option<Vec<String>>,
}

impl FlowSelector {
    /// Returns `true` when neither `repos` nor `tags` has entries.
    pub fn is_empty(&self) -> bool {
        let no_repos = self.repos.as_ref().is_none_or(Vec::is_empty);
        let no_tags = self.tags.as_ref().is_none_or(Vec::is_empty);
        no_repos && no_tags
    }
}

/// Complete editable representation of a loop entity, preserving unknown raw JSON keys on round-trip.
#[derive(Clone, Debug, PartialEq)]
pub struct FlowLoop {
    pub id: String,
    pub short_name: String,
    pub stream: FlowStream,
    pub item: Option<String>,
    pub label: Vec<String>,
    pub without: Vec<String>,
    pub condition: Option<String>,
    pub backfill: Option<bool>,
    pub cron: Option<String>,
    pub time_zone: Option<String>,
    pub selector: Option<FlowSelector>,
    pub approval: String,
    pub max_cycles: u64,
    pub ci: Option<FlowCi>,
    pub check: Option<String>,
    pub labels: Option<FlowLabels>,
    /// Whether the stored loop JSON declares a top-level `outcomes` map (mutually exclusive with
    /// `labels.outcomes`).
    pub has_top_level_outcomes: bool,
    pub permissions: String,
    pub priority: Option<Value>,
    pub step: String,
    pub agent: String,
    pub workers: Option<Vec<String>>,
    pub body: String,
    /// Original form JSON value used to preserve unknown fields during round-trip writes.
    pub raw: Value,
}

/// Identifies a loop moment when addressing edits, canvas rows, or validation diagnostics.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum MomentRef {
    Start,
    Outcome(String),
    /// The issues that the run opened, at the outcome with this name.
    OpenedIssue(String),
    Green,
    GreenPr,
    Question,
    Blocked,
}

impl MomentRef {
    /// Returns the canonical moment identifier string used in edge IDs and row lookup.
    pub fn id(&self) -> String {
        match self {
            Self::Start => "start".to_owned(),
            Self::Outcome(name) => format!("outcome:{name}"),
            Self::OpenedIssue(name) => format!("opened-issue:{name}"),
            Self::Green => "green".to_owned(),
            Self::GreenPr => "green-pr".to_owned(),
            Self::Question => "question".to_owned(),
            Self::Blocked => "blocked".to_owned(),
        }
    }

    /// Parses a canonical moment identifier back into a [`MomentRef`].
    pub fn from_id(id: &str) -> Option<Self> {
        match id {
            "start" => Some(Self::Start),
            "green" => Some(Self::Green),
            "green-pr" => Some(Self::GreenPr),
            "question" => Some(Self::Question),
            "blocked" => Some(Self::Blocked),
            other => {
                let (kind, name) = other.split_once(':')?;
                match kind {
                    _ if name.is_empty() => None,
                    "outcome" => Some(Self::Outcome(name.to_owned())),
                    "opened-issue" => Some(Self::OpenedIssue(name.to_owned())),
                    _ => None,
                }
            }
        }
    }

    /// Returns a concise human-readable label for this moment.
    pub fn display_label(&self) -> String {
        match self {
            Self::Start => "On start".to_owned(),
            Self::Outcome(name) | Self::OpenedIssue(name) => name.clone(),
            Self::Green => "CI green".to_owned(),
            Self::GreenPr => "CI green (PR)".to_owned(),
            Self::Question => "On question".to_owned(),
            Self::Blocked => "On blocked".to_owned(),
        }
    }
}

/// A moment at which usine can change labels on an item, together with its declared change.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Moment {
    pub kind: MomentRef,
    pub id: String,
    pub outcome: Option<FlowOutcome>,
    pub change: LabelChange,
}

impl Moment {
    /// Returns `true` when this moment adds or removes at least one label.
    pub fn changes_labels(&self) -> bool {
        !self.change.is_empty()
    }

    /// Returns which item stream (`issue` or `pr`) receives this moment's label changes.
    pub fn item_stream(&self, loop_stream: FlowStream) -> FlowStream {
        match self.kind {
            MomentRef::GreenPr => FlowStream::Pr,
            MomentRef::OpenedIssue(_) => FlowStream::Issue,
            _ => loop_stream,
        }
    }
}

/// Where a validation diagnostic belongs in the loop editor and Flow view.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum ProblemPlace {
    Field(String),
    Moment(MomentRef),
    General,
}

/// A line from a loop's moment row to a label added at that moment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlowLine {
    pub id: String,
    pub loop_id: String,
    pub moment: MomentRef,
    pub moment_id: String,
    pub label: String,
}

/// A start connector from a trigger label into a loop.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlowStart {
    pub id: String,
    pub loop_id: String,
    pub label: String,
}

/// Builds the canonical identifier for an add-label edge.
pub fn line_id(loop_id: &str, moment_id: &str, label: &str) -> String {
    format!("{loop_id}|{moment_id}|{label}")
}

/// Builds the canonical identifier for a trigger start connector edge.
pub fn start_id(loop_id: &str, label: &str) -> String {
    format!("{loop_id}|trigger|{label}")
}

/// Returns every moment at which the `labels` block of `flow` can change labels, in Flow canvas order:
/// start, declared outcomes, CI green (plus PR green for issue loops), question, and blocked.
pub fn moments(flow: &FlowLoop) -> Vec<Moment> {
    let labels = flow.labels.as_ref();
    let mut out = Vec::new();

    out.push(Moment {
        kind: MomentRef::Start,
        id: MomentRef::Start.id(),
        outcome: None,
        change: labels.and_then(|l| l.on_start.clone()).unwrap_or_default(),
    });

    if let Some(labels) = labels {
        for outcome in &labels.outcomes {
            let kind = MomentRef::Outcome(outcome.name.clone());
            out.push(Moment {
                id: kind.id(),
                kind,
                change: outcome.change(),
                outcome: Some(outcome.clone()),
            });
        }
        if let Some(green) = &labels.on_green {
            out.push(Moment {
                kind: MomentRef::Green,
                id: MomentRef::Green.id(),
                outcome: None,
                change: green.clone(),
            });
            if flow.stream == FlowStream::Issue {
                out.push(Moment {
                    kind: MomentRef::GreenPr,
                    id: MomentRef::GreenPr.id(),
                    outcome: None,
                    change: labels.on_green_pr.clone().unwrap_or_default(),
                });
            }
        }
    }

    out.push(Moment {
        kind: MomentRef::Question,
        id: MomentRef::Question.id(),
        outcome: None,
        change: labels
            .and_then(|l| l.on_question.clone())
            .unwrap_or_default(),
    });

    out.push(Moment {
        kind: MomentRef::Blocked,
        id: MomentRef::Blocked.id(),
        outcome: None,
        change: labels
            .and_then(|l| l.on_blocked.clone())
            .unwrap_or_default(),
    });

    out
}

/// Maps a validation problem to the loop drawer field, moment row, or general loop banner.
pub fn problem_place(problem: &ConfigProblem) -> ProblemPlace {
    problem_place_for_path(&problem.path)
}

/// Maps a raw JSON validation path to the loop drawer field, moment row, or general loop banner.
pub fn problem_place_for_path(path: &[Value]) -> ProblemPlace {
    let seg_str = |idx: usize| -> Option<String> {
        path.get(idx).map(|v| match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        })
    };

    let Some(field) = seg_str(0) else {
        return ProblemPlace::General;
    };

    if field == "trigger" {
        return if seg_str(1).as_deref() == Some("if") {
            ProblemPlace::Field("condition".to_owned())
        } else {
            ProblemPlace::Field("trigger".to_owned())
        };
    }

    if field != "labels" {
        return match field.as_str() {
            "agent" => ProblemPlace::Field("agent".to_owned()),
            "body" => ProblemPlace::Field("prompt".to_owned()),
            "item" => ProblemPlace::Field("item".to_owned()),
            "approval" => ProblemPlace::Field("approval".to_owned()),
            "ci" => ProblemPlace::Field("ci".to_owned()),
            "maxCycles" => ProblemPlace::Field("cycles".to_owned()),
            "permissions" => ProblemPlace::Field("permissions".to_owned()),
            "check" => ProblemPlace::Field("check".to_owned()),
            "step" => ProblemPlace::Field("step".to_owned()),
            "priority" => ProblemPlace::Field("priority".to_owned()),
            _ => ProblemPlace::General,
        };
    }

    let offset = if seg_str(1).as_deref() == Some("value") {
        2
    } else {
        1
    };
    let key = seg_str(offset);
    let name = seg_str(offset + 1);
    match key.as_deref() {
        Some("onStart") => ProblemPlace::Moment(MomentRef::Start),
        Some("onQuestion") => ProblemPlace::Moment(MomentRef::Question),
        Some("onBlocked") => ProblemPlace::Moment(MomentRef::Blocked),
        Some("onGreen") => {
            if name.as_deref() == Some("pullRequest") {
                ProblemPlace::Moment(MomentRef::GreenPr)
            } else {
                ProblemPlace::Moment(MomentRef::Green)
            }
        }
        Some("outcomes") => match name {
            Some(outcome_name) if !outcome_name.is_empty() => {
                ProblemPlace::Moment(MomentRef::Outcome(outcome_name))
            }
            _ => ProblemPlace::General,
        },
        _ => ProblemPlace::General,
    }
}

/// Returns one [`FlowLine`] for every label added by `loops`, in loop, moment, and declaration order.
pub fn lines(loops: &[FlowLoop]) -> Vec<FlowLine> {
    let mut out = Vec::new();
    for flow in loops {
        for FlowRow { moment, .. } in rows(flow, None) {
            for label in &moment.change.add {
                out.push(FlowLine {
                    id: line_id(&flow.id, &moment.id, label),
                    loop_id: flow.id.clone(),
                    moment: moment.kind.clone(),
                    moment_id: moment.id.clone(),
                    label: label.clone(),
                });
            }
        }
    }
    out
}

/// Returns one [`FlowStart`] connector for every start label declared on `loops`.
pub fn starts(loops: &[FlowLoop]) -> Vec<FlowStart> {
    let mut out = Vec::new();
    for flow in loops {
        for label in &flow.label {
            out.push(FlowStart {
                id: start_id(&flow.id, label),
                loop_id: flow.id.clone(),
                label: label.clone(),
            });
        }
    }
    out
}

/// Builds the default form JSON for a newly created loop, matching `entityTemplate("loop", ...)`.
pub fn new_loop_template(project: &str, short_name_str: &str, agent: &str) -> Value {
    new_loop_template_on(project, short_name_str, agent, FlowStream::Issue.as_wire())
}

/// Builds the default form JSON for a newly created loop targeting the specified wire `stream_on`
/// (e.g. `"github.issue"` on plugin-stream servers or `"issue"` on legacy servers).
pub fn new_loop_template_on(
    project: &str,
    short_name_str: &str,
    agent: &str,
    stream_on: &str,
) -> Value {
    let full_name = if short_name_str.contains('/') {
        short_name_str.to_owned()
    } else {
        format!("{project}/{short_name_str}")
    };
    json!({
        "name": full_name,
        "trigger": {
            "on": stream_on,
            "if": "item.state == \"OPEN\" && item.labels.nodes.exists(label, label.name == \"ready-for-agent\")"
        },
        "selector": { "_tag": "None" },
        "approval": "none",
        "maxCycles": 3,
        "ci": { "_tag": "None" },
        "check": { "_tag": "None" },
        "labels": { "_tag": "None" },
        "permissions": "write",
        "priority": { "_tag": "None" },
        "step": "run",
        "agent": agent,
        "body": "Complete issue #{{ item.number }}: {{ item.title }}.\n"
    })
}
