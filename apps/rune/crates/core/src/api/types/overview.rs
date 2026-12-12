//! Overview, attention needs (with exact `AttentionKey.revision` rules), and desk DTOs.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{
    Action, AttentionRef, AttemptOutcomeView, AttemptSummaryView, BoardItemLink, Can, FailureView,
    LoopCan, Notice, ProjectView, RunSummaryView, UnconfirmedStopView, plain_text,
};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum FactoryOverview {
    #[serde(rename_all = "camelCase")]
    Ready {
        #[serde(default)]
        identities: Vec<TaskIdentityView>,
        #[serde(default)]
        projects: Vec<ProjectView>,
        #[serde(default)]
        loops: Vec<LoopView>,
        #[serde(default)]
        needs_you: Vec<NeedView>,
        #[serde(default)]
        dismissed_needs: Vec<NeedView>,
        #[serde(default = "default_web_pages")]
        web_pages: String,
    },
    #[serde(rename_all = "camelCase")]
    NeedsSetup {
        #[serde(default)]
        error_tag: String,
        #[serde(default)]
        identities: Vec<TaskIdentityView>,
        #[serde(default)]
        projects: Vec<ProjectView>,
        #[serde(default)]
        loops: Vec<LoopView>,
        #[serde(default)]
        needs_you: Vec<NeedView>,
        #[serde(default)]
        dismissed_needs: Vec<NeedView>,
        #[serde(default = "default_web_pages")]
        web_pages: String,
    },
}

/// Wire alias matching `@usine/orchestrator`'s `OverviewView`.
pub type OverviewView = FactoryOverview;

fn default_web_pages() -> String {
    "all".to_owned()
}

/// Top-level operator views gated by `settings.web_pages`, matching
/// `apps/web/src/components/app-sidebar.tsx` and `apps/web/src/hooks/use-web-pages.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum OperatorView {
    Desk,
    Board,
    Tasks,
    Project,
    Loops,
    ProjectConfiguration,
    Configuration,
    Members,
    Tokens,
    Conversations,
}

/// Returns whether the UI shows `view` under `web_pages`.
///
/// With `web_pages == "all"`, every view is shown. With `"essential"`, `configuration`,
/// `project-configuration`, `members`, and `tokens` are hidden, while `conversations` is shown
/// only when `supervisor_ready` is `true`.
pub fn shows_view(web_pages: &str, view: OperatorView, supervisor_ready: bool) -> bool {
    if web_pages == "all" {
        return true;
    }
    match view {
        OperatorView::Desk
        | OperatorView::Board
        | OperatorView::Tasks
        | OperatorView::Project
        | OperatorView::Loops => true,
        OperatorView::Conversations => supervisor_ready,
        OperatorView::ProjectConfiguration
        | OperatorView::Configuration
        | OperatorView::Members
        | OperatorView::Tokens => false,
    }
}

/// Returns whether Overview shows Statistics under `web_pages`.
pub fn shows_statistics(web_pages: &str) -> bool {
    web_pages == "all"
}

impl FactoryOverview {
    pub fn is_needs_setup(&self) -> bool {
        matches!(self, Self::NeedsSetup { .. })
    }

    pub fn web_pages(&self) -> &str {
        match self {
            Self::Ready { web_pages, .. } | Self::NeedsSetup { web_pages, .. } => web_pages,
        }
    }

    pub fn identities(&self) -> &[TaskIdentityView] {
        match self {
            Self::Ready { identities, .. } | Self::NeedsSetup { identities, .. } => identities,
        }
    }

    pub fn projects(&self) -> &[ProjectView] {
        match self {
            Self::Ready { projects, .. } | Self::NeedsSetup { projects, .. } => projects,
        }
    }

    pub fn loops(&self) -> &[LoopView] {
        match self {
            Self::Ready { loops, .. } | Self::NeedsSetup { loops, .. } => loops,
        }
    }

    pub fn needs_you(&self) -> &[NeedView] {
        match self {
            Self::Ready { needs_you, .. } | Self::NeedsSetup { needs_you, .. } => needs_you,
        }
    }

    pub fn dismissed_needs(&self) -> &[NeedView] {
        match self {
            Self::Ready { dismissed_needs, .. } | Self::NeedsSetup { dismissed_needs, .. } => {
                dismissed_needs
            }
        }
    }

    pub fn into_attention(self) -> (Vec<NeedView>, Vec<NeedView>) {
        match self {
            Self::Ready {
                needs_you,
                dismissed_needs,
                ..
            }
            | Self::NeedsSetup {
                needs_you,
                dismissed_needs,
                ..
            } => (needs_you, dismissed_needs),
        }
    }

    pub fn set_attention(&mut self, needs_you: Vec<NeedView>, dismissed_needs: Vec<NeedView>) {
        match self {
            Self::Ready {
                needs_you: current,
                dismissed_needs: current_dismissed,
                ..
            }
            | Self::NeedsSetup {
                needs_you: current,
                dismissed_needs: current_dismissed,
                ..
            } => {
                *current = needs_you;
                *current_dismissed = dismissed_needs;
            }
        }
    }

    pub fn error_tag(&self) -> Option<&str> {
        match self {
            Self::NeedsSetup { error_tag, .. } => Some(error_tag.as_str()),
            Self::Ready { .. } => None,
        }
    }

    /// Merges a `/api/views/navigation` overview into an existing snapshot.
    ///
    /// Updates variant (`Ready` / `NeedsSetup`), `projects` metadata and runs, `loops`,
    /// `identities`, and `web_pages`, while preserving `needs_you`, `dismissed_needs`, and any
    /// richer cached board lanes and labels on matching projects.
    pub fn merge_shell(existing: Option<Self>, mut shell: Self) -> Self {
        let Some(prev) = existing else {
            return shell;
        };
        let (prev_projects, prev_needs_you, prev_dismissed_needs) = match prev {
            Self::Ready {
                projects,
                needs_you,
                dismissed_needs,
                ..
            }
            | Self::NeedsSetup {
                projects,
                needs_you,
                dismissed_needs,
                ..
            } => (projects, needs_you, dismissed_needs),
        };
        let (next_projects, next_needs_you, next_dismissed_needs) = match &mut shell {
            Self::Ready {
                projects,
                needs_you,
                dismissed_needs,
                ..
            }
            | Self::NeedsSetup {
                projects,
                needs_you,
                dismissed_needs,
                ..
            } => (projects, needs_you, dismissed_needs),
        };
        for project in next_projects.iter_mut() {
            let pid = project.project_id().into_owned();
            if let Some(prev_proj) = prev_projects
                .iter()
                .find(|p| p.project_id().as_ref() == pid.as_str())
            {
                let mut merged = prev_proj.clone();
                merged.merge_shell(project);
                *project = merged;
            }
        }
        *next_needs_you = prev_needs_you;
        *next_dismissed_needs = prev_dismissed_needs;
        shell
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskIdentityView {
    pub item_key: String,
    pub kind: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: String,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub conflicting: bool,
    pub repository: String,
    #[serde(default)]
    pub items: Vec<BoardItemLink>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LoopView {
    pub name: String,
    pub trigger: String,
    pub agent: String,
    pub paused: bool,
    #[serde(default)]
    pub can: Option<LoopCan>,
}

/// Response returned by `POST /api/cycle-budgets/reset`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CycleBudgetResetView {
    #[serde(default)]
    pub replayed_ci_fix_event_ids: Vec<String>,
}

/// One refused inline or delivered loop effect failure reported on a need.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EffectFailureView {
    pub effect: String,
    pub moment: String,
    #[serde(default)]
    pub outcome: Option<String>,
    pub message: String,
}

/// One running attempt listed on an `UnresponsiveWorkerNeed`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AffectedAttemptSummary {
    pub attempt_id: String,
    pub attempt_number: u64,
    pub run_id: String,
    pub repository: String,
    #[serde(rename = "loop")]
    pub loop_name: String,
}

/// Preserves exact wire JSON for deterministic `AttentionKey.revision` computation while
/// offering typed helpers for essential-mode rendering and inline actions.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(transparent)]
pub struct NeedView {
    pub raw: Value,
}

impl NeedView {
    pub fn from_raw(raw: Value) -> Self {
        Self { raw }
    }

    pub fn tag(&self) -> &str {
        self.raw
            .get("_tag")
            .and_then(Value::as_str)
            .unwrap_or("UnknownNeed")
    }

    pub fn id(&self) -> &str {
        self.raw.get("id").and_then(Value::as_str).unwrap_or("")
    }

    /// Returns the server-computed [`AttentionRef`] (`attention: { id, revision }`) when present.
    pub fn attention(&self) -> Option<AttentionRef> {
        let field = self.raw.get("attention")?;
        serde_json::from_value::<AttentionRef>(field.clone()).ok()
    }

    /// Returns the projects affected by this need, as computed by the server.
    pub fn projects(&self) -> Vec<String> {
        self.raw
            .get("projects")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Returns the server-rendered [`Notice`] attached to this need when present.
    pub fn notice(&self) -> Option<Notice> {
        let field = self.raw.get("notice")?;
        serde_json::from_value::<Notice>(field.clone()).ok()
    }

    /// Returns the raw `can` JSON map attached to this need, if present.
    pub fn can_raw(&self) -> Option<&Value> {
        self.raw.get("can")
    }

    /// Reads one capability entry from `can.<key>` (for example `"dismissNeed"`, `"approve"`, or
    /// `"retry"`).
    pub fn can_entry(&self, key: &str) -> Option<Can> {
        let entry = self.raw.get("can")?.get(key)?;
        serde_json::from_value::<Can>(entry.clone()).ok()
    }

    /// Returns whether this member may dismiss the need now (defaults to allowed for legacy payloads).
    pub fn can_dismiss(&self) -> Can {
        self.can_entry("dismissNeed").unwrap_or_else(Can::allowed)
    }

    /// Returns whether this member may undo dismissal of the need now.
    pub fn can_undo_dismiss(&self) -> Can {
        self.can_entry("undoDismissNeed")
            .unwrap_or_else(Can::allowed)
    }

    /// Returns interactive repair [`Action`] buttons from the need's [`Notice`].
    pub fn actions(&self) -> Vec<Action> {
        self.notice().map(|n| n.actions).unwrap_or_default()
    }

    /// Returns the notice severity (`"information" | "warning" | "error"`), if present.
    pub fn severity(&self) -> Option<String> {
        self.notice()
            .map(|n| n.severity)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.raw
                    .get("failure")
                    .and_then(|f| f.get("severity"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
    }

    /// Returns the reporting plugin name on a `SourceFailureNeed`.
    pub fn source(&self) -> Option<&str> {
        self.str_field("source")
    }

    /// Returns the attention dismissal ID: prefers `attention.id` (`#1664`), falling back to `id`.
    pub fn attention_id(&self) -> String {
        if let Some(att) = self.attention()
            && !att.id.is_empty()
        {
            return att.id;
        }
        self.id().to_owned()
    }

    pub fn str_field(&self, key: &str) -> Option<&str> {
        self.raw.get(key).and_then(Value::as_str)
    }

    pub fn run_id(&self) -> Option<&str> {
        self.str_field("runId")
    }

    pub fn repository(&self) -> Option<String> {
        if let Some(repo) = self.str_field("repository") {
            return Some(repo.to_owned());
        }
        for nested in ["ask", "failure", "finding", "problem"] {
            if let Some(repo) = self
                .raw
                .get(nested)
                .and_then(|v| v.get("repository"))
                .and_then(Value::as_str)
            {
                return Some(repo.to_owned());
            }
        }
        None
    }

    pub fn loop_name(&self) -> Option<&str> {
        self.str_field("loop")
            .or_else(|| {
                self.raw
                    .get("ask")
                    .and_then(|v| v.get("loop"))
                    .and_then(Value::as_str)
            })
            .or_else(|| {
                self.raw
                    .get("failure")
                    .and_then(|v| v.get("loop"))
                    .and_then(Value::as_str)
            })
    }

    pub fn ask_id(&self) -> Option<&str> {
        self.raw
            .get("ask")
            .and_then(|v| v.get("id"))
            .and_then(Value::as_str)
    }

    pub fn worker_name(&self) -> Option<&str> {
        self.str_field("worker")
    }

    pub fn unfinished_ci_attempt_id(&self) -> Option<&str> {
        self.str_field("unfinishedCiAttemptId")
    }

    pub fn outcome_pick(&self) -> Option<(&str, Vec<String>)> {
        let pick = self.raw.get("outcomePick")?;
        let attempt_id = pick.get("attemptId")?.as_str()?;
        let outcomes = pick
            .get("outcomes")?
            .as_array()?
            .iter()
            .filter_map(Value::as_str)
            .map(ToOwned::to_owned)
            .collect();
        Some((attempt_id, outcomes))
    }

    /// Returns the most recently blocked loop of a `CycleBudgetNeed`, falling back to `ask.loop`.
    pub fn blocked_loop(&self) -> Option<&str> {
        let ask = self.raw.get("ask")?;
        ask.get("blocks")
            .and_then(Value::as_array)
            .and_then(|blocks| blocks.last())
            .and_then(|block| block.get("loop"))
            .and_then(Value::as_str)
            .or_else(|| ask.get("loop").and_then(Value::as_str))
    }

    /// Returns the highest `completed` cycle count across loops in `ask.counts`.
    pub fn completed_cycles(&self) -> Option<u64> {
        let counts = self.raw.get("ask")?.get("counts")?.as_array()?;
        if counts.is_empty() {
            return Some(0);
        }
        counts
            .iter()
            .filter_map(|entry| entry.get("completed").and_then(Value::as_u64))
            .max()
    }

    /// Formats a `CycleBudgetNeed`'s rounds and per-loop run counts.
    pub fn cycle_budget_counts(&self) -> Option<String> {
        let counts = self.raw.get("ask")?.get("counts")?.as_array()?;
        if counts.is_empty() {
            return None;
        }
        let completed = self.completed_cycles().unwrap_or(0);
        let parts: Vec<String> = counts
            .iter()
            .filter_map(|entry| {
                let lp = entry.get("loop")?.as_str()?;
                let admitted = entry.get("admitted")?.as_u64()?;
                let noun = if admitted == 1 { "run" } else { "runs" };
                Some(format!("{lp}: {admitted} {noun}"))
            })
            .collect();
        if parts.is_empty() {
            return None;
        }
        Some(format!("{completed} completed rounds. {}", parts.join("; ")))
    }

    /// Returns the item URL for `CycleBudgetNeed` (`itemUrl`) or `ApprovalNeed` (`item.url`).
    pub fn item_url(&self) -> Option<&str> {
        self.str_field("itemUrl").or_else(|| {
            self.raw
                .get("item")
                .and_then(|item| item.get("url"))
                .and_then(Value::as_str)
        })
    }

    /// Returns the display item label on a `CycleBudgetNeed`.
    pub fn item_label(&self) -> Option<&str> {
        self.str_field("itemLabel")
    }

    /// Returns `(run_id, state)` for the linked CI fix run on a `RunFailureNeed`, if any.
    pub fn fix_run(&self) -> Option<(&str, &str)> {
        let fix = self.raw.get("fixRun")?;
        let run_id = fix.get("runId")?.as_str()?;
        let state = fix.get("state")?.as_str()?;
        Some((run_id, state))
    }

    /// Returns the error message of `labelChangeFailure` on a `RunFailureNeed` or
    /// `EffectFailureNeed`, if present.
    pub fn label_change_failure(&self) -> Option<&str> {
        let field = self.raw.get("labelChangeFailure")?;
        field
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| field.as_str())
    }

    /// Returns the effect application ID on an `EffectFailureNeed`, if present.
    pub fn application_id(&self) -> Option<i64> {
        self.raw.get("applicationId").and_then(Value::as_i64)
    }

    /// Parses the `effectFailures` array attached to a `RunFailureNeed`, if present.
    pub fn run_effect_failures(&self) -> Vec<EffectFailureView> {
        let Some(arr) = self.raw.get("effectFailures").and_then(Value::as_array) else {
            return Vec::new();
        };
        arr.iter()
            .filter_map(|entry| serde_json::from_value::<EffectFailureView>(entry.clone()).ok())
            .collect()
    }

    /// Parses the single `failure` [`EffectFailureView`] on an `EffectFailureNeed`, if present.
    pub fn effect_failure(&self) -> Option<EffectFailureView> {
        let field = self.raw.get("failure")?;
        serde_json::from_value::<EffectFailureView>(field.clone()).ok()
    }

    /// Returns all [`EffectFailureView`] entries on this need: `effectFailures` on a
    /// `RunFailureNeed`, or the single `failure` entry on an `EffectFailureNeed`.
    pub fn effect_failures(&self) -> Vec<EffectFailureView> {
        let run_failures = self.run_effect_failures();
        if !run_failures.is_empty() {
            return run_failures;
        }
        self.effect_failure().into_iter().collect()
    }

    /// Returns `lastAnsweredAt` on an `UnresponsiveWorkerNeed`.
    pub fn last_answered_at(&self) -> Option<&str> {
        self.str_field("lastAnsweredAt")
    }

    /// Parses the affected running attempts on an `UnresponsiveWorkerNeed`.
    pub fn affected_attempts(&self) -> Vec<AffectedAttemptSummary> {
        let Some(arr) = self.raw.get("attempts").and_then(Value::as_array) else {
            return Vec::new();
        };
        arr.iter()
            .filter_map(|entry| serde_json::from_value::<AffectedAttemptSummary>(entry.clone()).ok())
            .collect()
    }

    /// Parses the attached `BoardItemLink` (`item`) on an `ApprovalNeed`.
    pub fn item_link(&self) -> Option<BoardItemLink> {
        let item = self.raw.get("item")?;
        if item.is_null() {
            return None;
        }
        serde_json::from_value::<BoardItemLink>(item.clone()).ok()
    }

    /// Returns the count of still-running attempts on an `UnconfiguredWorkerNeed`.
    pub fn running_count(&self) -> Option<u64> {
        self.raw.get("running").and_then(Value::as_u64)
    }

    /// Parses the typed [`FailureView`] on a `RunFailureNeed`, if present.
    pub fn failure_view(&self) -> Option<FailureView> {
        let failure = self.raw.get("failure")?;
        serde_json::from_value::<FailureView>(failure.clone()).ok()
    }

    pub fn title(&self) -> String {
        if let Some(notice) = self.notice() {
            let title = notice.title_plain();
            if !title.trim().is_empty() {
                return title;
            }
        }
        match self.tag() {
            "ApprovalNeed" => {
                let lp = self.loop_name().unwrap_or("loop");
                format!("Approval required for {lp}")
            }
            "RunFailureNeed" => {
                let lp = self.loop_name().unwrap_or("loop");
                format!("Run failed in {lp}")
            }
            "EffectFailureNeed" => {
                if self.label_change_failure().is_some() {
                    "Label change failed".to_owned()
                } else if let Some(failure) = self.effect_failure()
                    && !failure.effect.trim().is_empty()
                {
                    format!("{} failed", failure.effect)
                } else {
                    "Effect failed".to_owned()
                }
            }
            "EffectExpansionFailureNeed" => "Loop effects skipped".to_owned(),
            "SourceFailureNeed" => {
                if let Some(title) = self
                    .raw
                    .get("failure")
                    .and_then(|f| f.get("title"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    return plain_text(title);
                }
                let src = self.source().unwrap_or("source");
                format!("Source failure in {src}")
            }
            "CycleBudgetNeed" => {
                let item = self.str_field("itemLabel").unwrap_or("item");
                format!("Cycle budget reached on {item}")
            }
            "PollFailureNeed" => {
                let repo = self.repository().unwrap_or_else(|| "repository".to_owned());
                format!("GitHub poll failed for {repo}")
            }
            "PreflightFindingNeed" => {
                let label = self
                    .raw
                    .get("finding")
                    .and_then(|v| v.get("label"))
                    .and_then(Value::as_str)
                    .unwrap_or("label");
                format!("Preflight finding: {label}")
            }
            "BoardProjectionNeed" => "Board projection error".to_owned(),
            "ScheduleFailureNeed" => "Scheduled loop failed".to_owned(),
            "ConfigFileNeed" => {
                let file = self
                    .raw
                    .get("error")
                    .and_then(|v| v.get("file"))
                    .and_then(Value::as_str)
                    .unwrap_or("configuration");
                format!("Invalid config file: {file}")
            }
            "UnconfiguredWorkerNeed" => {
                format!(
                    "Unconfigured worker: {}",
                    self.worker_name().unwrap_or("worker")
                )
            }
            "UnconfirmedStopNeed" => {
                format!(
                    "Unconfirmed stop on {}",
                    self.worker_name().unwrap_or("worker")
                )
            }
            "UnresponsiveWorkerNeed" => {
                format!(
                    "Worker unresponsive: {}",
                    self.worker_name().unwrap_or("worker")
                )
            }
            "WorkerPreflightNeed" => {
                format!(
                    "Worker preflight failed: {}",
                    self.worker_name().unwrap_or("worker")
                )
            }
            "WorkerQuotaNeed" => {
                format!(
                    "Worker quota reached: {}",
                    self.worker_name().unwrap_or("worker")
                )
            }
            "WorkerGatewayNeed" => {
                format!(
                    "Worker gateway issue: {}",
                    self.worker_name().unwrap_or("worker")
                )
            }
            "WorkerPausedNeed" => {
                format!("Worker paused: {}", self.worker_name().unwrap_or("worker"))
            }
            "PoolLimitNeed" => {
                let label = self
                    .str_field("label")
                    .or_else(|| self.str_field("pool"))
                    .unwrap_or("pool");
                let pct = self
                    .raw
                    .get("usedPercent")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                format!("Usage pool {label} at {pct:.0}%")
            }
            "ProviderCapacityNeed" => {
                let model = self
                    .raw
                    .get("group")
                    .and_then(|g| g.get("model"))
                    .and_then(Value::as_str)
                    .unwrap_or("model");
                format!("Provider capacity wait for {model}")
            }
            "GitHubAccessNeed" | "GitHubAccessCheckFailedNeed" | "GitHubTokenNeed" => {
                "GitHub access needs attention".to_owned()
            }
            "WebhookSilenceNeed" => "Webhooks have been quiet".to_owned(),
            "CheckRunsWithheldNeed" => "GitHub check runs withheld".to_owned(),
            "UpgradeDrainNeed" => "Draining runs for server upgrade".to_owned(),
            other => other.to_owned(),
        }
    }

    pub fn summary(&self) -> String {
        if let Some(notice) = self.notice() {
            let msg = notice.message_plain();
            if !msg.trim().is_empty() {
                return msg;
            }
        }
        match self.tag() {
            "ApprovalNeed" => {
                if let Some(reason) = self.str_field("approvalReason") {
                    return reason.to_owned();
                }
                if let Some(item_title) = self
                    .raw
                    .get("item")
                    .and_then(|i| i.get("title"))
                    .and_then(Value::as_str)
                {
                    let num = self
                        .raw
                        .get("item")
                        .and_then(|i| i.get("number"))
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    return format!("#{num} {item_title}");
                }
                self.repository()
                    .unwrap_or_else(|| "Waiting for operator approval.".to_owned())
            }
            "RunFailureNeed" => {
                if let Some(failure) = self.raw.get("failure") {
                    if let Some(msg) = failure.get("message").and_then(Value::as_str) {
                        return msg.to_owned();
                    }
                    if let Some(q) = failure.get("question").and_then(Value::as_str) {
                        return format!("Question: {q}");
                    }
                    if let Some(tag) = failure.get("_tag").and_then(Value::as_str) {
                        return tag.to_owned();
                    }
                }
                "Run ended with a failure.".to_owned()
            }
            "CycleBudgetNeed" => {
                let limit = self
                    .raw
                    .get("ask")
                    .and_then(|a| a.get("limit"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let lp = self.loop_name().unwrap_or("loop");
                format!("Loop {lp} hit its cycle limit ({limit}). Reset the budget to continue.")
            }
            _ => {
                if let Some(msg) = self.str_field("message") {
                    return msg.to_owned();
                }
                for nested in ["failure", "finding", "error", "problem"] {
                    if let Some(msg) = self
                        .raw
                        .get(nested)
                        .and_then(|v| v.get("message"))
                        .and_then(Value::as_str)
                    {
                        return msg.to_owned();
                    }
                }
                self.repository().unwrap_or_default()
            }
        }
    }

    /// Returns the `AttentionKey.revision` string expected by `POST /api/attention/dismiss` and
    /// `/undo`: prefers server-provided `attention.revision` (`#1664`), falling back to local
    /// computation for legacy fixtures without `attention`.
    pub fn attention_revision(&self) -> String {
        if let Some(att) = self.attention()
            && !att.revision.is_empty()
        {
            return att.revision;
        }
        match self.tag() {
            "PoolLimitNeed" => {
                let used = self
                    .raw
                    .get("usedPercent")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                let band = [90u64, 95, 100]
                    .into_iter()
                    .fold(80u64, |acc, t| if used >= t as f64 { t } else { acc });
                let obj = json!({
                    "pool": self.raw.get("pool").cloned().unwrap_or(Value::Null),
                    "window": self.raw.get("window").cloned().unwrap_or(Value::Null),
                    "resetsAt": self.raw.get("resetsAt").cloned().unwrap_or(Value::Null),
                    "band": band,
                });
                serde_json::to_string(&obj).unwrap_or_default()
            }
            "RunFailureNeed" => {
                let mut cloned = self.raw.clone();
                if let Some(map) = cloned.as_object_mut() {
                    map.shift_remove("fixRun");
                }
                serde_json::to_string(&cloned).unwrap_or_default()
            }
            "ProviderCapacityNeed" | "GitHubAccessCheckFailedNeed" | "GitHubTokenNeed" => {
                let obj = json!({
                    "id": self.raw.get("id").cloned().unwrap_or(Value::Null),
                    "since": self.raw.get("since").cloned().unwrap_or(Value::Null),
                });
                serde_json::to_string(&obj).unwrap_or_default()
            }
            "GitHubAccessNeed" => github_access_need_revision(&self.raw)
                .unwrap_or_else(|| serde_json::to_string(&self.raw).unwrap_or_default()),
            _ => serde_json::to_string(&self.raw).unwrap_or_default(),
        }
    }
}

/// Ports `accessNeedRevision` from `packages/orchestrator/src/operator/github-access.ts:68-113`.
fn github_access_need_revision(raw: &Value) -> Option<String> {
    let id = raw.get("id")?.clone();
    let problem = raw.get("problem")?;
    let problem_tag = problem.get("_tag")?.as_str()?;

    let mut repos: Vec<String> = match problem_tag {
        "AppNotInstalled" | "AppOwnedByOtherAccount" | "AppInstallationRequested" => problem
            .get("repositories")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|r| r.to_lowercase())
                    .collect()
            })
            .unwrap_or_default(),
        "AppRepositoryNotSelected" | "RepositoryRenamed" | "RepositoryNotFound" => problem
            .get("repository")
            .and_then(Value::as_str)
            .map(|r| vec![r.to_lowercase()])
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    repos.sort();

    let mut out = Map::new();
    out.insert("_tag".to_owned(), Value::String("GitHubAccessNeed".to_owned()));
    out.insert("id".to_owned(), id);
    out.insert("problem".to_owned(), Value::String(problem_tag.to_owned()));
    out.insert(
        "repositories".to_owned(),
        Value::Array(repos.into_iter().map(Value::String).collect()),
    );

    let app_slug = || {
        problem
            .get("app")
            .and_then(|a| a.get("slug"))
            .cloned()
            .unwrap_or(Value::Null)
    };
    let account_login = || {
        problem
            .get("account")
            .and_then(|a| a.get("login"))
            .and_then(Value::as_str)
            .map(|s| Value::String(s.to_lowercase()))
            .unwrap_or(Value::Null)
    };
    let sorted_strings = |key: &str| -> Value {
        let mut items: Vec<String> = problem
            .get(key)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        items.sort();
        Value::Array(items.into_iter().map(Value::String).collect())
    };

    match problem_tag {
        "AppCredentialsRejected" => {
            out.insert(
                "appId".to_owned(),
                problem.get("appId").cloned().unwrap_or(Value::Null),
            );
        }
        "AppNotInstalled"
        | "AppInstallationRequested"
        | "AppInstallationSuspended"
        | "AppRepositoryNotSelected" => {
            out.insert("app".to_owned(), app_slug());
            out.insert("account".to_owned(), account_login());
        }
        "AppOwnedByOtherAccount" => {
            out.insert("app".to_owned(), app_slug());
            let owner = problem
                .get("app")
                .and_then(|a| a.get("owner"))
                .and_then(|o| o.get("login"))
                .and_then(Value::as_str)
                .map(|s| Value::String(s.to_lowercase()))
                .unwrap_or(Value::Null);
            out.insert("owner".to_owned(), owner);
            out.insert("account".to_owned(), account_login());
        }
        "AppInstalledMoreThanOnce" => {
            out.insert("app".to_owned(), app_slug());
            let mut accounts: Vec<String> = problem
                .get("installations")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|i| {
                            i.get("account")
                                .and_then(|a| a.get("login"))
                                .and_then(Value::as_str)
                        })
                        .map(|s| s.to_lowercase())
                        .collect()
                })
                .unwrap_or_default();
            accounts.sort();
            out.insert(
                "accounts".to_owned(),
                Value::Array(accounts.into_iter().map(Value::String).collect()),
            );
        }
        "AppPermissionsMissing" => {
            out.insert("app".to_owned(), app_slug());
            out.insert("missing".to_owned(), sorted_strings("missing"));
        }
        "AppPermissionsNotAccepted" => {
            out.insert("app".to_owned(), app_slug());
            out.insert("account".to_owned(), account_login());
            out.insert("missing".to_owned(), sorted_strings("missing"));
        }
        "RepositoryRenamed" => {
            let current = problem
                .get("current")
                .and_then(Value::as_str)
                .map(|s| Value::String(s.to_lowercase()))
                .unwrap_or(Value::Null);
            out.insert("current".to_owned(), current);
        }
        "RepositoryNotFound" => {
            out.insert(
                "ownerMissing".to_owned(),
                problem.get("ownerMissing").cloned().unwrap_or(Value::Null),
            );
        }
        _ => return None,
    }

    serde_json::to_string(&Value::Object(out)).ok()
}

// ---------------------------------------------------------------------------
// Desk
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeskView {
    #[serde(default)]
    pub running: Vec<RunningAttemptView>,
    #[serde(default)]
    pub not_moving: Vec<StalledItemView>,
    #[serde(default)]
    pub last_outcomes: Vec<LastOutcomeView>,
    #[serde(default)]
    pub workers: Vec<WorkerDeskView>,
    #[serde(default)]
    pub polls: Vec<PollStatusView>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningAttemptView {
    pub run: RunSummaryView,
    pub attempt: AttemptSummaryView,
    pub item: Option<BoardItemLink>,
    pub last_activity_at: Option<String>,
    #[serde(default)]
    pub warnings: Vec<RunningWarning>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum RunningWarning {
    #[serde(rename_all = "camelCase")]
    WorkerSilent {
        worker: String,
        last_answered_at: String,
    },
    #[serde(rename_all = "camelCase")]
    ProviderRetrying {
        agent: String,
        message: String,
        retries: u64,
        since: String,
    },
}

/// Admitted and completed run counts for one loop within a cycle generation.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopCycleCountView {
    #[serde(rename = "loop")]
    pub loop_name: String,
    #[serde(default)]
    pub admitted: u64,
    #[serde(default)]
    pub completed: u64,
}

/// The latest event refused by an item's exhausted cycle budget for one loop.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CycleBudgetBlockView {
    #[serde(rename = "loop")]
    pub loop_name: String,
    pub event_id: String,
}

/// An unanswered cycle-budget ask preventing further runs on an item.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CycleBudgetAskView {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub item_key: String,
    #[serde(default)]
    pub repository: String,
    #[serde(rename = "loop", default)]
    pub loop_name: String,
    #[serde(default)]
    pub limit: u64,
    #[serde(default)]
    pub counts: Vec<LoopCycleCountView>,
    #[serde(default)]
    pub blocks: Vec<CycleBudgetBlockView>,
}

/// The reason a matched item on the desk has no running attempt.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "_tag")]
#[allow(clippy::large_enum_variant)]
pub enum StallReasonView {
    AwaitingApproval {
        run: RunSummaryView,
    },
    SuppressedForOperator {
        run: RunSummaryView,
    },
    ConfigurationHeld {
        run: RunSummaryView,
    },
    CycleBudgetUsedUp {
        #[serde(default)]
        ask: CycleBudgetAskView,
    },
    #[serde(rename_all = "camelCase")]
    RunFailed {
        run: RunSummaryView,
        #[serde(default)]
        agent_changed_since_configuration_failure: bool,
    },
    ClosedUnchanged {
        run: RunSummaryView,
    },
    LoopPaused,
    WaitingForStop {
        run: RunSummaryView,
        stop: UnconfirmedStopView,
    },
    WaitingForUpgrade {
        run: RunSummaryView,
        wait: UpgradeWaitView,
    },
    #[serde(rename_all = "camelCase")]
    QueuedForWorker {
        run: RunSummaryView,
        #[serde(default)]
        ahead: Option<u64>,
        #[serde(default)]
        priority: Option<i64>,
        #[serde(default)]
        creating: Option<MachineView>,
    },
    AwaitingPoll,
    #[serde(other)]
    Unknown,
}

impl StallReasonView {
    /// Returns the run referenced by this stall reason, if any.
    pub fn stall_run(&self) -> Option<&RunSummaryView> {
        match self {
            Self::AwaitingApproval { run }
            | Self::SuppressedForOperator { run }
            | Self::ConfigurationHeld { run }
            | Self::RunFailed { run, .. }
            | Self::ClosedUnchanged { run }
            | Self::WaitingForStop { run, .. }
            | Self::WaitingForUpgrade { run, .. }
            | Self::QueuedForWorker { run, .. } => Some(run),
            Self::CycleBudgetUsedUp { .. }
            | Self::LoopPaused
            | Self::AwaitingPoll
            | Self::Unknown => None,
        }
    }

    /// Returns a concise category label for this stall reason.
    pub fn reason_label(&self) -> &'static str {
        match self {
            Self::WaitingForUpgrade { .. } => "Waiting for upgrade",
            Self::AwaitingApproval { .. } => "Awaiting approval",
            Self::SuppressedForOperator { .. } => "Held for operator",
            Self::ConfigurationHeld { .. } => "Configuration held",
            Self::CycleBudgetUsedUp { .. } => "Cycle budget used up",
            Self::RunFailed { .. } => "Last run failed",
            Self::ClosedUnchanged { .. } => "Closed unchanged",
            Self::LoopPaused => "Loop paused",
            Self::WaitingForStop { .. } => "Waiting for stop",
            Self::QueuedForWorker { .. } => "Queued for worker",
            Self::AwaitingPoll => "Awaiting poll",
            Self::Unknown => "Not moving",
        }
    }

    /// Returns a short sentence describing why the matched item is stalled, matching
    /// `apps/web/src/lib/stall/strings.ts`.
    pub fn stall_sentence(&self, loop_name: &str, harness_label: Option<&str>) -> String {
        match self {
            Self::AwaitingApproval { run } => run
                .approval_reason
                .clone()
                .unwrap_or_else(|| "Waiting for approval".to_owned()),
            Self::SuppressedForOperator { run } => {
                let is_question = run
                    .attempts
                    .last()
                    .and_then(|att| att.outcome.as_ref())
                    .and_then(AttemptOutcomeView::failure)
                    .is_some_and(FailureView::is_question);
                if is_question {
                    "Question from the agent".to_owned()
                } else {
                    "Blocked by the agent".to_owned()
                }
            }
            Self::ConfigurationHeld { run } => {
                let harness = harness_label
                    .filter(|s| !s.is_empty())
                    .unwrap_or(run.agent_brain.harness.as_str());
                let ago = ago_label(run.activity_at());
                format!(
                    "Held: {harness} refused agent {} {ago}. Edit agent {}, or update {harness} on the worker and retry",
                    run.agent, run.agent
                )
            }
            Self::CycleBudgetUsedUp { ask } => {
                format!("Cycle budget used, {} rounds", ask.limit)
            }
            Self::RunFailed { run, .. } => {
                let ago = ago_label(run.activity_at());
                let why = run
                    .attempts
                    .last()
                    .and_then(|att| att.outcome.as_ref())
                    .and_then(AttemptOutcomeView::failure)
                    .map(|failure| format!(": {}", failure.short_reason()))
                    .unwrap_or_default();
                format!("Failed {ago}{why}")
            }
            Self::ClosedUnchanged { run } => {
                let verb = if run.state == "Succeeded" {
                    "Succeeded"
                } else {
                    "Canceled"
                };
                let ago = ago_label(run.activity_at());
                format!("{verb} {ago}, unchanged since")
            }
            Self::LoopPaused => format!("{loop_name} paused"),
            Self::WaitingForStop { run, stop } => {
                if stop.run_id == run.id {
                    format!(
                        "Waiting for attempt {} to stop on {}",
                        stop.attempt_number, stop.worker
                    )
                } else {
                    format!(
                        "Waiting for attempt {} of an earlier run to stop on {}",
                        stop.attempt_number, stop.worker
                    )
                }
            }
            Self::WaitingForUpgrade { wait, .. } => {
                format!("Waiting for the upgrade restart to {}", wait.target)
            }
            Self::QueuedForWorker {
                ahead,
                priority,
                creating,
                ..
            } => {
                if let Some(machine) = creating {
                    let ago = ago_label(&machine.since);
                    if machine.state == "preparing" {
                        format!("Preparing the attempt image, machine started {ago}")
                    } else {
                        format!(
                            "Creating a {} machine, started {ago}",
                            machine.provider
                        )
                    }
                } else {
                    let mut parts = vec!["Waiting for a free worker slot".to_owned()];
                    if let Some(prio) = priority {
                        parts.push(format!("priority {prio}"));
                    }
                    if let Some(count) = ahead {
                        if *count == 0 {
                            parts.push("next in queue".to_owned());
                        } else {
                            let noun = if *count == 1 { "run" } else { "runs" };
                            parts.push(format!("behind {count} {noun}"));
                        }
                    }
                    parts.join(", ")
                }
            }
            Self::AwaitingPoll => "Waiting for the next poll".to_owned(),
            Self::Unknown => "Not moving".to_owned(),
        }
    }
}

fn ago_label(iso: &str) -> String {
    let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(iso) else {
        return iso.to_owned();
    };
    let elapsed_secs = (chrono::Utc::now() - parsed.with_timezone(&chrono::Utc))
        .num_seconds()
        .max(0);
    if elapsed_secs < 60 {
        "just now".to_owned()
    } else if elapsed_secs < 3_600 {
        format!("{}m ago", elapsed_secs / 60)
    } else if elapsed_secs < 86_400 {
        format!("{}h ago", elapsed_secs / 3_600)
    } else {
        format!("{}d ago", elapsed_secs / 86_400)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StalledItemView {
    pub repository: String,
    #[serde(rename = "loop")]
    pub loop_name: String,
    pub item: BoardItemLink,
    pub reason: StallReasonView,
    #[serde(default)]
    pub action: Option<Action>,
}

impl StalledItemView {
    pub fn reason_label(&self) -> String {
        self.reason.reason_label().to_owned()
    }

    pub fn run_id(&self) -> Option<&str> {
        self.reason.stall_run().map(|r| r.id.as_str())
    }

    pub fn stall_run(&self) -> Option<&RunSummaryView> {
        self.reason.stall_run()
    }

    pub fn stall_sentence(&self, harness_label: Option<&str>) -> String {
        self.reason.stall_sentence(&self.loop_name, harness_label)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastOutcomeView {
    pub run: RunSummaryView,
    pub item: Option<BoardItemLink>,
    pub closed_at: String,
}

/// Latest worker preflight outcome on a [`WorkerDeskView`].
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum PreflightCheckView {
    #[serde(rename_all = "camelCase")]
    Passed {
        #[serde(default)]
        checked_at: String,
    },
    #[serde(rename_all = "camelCase")]
    Degraded {
        #[serde(default)]
        checked_at: String,
        #[serde(default)]
        message: String,
    },
    #[serde(rename_all = "camelCase")]
    Deferred {
        #[serde(default)]
        checked_at: String,
        #[serde(default)]
        message: String,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        #[serde(default)]
        checked_at: String,
        #[serde(default)]
        capability: Option<String>,
        #[serde(default)]
        message: String,
    },
    #[serde(other)]
    Unknown,
}

/// Last failed machine creation and backoff status for a provisioned worker.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisioningPauseView {
    pub reason: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub failures: u64,
    #[serde(default)]
    pub failed_at: String,
    #[serde(default)]
    pub retry_at: String,
    #[serde(default)]
    pub blocked: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerDeskView {
    pub name: String,
    pub slots: WorkerSlots,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub upgrade_wait: Option<UpgradeWaitView>,
    #[serde(default)]
    pub preflight: Option<PreflightCheckView>,
    #[serde(default)]
    pub machines: Vec<MachineView>,
    #[serde(default)]
    pub provisioning: Option<ProvisioningPauseView>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct WorkerSlots {
    pub capacity: u64,
    pub leased: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct UpgradeWaitView {
    pub target: String,
    pub since: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineView {
    pub worker: String,
    pub provider: String,
    pub state: String,
    pub id: Option<String>,
    pub run_id: Option<String>,
    pub attempt_id: Option<String>,
    pub since: String,
    #[serde(default)]
    pub attempts: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PollStatusView {
    pub repository: String,
    pub polled_at: Option<String>,
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn run_failure_revision_omits_fix_run_and_preserves_order() {
        let need = NeedView::from_raw(json!({
            "_tag": "RunFailureNeed",
            "id": "run-fail-1",
            "repository": "org/repo",
            "runId": "r1",
            "loop": "main/implement",
            "failure": { "_tag": "AgentFailure", "message": "boom" },
            "fixRun": { "runId": "r2", "state": "Running" }
        }));
        let rev = need.attention_revision();
        assert!(!rev.contains("fixRun"));
        assert!(rev.starts_with("{\"_tag\":\"RunFailureNeed\",\"id\":\"run-fail-1\""));
    }

    #[test]
    fn pool_limit_revision_groups_into_threshold_bands() {
        let need = NeedView::from_raw(json!({
            "_tag": "PoolLimitNeed",
            "id": "pool-1",
            "pool": "default",
            "label": "Default",
            "login": null,
            "window": "primary",
            "usedPercent": 96.2,
            "resetsAt": "2026-12-08T22:00:00.000Z"
        }));
        assert_eq!(
            need.attention_revision(),
            r#"{"pool":"default","window":"primary","resetsAt":"2026-12-08T22:00:00.000Z","band":95}"#
        );
    }

    #[test]
    fn github_access_need_revision_matches_server_access_need_revision() {
        let need = NeedView::from_raw(json!({
            "_tag": "GitHubAccessNeed",
            "id": "app-not-installed:acme",
            "problem": {
                "_tag": "AppNotInstalled",
                "app": { "slug": "usine-bot", "owner": { "login": "BasaltBytes" } },
                "account": { "login": "AcmeOrg" },
                "repositories": ["AcmeOrg/Zeta", "AcmeOrg/Alpha"],
                "message": "transient GitHub wording",
                "settingsUrl": "https://github.com/apps/usine-bot"
            }
        }));
        assert_eq!(
            need.attention_revision(),
            r#"{"_tag":"GitHubAccessNeed","id":"app-not-installed:acme","problem":"AppNotInstalled","repositories":["acmeorg/alpha","acmeorg/zeta"],"app":"usine-bot","account":"acmeorg"}"#
        );

        let perms = NeedView::from_raw(json!({
            "_tag": "GitHubAccessNeed",
            "id": "perms-1",
            "problem": {
                "_tag": "AppPermissionsNotAccepted",
                "app": { "slug": "usine-bot" },
                "account": { "login": "AcmeOrg" },
                "missing": ["pull_requests:write", "contents:write"]
            }
        }));
        assert_eq!(
            perms.attention_revision(),
            r#"{"_tag":"GitHubAccessNeed","id":"perms-1","problem":"AppPermissionsNotAccepted","repositories":[],"app":"usine-bot","account":"acmeorg","missing":["contents:write","pull_requests:write"]}"#
        );

        let renamed = NeedView::from_raw(json!({
            "_tag": "GitHubAccessNeed",
            "id": "renamed:acme/old",
            "problem": {
                "_tag": "RepositoryRenamed",
                "repository": "Acme/Old",
                "current": "Acme/New"
            }
        }));
        assert_eq!(
            renamed.attention_revision(),
            r#"{"_tag":"GitHubAccessNeed","id":"renamed:acme/old","problem":"RepositoryRenamed","repositories":["acme/old"],"current":"acme/new"}"#
        );
    }

    #[test]
    fn need_view_helpers_extract_typed_fields() {
        let budget = NeedView::from_raw(json!({
            "_tag": "CycleBudgetNeed",
            "id": "cb-1",
            "itemLabel": "acme/repo#7",
            "itemUrl": "https://github.com/acme/repo/issues/7",
            "ask": {
                "id": "ask-7",
                "itemKey": "acme/repo#7",
                "repository": "acme/repo",
                "loop": "main/work",
                "limit": 3,
                "counts": [
                    { "loop": "main/work", "admitted": 3, "completed": 3 },
                    { "loop": "main/review", "admitted": 1, "completed": 1 }
                ],
                "blocks": [
                    { "loop": "main/review", "eventId": "ev-9" }
                ]
            }
        }));
        assert_eq!(budget.blocked_loop(), Some("main/review"));
        assert_eq!(budget.completed_cycles(), Some(3));
        assert_eq!(
            budget.cycle_budget_counts().as_deref(),
            Some("3 completed rounds. main/work: 3 runs; main/review: 1 run")
        );
        assert_eq!(budget.item_label(), Some("acme/repo#7"));
        assert_eq!(
            budget.item_url(),
            Some("https://github.com/acme/repo/issues/7")
        );

        let failure = NeedView::from_raw(json!({
            "_tag": "RunFailureNeed",
            "id": "rf-1",
            "repository": "acme/repo",
            "runId": "r-1",
            "loop": "main/work",
            "failure": { "_tag": "QuestionFailure", "question": "Proceed?" },
            "fixRun": { "runId": "r-fix", "state": "Running" },
            "labelChangeFailure": {
                "moment": "question",
                "added": ["needs-human"],
                "removed": [],
                "message": "Label does not exist"
            }
        }));
        assert_eq!(failure.fix_run(), Some(("r-fix", "Running")));
        assert_eq!(failure.label_change_failure(), Some("Label does not exist"));

        let unresponsive = NeedView::from_raw(json!({
            "_tag": "UnresponsiveWorkerNeed",
            "id": "uw-1",
            "worker": "local",
            "lastAnsweredAt": "2026-12-08T10:00:00Z",
            "attempts": [{
                "attemptId": "att-1",
                "attemptNumber": 2,
                "runId": "r-9",
                "repository": "acme/repo",
                "loop": "main/work"
            }]
        }));
        assert_eq!(unresponsive.last_answered_at(), Some("2026-12-08T10:00:00Z"));
        let attempts = unresponsive.affected_attempts();
        assert_eq!(attempts.len(), 1);
        assert_eq!(attempts[0].attempt_number, 2);
        assert_eq!(attempts[0].loop_name, "main/work");

        let approval = NeedView::from_raw(json!({
            "_tag": "ApprovalNeed",
            "id": "ap-1",
            "repository": "acme/repo",
            "runId": "r-3",
            "loop": "main/work",
            "item": {
                "itemKey": "acme/repo#3",
                "kind": "issue",
                "number": 3,
                "title": "Ship it",
                "url": "https://github.com/acme/repo/issues/3",
                "state": "issue-open",
                "labels": [],
                "conflicting": false
            }
        }));
        assert_eq!(approval.item_link().map(|i| i.number), Some(3));
        assert_eq!(
            approval.item_url(),
            Some("https://github.com/acme/repo/issues/3")
        );

        let unconfigured = NeedView::from_raw(json!({
            "_tag": "UnconfiguredWorkerNeed",
            "id": "uc-1",
            "worker": "old-worker",
            "attempts": 3,
            "running": 2
        }));
        assert_eq!(unconfigured.running_count(), Some(2));
    }

    #[test]
    fn stall_reason_deserializes_variants_and_formats_sentences() {
        let queued: StallReasonView = serde_json::from_value(json!({
            "_tag": "QueuedForWorker",
            "run": {
                "id": "run-1",
                "itemKey": "acme/repo#1",
                "loop": "main/work",
                "repository": "acme/repo",
                "agent": "builder",
                "agentBrain": { "harness": "h", "model": "m", "effort": "low" },
                "state": "Queued",
                "openedAt": "2026-12-08T10:00:00Z"
            },
            "ahead": 2,
            "priority": -5,
            "creating": null
        }))
        .expect("queued stall");
        assert_eq!(queued.stall_run().map(|r| r.id.as_str()), Some("run-1"));
        assert_eq!(
            queued.stall_sentence("main/work", None),
            "Waiting for a free worker slot, priority -5, behind 2 runs"
        );

        let cycle: StallReasonView = serde_json::from_value(json!({
            "_tag": "CycleBudgetUsedUp",
            "ask": {
                "id": "ask-1",
                "itemKey": "acme/repo#1",
                "repository": "acme/repo",
                "loop": "main/work",
                "limit": 3,
                "counts": [],
                "blocks": []
            }
        }))
        .expect("cycle stall");
        assert!(cycle.stall_run().is_none());
        assert_eq!(
            cycle.stall_sentence("main/work", None),
            "Cycle budget used, 3 rounds"
        );

        let paused: StallReasonView =
            serde_json::from_value(json!({ "_tag": "LoopPaused" })).expect("paused");
        assert_eq!(paused.stall_sentence("main/review", None), "main/review paused");

        let unknown: StallReasonView =
            serde_json::from_value(json!({ "_tag": "FutureStall" })).expect("unknown stall");
        assert!(matches!(unknown, StallReasonView::Unknown));
    }

    #[test]
    fn worker_desk_preflight_and_provisioning_deserialize_cleanly() {
        let worker: WorkerDeskView = serde_json::from_value(json!({
            "name": "worker-1",
            "slots": { "capacity": 2, "leased": 1 },
            "preflight": {
                "_tag": "Failed",
                "checkedAt": "2026-12-09T01:00:00Z",
                "capability": "git",
                "message": "git missing"
            },
            "provisioning": {
                "reason": "quota",
                "message": "Server limit reached",
                "failures": 3,
                "failedAt": "2026-12-09T01:01:00Z",
                "retryAt": "2026-12-09T01:05:00Z",
                "blocked": true
            }
        }))
        .expect("worker desk view");
        assert!(!worker.paused);
        assert!(matches!(
            worker.preflight,
            Some(PreflightCheckView::Failed { ref capability, .. }) if capability.as_deref() == Some("git")
        ));
        let prov = worker.provisioning.expect("provisioning");
        assert_eq!(prov.failures, 3);
        assert!(prov.blocked);

        let future_check: PreflightCheckView =
            serde_json::from_value(json!({ "_tag": "FutureCheck" })).expect("future check");
        assert_eq!(future_check, PreflightCheckView::Unknown);
    }

    #[test]
    fn merge_shell_preserves_attention_and_cached_board_lanes_while_updating_shell_fields() {
        let existing: FactoryOverview = serde_json::from_value(json!({
            "_tag": "Ready",
            "webPages": "essential",
            "identities": [],
            "loops": [{ "name": "alpha/old", "trigger": "issue", "agent": "dev", "paused": false }],
            "needsYou": [{ "_tag": "ApprovalNeed", "id": "need-1", "loop": "alpha/work" }],
            "dismissedNeeds": [{ "_tag": "ApprovalNeed", "id": "need-old", "loop": "alpha/work" }],
            "projects": [{
                "id": "alpha",
                "name": "Alpha Old",
                "repository": "acme/alpha",
                "repositories": ["acme/alpha"],
                "status": "idle",
                "runs": [],
                "labels": [{ "name": "in-progress", "color": "0e8a16" }],
                "board": {
                    "lanes": [{
                        "_tag": "WritableBoardLane",
                        "id": "todo",
                        "name": "Todo",
                        "origin": "configured",
                        "labels": ["todo"],
                        "items": [{
                            "itemKey": "acme/alpha#1",
                            "kind": "issue",
                            "number": 1,
                            "title": "Existing card",
                            "url": "https://github.com/acme/alpha/issues/1",
                            "state": "issue-open",
                            "repository": "acme/alpha"
                        }]
                    }],
                    "failures": []
                }
            }]
        }))
        .expect("existing overview");

        let shell: FactoryOverview = serde_json::from_value(json!({
            "_tag": "Ready",
            "webPages": "essential",
            "identities": [{
                "itemKey": "acme/alpha#1",
                "kind": "issue",
                "number": 1,
                "title": "Updated title",
                "url": "https://github.com/acme/alpha/issues/1",
                "state": "issue-open",
                "repository": "acme/alpha"
            }],
            "loops": [{ "name": "alpha/new", "trigger": "pr", "agent": "reviewer", "paused": true }],
            "needsYou": [],
            "dismissedNeeds": [],
            "projects": [{
                "id": "alpha",
                "name": "Alpha Renamed",
                "repository": "acme/alpha",
                "repositories": ["acme/alpha"],
                "status": "running",
                "runs": [{
                    "id": "run-live",
                    "itemKey": "acme/alpha#1",
                    "loop": "alpha/new",
                    "repository": "acme/alpha",
                    "agent": "reviewer",
                    "agentBrain": { "harness": "h", "model": "m", "effort": "low" },
                    "state": "Running",
                    "openedAt": "2026-12-10T10:00:00Z"
                }],
                "labels": [],
                "board": { "lanes": [], "failures": [] }
            }]
        }))
        .expect("shell overview");

        let merged = FactoryOverview::merge_shell(Some(existing), shell);
        assert_eq!(merged.needs_you().len(), 1);
        assert_eq!(merged.needs_you()[0].id(), "need-1");
        assert_eq!(merged.dismissed_needs().len(), 1);
        assert_eq!(merged.dismissed_needs()[0].id(), "need-old");
        assert_eq!(merged.loops().len(), 1);
        assert_eq!(merged.loops()[0].name, "alpha/new");
        assert!(merged.loops()[0].paused);
        assert_eq!(merged.identities().len(), 1);
        assert_eq!(merged.identities()[0].title, "Updated title");

        let proj = &merged.projects()[0];
        assert_eq!(proj.name.as_deref(), Some("Alpha Renamed"));
        assert_eq!(proj.status, "running");
        assert_eq!(proj.runs.as_ref().map(Vec::len), Some(1));
        assert_eq!(proj.board.lanes.len(), 1);
        assert_eq!(proj.board.lanes[0].items().len(), 1);
        assert_eq!(proj.labels.as_ref().map(Vec::len), Some(1));
    }

    #[test]
    fn web_pages_defaults_to_all_and_gates_views_and_statistics() {
        let ov: FactoryOverview =
            serde_json::from_value(json!({ "_tag": "Ready" })).expect("default overview");
        assert_eq!(ov.web_pages(), "all");

        assert!(shows_statistics("all"));
        assert!(!shows_statistics("essential"));

        for view in [
            OperatorView::Desk,
            OperatorView::Board,
            OperatorView::Tasks,
            OperatorView::Project,
            OperatorView::Loops,
            OperatorView::ProjectConfiguration,
            OperatorView::Configuration,
            OperatorView::Members,
            OperatorView::Tokens,
            OperatorView::Conversations,
        ] {
            assert!(shows_view("all", view, false), "{view:?} shown in all mode");
            assert!(shows_view("all", view, true), "{view:?} shown in all mode");
        }

        for visible in [
            OperatorView::Desk,
            OperatorView::Board,
            OperatorView::Tasks,
            OperatorView::Project,
            OperatorView::Loops,
        ] {
            assert!(shows_view("essential", visible, false));
            assert!(shows_view("essential", visible, true));
        }

        for hidden in [
            OperatorView::ProjectConfiguration,
            OperatorView::Configuration,
            OperatorView::Members,
            OperatorView::Tokens,
        ] {
            assert!(!shows_view("essential", hidden, false));
            assert!(!shows_view("essential", hidden, true));
        }

        assert!(!shows_view("essential", OperatorView::Conversations, false));
        assert!(shows_view("essential", OperatorView::Conversations, true));
    }

    #[test]
    fn need_view_prefers_server_attention_notice_can_and_supports_source_failure() {
        let need = NeedView::from_raw(json!({
            "_tag": "SourceFailureNeed",
            "id": "legacy-id",
            "source": "sentry",
            "attention": { "id": "source-failure:sentry:core", "revision": "srv-rev-9" },
            "projects": ["core", "web"],
            "failure": {
                "loop": "core/sentry",
                "repository": "acme/core",
                "severity": "error"
            },
            "notice": {
                "code": "sentry.auth",
                "data": {},
                "severity": "error",
                "title": "Sentry auth failed in core\\_app",
                "message": "Renew `SENTRY\\_TOKEN` and retry\\.",
                "actions": [{
                    "_tag": "Operation",
                    "label": "Check again",
                    "operation": "sentry.check",
                    "parameters": {},
                    "repository": "acme/core",
                    "confirm": false,
                    "can": { "allowed": true }
                }]
            },
            "can": {
                "dismissNeed": {
                    "allowed": false,
                    "reason": {
                        "code": "access.denied",
                        "data": {},
                        "message": "Read-only member\\."
                    }
                }
            }
        }));

        assert_eq!(need.attention_id(), "source-failure:sentry:core");
        assert_eq!(need.attention_revision(), "srv-rev-9");
        assert_eq!(need.projects(), vec!["core", "web"]);
        assert_eq!(need.source(), Some("sentry"));
        assert_eq!(need.loop_name(), Some("core/sentry"));
        assert_eq!(need.repository().as_deref(), Some("acme/core"));
        assert_eq!(need.severity().as_deref(), Some("error"));
        assert_eq!(need.title(), "Sentry auth failed in core_app");
        assert_eq!(need.summary(), "Renew `SENTRY_TOKEN` and retry.");
        assert_eq!(need.actions().len(), 1);
        assert!(!need.can_dismiss().allowed);
        assert_eq!(
            need.can_dismiss().reason_plain().as_deref(),
            Some("Read-only member.")
        );
        assert!(need.can_undo_dismiss().allowed);

        // Unknown/plugin need with notice renders cleanly without falling back to empty strings.
        let plugin_need = NeedView::from_raw(json!({
            "_tag": "PluginCustomNeed",
            "attention": { "id": "plugin:custom:1", "revision": "r1" },
            "notice": {
                "code": "plugin.custom",
                "data": {},
                "severity": "warning",
                "title": "Custom plugin warning",
                "message": "Take action\\."
            }
        }));
        assert_eq!(plugin_need.attention_id(), "plugin:custom:1");
        assert_eq!(plugin_need.attention_revision(), "r1");
        assert_eq!(plugin_need.title(), "Custom plugin warning");
        assert_eq!(plugin_need.summary(), "Take action.");
    }

    #[test]
    fn need_view_decodes_effect_failure_expansion_failure_and_run_effect_failures() {
        let effect_need = NeedView::from_raw(json!({
            "_tag": "EffectFailureNeed",
            "id": "effect-failure:17",
            "runId": "run-17",
            "repository": "acme/repo",
            "loop": "main/ship",
            "applicationId": 17,
            "state": "failed",
            "failure": {
                "effect": "slack.notify",
                "moment": "succeeded",
                "outcome": "shipped",
                "message": "Slack returned HTTP 500"
            },
            "retryable": true,
            "can": {
                "dismissNeed": { "allowed": true },
                "retryEffect": { "allowed": true }
            }
        }));
        assert_eq!(effect_need.application_id(), Some(17));
        assert_eq!(effect_need.run_id(), Some("run-17"));
        assert_eq!(effect_need.title(), "slack.notify failed");
        assert_eq!(effect_need.summary(), "Slack returned HTTP 500");
        let expected_failure = EffectFailureView {
            effect: "slack.notify".to_owned(),
            moment: "succeeded".to_owned(),
            outcome: Some("shipped".to_owned()),
            message: "Slack returned HTTP 500".to_owned(),
        };
        assert_eq!(effect_need.effect_failure(), Some(expected_failure.clone()));
        assert!(effect_need.run_effect_failures().is_empty());
        assert_eq!(effect_need.effect_failures(), vec![expected_failure]);
        assert!(effect_need.can_entry("retryEffect").is_some_and(|c| c.allowed));

        let label_effect_need = NeedView::from_raw(json!({
            "_tag": "EffectFailureNeed",
            "id": "effect-failure:18",
            "runId": "run-18",
            "repository": "acme/repo",
            "loop": "main/ship",
            "applicationId": 18,
            "state": "failed",
            "failure": {
                "effect": "github.labels",
                "moment": "succeeded",
                "outcome": null,
                "message": "Label missing"
            },
            "labelChangeFailure": {
                "moment": "succeeded",
                "added": ["shipped"],
                "removed": [],
                "message": "Label missing"
            },
            "retryable": true
        }));
        assert_eq!(label_effect_need.title(), "Label change failed");
        assert_eq!(label_effect_need.label_change_failure(), Some("Label missing"));

        let fallback_effect_need = NeedView::from_raw(json!({
            "_tag": "EffectFailureNeed",
            "id": "effect-failure:19"
        }));
        assert_eq!(fallback_effect_need.title(), "Effect failed");

        let expansion_need = NeedView::from_raw(json!({
            "_tag": "EffectExpansionFailureNeed",
            "id": "effect-expansion:att-1:succeeded",
            "runId": "run-19",
            "attemptId": "att-1",
            "repository": "acme/repo",
            "loop": "main/ship",
            "moment": "succeeded",
            "message": "Unknown field item.missing"
        }));
        assert_eq!(expansion_need.title(), "Loop effects skipped");
        assert_eq!(expansion_need.summary(), "Unknown field item.missing");
        assert_eq!(expansion_need.run_id(), Some("run-19"));
        assert!(expansion_need.effect_failures().is_empty());

        let run_failure = NeedView::from_raw(json!({
            "_tag": "RunFailureNeed",
            "id": "run-fail:20",
            "repository": "acme/repo",
            "runId": "run-20",
            "loop": "main/ship",
            "failure": { "_tag": "AgentFailure", "message": "Step failed" },
            "effectFailures": [
                {
                    "effect": "fixture.guard",
                    "moment": "start",
                    "outcome": null,
                    "message": "Guard refused start"
                },
                {
                    "effect": "slack.post",
                    "moment": "tool",
                    "outcome": null,
                    "message": "Channel not found"
                }
            ]
        }));
        assert!(run_failure.effect_failure().is_none());
        let list = run_failure.run_effect_failures();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].effect, "fixture.guard");
        assert_eq!(list[0].moment, "start");
        assert_eq!(list[0].outcome, None);
        assert_eq!(list[1].effect, "slack.post");
        assert_eq!(list[1].moment, "tool");
        assert_eq!(run_failure.effect_failures(), list);
    }
}
