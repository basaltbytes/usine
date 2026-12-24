//! Permission-request argument formatting, allowance/outcome labels, and turn failure copy.

use serde_json::Value;

use crate::api::types::{
    CreatedIssue, PermissionRequestView, RequestActorView, RequestAllowanceView, RequestStateView,
    TurnFailureView,
};
use crate::transcript::text::timestamp_label;

pub const NO_ISSUE_LANE: &str = "No lane (no labels)";

pub struct RequestPresentation {
    pub rows: Vec<ArgumentRow>,
    pub expanded: bool,
    pub issue: Option<CreatedIssue>,
}

pub fn request_presentation(
    request: &PermissionRequestView,
    state: &RequestStateView,
) -> RequestPresentation {
    let mut rows = argument_rows(&request.arguments);
    let creating = request.operation == "createIssue";
    if creating && !rows.iter().any(|row| row.key == "toLane") {
        rows.push(ArgumentRow::from_pair(
            "toLane",
            &Value::from(NO_ISSUE_LANE),
        ));
    }
    let issue = match state {
        RequestStateView::Ran { result, .. } if creating => serde_json::from_str(result).ok(),
        _ => None,
    };
    RequestPresentation {
        expanded: creating || arguments_auto_open(&rows),
        rows,
        issue,
    }
}

const OPEN_ARGUMENTS_LIMIT: usize = 240;
const COMPACT_JSON_LIMIT: usize = 80;

/// One flattened argument row extracted from a permission request's JSON `arguments`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArgumentRow {
    pub key: String,
    pub value: String,
    pub multiline: bool,
}

impl ArgumentRow {
    fn from_pair(key: &str, value: &Value) -> Self {
        let formatted = format_argument_value(value);
        let multiline = formatted.contains('\n');
        Self {
            key: key.to_owned(),
            value: formatted,
            multiline,
        }
    }
}

/// Visual tone of a permission request's current state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RequestTone {
    Waiting,
    Running,
    Ran,
    Failed,
    Denied,
    Interrupted,
}

/// Maps a [`RequestStateView`] to its visual [`RequestTone`].
pub fn request_tone(state: &RequestStateView) -> RequestTone {
    match state {
        RequestStateView::Waiting | RequestStateView::Unknown(_) => RequestTone::Waiting,
        RequestStateView::Allowed { .. } => RequestTone::Running,
        RequestStateView::Ran { .. } => RequestTone::Ran,
        RequestStateView::Failed { .. } => RequestTone::Failed,
        RequestStateView::Denied { .. } => RequestTone::Denied,
        RequestStateView::Interrupted { .. } => RequestTone::Interrupted,
    }
}

/// Extracts permission-request arguments into display rows, unpacking top-level `body` object keys
/// directly as sibling rows and rendering scalars without quotes.
pub fn argument_rows(arguments: &Value) -> Vec<ArgumentRow> {
    let Some(obj) = arguments.as_object() else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    for (key, value) in obj {
        if key == "body"
            && let Some(inner) = value.as_object()
        {
            for (field, inner_val) in inner {
                rows.push(ArgumentRow::from_pair(field, inner_val));
            }
        } else {
            rows.push(ArgumentRow::from_pair(key, value));
        }
    }
    rows
}

/// Returns whether a request's argument rows should open automatically instead of starting folded.
///
/// Empty argument lists return `false` (the UI displays `"No arguments"` instead of a table).
/// Non-empty lists auto-open when every value is single-line and total key+value length is at most
/// 240 characters.
pub fn arguments_auto_open(rows: &[ArgumentRow]) -> bool {
    if rows.is_empty() {
        return false;
    }
    let total_chars: usize = rows
        .iter()
        .map(|row| row.key.chars().count() + row.value.chars().count())
        .sum();
    total_chars <= OPEN_ARGUMENTS_LIMIT && rows.iter().all(|row| !row.multiline)
}

/// Describes who allowed a permission request and under what rule.
pub fn allowance_label(allowance: &RequestAllowanceView, project_name: Option<&str>) -> String {
    match allowance {
        RequestAllowanceView::AllowedOnce { by, .. } => format!("Allowed once by {}", by.login),
        RequestAllowanceView::AllowedAlways { by, .. } => {
            let scope = project_name.unwrap_or("the instance");
            format!("Allowed always for {scope} by {}", by.login)
        }
        RequestAllowanceView::CoveredByGrant { by, .. } => {
            format!("Allowed by a standing grant from {}", by.login)
        }
        RequestAllowanceView::Unknown(tag) => {
            if tag.is_empty() {
                "Allowed".to_owned()
            } else {
                format!("Allowed ({tag})")
            }
        }
    }
}

/// Returns the outcome label for an allowed permission request, or `None` while waiting or denied.
pub fn outcome_label(state: &RequestStateView) -> Option<&'static str> {
    match state {
        RequestStateView::Allowed { .. } => Some("Running"),
        RequestStateView::Ran { .. } => Some("Ran"),
        RequestStateView::Failed { .. } => Some("Failed"),
        RequestStateView::Interrupted { .. } => Some("Interrupted by a restart, outcome unknown"),
        RequestStateView::Waiting
        | RequestStateView::Denied { .. }
        | RequestStateView::Unknown(_) => None,
    }
}

/// Describes who denied a permission request.
pub fn denied_label(by: &RequestActorView) -> String {
    format!("Denied by {}", by.login)
}

/// What a turn waits for, matching `apps/web/src/lib/conversations/strings.ts`.
pub fn waiting_for_computer_label(name: &str) -> String {
    format!("Waiting for {name} to connect")
}

/// Formats a failed turn's [`TurnFailureView`] into operator-facing copy.
pub fn failure_reason(failure: &TurnFailureView) -> String {
    match failure {
        TurnFailureView::Interrupted => "Interrupted by a restart".to_owned(),
        TurnFailureView::TurnError { message } => {
            if message.trim().is_empty() {
                "Turn failed".to_owned()
            } else {
                message.clone()
            }
        }
        TurnFailureView::LimitReached { message, resets_at } => match resets_at {
            Some(at) => format!(
                "{}. Resets {}",
                message.strip_suffix('.').unwrap_or(message),
                timestamp_label(at)
            ),
            None => message.clone(),
        },
        TurnFailureView::Unknown(tag) => {
            if tag.trim().is_empty() {
                "Turn failed".to_owned()
            } else {
                tag.clone()
            }
        }
    }
}

/// Returns `true` when `text` parses as valid JSON (used to pick JSON vs plain formatting for results).
pub fn is_valid_json_text(text: &str) -> bool {
    !text.trim().is_empty() && serde_json::from_str::<Value>(text).is_ok()
}

fn format_argument_value(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::Null => "null".to_owned(),
        Value::Array(_) | Value::Object(_) => {
            let compact = serde_json::to_string(value).unwrap_or_default();
            if compact.len() <= COMPACT_JSON_LIMIT {
                compact
            } else {
                serde_json::to_string_pretty(value).unwrap_or(compact)
            }
        }
    }
}
