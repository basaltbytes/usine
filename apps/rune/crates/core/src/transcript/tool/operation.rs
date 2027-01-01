use serde_json::Value;

fn parameter(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// Mirrors the path parameters of the operator API in route order.
pub(super) fn subject(
    server: Option<&str>,
    operation: &str,
    input: Option<&Value>,
) -> Option<String> {
    if server.is_some_and(|s| s != "usine") {
        return None;
    }
    let args = input.unwrap_or(&Value::Null);
    let body = &args["body"];
    let keys: &[&str] = match operation {
        "overview" => return Some(parameter(&args["view"]).unwrap_or_else(|| "instance".into())),
        "changes"
        | "workers"
        | "upgradeStatus"
        | "cancelUpgrade"
        | "serverVersion"
        | "serverReady"
        | "github"
        | "githubAccess"
        | "agents"
        | "configurationHead"
        | "configurationWrites"
        | "configurationCapabilities"
        | "configurationModels"
        | "configurationPlugins"
        | "configurationRepositories"
        | "configurationRevisions"
        | "configuration"
        | "desk"
        | "statistics"
        | "runStatistics"
        | "pluginOperations"
        | "checkUpgrade" => return Some("instance".into()),
        "rerunWorkflow" | "checkGitHubAccess" | "resetCycleBudget" | "checkLoop"
        | "previewLoop" | "dismissNeed" | "undoDismissNeed" | "requestUpgrade" => {
            return parameter(&body["repository"]);
        }
        "task" | "item" | "projectTask" | "moveProjectItem" | "moveBoardItem" | "mergeCheck"
        | "mergePullRequest" | "taskRuns" | "pullRequestFiles" => {
            let item = parameter(&args["item"])?;
            let repo = parameter(&args["repository"]).or_else(|| parameter(&body["repository"]));
            let target = match (parameter(&args["owner"]), repo) {
                (Some(owner), Some(repo)) => format!("{owner}/{repo}"),
                (_, repo) => repo
                    .or_else(|| parameter(&args["project"]))
                    .unwrap_or_default(),
            };
            let lane = parameter(&body["toLane"])
                .map(|lane| format!(" → {lane}"))
                .unwrap_or_default();
            return Some(format!("{target}#{item}{lane}"));
        }
        "review" | "saveReview" | "runOutput" => &["runId", "name"],
        "runText" => &["runId", "part"],
        "retryEffect" => &["runId", "applicationId"],
        "detail"
        | "runTranscript"
        | "githubChanges"
        | "approve"
        | "resolveFailure"
        | "retry"
        | "cancel"
        | "applyCiLabels"
        | "editAndRetry"
        | "retryWithCurrentAgent"
        | "runAgain"
        | "intervene"
        | "pickOutcome" => &["runId"],
        "project" | "createIssue" => &["project"],
        "pauseProjectLoop" | "unpauseProjectLoop" => &["project", "loop"],
        "boardLaneItems" => &["project", "lane"],
        "projectBlob" => &["project", "repository", "sha"],
        "commitChecks" => &["project", "repository", "head"],
        "pause" | "unpause" => &["loop"],
        "runWorkerPreflight" | "discardLeftovers" => &["worker"],
        "runPluginPreflight" => &["name"],
        "configurationLabels" => &["repository"],
        "configurationRevision" | "revertConfigurationRevision" => &["number"],
        "configurationTemplate"
        | "configurationEntity"
        | "draftConfigurationEntity"
        | "replaceConfigurationEntity"
        | "deleteConfigurationEntity" => &["kind", "identifier"],
        "callOperation" => &["operation"],
        _ => return None,
    };
    let target = keys
        .iter()
        .filter_map(|key| parameter(&args[*key]))
        .collect::<Vec<_>>()
        .join(" / ");
    (!target.is_empty()).then_some(target)
}
