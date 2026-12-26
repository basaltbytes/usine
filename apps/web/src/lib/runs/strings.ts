import type { UpgradeWait } from "@usine/core/upgrade";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import type { OutOfMemoryKills } from "@usine/core/attempt";
import type { SalvagePushed } from "@usine/core/attempt/salvage";
import type { AttemptStart } from "@usine/core/attempt/start";
import type { ApprovalChannel } from "@usine/core/run/approval";
import type {
  FailureView,
  RunStateView,
  RunSummaryView,
  AttemptSummaryView,
  UnconfirmedStopView,
} from "@usine/api/run";
import { type Message, plainText } from "@usine/core/message";
import type { MachineView, MachineQuotaWait } from "@usine/api/workers";
import { DateTime, Match, Option } from "effect";
import type { RunActionRequest } from "~/hooks/runs/actions";
import type { Chapter } from "~/lib/runs/transcript/document/model";
import type { MessageDelivery, QueuedFor } from "~/lib/runs/transcript/model";
import { timestampLabel } from "~/lib/strings";
import { preparingAttemptImage, providerLabel } from "~/lib/workers/strings";

export const handedOff = "Handed off";
export const ciFailedOn = (head: string): string => `CI failed on ${head.slice(0, 8)}; `;
export const continuesTheWork = " continues the work";

export const waitingForCi = "Waiting for CI";

/**
 * Returns the name of a run state: its tag for a state that the web knows, or the sentence of the
 * label that the server gave a state that it doesn't know.
 */
export const runStateName = (state: RunStateView): string =>
  state._tag === "Unknown" ? plainText(state.label.message) : state._tag;

export const runActionLabel = {
  approve: "Approve",
  retry: "Retry",
  retryWithCurrentAgent: "Retry with current agent",
  runAgain: "Run again",
  cancel: "Cancel run",
  applyCiLabels: "Apply CI labels",
  confirmCancel: "Confirm cancel",
  keepRunning: "Keep running",
} as const;

export const runAgainProgress = "Opening a run…";

export const runAgainBlocked = "No run opened: cycle budget used up. Reset it in Needs attention";

/** Returns why an Attempt started, for example `From the event`, `Retried by PhilDL`, or `Retried after an infrastructure failure`. */
export const attemptStartLabel = (start: AttemptStart): string =>
  Match.valueTags(start, {
    Event: () => "From the event",
    OperatorRetry: ({ operator }) =>
      Option.match(operator, { onNone: () => "Retried", onSome: (login) => `Retried by ${login}` }),
    EditAndRetry: ({ operator }) =>
      Option.match(operator, {
        onNone: () => "Edited and retried",
        onSome: (login) => `Edited and retried by ${login}`,
      }),
    InfraRetry: () => "Retried after an infrastructure failure",
    ProviderRetry: () => "Retried after a provider capacity refusal",
    AfterRestart: () => "Started again after a restart",
  });

/**
 * Returns why the open Run `runId` starts no attempt, for example `Waiting for attempt 1 to stop on
 * local`, or `Waiting for attempt 1 of an earlier run to stop on local` for another Run's attempt.
 */
export const stopWaitLine = (
  runId: RunSummaryView["id"],
  { runId: stopped, attemptNumber, worker }: UnconfirmedStopView,
): string =>
  stopped === runId
    ? `Waiting for attempt ${attemptNumber} to stop on ${worker}`
    : `Waiting for attempt ${attemptNumber} of an earlier run to stop on ${worker}`;

/** Returns the assigned worker and its provider's quota refusal. */
export const machineWaitLine = ({ worker, message }: MachineQuotaWait): string =>
  `Waiting for ${worker}: ${message}`;

/** Returns the server's sentence for an attempt that reconnects after a restart. */
export const reconnectingLine = ({ message }: Message): string => plainText(message);

export const upgradeWaitLine = ({ target }: UpgradeWait): string =>
  `Waiting for the upgrade restart to ${target}`;

/** The state line of an open Run that a paused Loop keeps from starting an Attempt. */
const heldByPauseLine = "Held while the loop is paused";

/**
 * Returns whether a pause of the Loop holds `run`: it is `Pending` or `Queued`, or `Running`
 * without an Attempt that runs, such as between a failed Attempt and its retry.
 */
const heldByPause = (
  run: Pick<RunSummaryView, "state"> & {
    readonly attempts: ReadonlyArray<Pick<AttemptSummaryView, "outcome">>;
  },
): boolean =>
  run.state._tag === "Pending" ||
  run.state._tag === "Queued" ||
  (run.state._tag === "Running" && run.attempts.at(-1)?.outcome !== null);

/**
 * Returns the run state, including a paused Loop, a stop, machine creation, or a reconnection that
 * prevents progress.
 */
export const runStateLine = (
  run: Pick<
    RunSummaryView,
    "id" | "state" | "providerRetry" | "machineWait" | "reconnecting" | "upgradeWait" | "loopPaused"
  > & {
    readonly attempts: ReadonlyArray<Pick<AttemptSummaryView, "number" | "outcome">>;
  },
  unconfirmedStop: UnconfirmedStopView | null = null,
  machine: MachineView | null = null,
): string => {
  if (unconfirmedStop !== null) return stopWaitLine(run.id, unconfirmedStop);
  if (run.upgradeWait !== null) return upgradeWaitLine(run.upgradeWait);
  if (run.loopPaused && heldByPause(run)) return heldByPauseLine;
  if (run.machineWait !== null) return machineWaitLine(run.machineWait);
  if (run.reconnecting !== null) return reconnectingLine(run.reconnecting);
  if (run.state._tag === "Queued" && machine?.state === "preparing") return preparingAttemptImage;
  if (run.state._tag === "Queued" && machine?.state === "creating")
    return `Queued, creating a ${providerLabel[machine.provider]} machine`;
  if (run.providerRetry !== null) {
    const { message, nextAttempt, retryAt, testedByAnotherRun } = run.providerRetry;
    const when = testedByAnotherRun
      ? "after another run's attempt tests the provider"
      : `at ${retryAt.pipe(DateTime.formatIso, timestampLabel)}`;
    return `Provider at capacity: ${message} Next try: attempt ${nextAttempt} ${when}.`;
  }
  const attempts = run.attempts.length;
  const after =
    attempts === 0 ? "" : ` after ${attempts} ${attempts === 1 ? "attempt" : "attempts"}`;
  switch (run.state._tag) {
    case "Pending":
      return "Pending";
    case "Waiting":
      return "Waiting for approval";
    case "Queued":
      return "Queued, no free worker";
    case "AwaitingCi":
      return waitingForCi;
    case "Running":
      return `Running, attempt ${run.attempts.at(-1)?.number ?? 1}`;
    case "Succeeded":
      return attempts > 1 ? `Succeeded${after}` : "Succeeded";
    case "HandedOff":
      return handedOff;
    case "Failed":
      return `Failed${after}`;
    case "Canceled":
      return `Canceled${after}`;
    case "Unknown":
      return runStateName(run.state);
  }
};

export const failureReason = (failure: FailureView): string =>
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

/** Returns the tooltip for a Run's age, which is measured from when the Run opened. */
export const openedTitle = (openedAt: string): string => `Opened ${timestampLabel(openedAt)}`;

/** The approval source text, shown after the time on the approval line. */
export const approvalChannelLabel = {
  ui: "from the UI",
} as const satisfies Record<ApprovalChannel, string>;

export const runActionProgress = {
  approve: "Approving…",
  retry: "Retrying…",
  retryWithCurrentAgent: "Retrying…",
  cancel: "Canceling…",
  resolveFailure: "Marking resolved…",
  applyCiLabels: "Applying CI labels…",
  pickOutcome: "Applying the outcome…",
} as const satisfies Record<RunActionRequest["action"], string>;

/**
 * Returns what ends a configuration failure's hold: the Agent's model or effort, or the harness on
 * the worker, which can predate the model.
 */
const configurationRemedy = (agent: string, harnessName: string): string =>
  `Edit agent ${agent} and select Retry with current agent, or update ${harnessName} on the worker and select Retry. Until then, or until you mark it resolved, the loop opens no run for the item.`;

/** Returns a failure's message for the operator; `harnessLabel` names a harness that refused an agent. */
export const failureMessage = (
  failure: FailureView,
  harnessLabel: (id: Harness) => string,
): string =>
  Match.valueTags(failure, {
    GitHubPushFailure: ({ message }) => message,
    InfraFailure: ({ message }) => message,
    ProviderCapacityFailure: ({ message }) => message,
    DefectFailure: ({ message }) => message,
    AgentFailure: ({ message }) => message,
    ConfigurationFailure: ({ agent, harness, model, message }) =>
      `Agent ${agent} (${harnessLabel(harness)} · ${model}): ${message} ${configurationRemedy(agent, harnessLabel(harness))}`,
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

/** Returns the note under an operator message that the target session has not read yet. */
export const queuedMessageLabel = (session: QueuedFor): string =>
  session === "parent"
    ? "Queued until the delegated task ends"
    : "Queued until the current child step ends";

export const messageDeliveryLabel = (delivery: MessageDelivery): string => {
  switch (delivery) {
    case "parent":
      return "Delivered to parent";
    case "child":
      return "Delivered to child";
    case "forwarded":
      return "Forwarded to child";
    case "not-acted-on":
      return "Not acted on";
  }
};

export const conflictingSalvageMessage = ({ ref, commit }: SalvagePushed): string =>
  `Not applied: the previous attempt's work on ${ref} at ${commit.slice(0, 7)} conflicts with the current revision. It is still on ${ref}`;

export const outOfMemoryLine = ({ kills, memoryMib }: OutOfMemoryKills): string =>
  `The kernel killed ${kills} ${kills === 1 ? "process" : "processes"} for memory across containers in this attempt. The last container with recorded kills had a ${memoryMib} MiB memory limit`;

export const retryDescription = (brain: BrainSpec, harnessLabel: (id: Harness) => string): string =>
  `Retry uses ${harnessLabel(brain.harness)} · ${brain.model} from the saved agent definition.`;

export const transcriptHistoryLabel = {
  loading: "Loading…",
  loadEarlier: "Load earlier",
  empty: "No activity recorded",
} as const;

export const transcriptAttemptLabel = (attempt: Chapter["attempt"]): string =>
  Option.match(attempt, {
    onNone: () => "Attempt",
    onSome: ({ number }) => `Attempt ${number}`,
  });

export const childPromptLabel = (agent: string, sessionId: string): string =>
  `Prompt received by ${agent} (${sessionId})`;

export const resumeDetailsLoading = "Loading resume details…";

export const missingMemoryProcessesLine = (count: number): string =>
  `Process details unavailable for ${count} ${count === 1 ? "kill" : "kills"}.`;

export const memoryProcessesLabel = "Killed processes (kernel task names)";

export const finalReportLabel = "Final report";

export const outcomeLabel = "Outcome:";

export const outcomePickedLabel = "Outcome picked by the operator:";

export const runTabs = {
  result: "Result",
  transcript: "Transcript",
  prompt: "Prompt",
  trigger: "Trigger",
} as const;
export const openRunPage = "Open run page";
export const loadingRun = "Loading run…";
export const loopPausedLabel = "Loop paused";
export const noResultMessage = "No result message";
export const steerPlaceholder = "Message the supervisor about this run";
/** The first lines of a message to the supervisor about a Run, which tell it which Run. */
export const steerPreamble = (loop: string, repository: string, runId: string): string =>
  `About the ${loop} run ${runId} on ${repository}:`;
export const steerTitle = (loop: string, item: number | null): string =>
  item === null ? `${loop} run` : `${loop} run on #${item}`;

/** What a Run that waited for CI did: the commit it pushed and the pull request it pushed it to. */
export const ciPassedLine = (head: string, pullRequest: number): string =>
  `Pushed ${head.slice(0, 7)} to #${pullRequest}. CI passed.`;
export const labelAdded = (label: string, item: number): string => `Added ${label} to #${item}`;
export const labelRemoved = (label: string, item: number): string =>
  `Removed ${label} from #${item}`;

/** The scope of the operator's token, which a personal identity gives every attempt. */
export const personalTokenLine = (login: string): string =>
  `Attempts use ${login}'s GitHub token: access to every repository ${login} can access, no expiry`;
/** What stops a `permissions: read` run's writes with the operator's token. */
export const readByHookLine =
  "With permissions: read, only the pre-push hook stops pushes; nothing stops writes through the GitHub API";
