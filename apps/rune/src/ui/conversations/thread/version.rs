use super::*;

pub(super) fn text_fingerprint(raw: &str) -> (usize, &[u8], &[u8]) {
    let bytes = raw.as_bytes();
    let head = &bytes[..bytes.len().min(16)];
    let tail = &bytes[bytes.len().saturating_sub(16)..];
    (bytes.len(), head, tail)
}

pub(super) fn tool_state_tag(state: &ToolState) -> u8 {
    match state {
        ToolState::Running => 0,
        ToolState::Finished { .. } => 1,
        ToolState::Error { .. } => 2,
        ToolState::Stopped => 3,
    }
}

pub(super) fn disclosure_tag(state: DisclosureState) -> u8 {
    match state {
        DisclosureState::Closed => 0,
        DisclosureState::Open => 1,
        DisclosureState::Raw => 2,
    }
}

pub(super) fn conversation_feed_version(
    state: &AppState,
    conv: &ConversationView,
    turns: &[ConversationTurn],
    event_count: usize,
    has_pending: bool,
    in_panel: bool,
) -> u64 {
    let mut hasher = DefaultHasher::new();
    conv.conversation.id.hash(&mut hasher);
    in_panel.hash(&mut hasher);
    turns.first().map(|t| t.turn_id.as_str()).hash(&mut hasher);
    has_pending.hash(&mut hasher);
    if has_pending {
        turns.last().map(|t| t.turn_id.as_str()).hash(&mut hasher);
    }
    event_count.hash(&mut hasher);
    conv.requests.len().hash(&mut hasher);
    state.conversation_ui.previews.len().hash(&mut hasher);
    state.conversation_ui.disclosures.len().hash(&mut hasher);
    let mut disc_xor = 0u64;
    for (k, v) in &state.conversation_ui.disclosures {
        let mut entry_h = DefaultHasher::new();
        k.hash(&mut entry_h);
        disclosure_tag(*v).hash(&mut entry_h);
        disc_xor ^= entry_h.finish();
    }
    disc_xor.hash(&mut hasher);
    state
        .conversation_ui
        .answering_requests
        .len()
        .hash(&mut hasher);
    state.conversation_ui.request_errors.len().hash(&mut hasher);
    state.conversation_ui.confirm_cancel_turn.hash(&mut hasher);
    state
        .conversation_ui
        .canceling_turns
        .len()
        .hash(&mut hasher);
    state.computers.acting_turns.len().hash(&mut hasher);
    state.computers.turn_errors.len().hash(&mut hasher);
    hasher.finish()
}

pub(super) fn turn_memo_version(
    state: &AppState,
    conversation_id: &str,
    turn: &ConversationTurn,
    project_scope: Option<&str>,
    repo_scope: Option<&str>,
    prefix: &str,
) -> u64 {
    let mut hasher = DefaultHasher::new();
    conversation_id.hash(&mut hasher);
    prefix.hash(&mut hasher);
    project_scope.hash(&mut hasher);
    repo_scope.hash(&mut hasher);
    state.capabilities_revision.hash(&mut hasher);
    state.keys_revision().hash(&mut hasher);
    state.live_clocks.width_revision().hash(&mut hasher);
    state.ui_url().hash(&mut hasher);
    state
        .shows_view(OperatorView::Configuration)
        .hash(&mut hasher);
    state.catalog_version().hash(&mut hasher);

    turn.turn_id.hash(&mut hasher);
    turn.message_sequence.hash(&mut hasher);
    turn.queued_at.hash(&mut hasher);
    turn.notice.hash(&mut hasher);
    turn.optimistic.hash(&mut hasher);
    turn.queued_after_earlier.hash(&mut hasher);
    (state.conversation_ui.confirm_cancel_turn.as_deref() == Some(turn.turn_id.as_str()))
        .hash(&mut hasher);
    state
        .conversation_ui
        .canceling_turns
        .contains(&turn.turn_id)
        .hash(&mut hasher);
    let computers = &state.computers;
    let acting = computers.acting_turns.contains(&turn.turn_id);
    let error = computers.turn_errors.get(&turn.turn_id);
    (acting, error).hash(&mut hasher);
    turn.ran_on.as_ref().map(ran_on_label).hash(&mut hasher);
    let view = state.conversation(conversation_id);
    if let Some((notice, actions)) = view.and_then(|view| state.turn_notice(view, turn)) {
        (notice.line, actions).hash(&mut hasher);
    }

    if let Some(prompt) = &turn.prompt {
        match prompt {
            TurnPrompt::Member {
                author,
                own,
                attachments,
                body,
                markdown,
                created_at,
                ..
            } => {
                0u8.hash(&mut hasher);
                attachments.hash(&mut hasher);
                for file in attachments {
                    state
                        .conversation_ui
                        .previews
                        .get(&file.id)
                        .map(|preview| preview.as_ref().map(rune::Image::is_ready))
                        .hash(&mut hasher);
                }
                author.hash(&mut hasher);
                own.hash(&mut hasher);
                created_at.hash(&mut hasher);
                text_fingerprint(body).hash(&mut hasher);
                markdown.as_deref().map(text_fingerprint).hash(&mut hasher);
            }
            TurnPrompt::Outcomes {
                body,
                markdown,
                created_at,
                ..
            } => {
                1u8.hash(&mut hasher);
                created_at.hash(&mut hasher);
                text_fingerprint(body).hash(&mut hasher);
                markdown.as_deref().map(text_fingerprint).hash(&mut hasher);
            }
        }
    }

    match &turn.state {
        TurnStateView::Queued => 0u8.hash(&mut hasher),
        TurnStateView::Running { .. } => 1u8.hash(&mut hasher),
        TurnStateView::Succeeded { .. } => 2u8.hash(&mut hasher),
        TurnStateView::Failed { failure, .. } => {
            3u8.hash(&mut hasher);
            text_fingerprint(&failure_reason(failure, &state.local_now())).hash(&mut hasher);
        }
        TurnStateView::Canceled { by, .. } => {
            4u8.hash(&mut hasher);
            by.hash(&mut hasher);
        }
        TurnStateView::Unknown(raw) => {
            5u8.hash(&mut hasher);
            raw.hash(&mut hasher);
        }
        TurnStateView::Waiting { name, full, .. } => {
            6u8.hash(&mut hasher);
            (name, full).hash(&mut hasher);
        }
    }

    // Show all adds a panel disclosure without changing the enclosing tool or request.
    state.conversation_ui.disclosures.len().hash(&mut hasher);
    turn.activity.len().hash(&mut hasher);
    for step in &turn.activity {
        match step {
            ActivityStep::Text { key, body } => {
                0u8.hash(&mut hasher);
                key.hash(&mut hasher);
                text_fingerprint(body).hash(&mut hasher);
            }
            ActivityStep::ToolGroup(group) => {
                1u8.hash(&mut hasher);
                group.key.hash(&mut hasher);
                let safe_group = sanitize_key_segment(&group.key);
                let burst_key = format!("{prefix}-conv-{safe_group}");
                disclosure_tag(DisclosureScope::Conversation.get(state, &burst_key))
                    .hash(&mut hasher);
                for note in &group.reasoning {
                    note.key.hash(&mut hasher);
                    text_fingerprint(&note.text).hash(&mut hasher);
                }
                group.calls.len().hash(&mut hasher);
                for call in &group.calls {
                    call.key.hash(&mut hasher);
                    call.latest_sequence.hash(&mut hasher);
                    tool_state_tag(&call.state).hash(&mut hasher);
                    disclosure_tag(DisclosureScope::Conversation.get(state, &call.key))
                        .hash(&mut hasher);
                }
            }
            ActivityStep::Request(req) => {
                2u8.hash(&mut hasher);
                req.id.hash(&mut hasher);
                req.project.hash(&mut hasher);
                scope_repository(state, req.project.as_deref())
                    .is_some_and(|repo| state.owner_avatar_pixels(repo).is_some())
                    .hash(&mut hasher);
                req.summary.hash(&mut hasher);
                req.target.hash(&mut hasher);
                req.answerable.hash(&mut hasher);
                req.grantable.hash(&mut hasher);
                match req.parsed_state() {
                    RequestStateView::Waiting => 0u8.hash(&mut hasher),
                    RequestStateView::Allowed { .. } => 1u8.hash(&mut hasher),
                    RequestStateView::Ran { result, .. } => {
                        2u8.hash(&mut hasher);
                        text_fingerprint(&result).hash(&mut hasher);
                    }
                    RequestStateView::Failed { error, .. } => {
                        3u8.hash(&mut hasher);
                        text_fingerprint(&error).hash(&mut hasher);
                    }
                    RequestStateView::Denied { .. } => 4u8.hash(&mut hasher),
                    RequestStateView::Interrupted { .. } => 5u8.hash(&mut hasher),
                    RequestStateView::Unknown(raw) => {
                        6u8.hash(&mut hasher);
                        raw.hash(&mut hasher);
                    }
                }
                let safe_id = sanitize_key_segment(&req.id);
                disclosure_tag(
                    DisclosureScope::Conversation.get(state, &format!("perm-args:{safe_id}")),
                )
                .hash(&mut hasher);
                disclosure_tag(
                    DisclosureScope::Conversation.get(state, &format!("perm-result:{safe_id}")),
                )
                .hash(&mut hasher);
                state
                    .conversation_ui
                    .answering_requests
                    .contains(&req.id)
                    .hash(&mut hasher);
                state
                    .conversation_ui
                    .request_errors
                    .get(&req.id)
                    .hash(&mut hasher);
            }
        }
    }

    if let Some(reply) = &turn.reply {
        true.hash(&mut hasher);
        reply.created_at.hash(&mut hasher);
        reply.sources.len().hash(&mut hasher);
        text_fingerprint(&reply.body).hash(&mut hasher);
        reply
            .markdown
            .as_deref()
            .map(text_fingerprint)
            .hash(&mut hasher);
    } else {
        false.hash(&mut hasher);
    }

    hasher.finish()
}
