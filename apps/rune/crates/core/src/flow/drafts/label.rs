//! Label draft state, validation helpers, and post-save label draft reconciliation.

use crate::flow::graph::{LabelFields, same_label};
use crate::flow::save::{EntitySaveFailure, EntitySaveResult, EntitySaveStatus};

/// Active rename carried by a [`LabelDraft`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LabelRename {
    pub from: String,
    pub to: String,
    /// `true` when the new label has already been saved and only deleting `from` remains.
    pub saved: bool,
}

/// Draft state for a single declared, modified, renamed, or deleted project label.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LabelDraft {
    pub(super) extra: serde_json::Map<String, serde_json::Value>,
    pub name: String,
    pub original_name: Option<String>,
    pub color: Option<String>,
    pub description: Option<String>,
    pub lane: Option<String>,
    pub deleted: bool,
    pub is_new: bool,
    /// Baseline declared fields as read from the server, or `None` for a new label.
    pub base: Option<LabelFields>,
    /// New label name when a rename created the target label but deleting the old label failed/skipped.
    pub created: Option<String>,
    pub failure: Option<EntitySaveFailure>,
}

impl LabelDraft {
    /// Returns the rename carried by this draft, if any.
    pub fn rename(&self) -> Option<LabelRename> {
        let base = self.base.as_ref()?;
        if self.deleted {
            self.created.as_ref().map(|to| LabelRename {
                from: base.name.clone(),
                to: to.clone(),
                saved: true,
            })
        } else if base.name != self.name {
            Some(LabelRename {
                from: base.name.clone(),
                to: self.name.clone(),
                saved: false,
            })
        } else {
            None
        }
    }

    /// Returns the edited [`LabelFields`], or `None` when the draft marks the label deleted.
    pub fn as_fields(&self) -> Option<LabelFields> {
        (!self.deleted).then(|| LabelFields {
            extra: self.extra.clone(),
            name: self.name.clone(),
            color: self.color.clone(),
            description: self.description.clone(),
        })
    }
}

/// Why a proposed GitHub label name is rejected by the label editor.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LabelNameProblem {
    Blank,
    Long,
    Taken,
}

impl LabelNameProblem {
    /// Returns operator-facing validation guidance for this problem.
    pub fn message(self) -> &'static str {
        match self {
            Self::Blank => "Label name cannot be blank.",
            Self::Long => "Label name must be at most 50 characters.",
            Self::Taken => "Another label in this project already has this name.",
        }
    }
}

/// Validates a label `name` being edited from `from` (`None` for a new label) against `others`.
pub fn name_problem(others: &[String], from: Option<&str>, name: &str) -> Option<LabelNameProblem> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Some(LabelNameProblem::Blank);
    }
    if trimmed.encode_utf16().count() > 50 {
        return Some(LabelNameProblem::Long);
    }
    let taken = others.iter().any(|other| {
        from.is_none_or(|orig| !same_label(other, orig)) && same_label(other, trimmed)
    });
    taken.then_some(LabelNameProblem::Taken)
}

/// Returns `true` when `color` is not six ASCII hex digits without a leading `#`.
pub fn color_problem(color: &str) -> bool {
    !(color.len() == 6 && color.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Returns `true` when `description` exceeds GitHub's 100-character limit.
pub fn description_problem(description: &str) -> bool {
    description.encode_utf16().count() > 100
}

pub(super) fn same_opt_fields(left: Option<&LabelFields>, right: Option<&LabelFields>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.name == b.name && a.color == b.color && a.description == b.description
        }
        _ => false,
    }
}

pub(super) fn label_after_save(
    draft: &LabelDraft,
    created: Option<&EntitySaveResult>,
    removed: Option<&EntitySaveResult>,
) -> Option<LabelDraft> {
    let created_saved = created.is_some_and(|r| matches!(r.status, EntitySaveStatus::Saved { .. }));
    let removed_saved = removed.is_some_and(|r| matches!(r.status, EntitySaveStatus::Saved { .. }));
    let renamed = draft
        .base
        .as_ref()
        .is_some_and(|base| !draft.deleted && base.name != draft.name);

    if created_saved && !renamed {
        return None;
    }

    let next_deleted = if created_saved && (renamed || draft.base.is_none()) {
        true
    } else {
        draft.deleted
    };
    let next_base = if removed_saved {
        None
    } else {
        draft.base.clone()
    };

    if next_base.is_none() && next_deleted {
        return None;
    }

    let failure = [created, removed]
        .into_iter()
        .flatten()
        .find_map(|r| match &r.status {
            EntitySaveStatus::NotSaved(failure) => Some(failure.clone()),
            EntitySaveStatus::Saved { .. } | EntitySaveStatus::Skipped { .. } => None,
        });

    let next_created = if renamed && created_saved && !draft.deleted && next_base.is_some() {
        Some(draft.name.clone())
    } else {
        draft.created.clone()
    };

    Some(LabelDraft {
        extra: draft.extra.clone(),
        name: if next_deleted {
            next_base
                .as_ref()
                .map(|b| b.name.clone())
                .unwrap_or_else(|| draft.name.clone())
        } else {
            draft.name.clone()
        },
        original_name: next_base.as_ref().map(|b| b.name.clone()),
        color: draft.color.clone(),
        description: draft.description.clone(),
        lane: draft.lane.clone(),
        deleted: next_deleted,
        is_new: next_base.is_none(),
        base: next_base,
        created: next_created,
        failure,
    })
}
