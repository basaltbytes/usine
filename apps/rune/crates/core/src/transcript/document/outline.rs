use super::*;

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
