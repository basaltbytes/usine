//! Client-side draft management for the Flow canvas (loops, labels, and project lanes).

mod label;

pub use label::{
    LabelDraft, LabelNameProblem, LabelRename, color_problem, description_problem, name_problem,
};

use std::collections::BTreeMap;

use serde_json::{Map, Value};

use crate::api::types::{ConfigurationEntityCan, ConfigurationEntityView};
use crate::flow::drafts::label::{label_after_save, same_opt_fields};
use crate::flow::edits::{LoopEdit, apply_edit};
use crate::flow::graph::{LabelFields, canonical_label_name, label_usage, same_label, usage_loops};
use crate::flow::lanes::{
    FlowLane, lane_of, lanes_array_json, read_lanes, rename_lane_label, with_lane_label,
    without_lane_label,
};
use crate::flow::model::{FlowLoop, read_flow_loop};
use crate::flow::save::{EntitySaveFailure, EntitySaveResult, EntitySaveStatus};

/// Compares two JSON values for deep equality, ignoring object key insertion order.
pub fn same_json(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| same_json(x, y))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, v)| b.get(k).is_some_and(|other| same_json(v, other)))
        }
        _ => left == right,
    }
}

/// Compares two optional JSON values using [`same_json`].
pub fn same_opt_json(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(a), Some(b)) => same_json(a, b),
        _ => false,
    }
}

/// Reads a nested field at dot-separated `path` from a JSON object.
pub fn field_value<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    let mut current = value;
    for segment in path.split('.') {
        current = current.as_object()?.get(segment)?;
    }
    Some(current)
}

/// Returns a copy of `value` with dot-separated `path` set to `next`, or removed when `None`.
pub fn with_field(value: &Value, path: &str, next: Option<Value>) -> Value {
    let mut parts = path.splitn(2, '.');
    let Some(head) = parts.next() else {
        return value.clone();
    };
    let mut map = value.as_object().cloned().unwrap_or_default();
    if let Some(rest) = parts.next() {
        let child = map
            .get(head)
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new()));
        map.insert(head.to_owned(), with_field(&child, rest, next));
    } else if let Some(val) = next {
        map.insert(head.to_owned(), val);
    } else {
        map.remove(head);
    }
    Value::Object(map)
}

/// Snapshot of a configuration entity as last read from `@usine/server`.
#[derive(Clone, Debug, PartialEq)]
pub struct StoredEntity {
    pub can: Option<ConfigurationEntityCan>,
    pub value: Value,
    pub text: String,
    pub number: u64,
}

impl From<&ConfigurationEntityView> for StoredEntity {
    fn from(view: &ConfigurationEntityView) -> Self {
        Self {
            can: view.can.clone(),
            value: view.value.clone(),
            text: view.text.clone(),
            number: view.number,
        }
    }
}

impl From<ConfigurationEntityView> for StoredEntity {
    fn from(view: ConfigurationEntityView) -> Self {
        Self {
            can: view.can,
            value: view.value,
            text: view.text,
            number: view.number,
        }
    }
}

/// An edited loop draft holding both the full form JSON and its last valid [`FlowLoop`].
#[derive(Clone, Debug, PartialEq)]
pub struct LoopDraftEntry {
    pub stored: StoredEntity,
    pub stored_loop: FlowLoop,
    pub value: Value,
    pub flow: FlowLoop,
    pub failure: Option<EntitySaveFailure>,
}

/// Draft state for a project's board lanes.
#[derive(Clone, Debug, PartialEq)]
pub struct LanesDraft {
    pub stored: StoredEntity,
    pub lanes: Vec<FlowLane>,
    pub failure: Option<EntitySaveFailure>,
}

/// Count of dirty drafts by category.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DirtyCounts {
    pub loops: usize,
    pub labels: usize,
    pub lanes: usize,
}

impl DirtyCounts {
    /// Total dirty draft entries across loops, labels, and lanes.
    pub fn total(self) -> usize {
        self.loops + self.labels + self.lanes
    }
}

/// Summary produced after applying a batch save result to [`FlowDrafts`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SaveSummary {
    pub saved: DirtyCounts,
    pub remaining: DirtyCounts,
    pub message: String,
}

/// Manages all unsaved edits for a project's Flow canvas and loop drawers.
#[derive(Clone, Debug, Default)]
pub struct FlowDrafts {
    pub project: String,
    pub loops: BTreeMap<String, LoopDraftEntry>,
    pub labels: BTreeMap<String, LabelDraft>,
    pub lanes: Option<LanesDraft>,
    next_label_key: u64,
}

impl FlowDrafts {
    /// Creates an empty draft set scoped to `project`.
    pub fn new(project: impl Into<String>) -> Self {
        Self {
            project: project.into(),
            loops: BTreeMap::new(),
            labels: BTreeMap::new(),
            lanes: None,
            next_label_key: 0,
        }
    }

    /// Returns `true` when any loop, label, or lane draft is dirty.
    pub fn is_dirty(&self) -> bool {
        self.dirty_counts().total() > 0
    }

    /// Returns dirty draft counts across loops, labels, and lanes.
    pub fn dirty_counts(&self) -> DirtyCounts {
        DirtyCounts {
            loops: self.loops.len(),
            labels: self.labels.len(),
            lanes: usize::from(self.lanes.is_some()),
        }
    }

    /// Discards all unsaved loop, label, and lane edits.
    pub fn discard_all(&mut self) {
        self.loops.clear();
        self.labels.clear();
        self.lanes = None;
    }

    /// Returns all active label renames across pending label drafts.
    pub fn active_renames(&self) -> Vec<LabelRename> {
        self.labels
            .values()
            .filter_map(LabelDraft::rename)
            .collect()
    }

    /// Returns the effective [`FlowLoop`] for `loop_id`, preferring an active draft over `stored_loop`.
    pub fn effective_loop<'a>(&'a self, loop_id: &str, stored_loop: &'a FlowLoop) -> &'a FlowLoop {
        self.loops
            .get(loop_id)
            .map(|draft| &draft.flow)
            .unwrap_or(stored_loop)
    }

    /// Returns the effective form JSON for `loop_id`, preferring an active draft over `stored`.
    pub fn effective_loop_value<'a>(
        &'a self,
        loop_id: &str,
        stored: &'a StoredEntity,
    ) -> &'a Value {
        self.loops
            .get(loop_id)
            .map(|draft| &draft.value)
            .unwrap_or(&stored.value)
    }

    /// Returns the project's declared labels after applying all pending label drafts.
    pub fn declared_labels_after(&self, stored_labels: &[LabelFields]) -> Vec<LabelFields> {
        let mut kept: Vec<LabelFields> = Vec::with_capacity(stored_labels.len());
        for label in stored_labels {
            let matching = self.labels.values().find(|draft| {
                draft
                    .base
                    .as_ref()
                    .is_some_and(|base| same_label(&base.name, &label.name))
            });
            match matching {
                None => kept.push(label.clone()),
                Some(draft) => {
                    if let Some(fields) = draft.as_fields() {
                        kept.push(fields);
                    }
                }
            }
        }
        for draft in self.labels.values() {
            if let Some(fields) = draft.as_fields() {
                let already_kept = kept
                    .iter()
                    .any(|entry| same_label(&entry.name, &fields.name));
                let from_read = draft.base.as_ref().is_some_and(|base| {
                    stored_labels
                        .iter()
                        .any(|entry| same_label(&entry.name, &base.name))
                });
                if !already_kept && !from_read {
                    kept.push(fields);
                }
            }
        }
        kept
    }

    /// Returns the project's effective lanes, preferring the lanes draft when present.
    pub fn effective_lanes(&self, stored_lanes: &[FlowLane]) -> Vec<FlowLane> {
        self.lanes
            .as_ref()
            .map(|draft| draft.lanes.clone())
            .unwrap_or_else(|| stored_lanes.to_vec())
    }

    /// Applies an atomic [`LoopEdit`] to the draft for `stored_loop`.
    pub fn edit_loop_labels(
        &mut self,
        stored: &StoredEntity,
        stored_loop: &FlowLoop,
        edit: &LoopEdit,
    ) {
        let id = stored_loop.id.clone();
        let current = self
            .loops
            .get(&id)
            .cloned()
            .unwrap_or_else(|| LoopDraftEntry {
                stored: stored.clone(),
                stored_loop: stored_loop.clone(),
                value: stored.value.clone(),
                flow: stored_loop.clone(),
                failure: None,
            });
        let stale = stale_failure(&current.failure);
        let next_flow = apply_edit(&current.flow, edit);
        let sync_effects = current.flow.raw.get("effects") != next_flow.raw.get("effects");
        let next_value = crate::flow::model::codec::write_flow_loop_labels_with_baseline(
            &current.value,
            &current.stored.value,
            &next_flow,
            sync_effects,
        );
        let next_entry = LoopDraftEntry {
            stored: current.stored,
            stored_loop: current.stored_loop,
            value: next_value,
            flow: next_flow,
            failure: stale.clone(),
        };
        if stale.is_none() && same_json(&next_entry.value, &next_entry.stored.value) {
            self.loops.remove(&id);
        } else {
            self.loops.insert(id, next_entry);
        }
    }

    /// Sets or removes a dot-separated field `path` in a loop draft's form JSON.
    ///
    /// If the modified form JSON temporarily fails decoding (for example an empty prompt), the
    /// draft keeps the last valid [`FlowLoop`] so the Flow canvas stays stable.
    pub fn edit_loop_field(
        &mut self,
        stored: &StoredEntity,
        stored_loop: &FlowLoop,
        path: &str,
        value: Option<Value>,
    ) {
        let id = stored_loop.id.clone();
        let current = self
            .loops
            .get(&id)
            .cloned()
            .unwrap_or_else(|| LoopDraftEntry {
                stored: stored.clone(),
                stored_loop: stored_loop.clone(),
                value: stored.value.clone(),
                flow: stored_loop.clone(),
                failure: None,
            });
        let stale = stale_failure(&current.failure);
        let next_value = with_field(&current.value, path, value);
        let next_flow = read_flow_loop(&id, &next_value)
            .ok()
            .unwrap_or(current.flow);
        let next_entry = LoopDraftEntry {
            stored: current.stored,
            stored_loop: current.stored_loop,
            value: next_value,
            flow: next_flow,
            failure: stale.clone(),
        };
        if stale.is_none() && same_json(&next_entry.value, &next_entry.stored.value) {
            self.loops.remove(&id);
        } else {
            self.loops.insert(id, next_entry);
        }
    }

    /// Replaces a loop draft with a full edited [`FlowLoop`], patching only fields that changed
    /// so temporarily invalid edits in other fields of `draft.value` are preserved.
    pub fn edit_loop_full(
        &mut self,
        stored: &StoredEntity,
        stored_loop: &FlowLoop,
        next_flow: FlowLoop,
    ) {
        let id = stored_loop.id.clone();
        let current = self
            .loops
            .get(&id)
            .cloned()
            .unwrap_or_else(|| LoopDraftEntry {
                stored: stored.clone(),
                stored_loop: stored_loop.clone(),
                value: stored.value.clone(),
                flow: stored_loop.clone(),
                failure: None,
            });
        let current_stale = stale_failure(&current.failure);
        let next_value = crate::flow::model::codec::patch_flow_loop_value(
            &current.value,
            &current.stored.value,
            &current.flow,
            &next_flow,
        );
        if current_stale.is_none() && same_json(&next_value, &current.stored.value) {
            self.loops.remove(&id);
            return;
        }
        self.loops.insert(
            id,
            LoopDraftEntry {
                stored: current.stored,
                stored_loop: current.stored_loop,
                value: next_value,
                flow: next_flow,
                failure: current_stale,
            },
        );
    }

    /// Updates or creates a label draft, cascades any rename across affected project loops and
    /// lanes, and updates the label's lane placement.
    #[allow(clippy::too_many_arguments)]
    pub fn apply_label_edit(
        &mut self,
        stored_labels: &[LabelFields],
        stored_project: &StoredEntity,
        stored_lanes: &[FlowLane],
        stored_loops: &[(StoredEntity, FlowLoop)],
        from: Option<&str>,
        next_fields: LabelFields,
        next_lane: Option<&str>,
    ) {
        self.edit_label_entry(stored_labels, from, Some(next_fields.clone()), next_lane);

        let mut lanes = self.effective_lanes(stored_lanes);
        if let Some(old_name) = from
            && old_name != next_fields.name
        {
            let current_flows: Vec<FlowLoop> = stored_loops
                .iter()
                .map(|(_, lp)| self.effective_loop(&lp.id, lp).clone())
                .collect();
            for loop_id in usage_loops(&label_usage(old_name, &current_flows)) {
                if let Some((entity, stored_lp)) =
                    stored_loops.iter().find(|(_, lp)| lp.id == loop_id)
                {
                    self.edit_loop_labels(
                        entity,
                        stored_lp,
                        &LoopEdit::RenameLabel {
                            from: old_name.to_owned(),
                            to: next_fields.name.clone(),
                        },
                    );
                }
            }
            lanes = rename_lane_label(&lanes, old_name, &next_fields.name);
        }

        let updated_lanes = with_lane_label(&lanes, &next_fields.name, next_lane);
        self.edit_lanes(stored_project, updated_lanes);
    }

    /// Marks `name` deleted (or drops an unsaved new label draft) and removes it from lanes.
    pub fn delete_label(
        &mut self,
        stored_labels: &[LabelFields],
        stored_project: &StoredEntity,
        stored_lanes: &[FlowLane],
        name: &str,
    ) {
        self.edit_label_entry(stored_labels, Some(name), None, None);
        let lanes = self.effective_lanes(stored_lanes);
        let updated_lanes = without_lane_label(&lanes, name);
        self.edit_lanes(stored_project, updated_lanes);
    }

    /// Directly edits a label draft entry without modifying lanes or cascading loop renames.
    pub fn edit_label_entry(
        &mut self,
        stored_labels: &[LabelFields],
        from: Option<&str>,
        value: Option<LabelFields>,
        lane: Option<&str>,
    ) {
        let found_key = from.and_then(|target| {
            self.labels
                .iter()
                .find(|(_, draft)| !draft.deleted && same_label(&draft.name, target))
                .map(|(k, _)| k.clone())
        });

        let deleted_by_name = |name: Option<&str>| -> Option<String> {
            let target = name?;
            self.labels
                .iter()
                .find(|(_, draft)| {
                    draft.deleted
                        && draft
                            .base
                            .as_ref()
                            .is_some_and(|base| same_label(&base.name, target))
                })
                .map(|(k, _)| k.clone())
        };

        let stored = from.and_then(|target| {
            stored_labels
                .iter()
                .find(|entry| same_label(&entry.name, target))
        });

        let taken = stored.is_some_and(|entry| {
            self.labels.values().any(|draft| {
                draft
                    .base
                    .as_ref()
                    .is_some_and(|base| same_label(&base.name, &entry.name))
            })
        });

        let existing_key = found_key
            .or_else(|| deleted_by_name(from))
            .or_else(|| deleted_by_name(value.as_ref().map(|v| v.name.as_str())));

        let (draft_key, current) = match existing_key {
            Some(key) => {
                let entry = self.labels.get(&key).cloned();
                (key, entry)
            }
            None => match stored {
                Some(entry) if !taken => (canonical_label_name(&entry.name), None),
                _ => {
                    let key = format!("new:{}", self.next_label_key);
                    self.next_label_key += 1;
                    (key, None)
                }
            },
        };

        let base = match &current {
            Some(cur) => cur.base.clone(),
            None => {
                if taken {
                    None
                } else {
                    stored.cloned()
                }
            }
        };
        let stale = current.as_ref().and_then(|cur| stale_failure(&cur.failure));

        if stale.is_none() && same_opt_fields(base.as_ref(), value.as_ref()) {
            self.labels.remove(&draft_key);
            return;
        }

        let is_new = base.is_none();
        let original_name = base.as_ref().map(|b| b.name.clone());
        let extra = current
            .as_ref()
            .map(|d| d.extra.clone())
            .or_else(|| base.as_ref().map(|b| b.extra.clone()))
            .unwrap_or_default();
        let draft = match value {
            Some(fields) => LabelDraft {
                extra,
                name: fields.name,
                original_name,
                color: fields.color,
                description: fields.description,
                lane: lane.map(ToOwned::to_owned),
                deleted: false,
                is_new,
                base,
                created: None,
                failure: stale,
            },
            None => LabelDraft {
                extra,
                name: original_name
                    .clone()
                    .or_else(|| from.map(ToOwned::to_owned))
                    .unwrap_or_default(),
                original_name,
                color: base.as_ref().and_then(|b| b.color.clone()),
                description: base.as_ref().and_then(|b| b.description.clone()),
                lane: None,
                deleted: true,
                is_new,
                base,
                created: None,
                failure: stale,
            },
        };
        self.labels.insert(draft_key, draft);
    }

    /// Updates the project lanes draft, dropping it when equal to the stored lanes (unless stale).
    pub fn edit_lanes(&mut self, stored_project: &StoredEntity, next_lanes: Vec<FlowLane>) {
        let base_stored = self
            .lanes
            .as_ref()
            .map(|d| d.stored.clone())
            .unwrap_or_else(|| stored_project.clone());
        let stale = self.lanes.as_ref().and_then(|d| stale_failure(&d.failure));
        let stored_lanes_val = base_stored
            .value
            .get("lanes")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        let next_lanes_val = lanes_array_json(&next_lanes);
        if stale.is_none() && same_json(&next_lanes_val, &stored_lanes_val) {
            self.lanes = None;
        } else {
            self.lanes = Some(LanesDraft {
                stored: base_stored,
                lanes: next_lanes,
                failure: stale,
            });
        }
    }

    /// Reloads a loop entity from the server, dropping local loop edits while re-applying active
    /// label renames from this page.
    pub fn reload_loop(&mut self, entity: &ConfigurationEntityView) {
        let loop_id = entity.key.identifier.clone();
        self.loops.remove(&loop_id);
        let Ok(parsed) = read_flow_loop(&loop_id, &entity.value) else {
            return;
        };
        let stored = StoredEntity::from(entity);
        for rename in self.active_renames() {
            if usage_loops(&label_usage(&rename.from, std::slice::from_ref(&parsed))).is_empty() {
                continue;
            }
            self.edit_loop_labels(
                &stored,
                &parsed,
                &LoopEdit::RenameLabel {
                    from: rename.from,
                    to: rename.to,
                },
            );
        }
    }

    /// Drops label draft `draft_key` and reverts any unsaved rename across loop and lane drafts.
    pub fn reload_label(&mut self, draft_key: &str) {
        let Some(removed) = self.labels.remove(draft_key) else {
            return;
        };
        let Some(rename) = removed.rename() else {
            return;
        };
        if rename.saved {
            return;
        }
        let back = LoopEdit::RenameLabel {
            from: rename.to.clone(),
            to: rename.from.clone(),
        };
        let loop_ids: Vec<String> = self.loops.keys().cloned().collect();
        for id in loop_ids {
            if let Some(current) = self.loops.get(&id).cloned() {
                self.edit_loop_labels(&current.stored, &current.stored_loop, &back);
            }
        }
        if let Some(lanes_draft) = self.lanes.clone() {
            let reverted = rename_lane_label(&lanes_draft.lanes, &rename.to, &rename.from);
            self.edit_lanes(&lanes_draft.stored, reverted);
        }
    }

    /// Drops the project lanes draft.
    pub fn reload_lanes(&mut self) {
        self.lanes = None;
    }

    /// Reconciles local drafts against batch save results, clearing saved drafts and keeping failed
    /// or partially-saved drafts with their diagnostics.
    pub fn apply_save_results(&mut self, results: &[EntitySaveResult]) -> SaveSummary {
        let before = self.dirty_counts();

        let loop_keys: Vec<String> = self.loops.keys().cloned().collect();
        for id in loop_keys {
            let save_id = format!("loop:{id}");
            let Some(res) = results.iter().find(|r| r.id == save_id) else {
                continue;
            };
            match &res.status {
                EntitySaveStatus::Saved { .. } => {
                    self.loops.remove(&id);
                }
                EntitySaveStatus::Skipped { .. } => {}
                EntitySaveStatus::NotSaved(failure) => {
                    if let Some(entry) = self.loops.get_mut(&id) {
                        entry.failure = Some(failure.clone());
                    }
                }
            }
        }

        let label_keys: Vec<String> = self.labels.keys().cloned().collect();
        for key in label_keys {
            let create_id = format!("label:{key}:create");
            let remove_id = format!("label:{key}:remove");
            let create_res = results.iter().find(|r| {
                r.id == create_id && !matches!(r.status, EntitySaveStatus::Skipped { .. })
            });
            let remove_res = results.iter().find(|r| {
                r.id == remove_id && !matches!(r.status, EntitySaveStatus::Skipped { .. })
            });
            if create_res.is_none() && remove_res.is_none() {
                continue;
            }
            let Some(draft) = self.labels.get(&key).cloned() else {
                continue;
            };
            let next = label_after_save(&draft, create_res, remove_res);
            match next {
                None => {
                    self.labels.remove(&key);
                }
                Some(updated) => {
                    self.labels.insert(key, updated);
                }
            }
        }

        if let Some(res) = results.iter().find(|r| r.id == "lanes") {
            match &res.status {
                EntitySaveStatus::Saved { .. } => {
                    self.lanes = None;
                }
                EntitySaveStatus::Skipped { .. } => {}
                EntitySaveStatus::NotSaved(failure) => {
                    if let Some(lanes_draft) = self.lanes.as_mut() {
                        lanes_draft.failure = Some(failure.clone());
                    }
                }
            }
        }

        let remaining = self.dirty_counts();
        let saved = DirtyCounts {
            loops: before.loops.saturating_sub(remaining.loops),
            labels: before.labels.saturating_sub(remaining.labels),
            lanes: before.lanes.saturating_sub(remaining.lanes),
        };
        let message = format_save_summary(saved, remaining);
        SaveSummary {
            saved,
            remaining,
            message,
        }
    }
}

/// Checks if a project entity's stored lanes include `label_name`.
pub(crate) fn stored_lanes_use_label(lanes_draft: &LanesDraft, label_name: &str) -> bool {
    read_lanes(&lanes_draft.stored.value).is_some_and(|lanes| lane_of(&lanes, label_name).is_some())
}

fn stale_failure(failure: &Option<EntitySaveFailure>) -> Option<EntitySaveFailure> {
    match failure {
        Some(stale @ EntitySaveFailure::Stale { .. }) => Some(stale.clone()),
        _ => None,
    }
}

fn format_save_summary(saved: DirtyCounts, remaining: DirtyCounts) -> String {
    let saved_total = saved.total();
    let rem_total = remaining.total();
    if rem_total == 0 {
        if saved_total == 1 {
            "Saved 1 change.".to_owned()
        } else {
            format!("Saved {saved_total} changes.")
        }
    } else if saved_total == 0 {
        if rem_total == 1 {
            "1 change could not be saved.".to_owned()
        } else {
            format!("{rem_total} changes could not be saved.")
        }
    } else {
        format!("Saved {saved_total}; {rem_total} left to resolve.")
    }
}
