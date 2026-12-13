//! Persisted walkthrough review marks and selective hash-based reconciliation matching
//! `@balade/viewer`.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::types::{Block, WalkthroughPayload, WalkthroughSection};

/// Timestamped content-hash mark for one reviewed section or file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewMark {
    pub hash: String,
    pub at: String,
}

/// Wire format persisted by `GET/PUT /api/runs/:runId/outputs/:name/review`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalkthroughReviewState {
    pub version: u8,
    pub walkthrough: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<u64>,
    pub stamp: String,
    #[serde(default)]
    pub sections: BTreeMap<String, ReviewMark>,
    #[serde(default)]
    pub files: BTreeMap<String, ReviewMark>,
}

/// Outcome of reconciling stored review marks against a compiled [`WalkthroughPayload`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReconciledReview {
    pub state: WalkthroughReviewState,
    pub changed: bool,
    pub reset_sections: Vec<String>,
    pub reset_files: Vec<String>,
}

/// Returns the section-scoped map key (`<section-id>//<path>`) for a reviewed file mark.
pub fn file_mark_key(section_id: &str, path: &str) -> String {
    format!("{section_id}//{path}")
}

/// Returns an empty review state bound to `payload`'s walkthrough path, pull request, and commit.
pub fn empty_review_state(payload: &WalkthroughPayload) -> WalkthroughReviewState {
    WalkthroughReviewState {
        version: 1,
        walkthrough: payload.source_path.clone(),
        pr: payload.pr.as_ref().map(|pr| pr.number),
        stamp: payload.commit.clone(),
        sections: BTreeMap::new(),
        files: BTreeMap::new(),
    }
}

/// Reconciles `stored` review marks against `payload`.
///
/// Marks whose content hash still matches are preserved. Marks for removed sections or files are
/// silently dropped; marks whose section or file hash changed are dropped and reported in
/// `reset_sections` (by section title) and `reset_files` (by file path).
pub fn reconcile_review_state(
    payload: &WalkthroughPayload,
    stored: Option<WalkthroughReviewState>,
) -> ReconciledReview {
    let base = empty_review_state(payload);
    let Some(stored) = stored else {
        return ReconciledReview {
            state: base,
            changed: false,
            reset_sections: Vec::new(),
            reset_files: Vec::new(),
        };
    };

    let sections_by_id: HashMap<&str, &WalkthroughSection> = payload
        .sections
        .iter()
        .map(|section| (section.id.as_str(), section))
        .collect();
    let files_by_path: HashMap<&str, &str> = payload
        .files
        .iter()
        .map(|file| (file.path.as_str(), file.hash.as_str()))
        .collect();

    let mut kept_sections = BTreeMap::new();
    let mut kept_files = BTreeMap::new();
    let mut reset_sections = Vec::new();
    let mut reset_files = Vec::new();

    for (id, mark) in stored.sections {
        let Some(section) = sections_by_id.get(id.as_str()) else {
            continue;
        };
        if section.hash == mark.hash {
            kept_sections.insert(id, mark);
        } else {
            reset_sections.push(section.title.clone());
        }
    }

    for (key, mark) in stored.files {
        let Some((section_id, path)) = key.split_once("//") else {
            continue;
        };
        if !sections_by_id.contains_key(section_id) {
            continue;
        }
        let Some(&file_hash) = files_by_path.get(path) else {
            continue;
        };
        if file_hash == mark.hash {
            kept_files.insert(key, mark);
        } else {
            reset_files.push(path.to_owned());
        }
    }

    let changed = !reset_sections.is_empty()
        || !reset_files.is_empty()
        || stored.version != base.version
        || stored.stamp != base.stamp
        || stored.walkthrough != base.walkthrough
        || stored.pr != base.pr;

    let state = WalkthroughReviewState {
        sections: kept_sections,
        files: kept_files,
        ..base
    };

    ReconciledReview {
        state,
        changed,
        reset_sections,
        reset_files,
    }
}

/// Returns `true` when `section_id` carries a review mark in `state`.
pub fn is_section_reviewed(state: &WalkthroughReviewState, section_id: &str) -> bool {
    state.sections.contains_key(section_id)
}

/// Returns `true` when `(section_id, path)` carries a viewed mark in `state`.
pub fn is_file_reviewed(state: &WalkthroughReviewState, section_id: &str, path: &str) -> bool {
    state.files.contains_key(&file_mark_key(section_id, path))
}

/// Counts `(reviewed_sections, total_sections)` across `payload.sections`.
pub fn section_progress(
    payload: &WalkthroughPayload,
    state: &WalkthroughReviewState,
) -> (usize, usize) {
    let done = payload
        .sections
        .iter()
        .filter(|section| state.sections.contains_key(&section.id))
        .count();
    (done, payload.sections.len())
}

/// Returns the known file paths listed in `section`'s `files` blocks, in render order
/// (authored groups first, then ungrouped `paths`), filtered to entries present in `payload.files`.
pub fn section_file_paths(
    payload: &WalkthroughPayload,
    section: &WalkthroughSection,
) -> Vec<String> {
    let known: HashSet<&str> = payload.files.iter().map(|f| f.path.as_str()).collect();
    let mut out = Vec::new();
    for block in &section.blocks {
        if let Block::Files { paths, groups } = block {
            for group in groups {
                for path in &group.paths {
                    if known.contains(path.as_str()) {
                        out.push(path.clone());
                    }
                }
            }
            for path in paths {
                if known.contains(path.as_str()) {
                    out.push(path.clone());
                }
            }
        }
    }
    out
}

/// Counts `(viewed_files, total_section_files)` for a section's `files` browser blocks.
pub fn section_file_progress(
    payload: &WalkthroughPayload,
    section: &WalkthroughSection,
    state: &WalkthroughReviewState,
) -> (usize, usize) {
    let paths = section_file_paths(payload, section);
    let done = paths
        .iter()
        .filter(|path| is_file_reviewed(state, &section.id, path))
        .count();
    (done, paths.len())
}

/// Returns the ID of the next unreviewed section starting after `active_section` and wrapping
/// around to the beginning, or `None` when every section is reviewed or there are no sections.
pub fn next_unreviewed_section<'a>(
    payload: &'a WalkthroughPayload,
    state: &WalkthroughReviewState,
    active_section: Option<&str>,
) -> Option<&'a str> {
    let len = payload.sections.len();
    if len == 0 {
        return None;
    }
    let start = active_section
        .and_then(|active| payload.sections.iter().position(|s| s.id == active))
        .map_or(0, |idx| idx + 1);
    for offset in 0..len {
        let section = &payload.sections[(start + offset) % len];
        if !state.sections.contains_key(&section.id) {
            return Some(section.id.as_str());
        }
    }
    None
}

/// Toggles the review mark for `section_id`, returning an updated state bound to `payload`.
pub fn toggle_section_mark(
    payload: &WalkthroughPayload,
    state: &WalkthroughReviewState,
    section_id: &str,
    at: &str,
) -> WalkthroughReviewState {
    let mut next = state.clone();
    if next.sections.remove(section_id).is_some() {
        return next;
    }
    if let Some(section) = payload.sections.iter().find(|s| s.id == section_id) {
        next.sections.insert(
            section_id.to_owned(),
            ReviewMark {
                hash: section.hash.clone(),
                at: at.to_owned(),
            },
        );
    }
    next
}

/// Toggles the viewed mark for `(section_id, path)`, returning an updated state bound to `payload`.
pub fn toggle_file_mark(
    payload: &WalkthroughPayload,
    state: &WalkthroughReviewState,
    section_id: &str,
    path: &str,
    at: &str,
) -> WalkthroughReviewState {
    let mut next = state.clone();
    let key = file_mark_key(section_id, path);
    if next.files.remove(&key).is_some() {
        return next;
    }
    if let Some(file) = payload.files.iter().find(|f| f.path == path) {
        next.files.insert(
            key,
            ReviewMark {
                hash: file.hash.clone(),
                at: at.to_owned(),
            },
        );
    }
    next
}
