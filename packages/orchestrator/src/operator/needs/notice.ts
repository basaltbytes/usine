import { harnessPresentations } from "@usine/agents/harness";
import type { Harness } from "@usine/core/agent/brain";
import { type Action, Notice, type NoticeSeverity, OpenAction } from "@usine/core/display";
import { MessageCode } from "@usine/core/message";
import type { FailureView } from "@usine/api/run";
import type { LabelChangeFailureView } from "@usine/api/needs";
import { DateTime, Match, Option, Schema } from "effect";
import { accessProblemNotice } from "../github-access/projection.ts";
import type { NeedFact, RunFailureFact } from "./fact.ts";

// The text of each need kind: one code, the data that its title and sentence are built from, its
// severity, and the buttons that open its fix. #1633 moves these templates into the message
// catalog of `@usine/api`; until then this module is the one place that writes them.

/** Returns the label of `harness` from the harness catalog, or its ID for an unknown harness. */
const harnessLabel = (harness: Harness): string =>
  harnessPresentations.find(({ id }) => id === harness)?.label ?? harness;

const plural = (count: number, one: string, other: string) => (count === 1 ? one : other);

/** Returns `text` with a final period, unless it already ends a sentence. */
const sentence = (text: string): string => (/[.?!]$/u.test(text) ? text : `${text}.`);

const HTTPS_ADDRESS = /https:\/\/\S+/gu;
/** Punctuation that ends a sentence after an address rather than belonging to it. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/u;

/**
 * Returns a button for each HTTPS address in `text`, such as the SAML single sign-on link of a
 * poll failure, named after the address's host. Punctuation right after an address isn't part of
 * it.
 */
export const addressActions = (text: string): ReadonlyArray<Action> =>
  [...text.matchAll(HTTPS_ADDRESS)].flatMap(([match]) => {
    const address = match.replace(TRAILING_PUNCTUATION, "");
    return Option.match(Option.liftThrowable(() => new URL(address))(), {
      onNone: () => [],
      onSome: (url) => [OpenAction.make({ label: `Open ${url.host}`, url })],
    });
  });

const itemAction = (url: string | null | undefined): ReadonlyArray<Action> =>
  url === null || url === undefined
    ? []
    : Option.match(Option.liftThrowable(() => new URL(url))(), {
        onNone: () => [],
        onSome: (address) => [OpenAction.make({ label: "Open item", url: address })],
      });

const notice = (
  code: string,
  severity: NoticeSeverity,
  data: Schema.JsonObject,
  title: string,
  message: string,
  actions: ReadonlyArray<Action> = [],
): Notice =>
  Notice.make({ code: MessageCode.make(code), severity, data, title, message, actions });

const failureTitle = (failure: FailureView): string =>
  Match.valueTags(failure, {
    GitHubPushFailure: () => "GitHub refused push",
    InfraFailure: () => "Infrastructure failure",
    ProviderCapacityFailure: () => "Provider at capacity",
    DefectFailure: () => "Executor defect",
    AgentFailure: () => "Agent failure",
    ConfigurationFailure: () => "Agent configuration",
    MissingLabelsFailure: () => "Labels not applied",
    BlockedFailure: () => "Agent blocked",
    QuestionFailure: () => "Question from the agent",
    RunawayFailure: () => "Runaway guard",
    ChildSessionBudgetFailure: () => "Child session budget exhausted",
  });

const failureMessage = (failure: FailureView): string =>
  Match.valueTags(failure, {
    GitHubPushFailure: ({ message }) => message,
    InfraFailure: ({ message }) => message,
    ProviderCapacityFailure: ({ message }) => message,
    DefectFailure: ({ message }) => message,
    AgentFailure: ({ message }) => message,
    ConfigurationFailure: ({ agent, harness, model, message }) =>
      `Agent ${agent} (${harnessLabel(harness)} · ${model}): ${message} Edit agent ${agent} and select Retry with current agent, or update ${harnessLabel(harness)} on the worker and select Retry. Until then, or until you mark it resolved, the loop opens no run for the item.`,
    MissingLabelsFailure: ({ message }) => message,
    BlockedFailure: ({ message }) => message,
    QuestionFailure: ({ question }) => question,
    RunawayFailure: ({ ceiling }) =>
      ceiling === "wall-clock"
        ? "Time limit reached: settings.max_attempt_minutes"
        : "Token limit reached: settings.max_attempt_tokens",
    ChildSessionBudgetFailure: ({ attemptedChildren, maxChildren }) =>
      `Child session budget of ${maxChildren} used; child ${attemptedChildren} did not start`,
  });

const fixRunProgress = {
  Pending: "continues the work",
  Waiting: "continues the work",
  Queued: "continues the work",
  Running: "continues the work",
  AwaitingCi: "continues the work",
  Succeeded: "finished the work",
  HandedOff: "handed the work to another fix run",
  Failed: "failed too",
} satisfies Record<NonNullable<RunFailureFact["fixRun"]>["state"], string>;

const labelMoment = {
  start: "when the attempt started",
  question: "after the question",
  blocked: "after the blocker",
  outcome: "for the run's outcome",
} satisfies Record<LabelChangeFailureView["moment"], string>;

const labelChangeStatus = ({ moment, added, removed, message }: LabelChangeFailureView) => {
  const changes = [
    ...(removed.length > 0 ? [`remove ${removed.join(", ")}`] : []),
    ...(added.length > 0 ? [`add ${added.join(", ")}`] : []),
  ];
  return `usine couldn't ${changes.join(" and ")} ${labelMoment[moment]}: ${message}`;
};

const runFailureNotice = ({
  loop,
  repository,
  runId,
  failure,
  fixRun,
  labelChangeFailure,
}: RunFailureFact): Notice => {
  const title =
    failure._tag === "QuestionFailure"
      ? `Question from ${loop}`
      : failure._tag === "BlockedFailure"
        ? `${loop}: blocked`
        : failure._tag === "ConfigurationFailure"
          ? `${loop}: ${harnessLabel(failure.harness)} refused agent ${failure.agent}`
          : `${loop}: ${failureTitle(failure).toLowerCase()}`;
  // Where the work stands comes first, so a row that shows the start of the sentence shows it.
  const parts = [
    ...(fixRun === null
      ? []
      : [`Fix run ${fixRun.runId.slice(0, 8)} ${fixRunProgress[fixRun.state]}.`]),
    ...(labelChangeFailure === undefined
      ? []
      : [sentence(labelChangeStatus(labelChangeFailure))]),
    sentence(failureMessage(failure)),
  ];
  return notice(
    `run.${failure._tag === "QuestionFailure" ? "question" : failure._tag === "BlockedFailure" ? "blocked" : "failed"}`,
    "error",
    {
      loop,
      repository,
      runId,
      failure: failure._tag,
      fixRun: fixRun === null ? null : { runId: fixRun.runId, state: fixRun.state },
    },
    title,
    parts.join(" "),
  );
};

/**
 * Returns the notice of `need`: its code, data, severity, title, sentence, and the buttons that
 * open its fix. No sentence holds an instant; a client shows the need's timestamps from its typed
 * fields.
 */
export const needNotice = (need: NeedFact): Notice =>
  Match.valueTags(need, {
    GitHubAccessNeed: ({ problem }) => accessProblemNotice(problem),
    GitHubAccessCheckFailedNeed: ({ failures, since, message, errorTag }) =>
      notice(
        "code_host.access_check_failed",
        "warning",
        { failures, since, message, errorTag },
        "GitHub access checks failing",
        `The last ${failures} checks of the GitHub App's access failed: ${message.replace(/\.$/u, "")}. usine keeps checking; until a check succeeds, the GitHub access entries can be out of date.`,
      ),
    GitHubTokenNeed: ({ message, since }) =>
      notice(
        "code_host.token_unavailable",
        "error",
        { message, since },
        "GitHub token unavailable",
        message,
        addressActions(message),
      ),
    UpgradeDrainNeed: ({ wait, deferredRuns }) =>
      notice(
        "usine.upgrade_deferring_runs",
        "warning",
        { target: wait.target, since: DateTime.formatIso(wait.since), deferredRuns },
        `Upgrade to ${wait.target} is deferring runs`,
        `${deferredRuns} ${plural(deferredRuns, "run waits", "runs wait")} for the upgrade restart. Cancel the pending upgrade in Settings to resume attempts.`,
      ),
    ProviderCapacityNeed: ({ group, message, since, nextTryAt, waitingRuns }) => {
      const place = Match.valueTags(group.holder, {
        Worker: ({ worker }) => `on ${worker}`,
        Gateway: ({ destination }) => `through gateway ${destination}`,
      });
      return notice(
        "usine.provider_at_capacity",
        "warning",
        {
          harness: group.harness,
          model: group.model,
          place,
          message,
          since,
          nextTryAt,
          waitingRuns,
        },
        `${harnessLabel(group.harness)} ${group.model} ${place}: at capacity`,
        `${waitingRuns} ${plural(waitingRuns, "run waits", "runs wait")} without failing; retry a run to try now. ${message}`,
      );
    },
    WebhookSilenceNeed: ({ publicUrl, startedAt }) =>
      notice(
        "code_host.webhook_silent",
        "warning",
        { publicUrl, startedAt },
        "No webhook delivery received",
        `No verified delivery since the endpoint started or its configuration last changed. Check ${publicUrl}, the App webhook active setting, and USINE_GITHUB_WEBHOOK_SECRET. Polling continues.`,
      ),
    CheckRunsWithheldNeed: ({ loop, check, reason, login }) =>
      notice(
        "code_host.check_runs_withheld",
        "warning",
        { loop, check, reason, login },
        `Loop ${loop} can't post its check run`,
        reason === "personal-identity"
          ? `GitHub lets only GitHub Apps create check runs, so usine posts no ${check} check run while it acts as ${login}. Runs of this loop still succeed.`
          : `The GitHub App installation withholds checks: write, so usine posts no ${check} check run. Its runs still succeed. Grant Checks: Read and write in the GitHub App settings, then approve the change on the installation.`,
      ),
    PoolLimitNeed: ({ label, login, window, usedPercent, resetsAt, pool }) => {
      const account = Option.getOrElse(login, () => "Login unavailable");
      return notice(
        "usine.pool_limit",
        "warning",
        {
          pool,
          label,
          login: Option.getOrNull(login),
          window,
          usedPercent,
          resetsAt: DateTime.formatIso(resetsAt),
        },
        `${label}: rate window at ${usedPercent}%`,
        `${account} · ${window} window`,
      );
    },
    CycleBudgetNeed: ({ ask, itemLabel, itemUrl }) =>
      notice(
        "run.cycle_budget_exhausted",
        "information",
        {
          itemLabel,
          repository: ask.repository,
          completedCycles: ask.completedCycles,
          counts: ask.counts.map(({ loop, admitted }) => ({ loop, admitted })),
        },
        `Cycle budget exhausted on ${itemLabel}`,
        `${ask.completedCycles} completed rounds. ${ask.counts.map(({ loop, admitted }) => `${loop}: ${admitted} ${plural(admitted, "run", "runs")}`).join("; ")}`,
        itemAction(itemUrl),
      ),
    ApprovalNeed: ({ loop, repository, runId, item, approvalReason }) =>
      notice(
        "run.approval_needed",
        "information",
        { loop, repository, runId, approvalReason, item: item === null ? null : item.title },
        `${loop}: approval needed`,
        approvalReason ?? (item === null ? "Open the run for the task text" : item.title),
        itemAction(item?.url),
      ),
    RunFailureNeed: runFailureNotice,
    BoardProjectionNeed: ({ failure }) =>
      notice(
        "usine.board_item_unavailable",
        "error",
        { repository: failure.repository, itemKey: failure.itemKey, message: failure.message },
        "Item not shown on the board",
        failure.message,
      ),
    PollFailureNeed: ({ failure }) =>
      notice(
        "code_host.poll_failed",
        "error",
        { repository: failure.repository, errorTag: failure.errorTag, message: failure.message },
        failure.errorTag,
        failure.message,
        addressActions(failure.message),
      ),
    PreflightFindingNeed: ({ finding }) =>
      notice(
        "code_host.label_preflight_failed",
        "warning",
        { repository: finding.repository, label: finding.label, message: finding.message },
        "Label preflight failed",
        `${finding.label}: ${finding.message}`,
      ),
    ScheduleFailureNeed: ({ failure }) =>
      notice(
        "usine.schedule_failed",
        "error",
        {
          loop: failure.loop,
          failure: failure._tag,
          repository: failure._tag === "ScheduleTickFailure" ? failure.repository : null,
          message: failure.message,
        },
        Match.valueTags(failure, {
          ScheduleTickFailure: ({ errorTag }) => errorTag,
          ScheduleAgentFailure: ({ loop }) => `${loop}: agent not loaded`,
          ScheduleCronFailure: ({ loop }) => `${loop}: schedule not computed`,
        }),
        failure.message,
      ),
    ConfigFileNeed: ({ kind, error }) =>
      notice(
        "usine.config_file_not_loaded",
        "error",
        { kind, file: error.file, message: error.message },
        kind === "loop" ? "Loop file not loaded" : "Agent file not loaded",
        `${error.file}: ${error.message.replace(/\.$/u, "")}. Fix the file, then reload the configuration.`,
      ),
    WorkerQuotaNeed: ({ worker, message }) =>
      notice(
        "usine.worker_quota_reached",
        "warning",
        { worker, message },
        `${worker}: cloud quota reached`,
        `${message} Request a limit increase in the provider console, choose a smaller server_type (size on Boat), or free capacity. Machine creation retries automatically.`,
      ),
    WorkerPausedNeed: ({ worker }) =>
      notice(
        "usine.worker_paused",
        "warning",
        { worker },
        `${worker}: paused`,
        "This worker takes no new attempts while paused. Running attempts finish. Clear Paused in Instance > Workers to resume it.",
      ),
    WorkerGatewayNeed: ({ worker, message }) =>
      notice(
        "usine.worker_gateway_outdated",
        "error",
        { worker, message },
        `${worker}: gateway upgrade needed`,
        `${message} Attempts on this worker keep running meanwhile.`,
      ),
    WorkerPreflightNeed: ({ worker, message }) =>
      notice(
        "usine.worker_preflight_failed",
        "error",
        { worker, message },
        `${worker}: preflight failed`,
        `${message} This worker takes no new attempts while preflight retries automatically.`,
      ),
    UnconfiguredWorkerNeed: ({ worker, attempts, running }) =>
      notice(
        "usine.worker_unconfigured",
        "error",
        { worker, attempts, running },
        "Worker not configured",
        running > 0
          ? `${worker} is not in Instance > Workers. ${running} ${plural(running, "attempt", "attempts")} still running on it. Discard the leftovers after they end.`
          : `${worker} is not in Instance > Workers. Startup does not reconcile the ${attempts} recorded ${plural(attempts, "attempt", "attempts")} on it. Add the worker back and restart usine up, or discard the leftovers.`,
      ),
    UnresponsiveWorkerNeed: ({ worker, lastAnsweredAt, attempts }) =>
      notice(
        "usine.worker_unresponsive",
        "error",
        { worker, lastAnsweredAt, attempts: attempts.length },
        `${worker}: worker not responding`,
        `${attempts.length} ${plural(attempts.length, "attempt is", "attempts are")} still running. Check the worker or open an affected run.`,
      ),
    UnconfirmedStopNeed: ({ loop, repository, runId, attemptNumber, worker }) =>
      notice(
        "usine.stop_unconfirmed",
        "error",
        { loop, repository, runId, attemptNumber, worker },
        `${loop}: parent task not stopped`,
        `Attempt ${attemptNumber} still ending on ${worker}, using one slot. No new attempt on this item until it stops. Stop retried every few minutes.`,
      ),
  });
