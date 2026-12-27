import type { BoundEffect } from "@usine/core/effect";
import { type Agent, sameAgent } from "@usine/core/agent";
import type { ItemMode, LoopName, LoopOutcome, OutcomeName } from "@usine/core/loop";
import type { CommitSha } from "@usine/core/repository";
import { PullRequestNumber } from "@usine/core/item";
import type { OperatorActor } from "@usine/core/operator";
import {
  Attempt,
  AttemptId,
  AttemptNumber,
  MAX_AUTO_ATTEMPTS,
  awaitsProviderRetry,
  describeOutOfMemoryKills,
  shouldAutoRetry,
} from "@usine/core/attempt";
import {
  CiHandoff,
  type CiMissingLoopLabels,
  type CiPolicy,
  distinctEffects,
  unverifiedHandoffFailure,
} from "@usine/core/ci";
import {
  failureAfterIssues,
  AttemptFailure,
  AgentFailure,
  InfraFailure,
  isBranchUnpushed,
  isCutBeforeAgentStarted,
} from "@usine/core/attempt/failure";
import {
  AttemptAwaitingCi,
  AttemptCanceled,
  AttemptFailed,
  AttemptSucceeded,
} from "@usine/core/attempt/outcome";
import { type AttemptSalvage, SalvagePushed } from "@usine/core/attempt/salvage";
import {
  type AttemptStart,
  type OperatorRetryStart,
  StartedAfterRestart,
  StartedByEvent,
  StartedByInfraRetry,
  StartedByProviderRetry,
} from "@usine/core/attempt/start";
import { EventId } from "@usine/core/event";
import { Run, RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { StepResult } from "@usine/core/step/result";
import { Array as EffectArray, Data, DateTime, Effect, Match, Option, Result } from "effect";
import type { RunSnapshot } from "../run-reader/model.ts";
import type { CapacityWait } from "./capacity/state.ts";
import type { IgnoreReason } from "@usine/core/run/submission";

/** A Run and its Attempts, ordered by Attempt number. */
interface RunProgress {
  readonly run: Run;
  readonly attempts: ReadonlyArray<Attempt>;
}

type Unchanged = {
  readonly _tag: "Unchanged";
  readonly reason: "RunNotRunning" | "NoOpenAttempt" | "AttemptReplaced";
};

type RetryAttempt = {
  readonly _tag: "RetryAttempt";
  readonly attempt: Attempt;
  readonly outcome: AttemptFailed;
  /** The result of a finished agent's report, which the failed Attempt keeps. */
  readonly harvested: Option.Option<StepResult>;
};

type RunFailed = {
  readonly _tag: "RunFailed";
  readonly attempt: Attempt;
  readonly outcome: AttemptFailed;
  readonly state: RunState.Failed;
  /** The result of a finished agent's report, which the failed Attempt keeps. */
  readonly harvested: Option.Option<StepResult>;
};

type RunSucceeded = {
  readonly _tag: "RunSucceeded";
  readonly attempt: Attempt;
  readonly outcome: AttemptSucceeded;
  readonly state: RunState.Succeeded;
  readonly result: StepResult;
};

type RunAwaitingCi = {
  readonly _tag: "RunAwaitingCi";
  readonly attempt: Attempt;
  readonly outcome: AttemptAwaitingCi;
  readonly state: RunState.AwaitingCi;
  readonly result: StepResult;
  /** The base branch head that the Run merged, if it only merged the base; refunds the cycle. */
  readonly mergedBase: Option.Option<CommitSha>;
};

/** The changes committed together when an Attempt finishes. */
export type FinishDecision = RetryAttempt | RunFailed | RunSucceeded | RunAwaitingCi | Unchanged;

/**
 * A successful report without a Loop outcome that usine could apply: no outcome marker, an
 * undeclared outcome, or labels that GitHub refused. The Attempt fails with `failure` and keeps
 * `result`, and the failed Run offers the operator `outcomes` to pick from.
 */
export class RejectedCompletion extends Data.TaggedClass("RejectedCompletion")<{
  readonly failure: AgentFailure;
  readonly result: StepResult;
  readonly outcomes: readonly [OutcomeName, ...Array<OutcomeName>];
}> {}

/** The executor result of an Attempt, or its successful report without an applicable outcome. */
export type AttemptResult = Result.Result<StepResult, AttemptFailure | RejectedCompletion>;

/** Returns the Run's newest Attempt if it hasn't ended. */
export const openAttempt = (current: Pick<RunProgress, "attempts">): Option.Option<Attempt> =>
  Option.fromNullishOr(current.attempts.at(-1)).pipe(
    Option.filter((attempt) => Option.isNone(attempt.outcome)),
  );

const wasCutBeforeAgentStarted = ({ outcome }: Attempt): boolean =>
  Option.exists(
    outcome,
    (ended) => ended._tag === "Failed" && isCutBeforeAgentStarted(ended.failure),
  );

/**
 * Returns the Attempt whose start effects `attemptId` uses. After a restart cuts an Attempt before
 * its agent starts, the next one does the same work, so it continues the start effects of the first
 * Attempt cut that way. Any other Attempt has its own.
 */
export const startEffectsOwner = (
  attempts: ReadonlyArray<Attempt>,
  attemptId: AttemptId,
): AttemptId => {
  const until = attempts.slice(0, attempts.findIndex(({ id }) => id === attemptId) + 1);
  const owner = EffectArray.findLast(until, ({ start }, index) => {
    const previous = until[index - 1];
    const continues =
      Option.exists(start, ({ _tag }) => _tag === "AfterRestart") &&
      previous !== undefined &&
      wasCutBeforeAgentStarted(previous);
    return !continues;
  });
  return Option.match(owner, { onNone: () => attemptId, onSome: ({ id }) => id });
};

/** Returns the open Attempt `attemptId` of the running Run, or why its result changes nothing. */
const runningAttempt = (
  current: RunProgress,
  attemptId: AttemptId,
): Result.Result<{ readonly state: RunState.Running; readonly attempt: Attempt }, Unchanged> => {
  const state = current.run.state;
  if (state._tag !== "Running") return Result.fail({ _tag: "Unchanged", reason: "RunNotRunning" });
  const attempt = openAttempt(current);
  if (Option.isNone(attempt)) return Result.fail({ _tag: "Unchanged", reason: "NoOpenAttempt" });
  // A result from before a restart or retry doesn't apply to the replacement Attempt.
  if (attempt.value.id !== attemptId)
    return Result.fail({ _tag: "Unchanged", reason: "AttemptReplaced" });
  return Result.succeed({ state, attempt: attempt.value });
};

const pushFailureOf = (attempt: Attempt) =>
  Option.flatMap(attempt.salvage, (salvage) =>
    salvage._tag === "Retained" ? salvage.pushFailure : Option.none(),
  );

/**
 * Returns why `finishAttempt` would not record a success of `attemptId`: the Run isn't running,
 * another Attempt replaced it, or its push failed. Returns `None` if it can record one.
 */
export const discardedSuccess = (
  current: RunProgress,
  attemptId: AttemptId,
): Option.Option<Unchanged["reason"] | "PushFailed"> =>
  Result.match(runningAttempt(current, attemptId), {
    onFailure: ({ reason }) => Option.some(reason),
    onSuccess: ({ attempt }) =>
      Option.isSome(pushFailureOf(attempt)) ? Option.some("PushFailed" as const) : Option.none(),
  });

const failRunningAttempt = (
  current: RunProgress,
  state: RunState.Running,
  attempt: Attempt,
  failure: AttemptFailure,
  harvested: Option.Option<StepResult> = Option.none(),
  pickableOutcomes: Option.Option<readonly [OutcomeName, ...Array<OutcomeName>]> = Option.none(),
): RetryAttempt | RunFailed => {
  const outcome = AttemptFailed.make({ failure });
  if (
    shouldAutoRetry({
      failure,
      earlier: current.attempts.filter(({ id }) => id !== attempt.id),
      maxAutoAttempts: MAX_AUTO_ATTEMPTS,
    })
  ) {
    return { _tag: "RetryAttempt", attempt, outcome, harvested };
  }
  return {
    _tag: "RunFailed",
    attempt,
    outcome,
    state: RunState.fail(state, pickableOutcomes),
    harvested,
  };
};

/**
 * The label changes that a CI wait started by an Attempt applies when CI passes: `inherited`, which
 * a CI fix took over from its source wait, then the Loop's `labels.on_green` for `item`, the Item
 * that started the Run, and the waited pull request. `inheritedMissing` names the Loop whose
 * changes the source wait lacked. `loop` is `None` when the Loop isn't configured anymore, and for
 * a Run without a CI policy, which starts no wait.
 */
export interface CiGreenLabels {
  readonly inherited: ReadonlyArray<BoundEffect>;
  readonly inheritedMissing: Option.Option<CiMissingLoopLabels>;
  readonly loop: Option.Option<ReadonlyArray<BoundEffect>>;
}

/** The Loop outcome that a successful report picked, with every outcome of the Loop. */
export interface PickedOutcome {
  readonly name: OutcomeName;
  readonly declaration: LoopOutcome;

  /** The Loop's outcomes, which the operator can pick from after a refusal. */
  readonly outcomes: readonly [OutcomeName, ...Array<OutcomeName>];
}

/**
 * Returns `failure`, with the memory kills that `attempt` recorded added to the message of a
 * session that ended without pushing its branch.
 */
const withMemoryKills = (failure: AttemptFailure, attempt: Attempt): AttemptFailure =>
  isBranchUnpushed(failure) && Option.isSome(attempt.outOfMemory)
    ? InfraFailure.make({
        ...failure,
        // An error's message and cause aren't enumerable.
        cause: failure.cause,
        message: `${failure.message} ${describeOutOfMemoryKills(attempt.outOfMemory.value)}`,
      })
    : failure;

/** The loop effects to record when an attempt succeeds or starts a CI wait. */
export interface AttemptEffects {
  readonly greenLabels: CiGreenLabels;
  readonly picked: Option.Option<PickedOutcome>;
}

/**
 * Returns whether the wait's label changes include those of every Loop they carry, and which Loop
 * they lack otherwise: the Run's Loop when it isn't configured, else the Loop that the source wait
 * of a CI fix lacked.
 */
const ciWaitLoopLabels = (
  labels: CiGreenLabels,
): Pick<CiHandoff, "loopLabels" | "missingLabelsOf"> =>
  Option.isNone(labels.loop)
    ? { loopLabels: "unconfigured", missingLabelsOf: Option.none() }
    : Option.match(labels.inheritedMissing, {
        onNone: () => ({ loopLabels: "recorded", missingLabelsOf: Option.none() }),
        onSome: ({ loop, reason }) => ({ loopLabels: reason, missingLabelsOf: Option.some(loop) }),
      });

/** Returns the label changes of `labels` for a CI wait on `pullRequest`, without repeats. */
const ciWaitLabels = (labels: CiGreenLabels) =>
  distinctEffects([...labels.inherited, ...Option.getOrElse(labels.loop, () => [])]);

/**
 * Returns the changes for the executor result of `attemptId`. Infrastructure failures retry up to
 * 3 attempts unless the attempt reported issues or its agent had finished; a session that ended
 * without pushing its branch retries once. Capacity refusals always retry and don't count toward
 * the cap. A late or repeated result returns `Unchanged`. A report without an applicable Loop
 * outcome fails with its failure. A success with an outcome, or of a Loop without a CI `policy`,
 * succeeds. Any other success waits for CI on the pull request that harvesting
 * verified at the pushed head, with the label changes of `greenLabels`, or fails with the reason
 * in the result's `unverifiedHandoff` and keeps the result on the failed Attempt. A wait without
 * the Loop's labels records that they're missing, so that green CI asks the operator for them.
 */
export const finishAttempt = Effect.fn("Run.finishAttempt")(function* (
  current: RunProgress,
  attemptId: AttemptId,
  result: AttemptResult,
  policy: Option.Option<CiPolicy>,
  greenLabels: CiGreenLabels,
): Effect.fn.Return<FinishDecision> {
  yield* Effect.annotateCurrentSpan({ runId: current.run.id, attemptId });
  const running = runningAttempt(current, attemptId);
  if (Result.isFailure(running)) return running.failure;
  const { state, attempt } = running.success;
  const completed = Option.match(pushFailureOf(attempt), {
    onNone: () => result,
    onSome: (failure) => Result.fail(failure),
  });
  if (Result.isFailure(completed)) {
    const failed = completed.failure;
    return failed._tag === "RejectedCompletion"
      ? failRunningAttempt(
          current,
          state,
          attempt,
          failed.failure,
          Option.some(failed.result),
          Option.some(failed.outcomes),
        )
      : failRunningAttempt(current, state, attempt, withMemoryKills(failed, attempt));
  }
  const succeeded: RunSucceeded = {
    _tag: "RunSucceeded",
    attempt,
    outcome: AttemptSucceeded.make(),
    state: RunState.succeed(state),
    result: completed.success,
  };
  // An outcome reaches a Loop with a CI policy only when the Attempt pushed no new head.
  if (Option.isNone(policy) || Option.isSome(completed.success.outcome)) return succeeded;
  const pushed = completed.success.facts.find(
    (fact) => fact._tag === "PullRequest" && Option.isSome(fact.head),
  );
  if (pushed?._tag !== "PullRequest" || Option.isNone(pushed.head)) {
    // A result without a recorded reason was harvested before harvesting verified pull requests.
    const reason = Option.match(completed.success.unverifiedHandoff, {
      onSome: unverifiedHandoffFailure,
      onNone: () =>
        AgentFailure.make({
          message:
            "This loop requires CI, but the successful report has no pushed pull request head",
        }),
    });
    const issues = completed.success.facts.flatMap((fact) =>
      fact._tag === "Issue" ? [fact.number] : [],
    );
    const failure = yield* failureAfterIssues(attemptId, reason, issues);
    if (failure._tag === "InfraFailure" && failure.agentFinished === true) {
      yield* Effect.logInfo(
        "Skipping automatic retry because the agent finished and only the verification of its pull request failed",
        { runId: current.run.id, attemptId, message: failure.message },
      );
    }
    return failRunningAttempt(current, state, attempt, failure, Option.some(completed.success));
  }
  const pullRequest = PullRequestNumber.make(pushed.number);
  return {
    _tag: "RunAwaitingCi",
    attempt,
    outcome: AttemptAwaitingCi.make(),
    state: RunState.AwaitingCi.make({
      handoff: CiHandoff.make({
        ...policy.value,
        pullRequest,
        head: pushed.head.value,
        onGreen: ciWaitLabels(greenLabels),
        ...ciWaitLoopLabels(greenLabels),
      }),
    }),
    result: completed.success,
    mergedBase: Option.firstSomeOf(
      completed.success.facts.map((fact) =>
        fact._tag === "PullRequest" ? fact.mergedBase : Option.none(),
      ),
    ),
  };
});

type StartDecision =
  | {
      readonly _tag: "StartAttempt";
      readonly state: RunState.Running;
      readonly number: AttemptNumber;
      readonly start: AttemptStart;
      readonly interrupted: Option.Option<RetryAttempt>;
      readonly resume: Option.Option<SalvagePushed>;
    }
  | {
      readonly _tag: "ReattachAttempt";
      readonly state: RunState.Running;
      readonly attempt: Attempt;
      readonly resume: Option.Option<SalvagePushed>;
    }
  | RunFailed
  | { readonly _tag: "RunClosed"; readonly state: RunState.RunState };

/** Returns the part of `salvage` that another Worker can fetch, if any. */
const pushedPart = (salvage: AttemptSalvage): Option.Option<SalvagePushed> =>
  Match.valueTags(salvage, {
    Pushed: (pushed) => Option.some(pushed),
    PartlyPushed: ({ ref, commit }) => Option.some(SalvagePushed.make({ ref, commit })),
    Retained: () => Option.none(),
    Rejected: () => Option.none(),
  });

// Only a pushed salvage can be fetched on another Worker, so a retry resumes from the newest one.
const newestPushedSalvage = (attempts: ReadonlyArray<Attempt>): Option.Option<SalvagePushed> =>
  EffectArray.findLast(attempts, (attempt) => Option.flatMap(attempt.salvage, pushedPart));

/** Fails the open Attempt whose parent task is gone with its push failure or `interruption`. */
const failInterrupted = (
  current: RunProgress,
  state: RunState.Running,
  attempt: Attempt,
  interruption: InfraFailure,
): RetryAttempt | RunFailed =>
  failRunningAttempt(
    current,
    state,
    attempt,
    Option.getOrElse(pushFailureOf(attempt), () => interruption),
  );

/**
 * Returns the changes that close the open Attempt `attemptId` without a new Attempt, after an
 * orchestrator restart left it without a parent task. As in `beginAttempt`, the failure counts
 * against the retry cap unless it has `cutBeforeAgentStarted`. A closed Run or another open Attempt
 * returns `Unchanged`.
 */
export const interruptAttempt = (
  current: RunProgress,
  attemptId: AttemptId,
  interruption: InfraFailure,
): RetryAttempt | RunFailed | Unchanged =>
  Result.match(runningAttempt(current, attemptId), {
    onFailure: (unchanged): RetryAttempt | RunFailed | Unchanged => unchanged,
    onSuccess: ({ state, attempt }) => failInterrupted(current, state, attempt, interruption),
  });

/**
 * Returns how the next Attempt starts after a Worker reservation. If an open Attempt's parent
 * task is `live`, reattaches it without using a retry; otherwise fails it with `interruption`,
 * counted against the retry cap unless it has `cutBeforeAgentStarted`. `requested` is the operator
 * retry that reopened the Run, or the restart that closed its previous Attempt before this
 * reservation, if any.
 */
export const beginAttempt = (
  current: RunProgress,
  interruption: InfraFailure,
  live: Option.Option<AttemptId>,
  requested: Option.Option<OperatorRetryStart | StartedAfterRestart>,
): StartDecision => {
  const state = current.run.state;
  if (!RunState.isStartable(state) && state._tag !== "Running") {
    return { _tag: "RunClosed", state };
  }
  let interrupted = Option.none<RetryAttempt>();
  const attempt = openAttempt(current);
  if (state._tag === "Running" && Option.isSome(attempt)) {
    if (Option.contains(live, attempt.value.id)) {
      return {
        _tag: "ReattachAttempt",
        state,
        attempt: attempt.value,
        resume: newestPushedSalvage(current.attempts),
      };
    }
    const recovery = failInterrupted(current, state, attempt.value, interruption);
    if (recovery._tag === "RunFailed") return recovery;
    interrupted = Option.some(recovery);
  }
  const start: AttemptStart = Option.isSome(interrupted)
    ? StartedAfterRestart.make()
    : Option.getOrElse(requested, (): AttemptStart => {
        if (current.attempts.length === 0) return StartedByEvent.make();
        return awaitsProviderRetry(state, current.attempts)
          ? StartedByProviderRetry.make()
          : StartedByInfraRetry.make();
      });
  return {
    _tag: "StartAttempt",
    state: state._tag === "Running" ? state : RunState.start(state),
    number: AttemptNumber.make((current.attempts.at(-1)?.number ?? 0) + 1),
    start,
    interrupted,
    resume: newestPushedSalvage(current.attempts),
  };
};

type CancelDecision =
  | { readonly _tag: "AlreadyClosed" }
  | { readonly _tag: "CancelRejected" }
  | {
      readonly _tag: "Canceled";
      readonly state: RunState.Canceled;
      readonly attempt: Option.Option<{
        readonly id: AttemptId;
        readonly worker: Attempt["worker"];
        readonly outcome: AttemptCanceled;
      }>;
    };

/** Returns the cancel decision for an open Run and its open Attempt, if any. */
export const cancelRun = (
  current: RunProgress,
  by: Option.Option<OperatorActor> = Option.none(),
): CancelDecision => {
  if (current.run.state._tag === "Canceled") return { _tag: "AlreadyClosed" };
  if (!RunState.isOpen(current.run.state)) return { _tag: "CancelRejected" };
  return {
    _tag: "Canceled",
    state: RunState.cancelByOperator(current.run.state, by),
    attempt:
      current.run.state._tag === "Running"
        ? Option.map(openAttempt(current), (attempt) => ({
            id: attempt.id,
            worker: attempt.worker,
            outcome: AttemptCanceled.make(),
          }))
        : Option.none(),
  };
};

type RetryDecision =
  | { readonly _tag: "Resume"; readonly state: RunState.Running }
  | { readonly _tag: "RetryNow" }
  | { readonly _tag: "ResumePending" }
  | { readonly _tag: "RetryRejected" };

/**
 * Returns the operator retry decision, regardless of the Attempt count. `wait` is the capacity
 * group at capacity that the Run waits for without an Attempt, if any. A retry of a running Run
 * that waits after a capacity refusal, or of an open Run without an open Attempt that waits for
 * `wait`, starts its next Attempt now. A retry of another running Run with no open Attempt changes
 * nothing; a retry of a running Attempt or of another unstarted Run is rejected.
 */
export const retryRun = (
  current: RunProgress,
  wait: Option.Option<CapacityWait>,
): RetryDecision => {
  const state = current.run.state;
  if (state._tag === "Failed") return { _tag: "Resume", state: RunState.retry(state) };
  if (state._tag === "Running" && Option.isNone(openAttempt(current))) {
    return Option.isSome(wait) || awaitsProviderRetry(state, current.attempts)
      ? { _tag: "RetryNow" }
      : { _tag: "ResumePending" };
  }
  if (RunState.isStartable(state) && Option.isSome(wait)) return { _tag: "RetryNow" };
  return { _tag: "RetryRejected" };
};

/**
 * The Loop's previous sighting of an Item: `None` if never seen, `Some(None)` after a
 * non-matching sighting, and `Some(Some(event))` for the last submitted Event.
 */
export type PreviousSighting = Option.Option<Option.Option<EventId>>;

/**
 * Returns whether the previous sighting was a non-match or another Event than `eventId`. Returns
 * `false` if the Loop never saw the Item.
 */
export const cameBack = (previous: PreviousSighting, eventId: EventId): boolean =>
  Option.match(previous, {
    onNone: () => false,
    onSome: (observed) => !Option.contains(observed, eventId),
  });

/** The state of a recorded Event that has a Run or was ignored. */
export type Settlement =
  | { readonly _tag: "Owned"; readonly run: Run }
  | { readonly _tag: "Ignored"; readonly reason: IgnoreReason };

type SightingDecision =
  | { readonly _tag: "JoinRun"; readonly run: Run }
  | { readonly _tag: "StayIgnored"; readonly reason: IgnoreReason }
  | { readonly _tag: "ReopenEvent" };

/**
 * Returns what a new sighting of the `settled` Event does. The Event reopens only if the Item
 * came back (#267) and its Run was canceled or the queued Event was revoked.
 */
export const resightEvent = (settled: Settlement, itemCameBack: boolean): SightingDecision => {
  if (settled._tag === "Owned") {
    return settled.run.state._tag === "Canceled" && itemCameBack
      ? { _tag: "ReopenEvent" }
      : { _tag: "JoinRun", run: settled.run };
  }
  return settled.reason === "revoked" && itemCameBack
    ? { _tag: "ReopenEvent" }
    : { _tag: "StayIgnored", reason: settled.reason };
};

/**
 * The state that keeps a Loop from opening Runs for an Item after an Attempt stopped for the
 * operator: the stopped Run, and the Item's state after the stop once seen (#241, #341).
 */
export interface Suppression {
  readonly runId: RunId;
  readonly suppressedEventId: Option.Option<EventId>;
}

/** The kind of operator stop: a question or a blocker. */
export type OperatorStop = "question" | "blocker";

/**
 * The rule that starts the Loop's suppression of the Item after a question or blocker.
 * `AfterLoopLabelChange` starts it even if the Loop last saw the Item not matching, because usine
 * changed the Item's labels for the stop; `UnlessUnmatched` doesn't start it then.
 */
export type StopSuppression = "AfterLoopLabelChange" | "UnlessUnmatched";

/** Returns the operator stop that `result` reports, or `None`. */
export const resultStop = (result: AttemptResult): Option.Option<OperatorStop> => {
  if (Result.isSuccess(result)) return Option.none();
  switch (result.failure._tag) {
    case "QuestionFailure":
      return Option.some("question");
    case "BlockedFailure":
      return Option.some("blocker");
    default:
      return Option.none();
  }
};

/** Preserves the original operator stop when a push failure replaces its displayed outcome. */
export const operatorStop = (
  decision: FinishDecision,
  result: AttemptResult,
): Option.Option<OperatorStop> =>
  decision._tag === "RunFailed" ? resultStop(result) : Option.none();

/** The parts of a Run that decide whether it holds its Item for a configuration failure. */
export interface ConfigurationHoldFacts {
  readonly run: Pick<RunSnapshot["run"], "state">;
  readonly attempts: ReadonlyArray<Pick<RunSnapshot["attempts"][number], "id" | "outcome">>;
  readonly resolvedFailureAttemptId: RunSnapshot["resolvedFailureAttemptId"];
  readonly agent: Agent;
}

/**
 * Whether `run` failed with a configuration failure on its last Attempt that the operator hasn't
 * resolved. `holdsForConfiguration` adds the Agent comparison.
 */
export const failedOnConfiguration = (run: Omit<ConfigurationHoldFacts, "agent">): boolean => {
  const last = run.attempts.at(-1);
  return (
    run.run.state._tag === "Failed" &&
    last !== undefined &&
    !Option.contains(run.resolvedFailureAttemptId, last.id) &&
    Option.exists(
      last.outcome,
      (outcome) => outcome._tag === "Failed" && outcome.failure._tag === "ConfigurationFailure",
    )
  );
};

/**
 * Whether `newest`, the Loop's newest Run on an Item, keeps a Run of `agent` from opening: its
 * last Attempt failed with a configuration failure that the operator hasn't resolved, and its
 * Agent definition equals `agent`, so a new Run would fail the same way.
 */
export const holdsForConfiguration = (newest: ConfigurationHoldFacts, agent: Agent): boolean =>
  failedOnConfiguration(newest) && sameAgent(newest.agent, agent);

type SuppressionDecision =
  | { readonly _tag: "Suppress" }
  | { readonly _tag: "SuppressFrom" }
  | { readonly _tag: "Lift" };

/**
 * Returns what an unclaimed Event does during a suppression. The first Event after the stop,
 * which usually contains the Agent's own comment, becomes the suppressed state (`SuppressFrom`);
 * a different later Event lifts the suppression.
 */
export const suppressionDecision = (
  suppression: Suppression,
  eventId: EventId,
): SuppressionDecision =>
  Option.match(suppression.suppressedEventId, {
    onNone: (): SuppressionDecision => ({ _tag: "SuppressFrom" }),
    onSome: (suppressed): SuppressionDecision =>
      suppressed === eventId ? { _tag: "Suppress" } : { _tag: "Lift" },
  });

export interface OpenRun {
  readonly runId: RunId;
  readonly loop: LoopName;
  readonly itemMode: Option.Option<ItemMode>;
  readonly state: RunState.RunState;
}

interface ItemAccess {
  readonly loop: LoopName;
  readonly itemMode: Option.Option<ItemMode>;
}

/** Operator actions require the loop itself to be idle, even for an unstarted run. */
export const conflictingRun = (access: ItemAccess, runs: ReadonlyArray<OpenRun>) =>
  runs.find(
    (run) =>
      run.loop === access.loop ||
      (Option.isSome(access.itemMode) &&
        Option.isSome(run.itemMode) &&
        (access.itemMode.value === "exclusive" || run.itemMode.value === "exclusive")),
  );

export interface AdmissionCandidate extends ItemAccess {
  readonly eventId: EventId;
  readonly ciFailureHead: Option.Option<CommitSha>;
  readonly oldest: DateTime.Utc;
  readonly held: boolean;
  readonly source: "sighting" | "queue";
}

export type ClaimDecision =
  | { readonly _tag: "OpenRun" }
  | { readonly _tag: "BehindOwnRun"; readonly run: OpenRun }
  | { readonly _tag: "BehindRun"; readonly run: OpenRun }
  | { readonly _tag: "BehindWriter"; readonly loop: LoopName }
  | { readonly _tag: "BehindReader"; readonly loop: LoopName }
  | { readonly _tag: "SupersedeRun"; readonly runId: RunId; readonly state: RunState.Canceled };

/** A reader tied with a writer has no earlier writer. */
const byArrival = (a: AdmissionCandidate, b: AdmissionCandidate) =>
  DateTime.Order(a.oldest, b.oldest) ||
  Number(Option.contains(a.itemMode, "exclusive")) -
    Number(Option.contains(b.itemMode, "exclusive")) ||
  a.loop.localeCompare(b.loop);

/** Derives the group to recheck and the decision for each loop on one item. */
export const claimRun = <A extends AdmissionCandidate>(
  candidates: ReadonlyArray<A>,
  open: ReadonlyArray<OpenRun>,
) => {
  const admissible: A[] = [];
  const decisions = new Map<LoopName, ClaimDecision>();
  let writer: A | undefined;
  let reader: A | undefined;

  const decide = (event: A): ClaimDecision => {
    const others = open.filter(
      ({ state }) =>
        !(
          state._tag === "AwaitingCi" &&
          state.handoff.fixLoop === event.loop &&
          Option.contains(event.ciFailureHead, state.handoff.head)
        ),
    );
    const behind = conflictingRun(
      event,
      others.filter((run) => run.loop !== event.loop),
    );
    if (behind !== undefined) return { _tag: "BehindRun", run: behind };

    const same = others.find((run) => run.loop === event.loop);
    const earlierWriter = others.length === open.length ? writer : undefined;
    if (earlierWriter !== undefined && Option.contains(event.itemMode, "shared"))
      return { _tag: "BehindWriter", loop: earlierWriter.loop };
    if (same !== undefined) {
      if (event.source === "sighting" && RunState.isUnstarted(same.state)) {
        return {
          _tag: "SupersedeRun",
          runId: same.runId,
          state: RunState.supersede(same.state, event.eventId),
        };
      }
      return { _tag: "BehindOwnRun", run: same };
    }
    if (Option.contains(event.itemMode, "exclusive")) {
      if (reader !== undefined) return { _tag: "BehindReader", loop: reader.loop };
      if (earlierWriter !== undefined) return { _tag: "BehindWriter", loop: earlierWriter.loop };
    }
    return { _tag: "OpenRun" };
  };

  for (const candidate of [...candidates].sort(byArrival)) {
    const decision = decide(candidate);
    decisions.set(candidate.loop, decision);
    if (decision._tag === "OpenRun") admissible.push(candidate);
    // Recheck held queues for agent edits without reserving the item for them.
    if (candidate.held) continue;
    if (Option.contains(candidate.itemMode, "exclusive")) writer ??= candidate;
    if (decision._tag === "OpenRun" && Option.contains(candidate.itemMode, "shared"))
      reader ??= candidate;
  }
  return { admissible, decisions };
};

/** Why the operator can't pick `outcome` for an Attempt. */
export type UnpickableReason =
  | "NotPickable"
  | "NotLatestAttempt"
  | "AlreadyResolved"
  | "UndeclaredOutcome"
  | "NoReport";

/**
 * Returns the failed Attempt `attemptId` whose outcome the operator can set to `outcome`, with the
 * Run's state and the Attempt's report, or why not: the Run didn't fail for a missing outcome,
 * `attemptId` isn't its latest Attempt, the failure is resolved, the Run doesn't offer `outcome`,
 * or the Attempt kept no report.
 */
export const pickableAttempt = (
  current: RunProgress & { readonly resolvedFailureAttemptId: Option.Option<AttemptId> },
  attemptId: AttemptId,
  outcome: OutcomeName,
): Result.Result<
  { readonly attempt: Attempt; readonly state: RunState.Failed; readonly result: StepResult },
  UnpickableReason
> => {
  const state = current.run.state;
  if (state._tag !== "Failed" || Option.isNone(state.pickableOutcomes))
    return Result.fail("NotPickable");
  const attempt = current.attempts.at(-1);
  if (attempt?.id !== attemptId) return Result.fail("NotLatestAttempt");
  if (Option.contains(current.resolvedFailureAttemptId, attemptId))
    return Result.fail("AlreadyResolved");
  if (!state.pickableOutcomes.value.includes(outcome)) return Result.fail("UndeclaredOutcome");
  if (Option.isNone(attempt.result)) return Result.fail("NoReport");
  return Result.succeed({ attempt, state, result: attempt.result.value });
};
