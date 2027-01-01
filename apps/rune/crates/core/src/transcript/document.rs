//! Reader document projection: chapters per attempt, burst grouping, speaker splitting,
//! background-work deferral, provider retry folding, verbatim repeat suppression, checkpoints,
//! and folded outline entries.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::api::types::{
    AgentSessionView, AttemptOutcomeView, AttemptView, FailureView, LabelView,
    OutOfMemoryKillsView, TranscriptEventView,
};
use crate::transcript::sessions::{
    HarnessSessionView, InterventionRecord, SessionGroup, SessionStatus, index_sessions,
};
use crate::transcript::text::{
    AnswerMarker, answer_marker, brain_line, checkpoint_label, checkpoint_text, clock_label,
    comparable_text, duration_label, parse_iso_millis, retries_label, without_marker,
};
use crate::transcript::tool::{ToolCallEntry, ToolCategory, ToolStart, ToolState, present_tool};

/// Display tone of a transcript notice or outline checkpoint.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoticeTone {
    Plain,
    Warning,
    Failed,
}

/// Which session queued an operator input until its current step finishes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QueuedFor {
    Parent,
    Child,
}

/// Delivery disposition of an operator steer or message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MessageDelivery {
    Parent,
    Child,
    Forwarded,
    NotActedOn,
}

/// Whether a transcript message came from an agent session or an operator.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MessageFrom {
    Agent,
    Operator,
}

/// Rendering format of a transcript message body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextFormat {
    Markdown,
    Plain,
}

/// Author of a transcript row: `"Parent"`, a child's agent name, or an operator login.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Speaker {
    pub name: String,
    pub session_key: Option<String>,
}

/// Transcript sequence and timestamp anchor for a row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RowPosition {
    pub key: String,
    pub sequence: u64,
    pub latest_sequence: u64,
    pub received_at: String,
}

/// Connectivity marker attached to a lifecycle note row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConnectivityNote {
    WorkerSilent,
    WorkerAnswers,
    ProviderRetrying { session_id: String },
}

/// Open connectivity problem on a running attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConnectivitySignal {
    WorkerSilent {
        worker: String,
        last_answered_at: String,
    },
    ProviderRetrying {
        session_id: String,
        agent: String,
        message: String,
        retries: u64,
        since: String,
    },
}

/// One provider-reported allowance window inside a [`PoolMeter`].
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitWindowView {
    pub used_percent: f64,
    #[serde(default)]
    pub window_duration_minutes: Option<f64>,
    #[serde(default)]
    pub resets_at: Option<String>,
}

/// Latest provider rate-limit readings for one billing pool in an attempt.
#[derive(Clone, Debug, PartialEq)]
pub struct PoolMeter {
    pub pool: String,
    pub windows: Vec<RateLimitWindowView>,
}

/// Parent session reporting state from an attempt's `Started` envelope.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChapterParent {
    Unreported,
    Model(String),
    NoSession,
}

/// Terminal outcome of an attempt for an [`ChapterRow::Ending`] row.
#[derive(Clone, Debug, PartialEq)]
pub enum AttemptEnd {
    Succeeded {
        message: Option<String>,
        outcome: Option<String>,
    },
    Failed {
        failure: FailureView,
        report: Option<String>,
        outcome: Option<String>,
        salvage: Option<Value>,
    },
    Canceled {
        salvage: Option<Value>,
    },
}

impl AttemptEnd {
    /// Returns the agent text that a terminal outcome repeats: the final result, kept report,
    /// agent/blocked failure message, or question.
    pub fn terminal_text(&self) -> Option<&str> {
        match self {
            Self::Succeeded { message, .. } => message.as_deref(),
            Self::Failed {
                failure, report, ..
            } => {
                if let Some(rep) = report.as_deref() {
                    return Some(rep);
                }
                match failure {
                    FailureView::QuestionFailure { question, .. } if !question.is_empty() => {
                        Some(question.as_str())
                    }
                    FailureView::AgentFailure { message }
                    | FailureView::BlockedFailure { message, .. }
                        if !message.is_empty() =>
                    {
                        Some(message.as_str())
                    }
                    _ => None,
                }
            }
            Self::Canceled { .. } => None,
        }
    }
}

/// Labels removed from and added to the run's item together by an agent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LabelChanges {
    pub removed: Vec<LabelView>,
    pub added: Vec<LabelView>,
}

/// GitHub change payload placed in a [`ChapterRow::GitHubChange`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GitHubChangeKind {
    Labels(LabelChanges),
    Commented { url: String },
    Reviewed { url: String, state: String },
}

/// One visual row in a chapter's reader stream.
#[derive(Clone, Debug, PartialEq)]
pub enum ChapterRow {
    Message {
        key: String,
        sequence: u64,
        latest_sequence: u64,
        received_at: String,
        speaker: Speaker,
        from: MessageFrom,
        text: String,
        format: TextFormat,
        undelivered: bool,
        queued: Option<QueuedFor>,
        delivery: Option<MessageDelivery>,
        blocked: bool,
        question: bool,
    },
    Note {
        key: String,
        sequence: u64,
        latest_sequence: u64,
        received_at: String,
        speaker: Option<Speaker>,
        text: String,
        tone: NoticeTone,
        connectivity: Option<ConnectivityNote>,
    },
    Burst {
        key: String,
        speaker: Speaker,
        tools: Vec<ToolCallEntry>,
    },
    Delegation {
        key: String,
        speaker: Speaker,
        tool: ToolCallEntry,
    },
    Ending {
        key: String,
        position: Option<RowPosition>,
        received_at: Option<String>,
        speaker: Option<Speaker>,
        end: AttemptEnd,
        out_of_memory: Option<OutOfMemoryKillsView>,
    },
    GitHubChange {
        key: String,
        at: String,
        change: GitHubChangeKind,
    },
    BoardMove {
        key: String,
        at: String,
        from_lane: String,
        to_lane: String,
    },
    LoopLabels {
        key: String,
        at: String,
        moment: String,
        /// The number of the issue that the run opened, if the labels changed on it.
        opened_issue: Option<u64>,
        added: Vec<LabelView>,
        removed: Vec<LabelView>,
    },
    EffectApplied {
        key: String,
        at: String,
        application_id: Option<i64>,
        effect: String,
        moment: String,
        target: Option<String>,
        origin: String,
        state: String,
        failure: Option<String>,
    },
    ToolAction {
        key: String,
        at: String,
        application_id: Option<i64>,
        tool: String,
        args: Value,
        state: String,
        failure: Option<String>,
    },
}

impl ChapterRow {
    pub fn key(&self) -> &str {
        match self {
            Self::Message { key, .. }
            | Self::Note { key, .. }
            | Self::Burst { key, .. }
            | Self::Delegation { key, .. }
            | Self::Ending { key, .. }
            | Self::GitHubChange { key, .. }
            | Self::BoardMove { key, .. }
            | Self::LoopLabels { key, .. }
            | Self::EffectApplied { key, .. }
            | Self::ToolAction { key, .. } => key.as_str(),
        }
    }
}

/// Projected session summary attached to a [`Chapter`].
#[derive(Clone, Debug)]
pub struct TranscriptSession {
    pub key: String,
    pub attempt_id: String,
    pub sequence: u64,
    pub latest_sequence: u64,
    pub received_at: String,
    pub session: AgentSessionView,
    pub harness_session: Option<HarnessSessionView>,
    pub prompt: Option<String>,
    pub status: SessionStatus,
    pub held: bool,
    pub paused: bool,
    pub idle: bool,
    pub activity_label: String,
}

impl TranscriptSession {
    /// Whether the session does nothing until the operator acts: it is paused, or it answered and
    /// a Hold keeps it open.
    pub fn waits(&self) -> bool {
        self.paused || (self.held && self.idle)
    }
}

/// Kind of a checkpoint listed in a chapter's outline.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CheckpointKind {
    Turn,
    Blocker,
    Question,
    Operator,
    Notice,
    Ending,
}

/// One navigable outline checkpoint derived from a chapter row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Checkpoint {
    pub key: String,
    pub session_key: Option<String>,
    pub kind: CheckpointKind,
    pub speaker: Option<String>,
    pub text: String,
    pub label: String,
    pub tone: NoticeTone,
}

/// One entry in a chapter's folded outline: consecutive agent turns or a standalone mark.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OutlineEntry {
    Turns {
        key: String,
        speaker: String,
        session_key: Option<String>,
        turns: Vec<Checkpoint>,
    },
    Mark(Checkpoint),
}

/// One attempt chapter of a [`ReaderDocument`].
#[derive(Clone, Debug)]
pub struct Chapter {
    pub key: String,
    pub attempt_id: String,
    pub attempt_number: Option<u64>,
    pub attempt: Option<AttemptView>,
    pub live: bool,
    pub state_label: String,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub span_ms: Option<u64>,
    pub parent_info: ChapterParent,
    pub sessions: Vec<TranscriptSession>,
    pub meters: Vec<PoolMeter>,
    pub last_activity_at: Option<String>,
    pub connectivity: Vec<ConnectivitySignal>,
    pub rows: Vec<ChapterRow>,
    pub checkpoints: Vec<Checkpoint>,
    pub outline_entries: Vec<OutlineEntry>,
}

/// Structured transcript reader document with one [`Chapter`] per attempt.
#[derive(Clone, Debug, Default)]
pub struct ReaderDocument {
    pub chapters: Vec<Chapter>,
}

// ---------------------------------------------------------------------------
// Internal flat projection types (matching apps/web/src/lib/runs/transcript/model.ts)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NoticeKind {
    Message,
    Status,
}

#[derive(Clone, Debug)]
enum NoticeOrigin {
    Session {
        session: AgentSessionView,
        event_tag: String,
    },
    Provider {
        session: AgentSessionView,
        retrying: bool,
        retries: u64,
        message: String,
    },
    Background {
        session: AgentSessionView,
        snapshot: bool,
    },
    ServerRestart {
        session: AgentSessionView,
    },
    Operator {
        operator: String,
    },
    Envelope {
        payload: Value,
    },
}

#[derive(Clone, Debug)]
struct ProjectedNotice {
    key: String,
    attempt_id: String,
    sequence: u64,
    latest_sequence: u64,
    received_at: String,
    kind: NoticeKind,
    label: String,
    detail: String,
    format: TextFormat,
    tone: NoticeTone,
    origin: NoticeOrigin,
    queued: Option<QueuedFor>,
    delivery: Option<MessageDelivery>,
}

impl ProjectedNotice {
    fn is_terminal(&self) -> bool {
        matches!(
            &self.origin,
            NoticeOrigin::Envelope { payload }
                if matches!(
                    payload.get("_tag").and_then(Value::as_str),
                    Some("Final" | "Failed" | "Interrupted")
                )
        )
    }
}

#[derive(Clone, Debug)]
enum ProjectedEntry {
    Notice(ProjectedNotice),
    Tool(ToolCallEntry),
}

impl ProjectedEntry {
    fn key(&self) -> &str {
        match self {
            Self::Notice(n) => n.key.as_str(),
            Self::Tool(t) => t.key.as_str(),
        }
    }

    fn attempt_id(&self) -> &str {
        match self {
            Self::Notice(n) => n.attempt_id.as_str(),
            Self::Tool(t) => t.attempt_id.as_str(),
        }
    }

    fn sequence(&self) -> u64 {
        match self {
            Self::Notice(n) => n.sequence,
            Self::Tool(t) => t.sequence,
        }
    }
}

/// Builds a [`ReaderDocument`] from raw transcript events, session state, attempts, and earlier
/// transcript cursors (before optional GitHub changes insertion).
pub fn build_chapters(
    events: &[TranscriptEventView],
    session_state: &[TranscriptEventView],
    attempts: &[AttemptView],
    earlier_unloaded: &HashSet<String>,
    harness_label_fn: &dyn Fn(&str) -> String,
) -> ReaderDocument {
    let mut terminal_attempts: HashSet<String> = attempts
        .iter()
        .filter(|a| a.outcome.is_some())
        .map(|a| a.id.clone())
        .collect();

    for ev in events {
        if matches!(ev.payload_tag(), "Final" | "Failed" | "Interrupted") {
            terminal_attempts.insert(ev.attempt_id.clone());
        }
    }

    let indexed = index_sessions(events, session_state, &terminal_attempts, earlier_unloaded);

    // Build session entries and record owner speaker by entry key.
    let mut sessions_by_attempt: HashMap<String, Vec<TranscriptSession>> = HashMap::new();
    let mut owner_speakers: HashMap<String, Speaker> = HashMap::new();
    let mut all_entries: Vec<ProjectedEntry> = Vec::new();

    for group in &indexed.groups {
        let mut entries = build_session_entries(group, harness_label_fn);
        for record in &group.interventions {
            entries.push(ProjectedEntry::Notice(intervention_notice(record)));
        }
        entries.sort_by_key(ProjectedEntry::sequence);

        let speaker = Speaker {
            name: if group.session.is_parent() {
                "Parent".to_owned()
            } else {
                group.session.agent().to_owned()
            },
            session_key: Some(group.key.clone()),
        };

        let held = group.status == SessionStatus::Live && group.held;
        let paused = group.status == SessionStatus::Live && group.paused;
        let idle = group.status == SessionStatus::Live && group.idle;
        let activity_label = session_activity_label(group.status, held, paused, idle, &entries);

        for entry in &entries {
            owner_speakers.insert(entry.key().to_owned(), speaker.clone());
        }
        all_entries.extend(entries);

        sessions_by_attempt
            .entry(group.attempt_id.clone())
            .or_default()
            .push(TranscriptSession {
                key: group.key.clone(),
                attempt_id: group.attempt_id.clone(),
                sequence: group.first_sequence,
                latest_sequence: group.latest_sequence,
                received_at: group.first_received_at.clone(),
                session: group.session.clone(),
                harness_session: group.harness_session.clone(),
                prompt: group.prompt.clone(),
                status: group.status,
                held,
                paused,
                idle,
                activity_label,
            });
    }

    // Add envelope entries (non-SessionEvent, non-Intervention receipt, non-inbound operator).
    let mut sorted_events: Vec<&TranscriptEventView> = events.iter().collect();
    sorted_events.sort_by_key(|ev| ev.sequence);

    for record in &sorted_events {
        let tag = record.payload_tag();
        if tag == "InterventionApplied" || tag == "InterventionRejected" || tag == "SessionEvent" {
            continue;
        }
        if record.direction == "inbound" && record.operator.is_some() && tag != "Cancel" {
            continue;
        }
        if let Some(notice) = envelope_notice(record, harness_label_fn) {
            all_entries.push(ProjectedEntry::Notice(notice));
        }
    }

    for record in &indexed.unmatched {
        let mut notice = intervention_notice(record);
        let target = record
            .payload
            .get("intervention")
            .and_then(|v| v.get("target"));
        let suffix = match target.and_then(|t| t.get("_tag")).and_then(Value::as_str) {
            Some("Parent") | None => "parent".to_owned(),
            _ => target
                .and_then(|t| t.get("sessionId"))
                .and_then(Value::as_str)
                .unwrap_or("child")
                .to_owned(),
        };
        notice.label = format!("{} · {suffix}", notice.label);
        all_entries.push(ProjectedEntry::Notice(notice));
    }

    all_entries.sort_by_key(ProjectedEntry::sequence);

    // Build deterministic chapter order: attempts sorted by number, then any extra attempt_ids in
    // entries.
    let mut sorted_attempts: Vec<&AttemptView> = attempts.iter().collect();
    sorted_attempts.sort_by_key(|a| a.number);

    let mut chapter_order: Vec<String> = Vec::new();
    let mut seen_chapters: HashSet<String> = HashSet::new();
    for a in &sorted_attempts {
        if seen_chapters.insert(a.id.clone()) {
            chapter_order.push(a.id.clone());
        }
    }
    for entry in &all_entries {
        if seen_chapters.insert(entry.attempt_id().to_owned()) {
            chapter_order.push(entry.attempt_id().to_owned());
        }
    }

    let chapters = chapter_order
        .into_iter()
        .map(|attempt_id| {
            let attempt = attempts.iter().find(|a| a.id == attempt_id);
            let own: Vec<&ProjectedEntry> = all_entries
                .iter()
                .filter(|entry| entry.attempt_id() == attempt_id)
                .collect();

            let envelope = own.iter().rev().find_map(|entry| match entry {
                ProjectedEntry::Notice(n) if n.is_terminal() => Some(n),
                _ => None,
            });
            let started = own.iter().find_map(|entry| match entry {
                ProjectedEntry::Notice(n) => match &n.origin {
                    NoticeOrigin::Envelope { payload }
                        if payload.get("_tag").and_then(Value::as_str) == Some("Started") =>
                    {
                        Some(payload)
                    }
                    _ => None,
                },
                _ => None,
            });

            let parent_info = match started {
                None => ChapterParent::Unreported,
                Some(payload) => match payload.get("parentModel").and_then(Value::as_str) {
                    Some(model) if !model.is_empty() => ChapterParent::Model(model.to_owned()),
                    _ => ChapterParent::NoSession,
                },
            };

            let end = resolve_attempt_end(envelope, attempt);
            let live = end.is_none() && !terminal_attempts.contains(&attempt_id);

            let sent: Vec<&TranscriptEventView> = sorted_events
                .iter()
                .copied()
                .filter(|ev| ev.attempt_id == attempt_id)
                .collect();

            let last_activity_at = sent
                .iter()
                .rev()
                .find(|ev| is_activity(ev))
                .map(|ev| ev.received_at.clone());

            let started_at = attempt
                .map(|a| a.started_at.clone())
                .or_else(|| sent.first().map(|ev| ev.received_at.clone()));
            let ended_at = attempt
                .and_then(|a| a.ended_at.clone())
                .or_else(|| envelope.map(|e| e.received_at.clone()));
            let span_ms = match (started_at.as_deref(), ended_at.as_deref()) {
                (Some(s), Some(e)) => match (parse_iso_millis(s), parse_iso_millis(e)) {
                    (Some(sm), Some(em)) if em >= sm => Some((em - sm) as u64),
                    _ => None,
                },
                _ => None,
            };

            let mut chapter_sessions = sessions_by_attempt.remove(&attempt_id).unwrap_or_default();
            chapter_sessions.sort_by(|left, right| {
                left.session
                    .is_child()
                    .cmp(&right.session.is_child())
                    .then_with(|| left.sequence.cmp(&right.sequence))
            });

            let state_label = chapter_state_label(live, end.as_ref(), attempt);
            let rows =
                build_chapter_rows(&own, &owner_speakers, end, envelope, attempt, &attempt_id);
            let meters = extract_pool_meters(&sent);
            let connectivity = if live {
                open_connectivity(&sent)
            } else {
                Vec::new()
            };

            let mut chapter = Chapter {
                key: format!("attempt:{attempt_id}"),
                attempt_id,
                attempt_number: attempt.map(|a| a.number),
                attempt: attempt.cloned(),
                live,
                state_label,
                started_at,
                ended_at,
                span_ms,
                parent_info,
                sessions: chapter_sessions,
                meters,
                last_activity_at,
                connectivity,
                rows,
                checkpoints: Vec::new(),
                outline_entries: Vec::new(),
            };
            let checkpoints = chapter_checkpoints(&chapter, harness_label_fn);
            let outline = fold_outline_entries(&checkpoints);
            chapter.checkpoints = checkpoints;
            chapter.outline_entries = outline;
            chapter
        })
        .collect();

    ReaderDocument { chapters }
}

mod outline;
pub use outline::{chapter_checkpoints, fold_outline_entries, refresh_chapter_outline};
mod notices;
use notices::*;
mod rows;
use rows::*;
