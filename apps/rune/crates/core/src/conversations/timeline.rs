//! Pure conversation timeline projection porting `apps/web/src/lib/conversations/timeline.ts`.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use crate::api::types::{
    Attachment, ConversationMessageView, ConversationTurnEventView, ConversationView, Message,
    PermissionRequestView, Place, RanOn, TurnEventPayload, TurnSourceView, TurnStateView, TurnView,
};
use crate::transcript::tool::{
    ToolCallEntry, ToolPresentation, ToolStart, ToolState, burst_summary, call_activity_label,
};

/// Member message shown as a queued turn until its server copy arrives.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingMessage {
    pub body: String,
    pub author: String,
    pub created_at: String,
}

/// The prompt that opened a conversation turn: a member message or a usine permission-outcomes note.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TurnPrompt {
    Member {
        sequence: u64,
        author: String,
        own: bool,
        attachments: Vec<Attachment>,
        format: String,
        body: String,
        markdown: Option<String>,
        created_at: String,
    },
    Outcomes {
        sequence: u64,
        reports: Option<String>,
        format: String,
        body: String,
        markdown: Option<String>,
        created_at: String,
    },
}

/// The supervisor's final reply for a turn, along with any mounted repository sources it read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SupervisorReply {
    pub sequence: u64,
    pub format: String,
    pub body: String,
    pub markdown: Option<String>,
    pub created_at: String,
    pub sources: Vec<TurnSourceView>,
}

/// Summary of the currently running tool call inside a live [`ToolBurstGroup`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveToolCall {
    pub key: String,
    pub name: String,
    pub label: String,
    pub subject: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReasoningStep {
    pub key: String,
    pub text: String,
    /// Number of calls preceding this step in its burst.
    pub after_calls: usize,
}

/// Consecutive reasoning and non-permission tool calls in event order.
#[derive(Clone, Debug, PartialEq)]
pub struct ToolBurstGroup {
    pub reasoning: Vec<ReasoningStep>,
    pub key: String,
    pub calls: Vec<ToolCallEntry>,
    pub summary: String,
    pub error_count: usize,
    pub active_call: Option<ActiveToolCall>,
}

/// One interleaved step of a supervisor turn's activity stream.
#[derive(Clone, Debug, PartialEq)]
#[allow(clippy::large_enum_variant)]
pub enum ActivityStep {
    Text { key: String, body: String },
    ToolGroup(ToolBurstGroup),
    Request(PermissionRequestView),
}

impl ActivityStep {
    /// Returns a stable UI identity key for this activity step.
    pub fn key(&self) -> Cow<'_, str> {
        match self {
            Self::Text { key, .. } => Cow::Borrowed(key.as_str()),
            Self::ToolGroup(group) => Cow::Borrowed(group.key.as_str()),
            Self::Request(req) => Cow::Owned(format!("request:{}", req.id)),
        }
    }
}

/// One rendered turn in a conversation timeline.
#[derive(Clone, Debug, PartialEq)]
pub struct ConversationTurn {
    pub turn_id: String,
    pub message_sequence: u64,
    pub queued_at: String,
    pub member_login: String,
    /// The plain sentence shown above the turn.
    pub notice: Option<String>,
    pub prompt: Option<TurnPrompt>,
    pub activity: Vec<ActivityStep>,
    pub latest_reasoning: Option<String>,
    pub reply: Option<SupervisorReply>,
    pub state: TurnStateView,
    pub place: Place,
    pub ran_on: Option<RanOn>,
    /// `true` when an earlier turn in the conversation is still queued or running.
    pub queued_after_earlier: bool,
    /// `true` for a synthetic optimistic turn representing a message still being sent.
    pub optimistic: bool,
}

/// Presents one tool call's display title, category, subject, and structured sections.
pub fn summarize_tool_call(call: &ToolCallEntry) -> ToolPresentation {
    call.present()
}

/// Projects a [`ConversationView`] and its ordered turn events into render-ready [`ConversationTurn`]
/// entries, appending local messages still waiting for a server copy.
pub fn build_conversation_timeline<'a>(
    detail: &ConversationView,
    events: &[ConversationTurnEventView],
    current_login: Option<&str>,
    pending_messages: impl IntoIterator<Item = &'a PendingMessage>,
) -> Vec<ConversationTurn> {
    let mut turns: Vec<&TurnView> = detail.turns.iter().collect();
    turns.sort_by_key(|turn| turn.message);

    let mut out = Vec::with_capacity(turns.len());
    let mut any_prior_active = false;

    for turn in turns {
        let state = turn.parsed_state();
        let queued_after_earlier = any_prior_active;
        if state.is_active() {
            any_prior_active = true;
        }

        let prompt = find_turn_prompt(detail, turn, current_login);
        let reply = find_turn_reply(detail, turn);
        let answer_trimmed = reply.as_ref().map(|r| r.body.trim());

        let turn_events: Vec<&ConversationTurnEventView> =
            events.iter().filter(|ev| ev.turn == turn.id).collect();
        let turn_requests: Vec<&PermissionRequestView> = detail
            .requests
            .iter()
            .filter(|req| req.turn == turn.id)
            .collect();

        let activity =
            build_turn_activity(turn, &state, &turn_events, &turn_requests, answer_trimmed);

        out.push(ConversationTurn {
            turn_id: turn.id.clone(),
            message_sequence: turn.message,
            queued_at: turn.queued_at.clone(),
            member_login: turn.member.login.clone(),
            notice: turn.notice.as_ref().map(Message::plain),
            prompt,
            latest_reasoning: activity.iter().rev().find_map(|step| {
                let ActivityStep::ToolGroup(group) = step else {
                    return None;
                };
                group
                    .reasoning
                    .last()?
                    .text
                    .trim()
                    .lines()
                    .next_back()
                    .map(|line| line.trim().to_owned())
            }),
            activity,
            reply,
            state,
            place: turn.place.clone(),
            ran_on: turn.ran_on.clone(),
            queued_after_earlier,
            optimistic: false,
        });
    }

    for (index, pending) in pending_messages.into_iter().enumerate() {
        let next_seq = detail
            .messages
            .iter()
            .map(|m| m.sequence)
            .max()
            .unwrap_or(0)
            + 1
            + index as u64;
        let own = current_login.is_none_or(|login| login.eq_ignore_ascii_case(&pending.author));
        out.push(ConversationTurn {
            turn_id: format!("pending:{next_seq}"),
            message_sequence: next_seq,
            queued_at: pending.created_at.clone(),
            member_login: pending.author.clone(),
            notice: None,
            prompt: Some(TurnPrompt::Member {
                sequence: next_seq,
                author: pending.author.clone(),
                own,
                attachments: Vec::new(),
                format: "markdown".to_owned(),
                body: pending.body.clone(),
                markdown: Some(pending.body.clone()),
                created_at: pending.created_at.clone(),
            }),
            activity: Vec::new(),
            latest_reasoning: None,
            reply: None,
            state: TurnStateView::Queued,
            place: Place::Instance,
            ran_on: None,
            queued_after_earlier: any_prior_active,
            optimistic: true,
        });
    }

    out
}

fn find_turn_prompt(
    detail: &ConversationView,
    turn: &TurnView,
    current_login: Option<&str>,
) -> Option<TurnPrompt> {
    let msg = detail
        .messages
        .iter()
        .find(|m| m.sequence == turn.message && is_prompt_role(&m.role))?;
    if msg.role == "usine" {
        Some(TurnPrompt::Outcomes {
            sequence: msg.sequence,
            reports: msg.reports.clone(),
            format: msg.format.clone(),
            body: msg.body_text(),
            markdown: msg.markdown_body().map(ToOwned::to_owned),
            created_at: msg.created_at.clone(),
        })
    } else {
        let author = msg
            .author
            .clone()
            .unwrap_or_else(|| turn.member.login.clone());
        let own = current_login.is_some_and(|login| login.eq_ignore_ascii_case(&author));
        Some(TurnPrompt::Member {
            sequence: msg.sequence,
            author,
            own,
            attachments: msg.attachments(),
            format: msg.format.clone(),
            body: msg.body_text(),
            markdown: msg.markdown_body().map(ToOwned::to_owned),
            created_at: msg.created_at.clone(),
        })
    }
}

fn find_turn_reply(detail: &ConversationView, turn: &TurnView) -> Option<SupervisorReply> {
    let msg: &ConversationMessageView = detail
        .messages
        .iter()
        .find(|m| is_supervisor_role(&m.role) && m.turn == turn.id)?;
    Some(SupervisorReply {
        sequence: msg.sequence,
        format: msg.format.clone(),
        body: msg.body_text(),
        markdown: msg.markdown_body().map(ToOwned::to_owned),
        created_at: msg.created_at.clone(),
        sources: msg.sources.clone(),
    })
}

fn is_prompt_role(role: &str) -> bool {
    matches!(role, "member" | "user" | "usine")
}

fn is_supervisor_role(role: &str) -> bool {
    matches!(role, "supervisor" | "assistant")
}

enum RawStep {
    Reasoning { key: String, text: String },
    Text { key: String, body: String },
    Tool(ToolCallEntry),
    Request(PermissionRequestView),
}

fn build_turn_activity(
    turn: &TurnView,
    turn_state: &TurnStateView,
    events: &[&ConversationTurnEventView],
    requests: &[&PermissionRequestView],
    answer_trimmed: Option<&str>,
) -> Vec<ActivityStep> {
    let mut sorted_events: Vec<&ConversationTurnEventView> = events.to_vec();
    sorted_events.sort_by_key(|ev| ev.sequence);

    let mut by_call: HashMap<&str, Vec<&PermissionRequestView>> = HashMap::new();
    for req in requests {
        if let Some(call_id) = req.tool_call.as_deref() {
            by_call.entry(call_id).or_default().push(*req);
        }
    }

    let mut placed_requests: HashSet<&str> = HashSet::new();
    let mut call_indices: HashMap<String, usize> = HashMap::new();
    let mut raw_steps: Vec<RawStep> = Vec::new();
    let turn_is_running = turn_state.is_running();

    for ev in sorted_events {
        match ev.parsed_event() {
            TurnEventPayload::ReasoningOutput { text } => {
                if !text.trim().is_empty() {
                    raw_steps.push(RawStep::Reasoning {
                        key: format!("reasoning:{}:{}", turn.id, ev.sequence),
                        text,
                    });
                }
            }
            TurnEventPayload::TextOutput { text } => {
                let trimmed = text.trim();
                if trimmed.is_empty() || answer_trimmed.is_some_and(|ans| trimmed == ans) {
                    continue;
                }
                raw_steps.push(RawStep::Text {
                    key: format!("{}:{}", turn.id, ev.sequence),
                    body: text,
                });
            }
            TurnEventPayload::ToolStarted {
                call_id,
                tool,
                input,
            } => {
                if let Some(claimed) = by_call.get(call_id.as_str()) {
                    for req in claimed {
                        if placed_requests.insert(req.id.as_str()) {
                            raw_steps.push(RawStep::Request((*req).clone()));
                        }
                    }
                    continue;
                }
                let entry = ToolCallEntry {
                    key: format!("{}:{call_id}", turn.id),
                    attempt_id: turn.id.clone(),
                    sequence: ev.sequence,
                    latest_sequence: ev.sequence,
                    received_at: String::new(),
                    name: tool,
                    start: Some(ToolStart {
                        received_at: String::new(),
                        input,
                    }),
                    state: if turn_is_running {
                        ToolState::Running
                    } else {
                        ToolState::Stopped
                    },
                };
                call_indices.insert(call_id, raw_steps.len());
                raw_steps.push(RawStep::Tool(entry));
            }
            TurnEventPayload::ToolFinished {
                call_id,
                tool,
                output,
                is_error,
            } => {
                if let Some(claimed) = by_call.get(call_id.as_str()) {
                    for req in claimed {
                        if placed_requests.insert(req.id.as_str()) {
                            raw_steps.push(RawStep::Request((*req).clone()));
                        }
                    }
                    continue;
                }
                let state = if is_error {
                    ToolState::Error {
                        received_at: String::new(),
                        output,
                    }
                } else {
                    ToolState::Finished {
                        received_at: String::new(),
                        output,
                    }
                };
                if let Some(&idx) = call_indices.get(&call_id)
                    && let Some(RawStep::Tool(existing)) = raw_steps.get_mut(idx)
                {
                    existing.latest_sequence = ev.sequence;
                    existing.state = state;
                } else {
                    let entry = ToolCallEntry {
                        key: format!("{}:{call_id}", turn.id),
                        attempt_id: turn.id.clone(),
                        sequence: ev.sequence,
                        latest_sequence: ev.sequence,
                        received_at: String::new(),
                        name: tool,
                        start: None,
                        state,
                    };
                    call_indices.insert(call_id, raw_steps.len());
                    raw_steps.push(RawStep::Tool(entry));
                }
            }
            TurnEventPayload::Other => {}
        }
    }

    // Append unmatched requests (no tool_call or tool_call absent from events) in requested_at order.
    let mut unmatched: Vec<&PermissionRequestView> = requests
        .iter()
        .copied()
        .filter(|req| !placed_requests.contains(req.id.as_str()))
        .collect();
    unmatched.sort_by(|a, b| a.requested_at.cmp(&b.requested_at));
    for req in unmatched {
        raw_steps.push(RawStep::Request(req.clone()));
    }

    let mut steps = Vec::new();
    let mut calls = Vec::new();
    let mut reasoning = Vec::new();
    for step in raw_steps {
        match step {
            RawStep::Tool(call) => calls.push(call),
            RawStep::Reasoning { key, text } => reasoning.push(ReasoningStep {
                key,
                text,
                after_calls: calls.len(),
            }),
            RawStep::Text { key, body } => {
                flush_tool_group(&mut calls, &mut reasoning, &mut steps);
                steps.push(ActivityStep::Text { key, body });
            }
            RawStep::Request(req) => {
                flush_tool_group(&mut calls, &mut reasoning, &mut steps);
                steps.push(ActivityStep::Request(req));
            }
        }
    }
    flush_tool_group(&mut calls, &mut reasoning, &mut steps);
    steps
}

fn flush_tool_group(
    pending: &mut Vec<ToolCallEntry>,
    notes: &mut Vec<ReasoningStep>,
    steps: &mut Vec<ActivityStep>,
) {
    let Some(first) = notes
        .first()
        .filter(|r| r.after_calls == 0)
        .map(|r| &r.key)
        .or_else(|| pending.first().map(|t| &t.key))
    else {
        return;
    };
    let key = format!("tools:{first}");
    let calls = std::mem::take(pending);
    let reasoning = std::mem::take(notes);
    let summary = if calls.is_empty() {
        "Reasoning".to_owned()
    } else {
        burst_summary(&calls)
    };
    let error_count = calls.iter().filter(|c| c.state.is_error()).count();
    let active_call = calls
        .iter()
        .rev()
        .find(|c| c.state.is_running())
        .map(|call| {
            let presentation = summarize_tool_call(call);
            ActiveToolCall {
                key: call.key.clone(),
                name: call.name.clone(),
                label: call_activity_label(&presentation),
                subject: presentation.subject,
            }
        });

    steps.push(ActivityStep::ToolGroup(ToolBurstGroup {
        key,
        calls,
        reasoning,
        summary,
        error_count,
        active_call,
    }));
}
