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
            let rows = build_chapter_rows(
                &own,
                &owner_speakers,
                end,
                envelope,
                attempt,
                &attempt_id,
            );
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

/// Computes the outline checkpoints for `chapter` in reading order.
pub fn chapter_checkpoints(
    chapter: &Chapter,
    harness_label_fn: &dyn Fn(&str) -> String,
) -> Vec<Checkpoint> {
    let mut out = Vec::new();
    for row in &chapter.rows {
        match row {
            ChapterRow::Message {
                key,
                speaker,
                from,
                text,
                undelivered,
                blocked,
                question,
                ..
            } => {
                let sentence = checkpoint_text(text);
                let label = checkpoint_label(&sentence);
                if *from == MessageFrom::Operator {
                    out.push(Checkpoint {
                        key: key.clone(),
                        session_key: speaker.session_key.clone(),
                        kind: CheckpointKind::Operator,
                        speaker: Some(speaker.name.clone()),
                        text: sentence,
                        label,
                        tone: if *undelivered {
                            NoticeTone::Failed
                        } else {
                            NoticeTone::Plain
                        },
                    });
                } else {
                    let kind = if *blocked {
                        CheckpointKind::Blocker
                    } else if *question {
                        CheckpointKind::Question
                    } else {
                        CheckpointKind::Turn
                    };
                    let tone = if *blocked {
                        NoticeTone::Failed
                    } else {
                        NoticeTone::Plain
                    };
                    out.push(Checkpoint {
                        key: key.clone(),
                        session_key: speaker.session_key.clone(),
                        kind,
                        speaker: Some(speaker.name.clone()),
                        text: sentence,
                        label,
                        tone,
                    });
                }
            }
            ChapterRow::Note {
                key,
                speaker,
                text,
                tone,
                connectivity,
                ..
            } => {
                if connectivity.is_none() && *tone != NoticeTone::Failed {
                    continue;
                }
                let sentence = checkpoint_text(text);
                let label = checkpoint_label(&sentence);
                out.push(Checkpoint {
                    key: key.clone(),
                    session_key: speaker.as_ref().and_then(|s| s.session_key.clone()),
                    kind: if connectivity.is_none() {
                        CheckpointKind::Operator
                    } else {
                        CheckpointKind::Notice
                    },
                    speaker: speaker.as_ref().map(|s| s.name.clone()),
                    text: sentence,
                    label,
                    tone: *tone,
                });
            }
            ChapterRow::Ending {
                key, speaker, end, ..
            } => {
                let (sentence, tone) = match end {
                    AttemptEnd::Succeeded { message, .. } => {
                        let txt = message
                            .as_deref()
                            .map(checkpoint_text)
                            .unwrap_or_else(|| "Succeeded".to_owned());
                        (txt, NoticeTone::Plain)
                    }
                    AttemptEnd::Failed { failure, .. } => {
                        let harness_label = match failure {
                            FailureView::ConfigurationFailure { harness, .. } => {
                                Some(harness_label_fn(harness))
                            }
                            _ => None,
                        };
                        let msg = failure.display_message(harness_label.as_deref());
                        (checkpoint_text(&msg), NoticeTone::Failed)
                    }
                    AttemptEnd::Canceled { .. } => ("Canceled".to_owned(), NoticeTone::Plain),
                };
                let label = checkpoint_label(&sentence);
                out.push(Checkpoint {
                    key: key.clone(),
                    session_key: speaker.as_ref().and_then(|s| s.session_key.clone()),
                    kind: CheckpointKind::Ending,
                    speaker: None,
                    text: sentence,
                    label,
                    tone,
                });
            }
            ChapterRow::Burst { .. }
            | ChapterRow::Delegation { .. }
            | ChapterRow::GitHubChange { .. }
            | ChapterRow::BoardMove { .. }
            | ChapterRow::LoopLabels { .. }
            | ChapterRow::EffectApplied { .. }
            | ChapterRow::ToolAction { .. } => {}
        }
    }
    out
}

/// Folds consecutive `CheckpointKind::Turn` checkpoints of the same session into a single
/// [`OutlineEntry::Turns`], keeping blockers, questions, operator inputs, notices, and endings as
/// standalone [`OutlineEntry::Mark`] entries.
pub fn fold_outline_entries(checkpoints: &[Checkpoint]) -> Vec<OutlineEntry> {
    let mut entries: Vec<OutlineEntry> = Vec::new();
    for checkpoint in checkpoints {
        if checkpoint.kind != CheckpointKind::Turn {
            entries.push(OutlineEntry::Mark(checkpoint.clone()));
            continue;
        }
        let same_session_turns = matches!(
            entries.last(),
            Some(OutlineEntry::Turns { session_key, .. }) if *session_key == checkpoint.session_key
        );
        if same_session_turns
            && let Some(OutlineEntry::Turns { turns, .. }) = entries.last_mut()
        {
            turns.push(checkpoint.clone());
        } else {
            entries.push(OutlineEntry::Turns {
                key: format!("turns:{}", checkpoint.key),
                speaker: checkpoint
                    .speaker
                    .clone()
                    .unwrap_or_else(|| "Parent".to_owned()),
                session_key: checkpoint.session_key.clone(),
                turns: vec![checkpoint.clone()],
            });
        }
    }
    entries
}

/// Recomputes `checkpoints` and `outline_entries` on a chapter (for example after mutating rows).
pub fn refresh_chapter_outline(chapter: &mut Chapter, harness_label_fn: &dyn Fn(&str) -> String) {
    let checkpoints = chapter_checkpoints(chapter, harness_label_fn);
    let outline = fold_outline_entries(&checkpoints);
    chapter.checkpoints = checkpoints;
    chapter.outline_entries = outline;
}

// ---------------------------------------------------------------------------
// Internal projection helpers
// ---------------------------------------------------------------------------

fn build_session_entries(
    group: &SessionGroup,
    harness_label_fn: &dyn Fn(&str) -> String,
) -> Vec<ProjectedEntry> {
    let mut entries: Vec<ProjectedNotice> = Vec::new();
    let mut tools: BTreeMap<String, ToolCallEntry> = BTreeMap::new();
    let mut snapshot_seen = false;
    let session_id = group.session.id().unwrap_or("");
    let agent_name = group.session.agent();

    for record in &group.events {
        let ev = &record.raw_event;
        match record.event_tag.as_str() {
            "ToolStarted" | "ToolFinished" => {
                let call_id = ev.get("callId").and_then(Value::as_str).unwrap_or("");
                let tool_name = ev
                    .get("tool")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_owned();
                let key = serde_json::to_string(&(&group.attempt_id, session_id, call_id))
                    .unwrap_or_else(|_| format!("{}:{session_id}:{call_id}", group.attempt_id));
                let previous = tools.get(&key);
                let prev_seq = previous.map_or(record.sequence, |t| t.sequence);
                let prev_received =
                    previous.map_or_else(|| record.received_at.clone(), |t| t.received_at.clone());
                let start = if record.event_tag == "ToolStarted" {
                    Some(ToolStart {
                        received_at: record.received_at.clone(),
                        input: ev.get("input").cloned().unwrap_or(Value::Null),
                    })
                } else {
                    previous.and_then(|t| t.start.clone())
                };
                let state = if record.event_tag == "ToolFinished" {
                    let is_err = ev
                        .get("isError")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let output = ev.get("output").cloned().unwrap_or(Value::Null);
                    if is_err {
                        ToolState::Error {
                            received_at: record.received_at.clone(),
                            output,
                        }
                    } else {
                        ToolState::Finished {
                            received_at: record.received_at.clone(),
                            output,
                        }
                    }
                } else if let Some(prev) = previous {
                    prev.state.clone()
                } else if group.status == SessionStatus::Live {
                    ToolState::Running
                } else {
                    ToolState::Stopped
                };
                tools.insert(
                    key.clone(),
                    ToolCallEntry {
                        key,
                        attempt_id: group.attempt_id.clone(),
                        sequence: prev_seq,
                        latest_sequence: record.sequence,
                        received_at: prev_received,
                        name: tool_name,
                        start,
                        state,
                    },
                );
            }
            "ProviderRetrying" => {
                let retries = ev.get("retries").and_then(Value::as_u64).unwrap_or(1);
                let message = ev
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                entries.push(ProjectedNotice {
                    key: format!("event:{}", record.sequence),
                    attempt_id: group.attempt_id.clone(),
                    sequence: record.sequence,
                    latest_sequence: record.sequence,
                    received_at: record.received_at.clone(),
                    kind: NoticeKind::Status,
                    label: format!("{agent_name}: provider unreachable"),
                    detail: message.clone(),
                    format: TextFormat::Plain,
                    tone: NoticeTone::Warning,
                    origin: NoticeOrigin::Provider {
                        session: group.session.clone(),
                        retrying: true,
                        retries,
                        message,
                    },
                    queued: None,
                    delivery: None,
                });
            }
            "ProviderRecovered" => {
                let retries = ev.get("retries").and_then(Value::as_u64).unwrap_or(1);
                entries.push(ProjectedNotice {
                    key: format!("event:{}", record.sequence),
                    attempt_id: group.attempt_id.clone(),
                    sequence: record.sequence,
                    latest_sequence: record.sequence,
                    received_at: record.received_at.clone(),
                    kind: NoticeKind::Status,
                    label: format!("{agent_name}: provider reachable again"),
                    detail: format!("After {}", retries_label(retries)),
                    format: TextFormat::Plain,
                    tone: NoticeTone::Plain,
                    origin: NoticeOrigin::Provider {
                        session: group.session.clone(),
                        retrying: false,
                        retries,
                        message: String::new(),
                    },
                    queued: None,
                    delivery: None,
                });
            }
            "BackgroundWorkUpdated" => {
                let first = !snapshot_seen;
                snapshot_seen = true;
                let work = ev.get("work").and_then(Value::as_array);
                if first && group.earlier_loaded && work.is_some_and(Vec::is_empty) {
                    continue;
                }
                entries.push(ProjectedNotice {
                    key: format!("event:{}", record.sequence),
                    attempt_id: group.attempt_id.clone(),
                    sequence: record.sequence,
                    latest_sequence: record.sequence,
                    received_at: record.received_at.clone(),
                    kind: NoticeKind::Status,
                    label: format!("{agent_name} background work"),
                    detail: background_work_text(work),
                    format: TextFormat::Plain,
                    tone: NoticeTone::Plain,
                    origin: NoticeOrigin::Background {
                        session: group.session.clone(),
                        snapshot: true,
                    },
                    queued: None,
                    delivery: None,
                });
            }
            "SessionFinished"
                if ev
                    .get("backgroundWaitLimitPassed")
                    .and_then(Value::as_bool)
                    .unwrap_or(false) =>
            {
                entries.push(ProjectedNotice {
                    key: format!("event:{}", record.sequence),
                    attempt_id: group.attempt_id.clone(),
                    sequence: record.sequence,
                    latest_sequence: record.sequence,
                    received_at: record.received_at.clone(),
                    kind: NoticeKind::Status,
                    label: format!("{agent_name} finished"),
                    detail: "Its background work outlasted the wait limit, so usine returned its last answer".to_owned(),
                    format: TextFormat::Plain,
                    tone: NoticeTone::Warning,
                    origin: NoticeOrigin::Background {
                        session: group.session.clone(),
                        snapshot: false,
                    },
                    queued: None,
                    delivery: None,
                });
            }
            "TextOutput" => {
                let text = ev
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                entries.push(ProjectedNotice {
                    key: format!("event:{}", record.sequence),
                    attempt_id: group.attempt_id.clone(),
                    sequence: record.sequence,
                    latest_sequence: record.sequence,
                    received_at: record.received_at.clone(),
                    kind: NoticeKind::Message,
                    label: agent_name.to_owned(),
                    detail: text,
                    format: TextFormat::Markdown,
                    tone: NoticeTone::Plain,
                    origin: NoticeOrigin::Session {
                        session: group.session.clone(),
                        event_tag: "TextOutput".to_owned(),
                    },
                    queued: None,
                    delivery: None,
                });
            }
            "SessionStarted" => {
                let detail = group
                    .session
                    .brain()
                    .map(|b| brain_line(b, harness_label_fn))
                    .unwrap_or_default();
                entries.push(ProjectedNotice {
                    key: format!("event:{}", record.sequence),
                    attempt_id: group.attempt_id.clone(),
                    sequence: record.sequence,
                    latest_sequence: record.sequence,
                    received_at: record.received_at.clone(),
                    kind: NoticeKind::Status,
                    label: format!("{agent_name} started"),
                    detail,
                    format: TextFormat::Plain,
                    tone: NoticeTone::Plain,
                    origin: NoticeOrigin::Session {
                        session: group.session.clone(),
                        event_tag: "SessionStarted".to_owned(),
                    },
                    queued: None,
                    delivery: None,
                });
            }
            "SessionIdle" => {
                entries.push(ProjectedNotice {
                    key: format!("event:{}", record.sequence),
                    attempt_id: group.attempt_id.clone(),
                    sequence: record.sequence,
                    latest_sequence: record.sequence,
                    received_at: record.received_at.clone(),
                    kind: NoticeKind::Status,
                    label: format!("{agent_name} idle"),
                    detail: "Session open for operator input".to_owned(),
                    format: TextFormat::Plain,
                    tone: NoticeTone::Plain,
                    origin: NoticeOrigin::Session {
                        session: group.session.clone(),
                        event_tag: "SessionIdle".to_owned(),
                    },
                    queued: None,
                    delivery: None,
                });
            }
            "SessionResumed" => {
                entries.push(ProjectedNotice {
                    key: format!("event:{}", record.sequence),
                    attempt_id: group.attempt_id.clone(),
                    sequence: record.sequence,
                    latest_sequence: record.sequence,
                    received_at: record.received_at.clone(),
                    kind: NoticeKind::Status,
                    label: format!("{agent_name} resumed"),
                    detail: String::new(),
                    format: TextFormat::Plain,
                    tone: NoticeTone::Plain,
                    origin: NoticeOrigin::Session {
                        session: group.session.clone(),
                        event_tag: "SessionResumed".to_owned(),
                    },
                    queued: None,
                    delivery: None,
                });
            }
            "SessionFinished" => {
                entries.push(ProjectedNotice {
                    key: format!("event:{}", record.sequence),
                    attempt_id: group.attempt_id.clone(),
                    sequence: record.sequence,
                    latest_sequence: record.sequence,
                    received_at: record.received_at.clone(),
                    kind: NoticeKind::Status,
                    label: format!("{agent_name} finished"),
                    detail: String::new(),
                    format: TextFormat::Plain,
                    tone: NoticeTone::Plain,
                    origin: NoticeOrigin::Session {
                        session: group.session.clone(),
                        event_tag: "SessionFinished".to_owned(),
                    },
                    queued: None,
                    delivery: None,
                });
            }
            _ => {}
        }
    }

    let mut combined: Vec<ProjectedEntry> = entries
        .into_iter()
        .map(ProjectedEntry::Notice)
        .chain(tools.into_values().map(ProjectedEntry::Tool))
        .collect();
    combined.sort_by_key(ProjectedEntry::sequence);
    combined
}

fn background_work_text(work: Option<&Vec<Value>>) -> String {
    let Some(running) = work else {
        return "Background work not reported".to_owned();
    };
    if running.is_empty() {
        return "No background work".to_owned();
    }
    let items: Vec<String> = running
        .iter()
        .map(|entry| {
            let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
            let desc = entry
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("");
            let kind_suffix = match entry.get("kind").and_then(Value::as_str) {
                Some("command") => " (command)",
                Some("agent") => " (agent)",
                _ => "",
            };
            let name = if desc.is_empty() { id } else { desc };
            format!("{name}{kind_suffix}")
        })
        .collect();
    format!("Background work: {}", items.join(", "))
}

fn intervention_notice(record: &InterventionRecord) -> ProjectedNotice {
    let payload = &record.payload;
    let payload_tag = payload.get("_tag").and_then(Value::as_str).unwrap_or("");
    let rejected = payload_tag == "InterventionRejected";
    let intervention = payload.get("intervention");
    let operator = intervention
        .and_then(|v| v.get("operator"))
        .and_then(Value::as_str)
        .unwrap_or("Operator")
        .to_owned();
    let target_tag = intervention
        .and_then(|v| v.get("target"))
        .and_then(|v| v.get("_tag"))
        .and_then(Value::as_str)
        .unwrap_or("Parent");
    let action = intervention.and_then(|v| v.get("action"));
    let action_tag = action
        .and_then(|v| v.get("_tag"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let action_message = action
        .and_then(|v| v.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let is_message = matches!(action_tag, "OperatorMessage" | "Steer");

    let state = payload.get("state");
    let forwarded = !rejected
        && state
            .and_then(|s| s.get("forwardedTo"))
            .and_then(Value::as_str)
            .is_some();
    let is_queued = !rejected
        && state
            .and_then(|s| s.get("queued"))
            .and_then(Value::as_bool)
            .unwrap_or(false);

    let queued = if is_queued {
        if target_tag == "Parent" && !forwarded {
            Some(QueuedFor::Parent)
        } else {
            Some(QueuedFor::Child)
        }
    } else {
        None
    };

    let delivery = if !is_message {
        None
    } else if rejected {
        (action_tag == "Steer").then_some(MessageDelivery::NotActedOn)
    } else if forwarded {
        Some(MessageDelivery::Forwarded)
    } else if is_queued {
        None
    } else if target_tag == "Parent" {
        Some(MessageDelivery::Parent)
    } else {
        Some(MessageDelivery::Child)
    };

    let target_noun = if target_tag == "Parent" {
        "parent"
    } else {
        "child"
    };
    let label = if rejected {
        format!("{operator} · not delivered")
    } else if is_message {
        operator.clone()
    } else if action_tag == "Release" {
        format!("{operator} released the {target_noun}")
    } else {
        format!("{operator} paused the session")
    };

    let detail = if rejected {
        let rejection = payload
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Intervention rejected");
        if is_message {
            format!("{action_message}\n\n{rejection}")
        } else {
            rejection.to_owned()
        }
    } else if is_message {
        action_message.to_owned()
    } else {
        String::new()
    };

    ProjectedNotice {
        key: format!("event:{}", record.sequence),
        attempt_id: record.attempt_id.clone(),
        sequence: record.sequence,
        latest_sequence: record.sequence,
        received_at: record.received_at.clone(),
        kind: if is_message {
            NoticeKind::Message
        } else {
            NoticeKind::Status
        },
        label,
        detail,
        format: if is_message {
            TextFormat::Markdown
        } else {
            TextFormat::Plain
        },
        tone: if rejected {
            NoticeTone::Failed
        } else {
            NoticeTone::Plain
        },
        origin: NoticeOrigin::Operator { operator },
        queued,
        delivery,
    }
}

fn envelope_notice(
    record: &TranscriptEventView,
    harness_label_fn: &dyn Fn(&str) -> String,
) -> Option<ProjectedNotice> {
    let payload = &record.payload;
    let tag = record.payload_tag();
    let (kind, label, detail, format, tone) = match tag {
        "Started" => {
            let mut parts = Vec::new();
            if let Some(model) = payload.get("parentModel").and_then(Value::as_str) {
                parts.push(model.to_owned());
            }
            if let Some(msg) = conflicting_salvage_message(payload.get("conflictingSalvage")) {
                parts.push(msg);
            }
            (
                NoticeKind::Status,
                "Attempt started".to_owned(),
                parts.join(". "),
                TextFormat::Plain,
                NoticeTone::Plain,
            )
        }
        "Final" => {
            let msg = payload
                .get("result")
                .and_then(|r| r.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            (
                NoticeKind::Status,
                "Attempt finished".to_owned(),
                msg,
                TextFormat::Markdown,
                NoticeTone::Plain,
            )
        }
        "Failed" => {
            let failure = payload
                .get("failure")
                .and_then(|v| serde_json::from_value::<FailureView>(v.clone()).ok())
                .unwrap_or_default();
            let h_label = match &failure {
                FailureView::ConfigurationFailure { harness, .. } => {
                    Some(harness_label_fn(harness))
                }
                _ => None,
            };
            (
                NoticeKind::Status,
                "Attempt failed".to_owned(),
                failure.display_message(h_label.as_deref()),
                TextFormat::Plain,
                NoticeTone::Failed,
            )
        }
        "Cancel" => (
            NoticeKind::Status,
            "Cancel requested".to_owned(),
            "Attempt stopping".to_owned(),
            TextFormat::Plain,
            NoticeTone::Plain,
        ),
        "Interrupted" => (
            NoticeKind::Status,
            "Interrupted".to_owned(),
            "Attempt stopped".to_owned(),
            TextFormat::Plain,
            NoticeTone::Plain,
        ),
        "Steer" | "OperatorMessage" => {
            let msg = payload
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            (
                NoticeKind::Message,
                "Operator".to_owned(),
                msg,
                TextFormat::Markdown,
                NoticeTone::Plain,
            )
        }
        "Interrupt" => (
            NoticeKind::Status,
            "Interrupt requested".to_owned(),
            "Sent by the operator".to_owned(),
            TextFormat::Plain,
            NoticeTone::Plain,
        ),
        "Release" => (
            NoticeKind::Status,
            "Released".to_owned(),
            "Held child released by the operator".to_owned(),
            TextFormat::Plain,
            NoticeTone::Plain,
        ),
        "WorkerUnresponsive" => {
            let worker = payload
                .get("worker")
                .and_then(Value::as_str)
                .unwrap_or("worker");
            let last = payload
                .get("lastAnsweredAt")
                .and_then(Value::as_str)
                .map(clock_label)
                .unwrap_or_default();
            let reason = payload
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            (
                NoticeKind::Status,
                format!("{worker} silent since {last}"),
                reason,
                TextFormat::Plain,
                NoticeTone::Warning,
            )
        }
        "WorkerResponsive" => {
            let worker = payload
                .get("worker")
                .and_then(Value::as_str)
                .unwrap_or("worker");
            let recovered = payload
                .get("recovered")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let label = if recovered {
                format!("{worker} answering again")
            } else {
                format!("{worker} answering")
            };
            let detail = if recovered {
                let last_ms = payload
                    .get("lastAnsweredAt")
                    .and_then(Value::as_str)
                    .and_then(parse_iso_millis);
                let rec_ms = parse_iso_millis(&record.received_at);
                match (rec_ms, last_ms) {
                    (Some(r), Some(l)) => format!("Silent for {}", duration_label(r - l)),
                    _ => String::new(),
                }
            } else {
                String::new()
            };
            (
                NoticeKind::Status,
                label,
                detail,
                TextFormat::Plain,
                NoticeTone::Plain,
            )
        }
        _ => return None,
    };

    Some(ProjectedNotice {
        key: format!("event:{}", record.sequence),
        attempt_id: record.attempt_id.clone(),
        sequence: record.sequence,
        latest_sequence: record.sequence,
        received_at: record.received_at.clone(),
        kind,
        label,
        detail,
        format,
        tone,
        origin: NoticeOrigin::Envelope {
            payload: payload.clone(),
        },
        queued: None,
        delivery: None,
    })
}

fn conflicting_salvage_message(value: Option<&Value>) -> Option<String> {
    let obj = value?.as_object()?;
    let git_ref = obj.get("ref")?.as_str()?;
    let commit = obj.get("commit")?.as_str()?;
    let short: String = commit.chars().take(7).collect();
    Some(format!(
        "Not applied: the previous attempt's work on {git_ref} at {short} conflicts with the current revision. It is still on {git_ref}"
    ))
}

fn session_activity_label(
    status: SessionStatus,
    held: bool,
    paused: bool,
    idle: bool,
    entries: &[ProjectedEntry],
) -> String {
    if status != SessionStatus::Live {
        return status.label().to_owned();
    }
    if paused {
        return "Paused".to_owned();
    }
    if held {
        return if idle {
            "Held, waiting for input".to_owned()
        } else {
            "Held, working".to_owned()
        };
    }
    if idle {
        return "Waiting for input".to_owned();
    }
    if let Some(tool) = entries.iter().rev().find_map(|entry| match entry {
        ProjectedEntry::Tool(t) if t.state.is_running() => Some(t),
        _ => None,
    }) {
        format!("Running {}", tool.name)
    } else {
        "Working".to_owned()
    }
}

fn resolve_attempt_end(
    envelope: Option<&ProjectedNotice>,
    attempt: Option<&AttemptView>,
) -> Option<AttemptEnd> {
    let salvage = attempt.and_then(|a| a.salvage.clone());
    let final_message = envelope.and_then(|env| match &env.origin {
        NoticeOrigin::Envelope { payload }
            if payload.get("_tag").and_then(Value::as_str) == Some("Final") =>
        {
            payload
                .get("result")
                .and_then(|r| r.get("message"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        }
        _ => None,
    });

    if let Some(outcome) = attempt.and_then(|a| a.outcome.as_ref()) {
        return match outcome {
            AttemptOutcomeView::AwaitingCi | AttemptOutcomeView::HandedOff => None,
            AttemptOutcomeView::Succeeded { outcome: picked } => Some(AttemptEnd::Succeeded {
                message: final_message,
                outcome: picked.clone(),
            }),
            AttemptOutcomeView::Failed {
                failure,
                report,
                outcome: picked,
            } => Some(AttemptEnd::Failed {
                failure: failure.clone(),
                report: report.clone(),
                outcome: picked.clone(),
                salvage,
            }),
            AttemptOutcomeView::Canceled => Some(AttemptEnd::Canceled { salvage }),
            AttemptOutcomeView::Unknown => None,
        };
    }

    let env = envelope?;
    let NoticeOrigin::Envelope { payload } = &env.origin else {
        return None;
    };
    match payload.get("_tag").and_then(Value::as_str) {
        Some("Final") => Some(AttemptEnd::Succeeded {
            message: final_message,
            outcome: None,
        }),
        Some("Failed") => {
            let failure = payload
                .get("failure")
                .and_then(|v| serde_json::from_value::<FailureView>(v.clone()).ok())
                .unwrap_or_default();
            Some(AttemptEnd::Failed {
                failure,
                report: None,
                outcome: None,
                salvage,
            })
        }
        Some("Interrupted") => Some(AttemptEnd::Canceled { salvage }),
        _ => None,
    }
}

fn chapter_state_label(
    live: bool,
    end: Option<&AttemptEnd>,
    attempt: Option<&AttemptView>,
) -> String {
    if live {
        return "Running".to_owned();
    }
    if let Some(attempt_end) = end {
        return match attempt_end {
            AttemptEnd::Succeeded { outcome, .. } => match outcome.as_deref() {
                Some(slug) if !slug.trim().is_empty() => slug.replace(['-', '_'], " "),
                _ => "Succeeded".to_owned(),
            },
            AttemptEnd::Failed { .. } => "Failed".to_owned(),
            AttemptEnd::Canceled { .. } => "Canceled".to_owned(),
        };
    }
    match attempt.and_then(|a| a.outcome.as_ref()) {
        Some(AttemptOutcomeView::AwaitingCi) => "Waiting for CI".to_owned(),
        Some(AttemptOutcomeView::HandedOff) => "Handed off".to_owned(),
        _ => "Finished".to_owned(),
    }
}

fn build_chapter_rows(
    entries: &[&ProjectedEntry],
    owners: &HashMap<String, Speaker>,
    end: Option<AttemptEnd>,
    envelope: Option<&ProjectedNotice>,
    attempt: Option<&AttemptView>,
    attempt_id: &str,
) -> Vec<ChapterRow> {
    let mut rows: Vec<ChapterRow> = Vec::new();
    let ending_comparable = end
        .as_ref()
        .and_then(AttemptEnd::terminal_text)
        .map(comparable_text);
    let mut child_texts: HashSet<String> = HashSet::new();
    let mut replaced: Option<(String, Speaker)> = None;
    let mut burst: Vec<ToolCallEntry> = Vec::new();
    let mut burst_speaker: Option<Speaker> = None;
    let mut retrying: HashMap<String, usize> = HashMap::new();
    let mut snapshots: HashMap<String, usize> = HashMap::new();
    let mut after_burst: Vec<(String, ChapterRow)> = Vec::new();

    let flush = |rows: &mut Vec<ChapterRow>,
                 burst: &mut Vec<ToolCallEntry>,
                 burst_speaker: &mut Option<Speaker>,
                 after_burst: &mut Vec<(String, ChapterRow)>,
                 snapshots: &mut HashMap<String, usize>| {
        if let Some(first) = burst.first()
            && let Some(speaker) = burst_speaker.take()
        {
            let key = format!("burst:{}", first.key);
            let tools = std::mem::take(burst);
            rows.push(ChapterRow::Burst {
                key,
                speaker,
                tools,
            });
        } else {
            burst.clear();
            *burst_speaker = None;
        }
        for (session_id, row) in after_burst.drain(..) {
            snapshots.insert(session_id, rows.len());
            rows.push(row);
        }
    };

    for entry in entries {
        let owner = owners.get(entry.key()).cloned();
        match entry {
            ProjectedEntry::Tool(tool) => {
                let speaker = owner.unwrap_or_else(|| Speaker {
                    name: "Parent".to_owned(),
                    session_key: None,
                });
                if present_tool(&tool.name, tool.input(), tool.output()).category
                    == ToolCategory::Agent
                {
                    flush(
                        &mut rows,
                        &mut burst,
                        &mut burst_speaker,
                        &mut after_burst,
                        &mut snapshots,
                    );
                    rows.push(ChapterRow::Delegation {
                        key: tool.key.clone(),
                        speaker,
                        tool: tool.clone(),
                    });
                    continue;
                }
                if let Some(current_speaker) = &burst_speaker
                    && current_speaker.session_key != speaker.session_key
                {
                    flush(
                        &mut rows,
                        &mut burst,
                        &mut burst_speaker,
                        &mut after_burst,
                        &mut snapshots,
                    );
                }
                burst_speaker = Some(speaker);
                burst.push(tool.clone());
            }
            ProjectedEntry::Notice(notice) => {
                if notice.is_terminal() {
                    continue;
                }
                match &notice.origin {
                    NoticeOrigin::Session { session, event_tag } => {
                        let speaker = owner.unwrap_or_else(|| Speaker {
                            name: session.agent().to_owned(),
                            session_key: None,
                        });
                        if event_tag == "TextOutput" {
                            let norm = comparable_text(&notice.detail);
                            if ending_comparable.as_deref() == Some(norm.as_str()) {
                                if replaced.is_none() {
                                    replaced = Some((notice.received_at.clone(), speaker));
                                }
                                continue;
                            }
                            let is_child = session.is_child();
                            if !is_child && child_texts.contains(&norm) {
                                continue;
                            }
                            if is_child {
                                child_texts.insert(norm);
                            }
                            flush(
                                &mut rows,
                                &mut burst,
                                &mut burst_speaker,
                                &mut after_burst,
                                &mut snapshots,
                            );
                            let marker = answer_marker(&notice.detail);
                            rows.push(ChapterRow::Message {
                                key: notice.key.clone(),
                                sequence: notice.sequence,
                                latest_sequence: notice.latest_sequence,
                                received_at: notice.received_at.clone(),
                                speaker,
                                from: MessageFrom::Agent,
                                text: without_marker(&notice.detail).to_owned(),
                                format: notice.format,
                                undelivered: false,
                                queued: None,
                                delivery: None,
                                blocked: marker == Some(AnswerMarker::Blocked),
                                question: marker == Some(AnswerMarker::Question),
                            });
                            continue;
                        }
                        if event_tag == "SessionIdle" || event_tag == "SessionResumed" {
                            flush(
                                &mut rows,
                                &mut burst,
                                &mut burst_speaker,
                                &mut after_burst,
                                &mut snapshots,
                            );
                            rows.push(ChapterRow::Note {
                                key: notice.key.clone(),
                                sequence: notice.sequence,
                                latest_sequence: notice.latest_sequence,
                                received_at: notice.received_at.clone(),
                                speaker: Some(speaker),
                                text: if event_tag == "SessionIdle" {
                                    "Waiting for operator input".to_owned()
                                } else {
                                    "Resumed".to_owned()
                                },
                                tone: NoticeTone::Plain,
                                connectivity: None,
                            });
                        }
                    }
                    NoticeOrigin::Provider {
                        session,
                        retrying: is_retrying,
                        retries,
                        message,
                    } => {
                        let speaker = owner.unwrap_or_else(|| Speaker {
                            name: session.agent().to_owned(),
                            session_key: None,
                        });
                        let sid = session.id().unwrap_or("").to_owned();
                        flush(
                            &mut rows,
                            &mut burst,
                            &mut burst_speaker,
                            &mut after_burst,
                            &mut snapshots,
                        );
                        if !is_retrying {
                            retrying.remove(&sid);
                            rows.push(ChapterRow::Note {
                                key: notice.key.clone(),
                                sequence: notice.sequence,
                                latest_sequence: notice.latest_sequence,
                                received_at: notice.received_at.clone(),
                                speaker: Some(speaker),
                                text: format!(
                                    "Provider reachable again after {}",
                                    retries_label(*retries)
                                ),
                                tone: NoticeTone::Plain,
                                connectivity: None,
                            });
                            continue;
                        }
                        let text = format!(
                            "Provider unreachable, {} so far. {message}",
                            retries_label(*retries)
                        );
                        if let Some(&streak_idx) = retrying.get(&sid)
                            && streak_idx + 1 == rows.len()
                            && let Some(ChapterRow::Note {
                                latest_sequence,
                                text: existing_text,
                                ..
                            }) = rows.get_mut(streak_idx)
                        {
                            *latest_sequence = notice.latest_sequence;
                            *existing_text = text;
                            continue;
                        }
                        retrying.insert(sid.clone(), rows.len());
                        rows.push(ChapterRow::Note {
                            key: notice.key.clone(),
                            sequence: notice.sequence,
                            latest_sequence: notice.latest_sequence,
                            received_at: notice.received_at.clone(),
                            speaker: Some(speaker),
                            text,
                            tone: NoticeTone::Warning,
                            connectivity: Some(ConnectivityNote::ProviderRetrying {
                                session_id: sid,
                            }),
                        });
                    }
                    NoticeOrigin::Background { session, snapshot } => {
                        let speaker = owner.unwrap_or_else(|| Speaker {
                            name: session.agent().to_owned(),
                            session_key: None,
                        });
                        let sid = session.id().unwrap_or("").to_owned();
                        let note = ChapterRow::Note {
                            key: notice.key.clone(),
                            sequence: notice.sequence,
                            latest_sequence: notice.latest_sequence,
                            received_at: notice.received_at.clone(),
                            speaker: Some(speaker),
                            text: notice.detail.clone(),
                            tone: notice.tone,
                            connectivity: None,
                        };
                        if *snapshot && !burst.is_empty() {
                            let merged = if let Some(pos) =
                                after_burst.iter().position(|(id, _)| *id == sid)
                            {
                                let (_, mut prev) = after_burst.remove(pos);
                                if let ChapterRow::Note {
                                    latest_sequence,
                                    text,
                                    ..
                                } = &mut prev
                                {
                                    *latest_sequence = notice.latest_sequence;
                                    *text = notice.detail.clone();
                                }
                                prev
                            } else {
                                note
                            };
                            after_burst.push((sid, merged));
                            continue;
                        }
                        flush(
                            &mut rows,
                            &mut burst,
                            &mut burst_speaker,
                            &mut after_burst,
                            &mut snapshots,
                        );
                        if *snapshot
                            && let Some(&latest_idx) = snapshots.get(&sid)
                            && latest_idx + 1 == rows.len()
                            && let Some(ChapterRow::Note {
                                latest_sequence,
                                text,
                                ..
                            }) = rows.get_mut(latest_idx)
                        {
                            *latest_sequence = notice.latest_sequence;
                            *text = notice.detail.clone();
                            continue;
                        }
                        if *snapshot {
                            snapshots.insert(sid, rows.len());
                        }
                        rows.push(note);
                    }
                    NoticeOrigin::Envelope { payload }
                        if payload.get("_tag").and_then(Value::as_str) == Some("Started") =>
                    {
                        if let Some(msg) =
                            conflicting_salvage_message(payload.get("conflictingSalvage"))
                        {
                            flush(
                                &mut rows,
                                &mut burst,
                                &mut burst_speaker,
                                &mut after_burst,
                                &mut snapshots,
                            );
                            rows.push(ChapterRow::Note {
                                key: notice.key.clone(),
                                sequence: notice.sequence,
                                latest_sequence: notice.latest_sequence,
                                received_at: notice.received_at.clone(),
                                speaker: None,
                                text: msg,
                                tone: NoticeTone::Plain,
                                connectivity: None,
                            });
                        }
                    }
                    other_origin => {
                        flush(
                            &mut rows,
                            &mut burst,
                            &mut burst_speaker,
                            &mut after_burst,
                            &mut snapshots,
                        );
                        if notice.kind == NoticeKind::Message {
                            let name = match other_origin {
                                NoticeOrigin::Operator { operator } => operator.clone(),
                                _ => notice.label.clone(),
                            };
                            rows.push(ChapterRow::Message {
                                key: notice.key.clone(),
                                sequence: notice.sequence,
                                latest_sequence: notice.latest_sequence,
                                received_at: notice.received_at.clone(),
                                speaker: Speaker {
                                    name,
                                    session_key: owner.and_then(|s| s.session_key),
                                },
                                from: MessageFrom::Operator,
                                text: notice.detail.clone(),
                                format: notice.format,
                                undelivered: notice.tone == NoticeTone::Failed,
                                queued: notice.queued,
                                delivery: notice.delivery,
                                blocked: false,
                                question: false,
                            });
                        } else {
                            let text = if notice.detail.is_empty() {
                                notice.label.clone()
                            } else {
                                format!("{}. {}", notice.label, notice.detail)
                            };
                            let connectivity = worker_connectivity_note(other_origin);
                            rows.push(ChapterRow::Note {
                                key: notice.key.clone(),
                                sequence: notice.sequence,
                                latest_sequence: notice.latest_sequence,
                                received_at: notice.received_at.clone(),
                                speaker: None,
                                text,
                                tone: notice.tone,
                                connectivity,
                            });
                        }
                    }
                }
            }
        }
    }

    flush(
        &mut rows,
        &mut burst,
        &mut burst_speaker,
        &mut after_burst,
        &mut snapshots,
    );

    if let Some(attempt_end) = end {
        let position = envelope.map(|env| RowPosition {
            key: env.key.clone(),
            sequence: env.sequence,
            latest_sequence: env.latest_sequence,
            received_at: env.received_at.clone(),
        });
        let key = envelope
            .map(|env| env.key.clone())
            .unwrap_or_else(|| format!("ending:{attempt_id}"));
        let (replaced_at, replaced_speaker) = match replaced {
            Some((at, spk)) => (Some(at), Some(spk)),
            None => (None, None),
        };
        let received_at = replaced_at
            .or_else(|| position.as_ref().map(|p| p.received_at.clone()))
            .or_else(|| attempt.and_then(|a| a.ended_at.clone()));
        rows.push(ChapterRow::Ending {
            key,
            position,
            received_at,
            speaker: replaced_speaker,
            end: attempt_end,
            out_of_memory: attempt.and_then(|a| a.out_of_memory.clone()),
        });
    }

    rows
}

fn worker_connectivity_note(origin: &NoticeOrigin) -> Option<ConnectivityNote> {
    let NoticeOrigin::Envelope { payload } = origin else {
        return None;
    };
    match payload.get("_tag").and_then(Value::as_str) {
        Some("WorkerUnresponsive") => Some(ConnectivityNote::WorkerSilent),
        Some("WorkerResponsive")
            if payload
                .get("recovered")
                .and_then(Value::as_bool)
                .unwrap_or(true) =>
        {
            Some(ConnectivityNote::WorkerAnswers)
        }
        _ => None,
    }
}

fn is_activity(event: &TranscriptEventView) -> bool {
    if event.direction != "outbound" {
        return false;
    }
    let tag = event.payload_tag();
    if tag == "WorkerUnresponsive" || tag == "WorkerResponsive" {
        return false;
    }
    if tag == "SessionEvent"
        && matches!(
            event.session_event_tag(),
            Some("PoolRateLimitsUpdated" | "ProviderRetrying")
        )
    {
        return false;
    }
    true
}

fn extract_pool_meters(events: &[&TranscriptEventView]) -> Vec<PoolMeter> {
    let mut order: Vec<String> = Vec::new();
    let mut latest: HashMap<String, Vec<RateLimitWindowView>> = HashMap::new();

    for ev in events {
        if ev.payload_tag() != "SessionEvent" {
            continue;
        }
        let Some(sev) = ev.session_event() else {
            continue;
        };
        if sev.get("_tag").and_then(Value::as_str) != Some("PoolRateLimitsUpdated") {
            continue;
        }
        let Some(pool) = sev.get("pool").and_then(Value::as_str) else {
            continue;
        };
        let mut windows = Vec::new();
        if let Some(rl) = sev.get("rateLimits") {
            for field in ["primary", "secondary"] {
                if let Some(win_val) = rl.get(field)
                    && !win_val.is_null()
                    && let Ok(window) = serde_json::from_value::<RateLimitWindowView>(win_val.clone())
                {
                    windows.push(window);
                }
            }
        }
        if !latest.contains_key(pool) {
            order.push(pool.to_owned());
        }
        latest.insert(pool.to_owned(), windows);
    }

    order
        .into_iter()
        .filter_map(|pool| {
            let windows = latest.remove(&pool)?;
            Some(PoolMeter { pool, windows })
        })
        .collect()
}

fn open_connectivity(events: &[&TranscriptEventView]) -> Vec<ConnectivitySignal> {
    let mut worker: Option<ConnectivitySignal> = None;
    let mut provider_order: Vec<String> = Vec::new();
    let mut providers: HashMap<String, ConnectivitySignal> = HashMap::new();

    for ev in events {
        match ev.payload_tag() {
            "WorkerUnresponsive" => {
                let name = ev
                    .payload
                    .get("worker")
                    .and_then(Value::as_str)
                    .unwrap_or("worker")
                    .to_owned();
                let last = ev
                    .payload
                    .get("lastAnsweredAt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                worker = Some(ConnectivitySignal::WorkerSilent {
                    worker: name,
                    last_answered_at: last,
                });
            }
            "WorkerResponsive" => {
                worker = None;
            }
            "SessionEvent" => {
                let Some(sev) = ev.session_event() else {
                    continue;
                };
                let Some(tag) = sev.get("_tag").and_then(Value::as_str) else {
                    continue;
                };
                let Some(sid) = sev
                    .get("session")
                    .and_then(|s| s.get("id"))
                    .and_then(Value::as_str)
                else {
                    continue;
                };
                match tag {
                    "ProviderRetrying" => {
                        let agent = sev
                            .get("session")
                            .and_then(|s| s.get("agent"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        let message = sev
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        let retries = sev.get("retries").and_then(Value::as_u64).unwrap_or(1);
                        let since = match providers.get(sid) {
                            Some(ConnectivitySignal::ProviderRetrying { since, .. }) => {
                                since.clone()
                            }
                            _ => ev.received_at.clone(),
                        };
                        if !providers.contains_key(sid) {
                            provider_order.push(sid.to_owned());
                        }
                        providers.insert(
                            sid.to_owned(),
                            ConnectivitySignal::ProviderRetrying {
                                session_id: sid.to_owned(),
                                agent,
                                message,
                                retries,
                                since,
                            },
                        );
                    }
                    "ProviderRecovered" | "SessionIdle" | "SessionFinished" => {
                        providers.remove(sid);
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    let mut signals = Vec::new();
    if let Some(w) = worker {
        signals.push(w);
    }
    for sid in provider_order {
        if let Some(sig) = providers.remove(&sid) {
            signals.push(sig);
        }
    }
    signals
}
