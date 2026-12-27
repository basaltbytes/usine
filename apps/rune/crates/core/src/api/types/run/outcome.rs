use super::super::RunStateView;
use super::CiLabelMutationView;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum FailureView {
    GitHubPushFailure {
        #[serde(default)]
        message: String,
    },
    InfraFailure {
        #[serde(default)]
        message: String,
    },
    ProviderCapacityFailure {
        #[serde(default)]
        message: String,
    },
    DefectFailure {
        #[serde(default)]
        message: String,
    },
    AgentFailure {
        #[serde(default)]
        message: String,
    },
    ConfigurationFailure {
        #[serde(default)]
        agent: String,
        #[serde(default)]
        harness: String,
        #[serde(default)]
        model: String,
        #[serde(default)]
        message: String,
    },
    MissingLabelsFailure {
        #[serde(default)]
        labels: Vec<String>,
        #[serde(default)]
        message: String,
    },
    BlockedFailure {
        #[serde(default)]
        reason: String,
        #[serde(default)]
        message: String,
    },
    QuestionFailure {
        #[serde(default)]
        question: String,
        #[serde(default)]
        message: String,
    },
    RunawayFailure {
        #[serde(default)]
        ceiling: String,
        #[serde(default)]
        message: String,
    },
    ChildSessionBudgetFailure {
        #[serde(rename = "maxChildren", default)]
        max_children: u64,
        #[serde(rename = "attemptedChildren", default)]
        attempted_children: u64,
        #[serde(default)]
        message: String,
    },
    #[default]
    #[serde(other)]
    Unknown,
}

impl FailureView {
    pub fn is_question(&self) -> bool {
        matches!(self, Self::QuestionFailure { .. })
    }

    pub fn is_operator_resolvable_tag(&self) -> bool {
        matches!(
            self,
            Self::QuestionFailure { .. }
                | Self::BlockedFailure { .. }
                | Self::MissingLabelsFailure { .. }
        )
    }

    pub fn short_reason(&self) -> &'static str {
        match self {
            Self::GitHubPushFailure { .. } => "GitHub refused push",
            Self::InfraFailure { .. } => "Infrastructure failure",
            Self::ProviderCapacityFailure { .. } => "Provider at capacity",
            Self::DefectFailure { .. } => "Executor defect",
            Self::AgentFailure { .. } => "Agent failure",
            Self::ConfigurationFailure { .. } => "Agent configuration",
            Self::MissingLabelsFailure { .. } => "Labels not applied",
            Self::BlockedFailure { .. } => "Agent blocked",
            Self::QuestionFailure { .. } => "Question from the agent",
            Self::RunawayFailure { .. } => "Runaway guard",
            Self::ChildSessionBudgetFailure { .. } => "Child session budget exhausted",
            Self::Unknown => "Attempt failed",
        }
    }

    /// Whether the agent ended the attempt itself, to ask or because it can't go on. A command that
    /// was killed for memory before that isn't why the attempt ended.
    pub fn ended_by_agent(&self) -> bool {
        matches!(
            self,
            Self::QuestionFailure { .. } | Self::BlockedFailure { .. }
        )
    }

    /// Formats the failure for operator display, using a dynamically resolved `harness_label`
    /// from `ConfigurationCapabilitiesView` when available.
    pub fn display_message(&self, harness_label: Option<&str>) -> String {
        match self {
            Self::GitHubPushFailure { message }
            | Self::InfraFailure { message }
            | Self::ProviderCapacityFailure { message }
            | Self::DefectFailure { message }
            | Self::AgentFailure { message } => message.clone(),
            Self::ConfigurationFailure {
                agent,
                harness,
                model,
                message,
            } => {
                let harness_name = harness_label
                    .filter(|label| !label.is_empty())
                    .unwrap_or(harness.as_str());
                format!(
                    "Agent {agent} ({harness_name} · {model}): {message} Edit agent {agent} and select Retry with current agent, or update {harness_name} on the worker and select Retry. Until then, or until you mark it resolved, the loop opens no run for the item."
                )
            }
            Self::MissingLabelsFailure { labels, message } => {
                if !message.is_empty() {
                    message.clone()
                } else if !labels.is_empty() {
                    format!("Labels not applied: {}", labels.join(", "))
                } else {
                    "Labels not applied".to_owned()
                }
            }
            Self::BlockedFailure { reason, message } => {
                if !message.is_empty() {
                    message.clone()
                } else {
                    reason.clone()
                }
            }
            Self::QuestionFailure { question, message } => {
                if !question.is_empty() {
                    question.clone()
                } else {
                    message.clone()
                }
            }
            Self::RunawayFailure { ceiling, message } => match ceiling.as_str() {
                "wall-clock" => "Time limit reached: settings.max_attempt_minutes".to_owned(),
                "tokens" => "Token limit reached: settings.max_attempt_tokens".to_owned(),
                _ if !message.is_empty() => message.clone(),
                _ => "Token limit reached: settings.max_attempt_tokens".to_owned(),
            },
            Self::ChildSessionBudgetFailure {
                max_children,
                attempted_children,
                message,
            } => {
                if *max_children == 0 && *attempted_children == 0 && !message.is_empty() {
                    message.clone()
                } else {
                    format!(
                        "Child session budget of {max_children} used; child {attempted_children} did not start"
                    )
                }
            }
            Self::Unknown => "Attempt failed".to_owned(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum AttemptOutcomeView {
    Succeeded {
        #[serde(default)]
        outcome: Option<String>,
    },
    Failed {
        #[serde(default)]
        failure: FailureView,
        #[serde(default)]
        report: Option<String>,
        #[serde(default)]
        outcome: Option<String>,
    },
    AwaitingCi,
    HandedOff,
    Canceled,
    #[serde(other)]
    Unknown,
}

impl AttemptOutcomeView {
    pub fn tag(&self) -> &'static str {
        match self {
            Self::Succeeded { .. } => "Succeeded",
            Self::Failed { .. } => "Failed",
            Self::AwaitingCi => "AwaitingCi",
            Self::HandedOff => "HandedOff",
            Self::Canceled => "Canceled",
            Self::Unknown => "Unknown",
        }
    }

    pub fn failure(&self) -> Option<&FailureView> {
        match self {
            Self::Failed { failure, .. } => Some(failure),
            _ => None,
        }
    }

    pub fn succeeded_outcome(&self) -> Option<&str> {
        match self {
            Self::Succeeded { outcome } => outcome.as_deref(),
            _ => None,
        }
    }
}

// ---------------------------------------------------------------------------
// Pure result & verdict helpers (parity with apps/web/src/lib/runs/result.ts)
// ---------------------------------------------------------------------------

/// Parsed CI wait payload embedded in `[usine:awaiting-ci]\n{...}`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct ResultCiWait {
    pub pull_request: u64,
    pub head: String,
    #[serde(default)]
    pub on_green: Vec<CiLabelMutationView>,
}

/// Parsed pieces of a run result message after stripping usine protocol markers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResultParts {
    pub outcome: Option<String>,
    pub ci_wait: Option<ResultCiWait>,
    pub text: String,
    pub headline: String,
    pub rest: String,
}

/// Concise verdict label and tone state for a run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunVerdict {
    pub label: String,
    pub state: &'static str,
    pub quiet: bool,
}

/// Strips `[usine:outcome <slug>]` and `[usine:awaiting-ci]\n{...}` protocol markers from a run's
/// result message, returning the outcome, optional CI wait details, full text, first paragraph,
/// and remaining paragraphs.
pub fn result_parts(raw: &str) -> ResultParts {
    let (outcome, without_outcome) = strip_outcome_marker(raw);
    let (ci_wait, text) = strip_ci_wait_marker(&without_outcome);
    let (headline, rest) = match text.split_once("\n\n") {
        Some((head, tail)) => (head.to_owned(), tail.trim().to_owned()),
        None => (text.clone(), String::new()),
    };
    ResultParts {
        outcome,
        ci_wait,
        text,
        headline,
        rest,
    }
}

/// Returns the run's verdict from a [`RunStateView`], using the server-provided state label for
/// unknown future states.
pub fn run_verdict_view(run_state: &RunStateView, outcome: Option<&str>) -> RunVerdict {
    let mut verdict = run_verdict(run_state.as_str(), outcome);
    if verdict.state == "Unknown" {
        verdict.label = run_state.label_text();
    }
    verdict
}

/// Returns the run's verdict: its named outcome if it succeeded with one, else its lifecycle state.
pub fn run_verdict(run_state: &str, outcome: Option<&str>) -> RunVerdict {
    match run_state {
        "Succeeded" => match outcome.filter(|slug| !slug.trim().is_empty()) {
            Some(slug) => RunVerdict {
                label: sentence_case_slug(slug),
                state: "outcome",
                quiet: false,
            },
            None => RunVerdict {
                label: "Done".to_owned(),
                state: "Succeeded",
                quiet: true,
            },
        },
        "Waiting" => RunVerdict {
            label: "Waiting for approval".to_owned(),
            state: "needs-you",
            quiet: false,
        },
        "AwaitingCi" => RunVerdict {
            label: "Waiting for CI".to_owned(),
            state: "AwaitingCi",
            quiet: false,
        },
        "HandedOff" => RunVerdict {
            label: "Handed off".to_owned(),
            state: "HandedOff",
            quiet: false,
        },
        "Pending" => RunVerdict {
            label: "Pending".to_owned(),
            state: "Pending",
            quiet: false,
        },
        "Queued" => RunVerdict {
            label: "Queued".to_owned(),
            state: "Queued",
            quiet: false,
        },
        "Running" => RunVerdict {
            label: "Running".to_owned(),
            state: "Running",
            quiet: false,
        },
        "Failed" => RunVerdict {
            label: "Failed".to_owned(),
            state: "Failed",
            quiet: true,
        },
        "Canceled" => RunVerdict {
            label: "Canceled".to_owned(),
            state: "Canceled",
            quiet: false,
        },
        other => RunVerdict {
            label: other.to_owned(),
            state: "Unknown",
            quiet: false,
        },
    }
}

/// Returns the unqualified loop name (the segment after `/`), or the full string if unqualified.
pub fn loop_short_name(loop_name: &str) -> &str {
    loop_name
        .split_once('/')
        .map(|(_, short)| short)
        .unwrap_or(loop_name)
}

fn sentence_case_slug(slug: &str) -> String {
    let words = slug.replace(['-', '_'], " ");
    let mut chars = words.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::with_capacity(words.len());
    for upper in first.to_uppercase() {
        out.push(upper);
    }
    out.push_str(chars.as_str());
    out
}

fn strip_outcome_marker(raw: &str) -> (Option<String>, String) {
    const PREFIX: &str = "[usine:outcome ";
    for start in line_start_offsets(raw) {
        let rest = &raw[start..];
        let Some(after_prefix) = rest.strip_prefix(PREFIX) else {
            continue;
        };
        let Some(close_rel) = after_prefix.find(']') else {
            continue;
        };
        let slug = &after_prefix[..close_rel];
        if slug.is_empty()
            || !slug
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
        {
            continue;
        }
        let after_bracket = start + PREFIX.len() + close_rel + 1;
        let ws_len: usize = raw[after_bracket..]
            .chars()
            .take_while(|c| c.is_whitespace())
            .map(char::len_utf8)
            .sum();
        let end = after_bracket + ws_len;
        let mut stripped = String::with_capacity(raw.len() - (end - start));
        stripped.push_str(&raw[..start]);
        stripped.push_str(&raw[end..]);
        return (Some(slug.to_owned()), stripped);
    }
    (None, raw.to_owned())
}

fn strip_ci_wait_marker(raw: &str) -> (Option<ResultCiWait>, String) {
    const TAG: &str = "[usine:awaiting-ci]";
    for start in line_start_offsets(raw) {
        let rest = &raw[start..];
        if !rest.starts_with(TAG) {
            continue;
        }
        let after_tag = start + TAG.len();
        let line_end = raw[after_tag..]
            .find('\n')
            .map_or(raw.len(), |rel| after_tag + rel);
        let same_line_tail = raw[after_tag..line_end].trim_end_matches('\r');
        let trimmed_tail = same_line_tail.trim();

        let (json_slice, remove_end) = if trimmed_tail.is_empty() {
            if line_end < raw.len() {
                let next_start = line_end + 1;
                let next_end = raw[next_start..]
                    .find('\n')
                    .map_or(raw.len(), |rel| next_start + rel);
                let next_line = raw[next_start..next_end].trim_end_matches('\r').trim_end();
                if next_line.starts_with('{') && next_line.ends_with('}') {
                    (Some(next_line), next_end)
                } else {
                    (None, line_end)
                }
            } else {
                (None, line_end)
            }
        } else if trimmed_tail.starts_with('{') && trimmed_tail.ends_with('}') {
            (Some(trimmed_tail), line_end)
        } else {
            continue;
        };

        let ci_wait = json_slice.and_then(|json| serde_json::from_str::<ResultCiWait>(json).ok());
        let mut stripped = String::with_capacity(raw.len() - (remove_end - start));
        stripped.push_str(&raw[..start]);
        stripped.push_str(&raw[remove_end..]);
        return (ci_wait, stripped.trim().to_owned());
    }
    (None, raw.trim().to_owned())
}

fn line_start_offsets(raw: &str) -> impl Iterator<Item = usize> + '_ {
    std::iter::once(0).chain(raw.match_indices('\n').map(|(idx, _)| idx + 1))
}
