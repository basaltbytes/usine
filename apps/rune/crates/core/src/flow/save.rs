//! Dependency-ordered Flow save planner and optimistic-concurrency batch executor.

use std::future::Future;

use serde_json::{Value, json};
use tracing::{debug, info, warn};

use crate::api::client::{ApiError, UsineClient};
use crate::api::types::{
    ConfigurationEntityKey, ConfigurationReplacement, ConfigurationWrite, EntityConfigProblem,
};
use crate::flow::drafts::{FlowDrafts, LabelDraft, same_opt_json, stored_lanes_use_label};
use crate::flow::graph::{label_usage, same_label, usage_loops};
use crate::flow::lanes::lanes_json;

/// Payload for an entity write inside a Flow save batch.
#[derive(Clone, Debug, PartialEq)]
pub enum EntitySavePayload {
    /// Replace or create the entity using form JSON.
    Value(Value),
    /// Replace or create the entity using export-format YAML or Markdown text.
    Text(String),
    /// Delete the entity.
    Delete,
}

/// Baseline snapshot of an entity before edits, used to decide whether a stale write can retry.
#[derive(Clone, Debug, PartialEq)]
pub struct EntitySaveBase {
    pub value: Option<Value>,
    /// Revision number read from the store, or `None` when the entity must be fetched before write.
    pub number: Option<u64>,
}

/// One planned entity write inside a Flow save batch.
#[derive(Clone, Debug, PartialEq)]
pub struct EntitySave {
    /// Unique step identifier within the batch (two steps may target the same entity key).
    pub id: String,
    pub key: ConfigurationEntityKey,
    pub base: EntitySaveBase,
    pub payload: EntitySavePayload,
    /// Step IDs that must produce [`EntitySaveStatus::Saved`] before this step runs.
    pub after: Vec<String>,
    pub message: Option<String>,
}

/// Outcome of executing one [`EntitySave`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EntitySaveStatus {
    Saved {
        revision: u64,
    },
    NotSaved(EntitySaveFailure),
    /// A step that this one waits for wasn't saved.
    Skipped {
        reason: String,
    },
}

/// Why a write of an entity wasn't saved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EntitySaveFailure {
    Stale {
        expected: u64,
        current: u64,
        message: String,
    },
    Invalid {
        message: String,
        problems: Vec<EntityConfigProblem>,
    },
    Failed {
        message: String,
    },
}

/// Result paired with the step ID and configuration entity key that produced it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntitySaveResult {
    pub id: String,
    pub key: ConfigurationEntityKey,
    pub status: EntitySaveStatus,
}

/// Generates a 32-character hexadecimal configuration save identifier.
pub fn new_save_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Plans all entity writes for `drafts` in strict dependency order:
///
/// 1. New and modified labels (and case-only renames as `delete` -> `create`).
/// 2. Project lanes (`project/<id>`).
/// 3. Modified loops (`loop/<project>/<loop>`).
/// 4. Deleted labels and chained renames taking another deleted label's name, topologically ordered
///    so each delete waits for its replacement label and every lane/loop that previously referenced
///    the old name.
pub fn plan_flow_saves(drafts: &FlowDrafts) -> Vec<EntitySave> {
    let project = &drafts.project;
    let mut writes: Vec<LabelWrites> = drafts
        .labels
        .iter()
        .map(|(key, draft)| {
            let carriers = match draft.rename() {
                None => Vec::new(),
                Some(rename) => carriers_of(&rename.from, drafts),
            };
            label_writes(project, key, draft, &carriers)
        })
        .collect();

    // A create taking a label name that another draft deletes waits for that delete.
    let all_removes: Vec<(usize, String, String)> = writes
        .iter()
        .enumerate()
        .filter_map(|(idx, entry)| {
            entry
                .remove
                .as_ref()
                .map(|rem| (idx, rem.id.clone(), rem.key.identifier.clone()))
        })
        .collect();

    for (idx, entry) in writes.iter_mut().enumerate() {
        if entry.case_only {
            continue;
        }
        if let Some(create) = entry.create.as_mut()
            && let Some((_, rem_id, _)) = all_removes.iter().find(|(other_idx, _, ident)| {
                *other_idx != idx && same_label(ident, &create.key.identifier)
            })
        {
            create.after = vec![rem_id.clone()];
        }
    }

    let mut first: Vec<EntitySave> = Vec::new();
    let mut last: Vec<LabelWrites> = Vec::new();

    for entry in writes {
        if entry.case_only {
            if let Some(rem) = entry.remove {
                first.push(rem);
            }
            if let Some(create) = entry.create {
                first.push(create);
            }
            continue;
        }
        let create_waits = entry.create.as_ref().is_some_and(|s| !s.after.is_empty());
        if let Some(create) = entry.create.as_ref()
            && !create_waits
        {
            first.push(create.clone());
        }
        let late_create = if create_waits { entry.create } else { None };
        if late_create.is_some() || entry.remove.is_some() {
            last.push(LabelWrites {
                create: late_create,
                remove: entry.remove,
                case_only: false,
            });
        }
    }

    let mut plan = first;

    if let Some(lanes) = &drafts.lanes {
        plan.push(EntitySave {
            id: "lanes".to_owned(),
            key: ConfigurationEntityKey::new("project", project),
            base: EntitySaveBase {
                value: Some(lanes.stored.value.clone()),
                number: Some(lanes.stored.number),
            },
            payload: EntitySavePayload::Value(lanes_json(&lanes.stored.value, &lanes.lanes)),
            after: Vec::new(),
            message: None,
        });
    }

    for draft in drafts.loops.values() {
        plan.push(EntitySave {
            id: format!("loop:{}", draft.flow.id),
            key: ConfigurationEntityKey::new("loop", &draft.flow.id),
            base: EntitySaveBase {
                value: Some(draft.stored.value.clone()),
                number: Some(draft.stored.number),
            },
            payload: EntitySavePayload::Value(draft.value.clone()),
            after: Vec::new(),
            message: None,
        });
    }

    plan.extend(order_late_label_writes(last));
    plan
}

/// Executes `saves` sequentially against `client`, honoring `after` dependencies and performing a
/// single automatic re-read + retry on [`ApiError::StaleRevision`] when the stored entity still
/// matches the save's baseline value.
pub async fn execute_flow_saves(
    client: &UsineClient,
    saves: Vec<EntitySave>,
) -> Vec<EntitySaveResult> {
    execute_flow_saves_with(client, saves).await
}

/// Produces a concise operator status message summarizing a batch save outcome.
pub fn summarize_save_results(results: &[EntitySaveResult]) -> String {
    let mut saved = 0usize;
    let mut stale = 0usize;
    let mut invalid = 0usize;
    let mut failed = 0usize;
    let mut skipped = 0usize;

    for res in results {
        match res.status {
            EntitySaveStatus::Saved { .. } => saved += 1,
            EntitySaveStatus::NotSaved(EntitySaveFailure::Stale { .. }) => stale += 1,
            EntitySaveStatus::NotSaved(EntitySaveFailure::Invalid { .. }) => invalid += 1,
            EntitySaveStatus::NotSaved(EntitySaveFailure::Failed { .. }) => failed += 1,
            EntitySaveStatus::Skipped { .. } => skipped += 1,
        }
    }

    if results.is_empty() {
        return "No changes to save.".to_owned();
    }
    if stale == 0 && invalid == 0 && failed == 0 && skipped == 0 {
        return if saved == 1 {
            "Saved 1 change.".to_owned()
        } else {
            format!("Saved {saved} changes.")
        };
    }

    let mut parts: Vec<String> = Vec::new();
    if saved > 0 {
        parts.push(format!("{saved} saved"));
    }
    if stale > 0 {
        parts.push(format!(
            "{stale} conflict{}",
            if stale == 1 { "" } else { "s" }
        ));
    }
    if invalid > 0 {
        parts.push(format!("{invalid} invalid"));
    }
    if failed > 0 {
        parts.push(format!("{failed} failed"));
    }
    if skipped > 0 {
        parts.push(format!("{skipped} skipped"));
    }
    parts.join(", ")
}

// ---------------------------------------------------------------------------
// Internal backend trait & save execution engine
// ---------------------------------------------------------------------------

pub(crate) struct StoreRead {
    pub value: Option<Value>,
    pub number: u64,
}

pub(crate) trait FlowSaveBackend {
    fn replace_entity(
        &self,
        key: &ConfigurationEntityKey,
        payload: &ConfigurationReplacement,
    ) -> impl Future<Output = Result<u64, ApiError>> + Send;

    fn delete_entity(
        &self,
        key: &ConfigurationEntityKey,
        payload: &ConfigurationWrite,
    ) -> impl Future<Output = Result<u64, ApiError>> + Send;

    fn read_entity(
        &self,
        key: &ConfigurationEntityKey,
    ) -> impl Future<Output = Result<StoreRead, ApiError>> + Send;
}

impl FlowSaveBackend for UsineClient {
    async fn replace_entity(
        &self,
        key: &ConfigurationEntityKey,
        payload: &ConfigurationReplacement,
    ) -> Result<u64, ApiError> {
        let rev = self
            .replace_configuration_entity(&key.kind, &key.identifier, payload)
            .await?;
        Ok(rev.number)
    }

    async fn delete_entity(
        &self,
        key: &ConfigurationEntityKey,
        payload: &ConfigurationWrite,
    ) -> Result<u64, ApiError> {
        let rev = self
            .delete_configuration_entity(&key.kind, &key.identifier, payload)
            .await?;
        Ok(rev.number)
    }

    async fn read_entity(&self, key: &ConfigurationEntityKey) -> Result<StoreRead, ApiError> {
        match self.configuration_entity(&key.kind, &key.identifier).await {
            Ok(entity) => Ok(StoreRead {
                value: Some(entity.value),
                number: entity.number,
            }),
            Err(ApiError::Http {
                status: 404, code, ..
            }) if code
                .as_deref()
                .is_none_or(|c| c == "configuration.not_found" || c == "ConfigurationNotFound") =>
            {
                let head = self.configuration_head().await?;
                Ok(StoreRead {
                    value: None,
                    number: head.number,
                })
            }
            Err(err) => Err(err),
        }
    }
}

pub(crate) async fn execute_flow_saves_with<B: FlowSaveBackend>(
    backend: &B,
    saves: Vec<EntitySave>,
) -> Vec<EntitySaveResult> {
    let mut results: Vec<EntitySaveResult> = Vec::with_capacity(saves.len());

    for save in saves {
        if let Some(missing_dep) = save.after.iter().find(|dep| {
            !results
                .iter()
                .any(|r| r.id == **dep && matches!(r.status, EntitySaveStatus::Saved { .. }))
        }) {
            debug!(
                step_id = %save.id,
                entity = %save.key.as_key_string(),
                dependency = %missing_dep,
                "Skipping Flow save step because prerequisite did not save"
            );
            results.push(EntitySaveResult {
                id: save.id,
                key: save.key,
                status: EntitySaveStatus::Skipped {
                    reason: format!("Prerequisite `{missing_dep}` did not complete."),
                },
            });
            continue;
        }

        let status = execute_single_save(backend, &save).await;
        results.push(EntitySaveResult {
            id: save.id,
            key: save.key,
            status,
        });
    }

    results
}

async fn execute_single_save<B: FlowSaveBackend>(
    backend: &B,
    save: &EntitySave,
) -> EntitySaveStatus {
    match save.base.number {
        None => retry_after_read(backend, save).await,
        Some(expected) => match send_write(backend, save, expected).await {
            EntitySaveStatus::NotSaved(EntitySaveFailure::Stale { .. }) => {
                debug!(
                    step_id = %save.id,
                    entity = %save.key.as_key_string(),
                    expected,
                    "Stale revision on Flow save; re-reading entity to check baseline"
                );
                retry_after_read(backend, save).await
            }
            other => other,
        },
    }
}

async fn retry_after_read<B: FlowSaveBackend>(backend: &B, save: &EntitySave) -> EntitySaveStatus {
    let current = match backend.read_entity(&save.key).await {
        Ok(read) => read,
        Err(err) => return EntitySaveStatus::NotSaved(save_failure(&save.key, &err)),
    };

    if same_opt_json(current.value.as_ref(), save.base.value.as_ref()) {
        send_write(backend, save, current.number).await
    } else {
        warn!(
            step_id = %save.id,
            entity = %save.key.as_key_string(),
            current_revision = current.number,
            "Flow save aborted after re-read because stored entity changed"
        );
        EntitySaveStatus::NotSaved(EntitySaveFailure::Stale {
            expected: save.base.number.unwrap_or(0),
            current: current.number,
            message: "Another revision modified this entity since it was loaded.".to_owned(),
        })
    }
}

async fn send_write<B: FlowSaveBackend>(
    backend: &B,
    save: &EntitySave,
    expected: u64,
) -> EntitySaveStatus {
    let save_id = Some(new_save_id());
    let outcome = match &save.payload {
        EntitySavePayload::Value(value) => {
            backend
                .replace_entity(
                    &save.key,
                    &ConfigurationReplacement {
                        expected,
                        value: Some(value.clone()),
                        text: None,
                        message: save.message.clone(),
                        save: save_id,
                        position: None,
                    },
                )
                .await
        }
        EntitySavePayload::Text(text) => {
            backend
                .replace_entity(
                    &save.key,
                    &ConfigurationReplacement {
                        expected,
                        value: None,
                        text: Some(text.clone()),
                        message: save.message.clone(),
                        save: save_id,
                        position: None,
                    },
                )
                .await
        }
        EntitySavePayload::Delete => {
            backend
                .delete_entity(
                    &save.key,
                    &ConfigurationWrite {
                        expected,
                        message: save.message.clone(),
                        save: save_id,
                    },
                )
                .await
        }
    };

    match outcome {
        Ok(revision) => {
            info!(
                step_id = %save.id,
                entity = %save.key.as_key_string(),
                revision,
                "Saved Flow configuration entity"
            );
            EntitySaveStatus::Saved { revision }
        }
        Err(err) => EntitySaveStatus::NotSaved(save_failure(&save.key, &err)),
    }
}

/// Returns why a write of `key` wasn't saved: the server refused it, or it didn't reach the server.
pub fn save_failure(key: &ConfigurationEntityKey, err: &ApiError) -> EntitySaveFailure {
    match err {
        ApiError::StaleRevision {
            expected,
            current,
            message,
        } => EntitySaveFailure::Stale {
            expected: *expected,
            current: *current,
            message: message.clone(),
        },
        ApiError::ConfigurationInvalid { message, problems } => {
            let scoped: Vec<EntityConfigProblem> = problems
                .iter()
                .filter(|p| p.entity == *key)
                .cloned()
                .collect();
            EntitySaveFailure::Invalid {
                message: message.clone(),
                problems: if scoped.is_empty() {
                    problems.clone()
                } else {
                    scoped
                },
            }
        }
        other => EntitySaveFailure::Failed {
            message: other.to_string(),
        },
    }
}

// ---------------------------------------------------------------------------
// Label write planning helpers (ported from label/store.ts)
// ---------------------------------------------------------------------------

struct LabelWrites {
    create: Option<EntitySave>,
    remove: Option<EntitySave>,
    case_only: bool,
}

fn label_key(project: &str, name: &str) -> ConfigurationEntityKey {
    ConfigurationEntityKey::new("label", format!("{project}/{name}"))
}

fn label_writes(project: &str, key: &str, draft: &LabelDraft, carriers: &[String]) -> LabelWrites {
    let base = draft.base.as_ref();
    let value = draft.as_fields();
    let renamed = base
        .zip(value.as_ref())
        .is_some_and(|(b, v)| b.name != v.name);
    let case_only = renamed
        && base
            .zip(value.as_ref())
            .is_some_and(|(b, v)| same_label(&b.name, &v.name));

    let create_id = format!("label:{key}:create");
    let remove_id = format!("label:{key}:remove");

    let remove = match base {
        None => None,
        Some(_) if value.is_some() && !renamed => None,
        Some(base_fields) => {
            let mut after = Vec::new();
            if !case_only && draft.rename().is_some() {
                if value.is_some() {
                    after.push(create_id.clone());
                }
                after.extend(carriers.iter().cloned());
            }
            Some(EntitySave {
                id: remove_id.clone(),
                key: label_key(project, &base_fields.name),
                base: EntitySaveBase {
                    value: Some(json!(base_fields)),
                    number: None,
                },
                payload: EntitySavePayload::Delete,
                after,
                message: None,
            })
        }
    };

    let create = value.map(|fields| {
        let base_val = if base.is_none() || renamed {
            None
        } else {
            base.map(|fields| json!(fields))
        };
        let after = if case_only {
            vec![remove_id]
        } else {
            Vec::new()
        };
        EntitySave {
            id: create_id,
            key: label_key(project, &fields.name),
            base: EntitySaveBase {
                value: base_val,
                number: None,
            },
            payload: EntitySavePayload::Value(json!(fields)),
            after,
            message: None,
        }
    });

    LabelWrites {
        create,
        remove,
        case_only,
    }
}

fn carriers_of(old_name: &str, drafts: &FlowDrafts) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(lanes) = &drafts.lanes
        && stored_lanes_use_label(lanes, old_name)
    {
        out.push("lanes".to_owned());
    }
    for draft in drafts.loops.values() {
        let usage = label_usage(old_name, std::slice::from_ref(&draft.stored_loop));
        if !usage_loops(&usage).is_empty() {
            out.push(format!("loop:{}", draft.flow.id));
        }
    }
    out
}

fn order_late_label_writes(mut remaining: Vec<LabelWrites>) -> Vec<EntitySave> {
    let mut ordered = Vec::new();
    let mut deleted: Vec<String> = Vec::new();

    while !remaining.is_empty() {
        let mut ready_indices: Vec<usize> = remaining
            .iter()
            .enumerate()
            .filter(|(_, entry)| {
                entry
                    .create
                    .as_ref()
                    .is_none_or(|c| c.after.iter().all(|dep| deleted.iter().any(|d| d == dep)))
            })
            .map(|(idx, _)| idx)
            .collect();

        if ready_indices.is_empty() {
            // Cycle (e.g. A -> B and B -> A): emit remaining entries in original order.
            ready_indices = (0..remaining.len()).collect();
        }

        let mut next_remaining = Vec::new();
        for (idx, entry) in remaining.into_iter().enumerate() {
            if ready_indices.contains(&idx) {
                if let Some(create) = entry.create {
                    ordered.push(create);
                }
                if let Some(remove) = entry.remove {
                    deleted.push(remove.id.clone());
                    ordered.push(remove);
                }
            } else {
                next_remaining.push(entry);
            }
        }
        remaining = next_remaining;
    }

    ordered
}
