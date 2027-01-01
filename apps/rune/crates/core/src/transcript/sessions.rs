//! Session indexing and operator intervention receipt deduplication across `session_state` and
//! loaded `transcript` pages.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::api::types::{AgentSessionView, TranscriptEventView};

/// Saved harness session metadata recorded on `SessionStarted`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSessionView {
    pub id: String,
    pub cwd: String,
    #[serde(default)]
    pub home: Option<String>,
    #[serde(default)]
    pub model_provider: Option<String>,
}

/// Lifecycle state of an agent session independent of its attempt's outcome.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionStatus {
    Live,
    Finished,
    Stopped,
}

impl SessionStatus {
    pub fn label(self) -> &'static str {
        match self {
            Self::Live => "Live",
            Self::Finished => "Finished",
            Self::Stopped => "Stopped",
        }
    }
}

/// One loaded session event belonging to a [`SessionGroup`].
#[derive(Clone, Debug)]
pub struct RecordedSessionEvent {
    pub sequence: u64,
    pub received_at: String,
    pub event_tag: String,
    pub session: AgentSessionView,
    pub raw_event: Value,
}

/// A delivery receipt for an operator input, placed at its first loaded receipt position with the
/// newest receipt payload for `(attempt_id, input_sequence)`.
#[derive(Clone, Debug)]
pub struct InterventionRecord {
    pub sequence: u64,
    pub attempt_id: String,
    pub received_at: String,
    pub payload: Value,
}

/// One session's state and loaded events, scoped to its attempt.
#[derive(Clone, Debug)]
pub struct SessionGroup {
    pub key: String,
    pub attempt_id: String,
    pub session: AgentSessionView,
    pub first_sequence: u64,
    pub first_received_at: String,
    pub harness_session: Option<HarnessSessionView>,
    pub prompt: Option<String>,
    pub latest_sequence: u64,
    pub status: SessionStatus,
    pub held: bool,
    pub paused: bool,
    pub idle: bool,
    /// Whether the last idle report replies to an operator message, after which no tool ran.
    pub answered_operator: bool,
    pub earlier_loaded: bool,
    pub events: Vec<RecordedSessionEvent>,
    pub interventions: Vec<InterventionRecord>,
}

/// Result of indexing `session_state ∪ transcript` by session.
#[derive(Clone, Debug, Default)]
pub struct IndexedSessions {
    pub groups: Vec<SessionGroup>,
    pub unmatched: Vec<InterventionRecord>,
}

/// Groups transcript records by `(attempt_id, session_id)`.
///
/// Records present only in `session_state` update session state fields (status, held, paused,
/// idle, harness session, prompt, latest sequence) without adding rows to `group.events` or
/// `group.interventions`.
pub fn index_sessions(
    events: &[TranscriptEventView],
    session_state: &[TranscriptEventView],
    terminal_attempts: &HashSet<String>,
    earlier_unloaded: &HashSet<String>,
) -> IndexedSessions {
    let loaded: HashSet<u64> = events.iter().map(|ev| ev.sequence).collect();

    // Deduplicate `session_state ∪ events` by sequence (matching `Map([...sessionState, ...events])`).
    let mut by_seq: BTreeMap<u64, &TranscriptEventView> = BTreeMap::new();
    for record in session_state.iter().chain(events.iter()) {
        by_seq.insert(record.sequence, record);
    }
    let records: Vec<&TranscriptEventView> = by_seq.into_values().collect();

    let mut groups: Vec<SessionGroup> = Vec::new();
    let mut group_indices: HashMap<String, usize> = HashMap::new();
    let mut parent_indices: HashMap<String, usize> = HashMap::new();

    for record in &records {
        if record.payload_tag() != "SessionEvent" {
            continue;
        }
        let Some(raw_event) = record.session_event() else {
            continue;
        };
        let Some(event_tag) = raw_event.get("_tag").and_then(Value::as_str) else {
            continue;
        };
        if matches!(
            event_tag,
            "PoolRateLimitsUpdated"
                | "SessionTokensUpdated"
                | "ProviderAnswered"
                | "OperatorMessageRead"
        ) {
            continue;
        }
        let Some(session_val) = raw_event.get("session") else {
            continue;
        };
        let Ok(session) = serde_json::from_value::<AgentSessionView>(session_val.clone()) else {
            continue;
        };
        let Some(session_id) = session.id() else {
            continue;
        };
        let key = session_key(&record.attempt_id, session_id);
        let idx = if let Some(&existing) = group_indices.get(&key) {
            existing
        } else {
            let status = if terminal_attempts.contains(&record.attempt_id) {
                SessionStatus::Stopped
            } else {
                SessionStatus::Live
            };
            let idx = groups.len();
            let is_parent = session.is_parent();
            groups.push(SessionGroup {
                key: key.clone(),
                attempt_id: record.attempt_id.clone(),
                session: session.clone(),
                first_sequence: record.sequence,
                first_received_at: record.received_at.clone(),
                harness_session: None,
                prompt: None,
                latest_sequence: record.sequence,
                status,
                held: false,
                paused: false,
                idle: false,
                answered_operator: false,
                earlier_loaded: !earlier_unloaded.contains(&record.attempt_id),
                events: Vec::new(),
                interventions: Vec::new(),
            });
            group_indices.insert(key, idx);
            if is_parent {
                parent_indices.insert(record.attempt_id.clone(), idx);
            }
            idx
        };

        let group = &mut groups[idx];
        group.latest_sequence = record.sequence;

        match event_tag {
            "SessionStarted" => {
                group.harness_session = raw_event
                    .get("harnessSession")
                    .and_then(|v| serde_json::from_value::<HarnessSessionView>(v.clone()).ok());
                group.prompt = raw_event
                    .get("prompt")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                if group.prompt.is_some() && loaded.contains(&record.sequence) {
                    group.earlier_loaded = true;
                }
            }
            "SessionFinished" => group.status = SessionStatus::Finished,
            "SessionIdle" => {
                group.idle = true;
                group.answered_operator = raw_event
                    .get("answeredOperator")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
            }
            "SessionResumed" => group.idle = false,
            _ => {}
        }

        if loaded.contains(&record.sequence) {
            group.events.push(RecordedSessionEvent {
                sequence: record.sequence,
                received_at: record.received_at.clone(),
                event_tag: event_tag.to_owned(),
                session,
                raw_event: raw_event.clone(),
            });
        }
    }

    // Deduplicate intervention receipts by (attempt_id, input_sequence), keeping the newest payload
    // at the first loaded receipt's sequence position.
    let mut newest_payload: HashMap<(String, u64), Value> = HashMap::new();
    for record in &records {
        let tag = record.payload_tag();
        if (tag == "InterventionApplied" || tag == "InterventionRejected")
            && let Some(input_seq) = record.payload.get("inputSequence").and_then(Value::as_u64)
        {
            newest_payload.insert(
                (record.attempt_id.clone(), input_seq),
                record.payload.clone(),
            );
        }
    }

    let mut shown: HashSet<(String, u64)> = HashSet::new();
    let mut unmatched: Vec<InterventionRecord> = Vec::new();

    for record in &records {
        let tag = record.payload_tag();
        if tag != "InterventionApplied" && tag != "InterventionRejected" {
            continue;
        }
        let Some(input_seq) = record.payload.get("inputSequence").and_then(Value::as_u64) else {
            continue;
        };
        let input_key = (record.attempt_id.clone(), input_seq);
        let effective_payload = newest_payload
            .get(&input_key)
            .cloned()
            .unwrap_or_else(|| record.payload.clone());

        let receipt = InterventionRecord {
            sequence: record.sequence,
            attempt_id: record.attempt_id.clone(),
            received_at: record.received_at.clone(),
            payload: effective_payload,
        };

        let target = record
            .payload
            .get("intervention")
            .and_then(|v| v.get("target"));
        let target_tag = target
            .and_then(|t| t.get("_tag"))
            .and_then(Value::as_str)
            .unwrap_or("Parent");
        let target_idx = if target_tag == "Parent" {
            parent_indices.get(&record.attempt_id).copied()
        } else {
            target
                .and_then(|t| t.get("sessionId"))
                .and_then(Value::as_str)
                .and_then(|sid| {
                    group_indices
                        .get(&session_key(&record.attempt_id, sid))
                        .copied()
                })
        };

        let is_first = loaded.contains(&record.sequence) && !shown.contains(&input_key);
        if is_first {
            shown.insert(input_key);
        }

        let Some(idx) = target_idx else {
            if is_first {
                unmatched.push(receipt);
            }
            continue;
        };

        if record.sequence > groups[idx].latest_sequence {
            groups[idx].latest_sequence = record.sequence;
        }

        if tag == "InterventionApplied"
            && let Some(state) = record.payload.get("state")
        {
            let held = state.get("held").and_then(Value::as_bool).unwrap_or(false);
            let paused = state
                .get("paused")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let recipient_idx = match state.get("forwardedTo").and_then(Value::as_str) {
                Some(forwarded_id) => group_indices
                    .get(&session_key(&record.attempt_id, forwarded_id))
                    .copied(),
                None => Some(idx),
            };
            if let Some(ridx) = recipient_idx {
                groups[ridx].held = held;
                groups[ridx].paused = paused;
            }
        }

        if is_first {
            groups[idx].interventions.push(receipt);
        }
    }

    IndexedSessions { groups, unmatched }
}

/// Stable session key matching the web transcript engine's `JSON.stringify([attemptId, sessionId])`.
pub fn session_key(attempt_id: &str, session_id: &str) -> String {
    serde_json::to_string(&(attempt_id, session_id))
        .unwrap_or_else(|_| format!("{attempt_id}:{session_id}"))
}
