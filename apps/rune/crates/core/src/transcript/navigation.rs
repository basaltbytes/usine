//! Transcript navigation helpers: error vs recovered tool failure tallies matching
//! `apps/web/src/lib/runs/transcript/navigation/model.ts`.

use std::collections::{HashMap, HashSet};

use crate::transcript::document::{
    AttemptEnd, Chapter, ChapterRow, ConnectivityNote, ConnectivitySignal, MessageFrom, NoticeTone,
    ReaderDocument,
};
use crate::transcript::tool::ToolCallEntry;

/// A reader row that error navigation can focus: a top-level row or a tool call inside a burst.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NavigableRow {
    pub key: String,
    pub is_tool: bool,
}

/// Errors and recovered tool failures across a [`ReaderDocument`] in reading order.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ErrorTally {
    pub errors: Vec<NavigableRow>,
    pub recovered: Vec<NavigableRow>,
}

/// Returns the outline's errors and recovered tool failures in reading order.
///
/// Errors include each failed attempt's outcome, every blocker and question, every rejected
/// operator input, and each open connectivity warning on a running attempt. A failed tool call
/// followed by later agent/tool activity (or a succeeded outcome) in the same attempt is counted as
/// recovered; one with no later activity is part of the attempt's outcome.
pub fn error_tally(document: &ReaderDocument) -> ErrorTally {
    let mut errors = Vec::new();
    let mut recovered = Vec::new();
    for chapter in &document.chapters {
        let tally = chapter_errors(chapter);
        errors.extend(tally.errors);
        recovered.extend(tally.recovered);
    }
    ErrorTally { errors, recovered }
}

fn open_warning_keys(chapter: &Chapter) -> HashSet<String> {
    let open_signals: HashSet<String> = chapter
        .connectivity
        .iter()
        .map(|sig| match sig {
            ConnectivitySignal::WorkerSilent { .. } => "worker".to_owned(),
            ConnectivitySignal::ProviderRetrying { session_id, .. } => {
                format!("provider:{session_id}")
            }
        })
        .collect();

    if open_signals.is_empty() {
        return HashSet::new();
    }

    let mut latest: HashMap<String, String> = HashMap::new();
    for row in &chapter.rows {
        let ChapterRow::Note {
            key,
            connectivity: Some(conn),
            ..
        } = row
        else {
            continue;
        };
        match conn {
            ConnectivityNote::WorkerSilent => {
                latest.insert("worker".to_owned(), key.clone());
            }
            ConnectivityNote::ProviderRetrying { session_id } => {
                latest.insert(format!("provider:{session_id}"), key.clone());
            }
            ConnectivityNote::WorkerAnswers => {}
        }
    }

    latest
        .into_iter()
        .filter_map(|(signal, key)| open_signals.contains(&signal).then_some(key))
        .collect()
}

fn record_tool<'a>(
    call: &'a ToolCallEntry,
    went_on: &mut Option<u64>,
    failed_calls: &mut Vec<&'a ToolCallEntry>,
) {
    *went_on = Some(went_on.map_or(call.sequence, |prev| prev.max(call.sequence)));
    if call.state.is_error() {
        failed_calls.push(call);
    }
}

fn chapter_errors(chapter: &Chapter) -> ErrorTally {
    let open = open_warning_keys(chapter);
    let mut errors: Vec<NavigableRow> = Vec::new();
    let mut failed_calls: Vec<&ToolCallEntry> = Vec::new();
    let mut went_on: Option<u64> = None;

    for row in &chapter.rows {
        match row {
            ChapterRow::Message {
                key,
                sequence,
                from,
                blocked,
                question,
                undelivered,
                ..
            } => {
                if *from == MessageFrom::Agent {
                    went_on = Some(went_on.map_or(*sequence, |prev| prev.max(*sequence)));
                }
                if *blocked || *question || *undelivered {
                    errors.push(NavigableRow {
                        key: key.clone(),
                        is_tool: false,
                    });
                }
            }
            ChapterRow::Note { key, tone, .. } => {
                if *tone == NoticeTone::Failed || open.contains(key) {
                    errors.push(NavigableRow {
                        key: key.clone(),
                        is_tool: false,
                    });
                }
            }
            ChapterRow::Burst { tools, .. } => {
                for tool in tools {
                    record_tool(tool, &mut went_on, &mut failed_calls);
                }
            }
            ChapterRow::Delegation { tool, .. } => {
                record_tool(tool, &mut went_on, &mut failed_calls);
            }
            ChapterRow::Ending { key, end, .. } => match end {
                AttemptEnd::Failed { .. } => errors.push(NavigableRow {
                    key: key.clone(),
                    is_tool: false,
                }),
                AttemptEnd::Succeeded { .. } => {
                    went_on = Some(u64::MAX);
                }
                AttemptEnd::Canceled { .. } => {}
            },
            ChapterRow::GitHubChange { .. }
            | ChapterRow::BoardMove { .. }
            | ChapterRow::LoopLabels { .. }
            | ChapterRow::EffectApplied { .. }
            | ChapterRow::ToolAction { .. } => {}
        }
    }

    let recovered = failed_calls
        .into_iter()
        .filter(|call| went_on.is_some_and(|max_seq| call.sequence < max_seq))
        .map(|call| NavigableRow {
            key: call.key.clone(),
            is_tool: true,
        })
        .collect();

    ErrorTally { errors, recovered }
}
