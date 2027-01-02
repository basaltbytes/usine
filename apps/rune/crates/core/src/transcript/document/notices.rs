use super::*;

// ---------------------------------------------------------------------------
// Internal projection helpers
// ---------------------------------------------------------------------------

pub(super) fn build_session_entries(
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
                    let is_err = ev.get("isError").and_then(Value::as_bool).unwrap_or(false);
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
                    queued: false,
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
                    queued: false,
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
                    queued: false,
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
                    queued: false,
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
                    queued: false,
                    delivery: None,
                });
            }
            "SessionStarted"
                if ev.get("serverRestarted").and_then(Value::as_bool) == Some(true) =>
            {
                entries.push(ProjectedNotice {
                    key: format!("event:{}", record.sequence),
                    attempt_id: group.attempt_id.clone(),
                    sequence: record.sequence,
                    latest_sequence: record.sequence,
                    received_at: record.received_at.clone(),
                    kind: NoticeKind::Status,
                    label: "Server restarted".to_owned(),
                    detail: String::new(),
                    format: TextFormat::Plain,
                    tone: NoticeTone::Plain,
                    origin: NoticeOrigin::ServerRestart {
                        session: group.session.clone(),
                    },
                    queued: false,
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
                    queued: false,
                    delivery: None,
                });
            }
            "AnswerWaiting" | "AnswerWaitEnded" => {
                let waiting = record.event_tag == "AnswerWaiting";
                entries.push(ProjectedNotice {
                    key: format!("event:{}", record.sequence),
                    attempt_id: group.attempt_id.clone(),
                    sequence: record.sequence,
                    latest_sequence: record.sequence,
                    received_at: record.received_at.clone(),
                    kind: NoticeKind::Status,
                    label: if waiting {
                        format!("{agent_name} answered")
                    } else {
                        format!("{agent_name} stopped waiting for background work")
                    },
                    detail: if waiting {
                        "Waiting for background work".to_owned()
                    } else {
                        "Stopped waiting for background work".to_owned()
                    },
                    format: TextFormat::Plain,
                    tone: NoticeTone::Plain,
                    origin: NoticeOrigin::Background {
                        session: group.session.clone(),
                        snapshot: false,
                    },
                    queued: false,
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
                    queued: false,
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
                    queued: false,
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
                    queued: false,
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

pub(super) fn intervention_notice(record: &InterventionRecord) -> ProjectedNotice {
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
    let queued = !rejected
        && state
            .and_then(|s| s.get("queued"))
            .and_then(Value::as_bool)
            .unwrap_or(false);

    let delivery = if !is_message {
        None
    } else if rejected {
        (action_tag == "Steer").then_some(MessageDelivery::NotActedOn)
    } else if forwarded {
        Some(MessageDelivery::Forwarded)
    } else if queued {
        None
    } else if target_tag == "Parent" {
        Some(MessageDelivery::Parent)
    } else {
        Some(MessageDelivery::Child)
    };

    let label = if rejected {
        format!("{operator} · not delivered")
    } else if is_message {
        operator.clone()
    } else if action_tag == "ReturnAnswer" {
        format!("{operator} requested the waiting answer")
    } else if action_tag == "Release" {
        format!("{operator} resumed the session")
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

pub(super) fn envelope_notice(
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
            parts.extend(attempt_start_notes(payload, harness_label_fn));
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
        "ReturnAnswer" => (
            NoticeKind::Status,
            "Waiting answer requested".to_owned(),
            "Sent by the operator".to_owned(),
            TextFormat::Plain,
            NoticeTone::Plain,
        ),
        "Release" => (
            NoticeKind::Status,
            "Resume requested".to_owned(),
            "Sent by the operator".to_owned(),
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
        queued: false,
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

/// The line about a checkout that isn't trusted, from the `repositoryTrust` of a `Started` event.
fn untrusted_checkout_message(
    trust: Option<&Value>,
    harness_label_fn: &dyn Fn(&str) -> String,
) -> Option<String> {
    let trust = trust?;
    if trust.get("_tag")?.as_str()? != "Locked" {
        return None;
    }
    if let Some(harness) = trust.get("loadedBy").and_then(Value::as_str) {
        return Some(format!(
            "Repository configuration loaded without trust: {} has no setting to turn it off",
            harness_label_fn(harness)
        ));
    }
    let reason = match trust.get("reason")?.as_str()? {
        "fork" => "pull request from a fork",
        "setting" => "repository_trust is none",
        _ => "origin of the pull request is unknown",
    };
    Some(format!("Repository configuration not loaded: {reason}"))
}

/// What an operator has to know about the start of an attempt, one line each: previous work that
/// isn't applied, then the repository's configuration in a checkout that isn't trusted.
pub(super) fn attempt_start_notes(
    started: &Value,
    harness_label_fn: &dyn Fn(&str) -> String,
) -> Vec<String> {
    conflicting_salvage_message(started.get("conflictingSalvage"))
        .into_iter()
        .chain(untrusted_checkout_message(
            started.get("repositoryTrust"),
            harness_label_fn,
        ))
        .collect()
}

pub(super) fn session_activity_label(
    status: SessionStatus,
    held: bool,
    paused: bool,
    idle: bool,
    entries: &[ProjectedEntry],
) -> String {
    if status != SessionStatus::Live {
        return status.label().to_owned();
    }
    let running = entries.iter().rev().find_map(|entry| match entry {
        ProjectedEntry::Tool(t) if t.state.is_running() => Some(t),
        _ => None,
    });
    if paused {
        // A command that runs when the operator pauses the session still finishes.
        return if running.is_some() {
            "Pausing…"
        } else {
            "Paused"
        }
        .to_owned();
    }
    if held && idle {
        return "Waiting for you".to_owned();
    }
    if idle {
        return "Waiting for input".to_owned();
    }
    if let Some(tool) = running {
        format!("Running {}", tool.name)
    } else {
        "Working".to_owned()
    }
}
