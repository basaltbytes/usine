import type { BrainView } from "@usine/api/brain";
import type { Harness } from "@usine/core/agent/brain";
import type { AttemptSummaryView, RunDetailView, RunSummaryView, RunView } from "@usine/api/run";
import type { NavigationView } from "@usine/api/overview";
import { Option } from "effect";
import type { ItemRef } from "~/components/item/mark";
import { taskCard } from "~/components/item/identity";
import { runHeaderItems, runItem } from "~/lib/runs/item";
import { scheduleLabel } from "~/lib/runs/schedule";
import {
  type ApprovalAsk,
  approvalAsk,
  ciFailedOn,
  continuesTheWork,
  failureMessage,
  fixRunLabel,
  heldByPause,
  outOfMemory,
  outOfMemoryLine,
  runPhaseWord,
  runStateName,
  runWaitLine,
  shortFailureReason,
} from "~/lib/runs/strings";
import { loopShortName, shortTokensLabel, usdLabel } from "~/lib/strings";

/** What a run does now, as its header shows it. */
export type RunPhase = keyof typeof runPhaseWord | "unknown";

/** The time of an attempt: it runs while `endedAt` is null. */
export interface AttemptTime {
  readonly startedAt: string;
  readonly endedAt: string | null;
}

/** Why a run waits or ended, after its state. */
export type RunReason =
  | { readonly _tag: "Approval"; readonly ask: ApprovalAsk }
  | { readonly _tag: "Failure"; readonly title: string; readonly message: string }
  | { readonly _tag: "FixRun"; readonly runId: RunView["id"]; readonly label: string };

/** What a run's header shows. A fact that the run doesn't have is null. */
export interface RunHeaderFacts {
  readonly phase: RunPhase;
  readonly word: string;
  /** The newest attempt's time, or null before the first one or without a recorded end. */
  readonly time: AttemptTime | null;
  readonly reason: RunReason | null;
  /** The number of the title's item, or null for a run without one, whose title is its loop. */
  readonly number: number | null;
  readonly title: string;
  /** The item that the title names. */
  readonly item: ItemRef | null;
  /** The run's pull request, if the title doesn't name it. */
  readonly pullRequest: ItemRef | null;
  readonly loop: string;
  readonly loopPaused: boolean;
  /** When the loop runs, for a run that a schedule opened. */
  readonly schedule: string | null;
  readonly agent: string;
  readonly brain: BrainView;
  readonly worker: string | null;
  readonly attempts: number;
  /** The start of the first attempt, or null before it. */
  readonly startedAt: string | null;
  readonly tokens: string | null;
  /** The price of all tokens, or null if a part of them has none. */
  readonly cost: string | null;
  /** The sentence that says more about the state than `word`. */
  readonly note: string | null;
}

type PhasedRun = Pick<
  RunSummaryView,
  "state" | "upgradeWait" | "machineWait" | "providerRetry" | "reconnecting" | "loopPaused"
> & { readonly attempts: ReadonlyArray<Pick<AttemptSummaryView, "outcome">> };

/**
 * Returns the phase of `run`. `stopping` says whether it waits for an earlier attempt to stop, and
 * `reconnecting` whether the page or the server lost its attempt.
 */
const phaseOf = (run: PhasedRun, stopping: boolean, reconnecting: boolean): RunPhase => {
  switch (run.state._tag) {
    case "Waiting":
      return "approval";
    case "AwaitingCi":
      return "ci";
    case "Succeeded":
      return "succeeded";
    case "Failed":
      return "failed";
    case "Canceled":
      return "canceled";
    case "HandedOff":
      return "handed-off";
    case "Unknown":
      return "unknown";
    case "Pending":
    case "Queued":
    case "Running":
      if (stopping) return "stopping";
      if (run.upgradeWait !== null) return "queued";
      if (run.loopPaused && heldByPause(run)) return "paused";
      if (run.machineWait !== null) return "queued";
      if (reconnecting || run.reconnecting !== null) return "reconnecting";
      if (run.providerRetry !== null) return "queued";
      return run.state._tag === "Pending"
        ? "pending"
        : run.state._tag === "Queued"
          ? "queued"
          : "running";
  }
};

const reasonOf = (run: RunView, harnessLabel: (id: Harness) => string): RunReason | null => {
  if (run.state._tag === "Waiting") {
    const ask = approvalAsk(run.approvalDecision);
    return ask === null ? null : { _tag: "Approval", ask };
  }
  if (run.handoff !== null)
    return {
      _tag: "FixRun",
      runId: run.handoff.fixRunId,
      label: fixRunLabel(run.handoff.fixLoop, run.handoff.fixRunId),
    };
  const last = run.attempts.at(-1);
  if (run.state._tag !== "Failed" || last?.outcome?._tag !== "Failed") return null;
  const { failure } = last.outcome;
  const title = shortFailureReason(failure, last.outOfMemory);
  return {
    _tag: "Failure",
    title,
    message:
      title === outOfMemory && last.outOfMemory !== null
        ? outOfMemoryLine(last.outOfMemory)
        : failureMessage(failure, harnessLabel),
  };
};

/** Returns the pull request that `run` waits for CI on, until the run records it as its own. */
const awaitedPullRequest = ({
  ciWait,
  repository,
}: Pick<RunView, "ciWait" | "repository">): Option.Option<ItemRef> =>
  Option.map(Option.fromNullOr(ciWait), ({ pullRequest }) => ({
    kind: "pr" as const,
    number: pullRequest,
    url: `https://github.com/${repository}/pull/${pullRequest}`,
    state: null,
  }));

const attemptTime = (run: RunView): AttemptTime | null => {
  const last = run.attempts.at(-1);
  // An older attempt can have ended without a recorded time.
  if (last === undefined || (last.outcome !== null && last.endedAt === null)) return null;
  return { startedAt: last.startedAt, endedAt: last.endedAt };
};

/** Returns what the header of `detail`'s run shows. */
export const runHeaderFacts = (
  detail: RunDetailView,
  overview: NavigationView | undefined,
  reconnecting: boolean,
  harnessLabel: (id: Harness) => string,
): RunHeaderFacts => {
  const { run, usage } = detail;
  const own = runItem(run, overview, detail.eventPayload);
  const card = taskCard(overview, run.itemKey);
  const items = runHeaderItems(run, own, card, detail.settledItemState);
  const item = Option.getOrNull(items.heading);
  const awaited = Option.map(awaitedPullRequest(run), (pr) =>
    Option.flatMap(card, ({ items: members }) =>
      Option.fromNullishOr(members.find(({ number }) => number === pr.number)),
    ).pipe(Option.getOrElse(() => pr)),
  ).pipe(Option.filter(({ number }) => number !== item?.number));
  const phase = phaseOf(run, detail.unconfirmedStop !== null, reconnecting);
  const loop = loopShortName(run.loop);
  const priced = usage.pools.every(({ tokens, cost }) => tokens === 0 || cost !== null);
  const usd = usage.pools.reduce((sum, { cost }) => sum + (cost?.usd ?? 0), 0);
  return {
    phase,
    word: phase === "unknown" ? runStateName(run.state) : runPhaseWord[phase],
    time: attemptTime(run),
    reason: reasonOf(run, harnessLabel),
    number: item?.number ?? null,
    title: Option.getOrElse(
      Option.orElse(items.title, () => Option.flatMap(own, ({ title }) => title)),
      () => loop,
    ),
    item,
    pullRequest: Option.getOrNull(Option.orElse(items.pullRequest, () => awaited)),
    loop,
    loopPaused: run.loopPaused,
    schedule: Option.getOrNull(scheduleLabel(detail.eventPayload)),
    agent: run.agent,
    brain: run.attempts.at(-1)?.brain ?? run.agentBrain,
    worker: detail.worker,
    attempts: run.attempts.length,
    startedAt: run.attempts[0]?.startedAt ?? null,
    tokens: usage.sessions.length === 0 ? null : shortTokensLabel(usage.tokens),
    cost: usage.sessions.length > 0 && priced ? usdLabel(usd) : null,
    note:
      run.handoff === null
        ? runWaitLine(run, detail.unconfirmedStop, detail.machine)
        : `${ciFailedOn(run.handoff.head)}${fixRunLabel(run.handoff.fixLoop, run.handoff.fixRunId)}${continuesTheWork}`,
  };
};
