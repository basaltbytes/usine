use super::*;

pub(super) fn build_chapter_rows(
    entries: &[&ProjectedEntry],
    owners: &HashMap<String, Speaker>,
    end: Option<AttemptEnd>,
    envelope: Option<&ProjectedNotice>,
    attempt: Option<&AttemptView>,
    attempt_id: &str,
    harness_label_fn: &dyn Fn(&str) -> String,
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
                                queued: false,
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
                    NoticeOrigin::ServerRestart { session } => {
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
                            speaker: Some(owner.unwrap_or_else(|| Speaker {
                                name: session.agent().to_owned(),
                                session_key: None,
                            })),
                            text: notice.label.clone(),
                            tone: notice.tone,
                            connectivity: None,
                        });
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
                        for (index, text) in attempt_start_notes(payload, harness_label_fn)
                            .into_iter()
                            .enumerate()
                        {
                            flush(
                                &mut rows,
                                &mut burst,
                                &mut burst_speaker,
                                &mut after_burst,
                                &mut snapshots,
                            );
                            rows.push(ChapterRow::Note {
                                key: if index == 0 {
                                    notice.key.clone()
                                } else {
                                    format!("{}:{index}", notice.key)
                                },
                                sequence: notice.sequence,
                                latest_sequence: notice.latest_sequence,
                                received_at: notice.received_at.clone(),
                                speaker: None,
                                text,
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

pub(super) fn is_activity(event: &TranscriptEventView) -> bool {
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

pub(super) fn extract_pool_meters(events: &[&TranscriptEventView]) -> Vec<PoolMeter> {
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
                    && let Ok(window) =
                        serde_json::from_value::<RateLimitWindowView>(win_val.clone())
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

pub(super) fn open_connectivity(events: &[&TranscriptEventView]) -> Vec<ConnectivitySignal> {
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

pub(super) fn resolve_attempt_end(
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

pub(super) fn chapter_state_label(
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
