//! Pure loop label and outcome editing operations for the Flow view.

use serde_json::Value;

use crate::flow::graph::{includes_label, same_label};
use crate::flow::model::{FlowLabels, FlowLoop, FlowOutcome, FlowStream, LabelChange, MomentRef};

/// Which list of a loop's trigger a label edit targets.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TriggerLabelKey {
    Label,
    Without,
}

/// Which list of a loop moment's label change an edit targets.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MomentLabelKey {
    Add,
    Remove,
}

/// Identifies a label list on a loop that the Flow view can edit.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum LabelSlot {
    Trigger(TriggerLabelKey),
    Moment {
        moment: MomentRef,
        key: MomentLabelKey,
    },
}

/// Validated outcome name and description parsed from an outcome editor form.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedOutcome {
    pub name: String,
    pub when: String,
}

/// Validation failure returned by [`parse_outcome`] or [`outcome_edits`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum OutcomeProblem {
    Name,
    Taken,
    When,
}

/// One atomic label or outcome edit applied to a [`FlowLoop`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LoopEdit {
    AddLabel {
        slot: LabelSlot,
        label: String,
    },
    RemoveLabel {
        slot: LabelSlot,
        label: String,
    },
    AddOutcome {
        name: String,
        when: String,
    },
    RenameOutcome {
        name: String,
        to: String,
    },
    DescribeOutcome {
        name: String,
        when: String,
    },
    RemoveOutcome {
        name: String,
    },
    /// Renames `from` to `to` across trigger lists and every declared label change.
    RenameLabel {
        from: String,
        to: String,
    },
}

/// Constructs an [`LoopEdit::AddLabel`] when `present` is `true`, else [`LoopEdit::RemoveLabel`].
pub fn label_edit(slot: LabelSlot, label: impl Into<String>, present: bool) -> LoopEdit {
    if present {
        LoopEdit::AddLabel {
            slot,
            label: label.into(),
        }
    } else {
        LoopEdit::RemoveLabel {
            slot,
            label: label.into(),
        }
    }
}

/// Applies `edit` to `flow` and returns the updated [`FlowLoop`].
///
/// Disallowed edits (for example targeting a missing moment or colliding with an existing outcome
/// name) return `flow` unchanged. Adding a label to one side of a disjoint pair (`label`/`without`
/// or `add`/`remove`) automatically removes it from the opposite list.
pub fn apply_edit(flow: &FlowLoop, edit: &LoopEdit) -> FlowLoop {
    if takes_existing_outcome_name(flow, edit) {
        return flow.clone();
    }
    match edit {
        LoopEdit::AddLabel { slot, label } => set_label(flow, slot, label, true),
        LoopEdit::RemoveLabel { slot, label } => set_label(flow, slot, label, false),
        LoopEdit::AddOutcome { name, when } => {
            let mut next = flow.clone();
            let labels = next.labels.get_or_insert_with(FlowLabels::default);
            labels.outcomes.push(FlowOutcome {
                extra: Default::default(),
                charge: None,
                name: name.clone(),
                when: when.clone(),
                add: Vec::new(),
                remove: Vec::new(),
            });
            next
        }
        LoopEdit::RenameOutcome { name, to } => update_outcome(flow, name, |outcome| {
            outcome.name = to.clone();
        }),
        LoopEdit::DescribeOutcome { name, when } => update_outcome(flow, name, |outcome| {
            outcome.when = when.clone();
        }),
        LoopEdit::RemoveOutcome { name } => {
            let mut next = flow.clone();
            let labels = next.labels.get_or_insert_with(FlowLabels::default);
            labels.outcomes.retain(|outcome| outcome.name != *name);
            next
        }
        LoopEdit::RenameLabel { from, to } => rename_label(flow, from, to),
    }
}

/// Returns whether `flow` may declare named outcomes under `labels.outcomes`.
///
/// Issue loops with a CI policy and loops that already declare top-level `outcomes` cannot add
/// `labels.outcomes`.
pub fn can_declare_outcomes(flow: &FlowLoop) -> bool {
    !flow.has_top_level_outcomes
        && (flow.stream == FlowStream::Pr
            || flow
                .labels
                .as_ref()
                .and_then(|l| l.on_green.as_ref())
                .is_none())
}

/// Returns whether removing one start label leaves `flow` with a valid non-empty trigger.
pub fn can_remove_start_label(flow: &FlowLoop) -> bool {
    flow.condition.is_some() || flow.label.len() > 1
}

/// Returns the labels from `declared` that do not appear in any slice of `taken` (case-insensitive).
pub fn label_choices(declared: &[String], taken: &[&[String]]) -> Vec<String> {
    declared
        .iter()
        .filter(|name| !taken.iter().any(|list| includes_label(list, name)))
        .cloned()
        .collect()
}

/// Returns whether `name` is a valid kebab-case outcome name matching `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`.
pub fn is_valid_outcome_name(name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    name.split('-').all(|seg| {
        !seg.is_empty()
            && seg
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    })
}

/// Validates and trims an outcome draft against `flow`, rejecting invalid names, collisions, and
/// blank descriptions.
pub fn parse_outcome(
    flow: &FlowLoop,
    name: &str,
    when: &str,
    current: Option<&str>,
) -> Result<ParsedOutcome, OutcomeProblem> {
    let trimmed_name = name.trim();
    if !is_valid_outcome_name(trimmed_name) {
        return Err(OutcomeProblem::Name);
    }
    if current != Some(trimmed_name) && has_outcome(flow, trimmed_name) {
        return Err(OutcomeProblem::Taken);
    }
    let trimmed_when = when.trim();
    if trimmed_when.is_empty() {
        return Err(OutcomeProblem::When);
    }
    Ok(ParsedOutcome {
        name: trimmed_name.to_owned(),
        when: trimmed_when.to_owned(),
    })
}

/// Computes the minimal [`LoopEdit`] list needed to save an outcome editor draft.
pub fn outcome_edits(
    flow: &FlowLoop,
    name: &str,
    when: &str,
    current: Option<&FlowOutcome>,
) -> Result<Vec<LoopEdit>, OutcomeProblem> {
    let parsed = parse_outcome(flow, name, when, current.map(|c| c.name.as_str()))?;
    let Some(existing) = current else {
        return Ok(vec![LoopEdit::AddOutcome {
            name: parsed.name,
            when: parsed.when,
        }]);
    };
    let mut edits = Vec::new();
    if parsed.name != existing.name {
        edits.push(LoopEdit::RenameOutcome {
            name: existing.name.clone(),
            to: parsed.name.clone(),
        });
    }
    if parsed.when != existing.when.trim() {
        edits.push(LoopEdit::DescribeOutcome {
            name: parsed.name,
            when: parsed.when,
        });
    }
    Ok(edits)
}

fn has_outcome(flow: &FlowLoop, name: &str) -> bool {
    flow.labels
        .as_ref()
        .is_some_and(|labels| labels.outcomes.iter().any(|o| o.name == name))
}

fn takes_existing_outcome_name(flow: &FlowLoop, edit: &LoopEdit) -> bool {
    let target = match edit {
        LoopEdit::AddOutcome { name, .. } => Some(name.as_str()),
        LoopEdit::RenameOutcome { name, to } if to != name => Some(to.as_str()),
        _ => None,
    };
    target.is_some_and(|name| has_outcome(flow, name))
}

fn with_label(labels: &[String], label: &str) -> Vec<String> {
    if includes_label(labels, label) {
        labels.to_vec()
    } else {
        let mut next = labels.to_vec();
        next.push(label.to_owned());
        next
    }
}

fn without_label(labels: &[String], label: &str) -> Vec<String> {
    labels
        .iter()
        .filter(|other| !same_label(other, label))
        .cloned()
        .collect()
}

fn declared_change(change: LabelChange) -> Option<LabelChange> {
    (!change.is_empty()).then_some(change)
}

fn set_label(flow: &FlowLoop, slot: &LabelSlot, label: &str, present: bool) -> FlowLoop {
    let into = |list: &[String]| {
        if present {
            with_label(list, label)
        } else {
            without_label(list, label)
        }
    };
    let out_of = |list: &[String]| {
        if present {
            without_label(list, label)
        } else {
            list.to_vec()
        }
    };

    match slot {
        LabelSlot::Trigger(TriggerLabelKey::Label) => {
            let mut next = flow.clone();
            next.label = into(&flow.label);
            next.without = out_of(&flow.without);
            next
        }
        LabelSlot::Trigger(TriggerLabelKey::Without) => {
            let mut next = flow.clone();
            next.without = into(&flow.without);
            next.label = out_of(&flow.label);
            next
        }
        LabelSlot::Moment { moment, key } => update_change(flow, moment, |current| match key {
            MomentLabelKey::Add => LabelChange {
                add: into(&current.add),
                remove: out_of(&current.remove),
            },
            MomentLabelKey::Remove => LabelChange {
                add: out_of(&current.add),
                remove: into(&current.remove),
            },
        }),
    }
}

fn update_change(
    flow: &FlowLoop,
    moment: &MomentRef,
    update: impl FnOnce(&LabelChange) -> LabelChange,
) -> FlowLoop {
    let mut next = flow.clone();
    match moment {
        MomentRef::Start => {
            let labels = next.labels.get_or_insert_with(FlowLabels::default);
            let cur = labels.on_start.clone().unwrap_or_default();
            labels.on_start = declared_change(update(&cur));
        }
        MomentRef::Question => {
            let labels = next.labels.get_or_insert_with(FlowLabels::default);
            let cur = labels.on_question.clone().unwrap_or_default();
            labels.on_question = declared_change(update(&cur));
        }
        MomentRef::Blocked => {
            let labels = next.labels.get_or_insert_with(FlowLabels::default);
            let cur = labels.on_blocked.clone().unwrap_or_default();
            labels.on_blocked = declared_change(update(&cur));
        }
        MomentRef::Green => {
            let Some(labels) = next.labels.as_mut() else {
                return flow.clone();
            };
            let Some(green) = labels.on_green.as_ref() else {
                return flow.clone();
            };
            labels.on_green = Some(update(green));
        }
        MomentRef::GreenPr => {
            let Some(labels) = next.labels.as_mut() else {
                return flow.clone();
            };
            if labels.on_green.is_none() {
                return flow.clone();
            }
            let cur = labels.on_green_pr.clone().unwrap_or_default();
            labels.on_green_pr = declared_change(update(&cur));
        }
        // Only an effect changes the labels of an opened issue.
        MomentRef::OpenedIssue(_) => {}
        MomentRef::Outcome(name) => {
            let labels = next.labels.get_or_insert_with(FlowLabels::default);
            if let Some(outcome) = labels.outcomes.iter_mut().find(|o| o.name == *name) {
                let updated = update(&outcome.change());
                outcome.add = updated.add;
                outcome.remove = updated.remove;
            }
        }
    }
    next
}

fn update_outcome(flow: &FlowLoop, name: &str, update: impl FnOnce(&mut FlowOutcome)) -> FlowLoop {
    let mut next = flow.clone();
    let labels = next.labels.get_or_insert_with(FlowLabels::default);
    if let Some(outcome) = labels.outcomes.iter_mut().find(|o| o.name == name) {
        update(outcome);
    }
    next
}

fn renamed_in(labels: &[String], from: &str, to: &str) -> Vec<String> {
    if !includes_label(labels, from) {
        return labels.to_vec();
    }
    let mut out: Vec<String> = Vec::with_capacity(labels.len());
    for label in labels {
        let candidate = if same_label(label, from) {
            to
        } else {
            label.as_str()
        };
        if !includes_label(&out, candidate) {
            out.push(candidate.to_owned());
        }
    }
    out
}

fn rename_change(change: &LabelChange, from: &str, to: &str) -> LabelChange {
    LabelChange {
        add: renamed_in(&change.add, from, to),
        remove: renamed_in(&change.remove, from, to),
    }
}

fn rename_effects_in_raw(raw: &Value, from: &str, to: &str) -> Value {
    let Some(obj) = raw.as_object() else {
        return raw.clone();
    };
    let Some(effects) = obj.get("effects").and_then(Value::as_array) else {
        return raw.clone();
    };
    let mut changed = false;
    let mut next_effects = Vec::with_capacity(effects.len());
    for entry in effects {
        let Some(entry_obj) = entry.as_object() else {
            next_effects.push(entry.clone());
            continue;
        };
        let is_github_labels = entry_obj
            .get("use")
            .and_then(Value::as_str)
            .is_some_and(|use_name| use_name == "github.labels");
        if !is_github_labels {
            next_effects.push(entry.clone());
            continue;
        }
        let Some(with_obj) = entry_obj.get("with").and_then(Value::as_object) else {
            next_effects.push(entry.clone());
            continue;
        };
        let mut next_with = with_obj.clone();
        let mut entry_changed = false;
        for key in ["add", "remove"] {
            if let Some(arr) = with_obj.get(key).and_then(Value::as_array) {
                let items: Vec<String> = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect();
                if items.len() == arr.len() && includes_label(&items, from) {
                    let renamed = renamed_in(&items, from, to);
                    next_with.insert(
                        key.to_owned(),
                        Value::Array(renamed.into_iter().map(Value::String).collect()),
                    );
                    entry_changed = true;
                }
            }
        }
        if entry_changed {
            changed = true;
            let mut next_entry = entry_obj.clone();
            next_entry.insert("with".to_owned(), Value::Object(next_with));
            next_effects.push(Value::Object(next_entry));
        } else {
            next_effects.push(entry.clone());
        }
    }
    if !changed {
        return raw.clone();
    }
    let mut next_obj = obj.clone();
    next_obj.insert("effects".to_owned(), Value::Array(next_effects));
    Value::Object(next_obj)
}

fn rename_label(flow: &FlowLoop, from: &str, to: &str) -> FlowLoop {
    let mut next = flow.clone();
    next.label = renamed_in(&flow.label, from, to);
    next.without = renamed_in(&flow.without, from, to);
    if let Some(labels) = &flow.labels {
        next.labels = Some(FlowLabels {
            on_start: labels.on_start.as_ref().map(|c| rename_change(c, from, to)),
            on_question: labels
                .on_question
                .as_ref()
                .map(|c| rename_change(c, from, to)),
            on_blocked: labels
                .on_blocked
                .as_ref()
                .map(|c| rename_change(c, from, to)),
            on_green: labels.on_green.as_ref().map(|c| rename_change(c, from, to)),
            on_green_pr: labels
                .on_green_pr
                .as_ref()
                .map(|c| rename_change(c, from, to)),
            outcomes: labels
                .outcomes
                .iter()
                .map(|o| FlowOutcome {
                    add: renamed_in(&o.add, from, to),
                    remove: renamed_in(&o.remove, from, to),
                    ..o.clone()
                })
                .collect(),
        });
    }
    next.raw = rename_effects_in_raw(&flow.raw, from, to);
    next
}
