use super::*;
use crate::ui::markdown::sanitize_key_segment;

pub(super) fn sequence(row: &ChapterRow) -> Option<u64> {
    match row {
        ChapterRow::Message { sequence, .. } | ChapterRow::Note { sequence, .. } => Some(*sequence),
        ChapterRow::Burst { tools, .. } => tools.first().map(|tool| tool.sequence),
        ChapterRow::Delegation { tool, .. } => Some(tool.sequence),
        ChapterRow::Ending { position, .. } => position.as_ref().map(|p| p.sequence),
        ChapterRow::GitHubChange { .. }
        | ChapterRow::BoardMove { .. }
        | ChapterRow::LoopLabels { .. }
        | ChapterRow::EffectApplied { .. }
        | ChapterRow::ToolAction { .. } => None,
    }
}

pub(crate) fn virtual_key(key: &str) -> String {
    // Tool call IDs can differ only in punctuation.
    if key.starts_with("event:") {
        return format!("vrow-{}", sanitize_key_segment(key));
    }
    let mut hasher = DefaultHasher::new();
    key.hash(&mut hasher);
    format!("vrow-{:x}", hasher.finish())
}

/// Mount only once the target page is available, including when a cached run opens
/// without a network response or the drawer's Transcript tab opens later.
pub(crate) fn restore_position(run: &RunState, document: &ReaderDocument) -> Option<El> {
    let target = run.reader.seek_target()?;
    let destination = document
        .chapters
        .iter()
        .find(|c| c.attempt_id == target.attempt_id)
        .into_iter()
        .flat_map(|chapter| &chapter.rows)
        .filter_map(|row| Some((sequence(row)?, row)))
        .min_by_key(|(seq, _)| seq.abs_diff(target.sequence))
        .map(|(seq, row)| {
            let offset = if seq == target.sequence {
                target.offset
            } else {
                0.
            };
            (virtual_key(row.key()), offset)
        });
    Some(
        el().key("restore-reading-position")
            .pin(Some(0.), Some(0.), None, None)
            .on_mount(move |s: &mut AppState, tx| {
                if let Some(run) = &mut s.active_run {
                    run.reader.cancel_restore();
                    if let Some((key, offset)) = &destination {
                        tx.scroll_key_to(key.clone(), *offset);
                    }
                }
            }),
    )
}

pub(super) fn follow(
    run: &mut RunState,
    document: &ReaderDocument,
    items: &[TranscriptVirtualItem],
    compact: bool,
) -> bool {
    let Some((chapter, checkpoint)) = items.iter().find_map(|item| {
        let TranscriptVirtualItem::Row {
            chapter_idx,
            checkpoint,
            ..
        } = item
        else {
            return None;
        };
        Some((&document.chapters[*chapter_idx], *checkpoint))
    }) else {
        return false;
    };
    let first = items.iter().find_map(|item| {
        let TranscriptVirtualItem::Row {
            chapter_idx,
            row_idx,
            ..
        } = item
        else {
            return None;
        };
        let chapter = &document.chapters[*chapter_idx];
        Some((chapter, sequence(&chapter.rows[*row_idx])?))
    });
    let mut changed = false;
    if let Some((chapter, seq)) = first
        && run
            .reader
            .first
            .as_ref()
            .is_none_or(|(id, first)| *first != seq || *id != chapter.attempt_id)
    {
        run.reader.first = Some((chapter.attempt_id.clone(), seq));
        changed = true;
    }
    if compact {
        return changed;
    }
    let Some(OutlineSelection::Attempt { anchor, .. } | OutlineSelection::Session { anchor, .. }) =
        &mut run.selection
    else {
        return changed;
    };
    let key = checkpoint.map(|i| chapter.checkpoints[i].key.as_str());
    if anchor.as_deref() != key {
        *anchor = key.map(str::to_owned);
        changed = true;
    }
    changed
}
