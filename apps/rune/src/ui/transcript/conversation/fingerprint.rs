use super::*;

#[cfg(test)]
pub(crate) fn github_changes_version_hash(changes: Option<&RunGitHubChangesView>) -> u64 {
    let mut hasher = DefaultHasher::new();
    hash_github_changes(changes, &mut hasher);
    hasher.finish()
}

pub(super) fn hash_json_value(value: &serde_json::Value, hasher: &mut DefaultHasher) {
    match value {
        serde_json::Value::Null => 0u8.hash(hasher),
        serde_json::Value::Bool(b) => (1u8, b).hash(hasher),
        serde_json::Value::Number(n) => (2u8, n).hash(hasher),
        serde_json::Value::String(s) => (3u8, s.as_str()).hash(hasher),
        serde_json::Value::Array(arr) => {
            4u8.hash(hasher);
            arr.len().hash(hasher);
            for item in arr {
                hash_json_value(item, hasher);
            }
        }
        serde_json::Value::Object(map) => {
            5u8.hash(hasher);
            map.len().hash(hasher);
            for (k, v) in map {
                k.as_str().hash(hasher);
                hash_json_value(v, hasher);
            }
        }
    }
}

pub(super) fn hash_labels(labels: &[LabelView], hasher: &mut DefaultHasher) {
    labels.len().hash(hasher);
    for label in labels {
        (label.name.as_str(), label.color.as_deref()).hash(hasher);
    }
}

/// What a chapter's header and its links to child sessions show of its sessions.
pub(super) fn hash_sessions(chapter: &Chapter, hasher: &mut DefaultHasher) {
    chapter.sessions.len().hash(hasher);
    for session in &chapter.sessions {
        session.key.hash(hasher);
        session.session.agent().hash(hasher);
        session.prompt.as_deref().map(text_fingerprint).hash(hasher);
    }
}

pub(super) fn hash_github_changes(
    changes: Option<&RunGitHubChangesView>,
    hasher: &mut DefaultHasher,
) {
    changes.is_some().hash(hasher);
    if let Some(gh) = changes {
        gh.attempts.len().hash(hasher);
        for attempt in &gh.attempts {
            attempt.attempt_id.hash(hasher);
            attempt.changes.len().hash(hasher);
            for change in &attempt.changes {
                match change {
                    GitHubChangeView::LabelAdded { at, label } => {
                        (0u8, at.as_str(), label.name.as_str()).hash(hasher);
                    }
                    GitHubChangeView::LabelRemoved { at, label } => {
                        (1u8, at.as_str(), label.name.as_str()).hash(hasher);
                    }
                    GitHubChangeView::Commented { at, url } => {
                        (2u8, at.as_str(), url.as_str()).hash(hasher);
                    }
                    GitHubChangeView::Reviewed { at, url, state } => {
                        (3u8, at.as_str(), url.as_str(), state.as_str()).hash(hasher);
                    }
                    GitHubChangeView::BoardMoved {
                        at,
                        from_lane,
                        to_lane,
                    } => {
                        (4u8, at.as_str(), from_lane.as_str(), to_lane.as_str()).hash(hasher);
                    }
                    GitHubChangeView::LoopLabelsChanged {
                        at,
                        moment,
                        application_id,
                        target,
                        added,
                        removed,
                    } => {
                        (
                            5u8,
                            at.as_str(),
                            moment.as_str(),
                            *application_id,
                            target.as_deref(),
                        )
                            .hash(hasher);
                        hash_labels(added, hasher);
                        hash_labels(removed, hasher);
                    }
                    GitHubChangeView::EffectApplied {
                        at,
                        application_id,
                        effect,
                        moment,
                        target,
                        origin,
                        state,
                        failure,
                    } => {
                        (
                            6u8,
                            at.as_str(),
                            *application_id,
                            effect.as_str(),
                            moment.as_str(),
                            target.as_deref(),
                            origin.as_str(),
                            state.as_str(),
                            failure.as_deref(),
                        )
                            .hash(hasher);
                    }
                    GitHubChangeView::ToolAction {
                        application_id,
                        tool,
                        args,
                        at,
                        state,
                        failure,
                    } => {
                        (
                            7u8,
                            at.as_str(),
                            *application_id,
                            tool.as_str(),
                            state.as_str(),
                            failure.as_deref(),
                        )
                            .hash(hasher);
                        hash_json_value(args, hasher);
                    }
                    GitHubChangeView::Unknown => 8u8.hash(hasher),
                }
            }
        }
    }
}
