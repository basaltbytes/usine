//! Overview, attention needs (with exact `AttentionKey.revision` rules), and desk DTOs.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{
    Action, AttemptOutcomeView, AttemptSummaryView, AttentionRef, BoardItemLink, Can, FailureView,
    LoopCan, Notice, ProjectView, RunSummaryView, UnconfirmedStopView, UsageSummaryView,
    plain_text,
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
            Self::Ready {
                dismissed_needs, ..
            }
            | Self::NeedsSetup {
                dismissed_needs, ..
            } => dismissed_needs,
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

    /// The active entries, then the dismissed ones.
    pub fn attention_mut(&mut self) -> (&mut Vec<NeedView>, &mut Vec<NeedView>) {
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
        let (current, current_dismissed) = self.attention_mut();
        *current = needs_you;
        *current_dismissed = dismissed_needs;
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

mod needs;
pub use needs::*;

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
    /// What the runs with a running attempt have used so far, over every attempt of each run.
    #[serde(default)]
    pub usage: UsageSummaryView,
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
    #[serde(default)]
    pub refunded: u64,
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
    BehindRun {
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "loop")]
        loop_name: String,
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
            | Self::BehindRun { .. }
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
            Self::BehindRun { .. } => "Pending",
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
                let refunded: u64 = ask.counts.iter().map(|count| count.refunded).sum();
                if refunded == 0 {
                    format!("Cycle budget used, {} rounds", ask.limit)
                } else {
                    let charged: u64 = ask.counts.iter().map(|count| count.admitted).sum();
                    format!("Cycle budget used, {charged} charged, {refunded} refunded")
                }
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
                        format!("Creating a {} machine, started {ago}", machine.provider)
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
            Self::BehindRun { loop_name, .. } => {
                format!("Waiting for {loop_name} to finish on this item")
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
        assert_eq!(
            unresponsive.last_answered_at(),
            Some("2026-12-08T10:00:00Z")
        );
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
    fn background_wait_requires_permission_and_an_explicit_session_target() {
        use crate::api::types::InterventionTarget;

        let mut wait = NeedView::from_raw(json!({
            "_tag": "BackgroundWaitNeed", "runId": "r", "attemptId": "a",
            "can": {"intervene": {"allowed": true}}
        }));
        assert!(wait.background_wait_target().is_none());
        wait.raw["target"] = json!({"_tag": "Parent"});
        assert_eq!(
            wait.background_wait_target(),
            Some(("r", "a", InterventionTarget::Parent))
        );
        wait.raw["can"]["intervene"]["allowed"] = json!(false);
        assert!(wait.background_wait_target().is_none());
    }

    #[test]
    fn permission_request_identifies_the_pending_conversation() {
        let need = NeedView::from_raw(json!({
            "_tag": "PermissionRequestNeed", "conversation": "thread", "request": "req",
            "summary": "Publish an issue"
        }));
        assert_eq!(need.conversation(), Some("thread"));
        assert_eq!(need.summary(), "Publish an issue");
    }

    #[test]
    fn cycle_budget_counts_charged_and_refunded_runs_across_loops() {
        let reason: StallReasonView = serde_json::from_value(json!({
            "_tag": "CycleBudgetUsedUp",
            "ask": {
                "id": "ask", "itemKey": "acme/repo#1", "repository": "acme/repo",
                "loop": "build", "limit": 3, "blocks": [],
                "counts": [
                    {"loop":"build", "admitted":3, "refunded":1},
                    {"loop":"review", "admitted":2, "refunded":2},
                    {"loop":"publish", "admitted":1}
                ]
            }
        }))
        .expect("cycle budget");
        assert_eq!(
            reason.stall_sentence("build", None),
            "Cycle budget used, 6 charged, 3 refunded"
        );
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
        assert_eq!(
            paused.stall_sentence("main/review", None),
            "main/review paused"
        );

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
        assert!(
            effect_need
                .can_entry("retryEffect")
                .is_some_and(|c| c.allowed)
        );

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
        assert_eq!(
            label_effect_need.label_change_failure(),
            Some("Label missing")
        );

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
