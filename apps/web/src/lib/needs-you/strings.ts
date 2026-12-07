import type { Harness } from "@usine/core/agent/brain";
import type { LoopLabelMoment } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import type {
  LabelChangeFailureView,
  CycleBudgetNeed,
  NeedView,
  ProviderCapacityNeed,
  RunFailureNeed,
  UnresponsiveWorkerNeed,
} from "@usine/orchestrator/operator";
import { accessProblemCopy } from "@usine/github/diagnosis";
import { DateTime, Match, Option } from "effect";
import { timestampLabel } from "~/lib/strings";
import { failureMessage, failureReason } from "~/lib/runs/strings";
import { workerPausedDetail } from "~/lib/workers/strings";

export interface NeedCopy {
  readonly title: string;
  readonly detail: string;
  readonly repository: RepositoryName | null;
  readonly runId: RunId | null;
}

/** Returns a used-up cycle budget's rounds and Runs per Loop, for example `3 completed rounds. start-dev: 2 runs`. */
export const cycleBudgetCounts = (ask: CycleBudgetNeed["ask"]): string =>
  `${ask.completedCycles} completed rounds. ${ask.counts.map(({ loop, admitted }) => `${loop}: ${admitted} ${admitted === 1 ? "run" : "runs"}`).join("; ")}`;

/** Returns where a capacity group's credential is, for example `on local` or `through gateway usine@gateway`. */
const credentialPlace = (holder: ProviderCapacityNeed["group"]["holder"]): string =>
  Match.valueTags(holder, {
    Worker: ({ worker }) => `on ${worker}`,
    Gateway: ({ destination }) => `through gateway ${destination}`,
  });

/** Returns a need's title and detail; `harnessLabel` names the harnesses they mention. */
export const needCopy = (need: NeedView, harnessLabel: (id: Harness) => string): NeedCopy =>
  Match.valueTags(need, {
    // No repository, so the row's second line shows the cause and the fix.
    GitHubAccessNeed: ({ problem }) => {
      const { title, detail } = accessProblemCopy(problem);
      return { title, detail, repository: null, runId: null };
    },
    GitHubAccessCheckFailedNeed: ({ failures, since, message }) => ({
      title: "GitHub access checks failing",
      detail: `The last ${failures} checks of the GitHub App's access failed, the first at ${timestampLabel(since)}: ${message.replace(/\.$/u, "")}. usine keeps checking; until a check succeeds, the GitHub access entries can be out of date.`,
      repository: null,
      runId: null,
    }),
    GitHubTokenNeed: ({ message }) => ({
      title: "GitHub token unavailable",
      detail: message,
      repository: null,
      runId: null,
    }),
    UpgradeDrainNeed: ({ wait, deferredRuns }) => ({
      title: `Upgrade to ${wait.target} is deferring runs`,
      detail: `${deferredRuns} ${deferredRuns === 1 ? "run waits" : "runs wait"} for the upgrade restart. Cancel the pending upgrade in Settings to resume attempts.`,
      repository: null,
      runId: null,
    }),
    ProviderCapacityNeed: ({ group, message, since, nextTryAt, waitingRuns }) => ({
      title: `${harnessLabel(group.harness)} ${group.model} ${credentialPlace(group.holder)}: at capacity since ${timestampLabel(since)}`,
      detail: `Next try at ${timestampLabel(nextTryAt)}. ${waitingRuns} ${waitingRuns === 1 ? "run waits" : "runs wait"} without failing; retry a run to try now. ${message}`,
      repository: null,
      runId: null,
    }),
    WebhookSilenceNeed: ({ publicUrl, startedAt }) => ({
      title: "No webhook delivery received",
      detail: `No verified delivery since ${startedAt}, when the endpoint started or its configuration last changed. Check ${publicUrl}, the App webhook active setting, and USINE_GITHUB_WEBHOOK_SECRET. Polling continues.`,
      repository: null,
      runId: null,
    }),
    CheckRunsWithheldNeed: ({ loop, check, reason, login }) => ({
      title: `Loop ${loop} can't post its check run`,
      detail:
        reason === "personal-identity"
          ? `GitHub lets only GitHub Apps create check runs, so usine posts no ${check} check run while it acts as ${login}. Runs of this loop still succeed.`
          : `The GitHub App installation withholds checks: write, so usine posts no ${check} check run. Its runs still succeed. Grant Checks: Read and write in the GitHub App settings, then approve the change on the installation.`,
      repository: null,
      runId: null,
    }),
    PoolLimitNeed: ({ label, login, window, usedPercent, resetsAt }) => ({
      title: `${label}: rate window at ${usedPercent}%`,
      detail: `${Option.getOrElse(login, () => "Login unavailable")} · ${window} window · resets ${DateTime.formatIso(resetsAt)}`,
      repository: null,
      runId: null,
    }),
    CycleBudgetNeed: ({ ask, itemLabel }) => ({
      title: "Cycle budget exhausted",
      detail: `${itemLabel}: ${cycleBudgetCounts(ask)}`,
      repository: ask.repository,
      runId: null,
    }),
    ApprovalNeed: ({ loop, repository, runId, item, approvalReason }) => ({
      title: `${loop}: approval needed`,
      detail: approvalReason ?? (item === null ? "Open the run for the task text" : item.title),
      repository,
      runId,
    }),
    RunFailureNeed: ({ failure, loop, repository, runId }) => ({
      title:
        failure._tag === "QuestionFailure"
          ? `Question from ${loop}`
          : failure._tag === "BlockedFailure"
            ? `${loop}: blocked`
            : failure._tag === "ConfigurationFailure"
              ? `${loop}: ${harnessLabel(failure.harness)} refused agent ${failure.agent}`
              : `${loop}: ${failureReason(failure).toLowerCase()}`,
      detail: failureMessage(failure, harnessLabel),
      repository,
      runId,
    }),
    BoardProjectionNeed: ({ failure }) => ({
      title: "Item not shown on the board",
      detail: failure.message,
      repository: failure.repository,
      runId: null,
    }),
    PollFailureNeed: ({ failure }) => ({
      title: failure.errorTag,
      detail: failure.message,
      repository: failure.repository,
      runId: null,
    }),
    PreflightFindingNeed: ({ finding }) => ({
      title: "Label preflight failed",
      detail: `${finding.label}: ${finding.message}`,
      repository: finding.repository,
      runId: null,
    }),
    ScheduleFailureNeed: ({ failure }) => ({
      title: Match.valueTags(failure, {
        ScheduleTickFailure: ({ errorTag }) => errorTag,
        ScheduleAgentFailure: ({ loop }) => `${loop}: agent not loaded`,
        ScheduleCronFailure: ({ loop }) => `${loop}: schedule not computed`,
      }),
      detail: failure.message,
      repository: failure._tag === "ScheduleTickFailure" ? failure.repository : null,
      runId: null,
    }),
    ConfigFileNeed: ({ kind, error }) => ({
      title: kind === "loop" ? "Loop file not loaded" : "Agent file not loaded",
      detail: `${error.file}: ${error.message.replace(/\.$/u, "")}. Fix the file, then reload the configuration`,
      repository: null,
      runId: null,
    }),
    WorkerQuotaNeed: ({ worker, message }) => ({
      title: `${worker}: cloud quota reached`,
      detail: `${message} Request a limit increase in the provider console, choose a smaller server_type (size on Boat), or free capacity. Machine creation retries automatically.`,
      repository: null,
      runId: null,
    }),
    WorkerPausedNeed: ({ worker }) => ({
      title: `${worker}: paused`,
      detail: workerPausedDetail,
      repository: null,
      runId: null,
    }),
    WorkerGatewayNeed: ({ worker, message }) => ({
      title: `${worker}: gateway upgrade needed`,
      detail: `${message} Attempts on this worker keep running meanwhile.`,
      repository: null,
      runId: null,
    }),
    WorkerPreflightNeed: ({ worker, message }) => ({
      title: `${worker}: preflight failed`,
      detail: `${message} This worker takes no new attempts while preflight retries automatically.`,
      repository: null,
      runId: null,
    }),
    UnconfiguredWorkerNeed: ({ worker, attempts, running }) => ({
      title: "Worker not configured",
      detail:
        running > 0
          ? `${worker} is not in Instance > Workers. ${running} ${running === 1 ? "attempt" : "attempts"} still running on it. Discard the leftovers after they end`
          : `${worker} is not in Instance > Workers. Startup does not reconcile the ${attempts} recorded ${attempts === 1 ? "attempt" : "attempts"} on it. Add the worker back and restart usine up, or discard the leftovers`,
      repository: null,
      runId: null,
    }),
    UnresponsiveWorkerNeed: ({ worker, lastAnsweredAt, attempts }) => ({
      title: `${worker}: worker not responding`,
      detail: `Last answered ${lastAnsweredAt}. ${attempts.length} ${attempts.length === 1 ? "attempt is" : "attempts are"} still running. Check the worker or open an affected run.`,
      repository: null,
      runId: null,
    }),
    UnconfirmedStopNeed: ({ loop, repository, runId, attemptNumber, worker }) => ({
      title: `${loop}: parent task not stopped`,
      detail: `Attempt ${attemptNumber} still ending on ${worker}, using one slot. No new attempt on this item until it stops. Stop retried every few minutes`,
      repository,
      runId,
    }),
  });

export const attentionActionLabel = { dismissNeed: "Dismiss", undoDismissNeed: "Undo" } as const;
export const attentionActionProgress = {
  dismissNeed: "Dismissing…",
  undoDismissNeed: "Undoing…",
} as const;
export const dismissedAttentionTitle = "Dismissed";

export const workerAttemptLabel = ({
  repository,
  loop,
  attemptNumber,
}: UnresponsiveWorkerNeed["attempts"][number]) =>
  `${repository} · ${loop} · attempt ${attemptNumber}`;

export const openWorkerLabel = "Open worker";
export const needSettingsLabel = "Settings";
/** Runs the GitHub access check again. */
export const checkAccess = "Check again";
export const checkingAccess = "Checking…";
/** Tells screen readers that a fix link opens a GitHub page or the guide in a new tab. */
export const opensInNewTab = "(opens in a new tab)";

export const attentionTitle = "Needs attention";
export const attentionEmpty = "Nothing needs attention";
export const attentionOverviewLink = "View all on Overview";
export const attentionBellLabel = (count: number) => `Needs attention (${count})`;

export const needKindLabel = {
  GitHubAccessNeed: "GitHub access",
  GitHubAccessCheckFailedNeed: "GitHub access check failed",
  GitHubTokenNeed: "GitHub token",
  WebhookSilenceNeed: "Webhook endpoint silent",
  CheckRunsWithheldNeed: "Check run not posted",
  UpgradeDrainNeed: "Upgrade waiting",
  ProviderCapacityNeed: "Provider at capacity",
  PoolLimitNeed: "Pool rate window",
  ApprovalNeed: "Approval needed",
  CycleBudgetNeed: "Cycle budget exhausted",
  WorkerPreflightNeed: "Worker preflight failed",
  WorkerQuotaNeed: "Cloud quota reached",
  WorkerGatewayNeed: "Gateway upgrade needed",
  WorkerPausedNeed: "Worker paused",
  UnconfiguredWorkerNeed: "Unconfigured worker",
  UnresponsiveWorkerNeed: "Unresponsive worker",
  RunFailureNeed: "Run failed",
  BoardProjectionNeed: "Board item unavailable",
  PollFailureNeed: "Poll failed",
  PreflightFindingNeed: "Label preflight failed",
  ScheduleFailureNeed: "Schedule failed",
  ConfigFileNeed: "Configuration file not loaded",
  UnconfirmedStopNeed: "Parent task not stopped",
} satisfies Record<NeedView["_tag"], string>;

/** Reports the CI fixes that a cycle budget reset replayed, for example `Replayed 2 CI fixes`. */
export const replayedCiFixes = (count: number) =>
  `Replayed ${count} CI ${count === 1 ? "fix" : "fixes"}`;

export const needDetailsLabel = "Details";
export const needOpenItemLabel = "Open item";
export const needOpenRunLabel = "Open run";
export const needOpenFixRunLabel = "Open fix run";
/** Explains the action that applies the completion labels of a CI wait that didn't finish. */
export const applyCiLabelsDescription =
  "After CI on the same head passes, apply the labels that the CI wait records and mark the failure resolved";
/** Introduces the loop's outcomes that the operator can pick for a report without one. */
export const pickOutcomeLabel = "Pick the outcome:";
/** Explains the action that closes a run with one of its loop's outcomes. */
export const pickOutcomeDescription = (outcome: string) =>
  `Apply the label changes of outcome ${outcome}, record it, and close the run as succeeded`;
const fixRunProgress = {
  Pending: "continues the work",
  Waiting: "continues the work",
  Queued: "continues the work",
  Running: "continues the work",
  AwaitingCi: "continues the work",
  Succeeded: "finished the work",
  HandedOff: "handed the work to another fix run",
  Failed: "failed too",
} satisfies Record<NonNullable<RunFailureNeed["fixRun"]>["state"], string>;

/**
 * Names the CI fix run that took over a failed run's work and says where it stands, for example
 * `fix run 1a2b3c4d continues the work` or `fix run 1a2b3c4d failed too`.
 */
export const fixRunStatus = ({ runId, state }: NonNullable<RunFailureNeed["fixRun"]>) =>
  `fix run ${runId.slice(0, 8)} ${fixRunProgress[state]}`;
export const needActionsLabel = (title: string) => `Actions for ${title}`;

const labelMoment = {
  start: "when the attempt started",
  question: "after the question",
  blocked: "after the blocker",
  outcome: "for the run's outcome",
} satisfies Record<LoopLabelMoment, string>;

/**
 * Says which label change of the loop GitHub refused, for example `usine couldn't add
 * ready-for-agent after the question: Label does not exist`.
 */
export const labelChangeFailureStatus = ({
  moment,
  added,
  removed,
  message,
}: LabelChangeFailureView) => {
  const changes = [
    ...(removed.length > 0 ? [`remove ${removed.join(", ")}`] : []),
    ...(added.length > 0 ? [`add ${added.join(", ")}`] : []),
  ];
  return `usine couldn't ${changes.join(" and ")} ${labelMoment[moment]}: ${message}`;
};

/**
 * Describes a failed run's entry: the CI fix run that took over its work and the loop's label
 * change that GitHub refused, or null when there is neither.
 */
export const runFailureDescription = ({
  fixRun,
  labelChangeFailure,
}: Pick<RunFailureNeed, "fixRun" | "labelChangeFailure">): string | null => {
  const parts: Array<string> = [];
  if (fixRun !== null) parts.push(fixRunStatus(fixRun));
  if (labelChangeFailure !== undefined) parts.push(labelChangeFailureStatus(labelChangeFailure));
  return parts.length === 0 ? null : parts.join(". ");
};
