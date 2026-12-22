use super::{
    Action, AttentionRef, BoardItemLink, Can, Deserialize, FailureView, Map, Notice, Serialize,
    Value, json, plain_text,
};
use crate::api::types::InterventionTarget;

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

    pub fn conversation(&self) -> Option<&str> {
        self.str_field("conversation").filter(|id| !id.is_empty())
    }

    pub fn background_wait_target(&self) -> Option<(&str, &str, InterventionTarget)> {
        if self.tag() != "BackgroundWaitNeed" || !self.can_entry("intervene")?.allowed {
            return None;
        }
        let target = serde_json::from_value(self.raw.get("target")?.clone()).ok()?;
        Some((self.run_id()?, self.str_field("attemptId")?, target))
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

    /// Returns the key of the item that the need asks about, or its label, which is the raw key
    /// when the source is unavailable.
    pub fn item_key(&self) -> Option<&str> {
        self.raw
            .get("ask")
            .and_then(|v| v.get("itemKey"))
            .and_then(Value::as_str)
            .or_else(|| self.item_label())
    }

    /// Returns the repository and number of the item that the need asks about.
    pub fn ask_item(&self) -> Option<(&str, u64)> {
        self.raw.get("ask")?;
        let (repository, number) = self.item_key()?.rsplit_once('#')?;
        Some((repository, number.parse().ok()?))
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
        Some(format!(
            "{completed} completed rounds. {}",
            parts.join("; ")
        ))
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
            .filter_map(|entry| {
                serde_json::from_value::<AffectedAttemptSummary>(entry.clone()).ok()
            })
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
            "BackgroundWaitNeed" => "Waiting for background work".to_owned(),
            "PermissionRequestNeed" => "Supervisor permission request".to_owned(),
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
            "PermissionRequestNeed" => self.str_field("summary").unwrap_or_default().to_owned(),
            "BackgroundWaitNeed" => {
                "Returning the answer stops the remaining background work.".to_owned()
            }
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
    out.insert(
        "_tag".to_owned(),
        Value::String("GitHubAccessNeed".to_owned()),
    );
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
