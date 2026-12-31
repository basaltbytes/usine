import { EffectMoment } from "@usine/core/effect";
import type { Attempt, AttemptId } from "@usine/core/attempt";
import {
  AgentFailure,
  type AttemptFailure,
  failureAfterIssues,
  InfraFailure,
} from "@usine/core/attempt/failure";
import { CiMissingLoopLabels } from "@usine/core/ci";
import { PullRequestNumber } from "@usine/core/item";
import type { OutcomeName } from "@usine/core/loop";
import { openedIssues, type StepCompletion, StepResult } from "@usine/core/step/result";
import { Effect, Exit, Option, Result } from "effect";
import type { EffectRunner, LoopEffects, TemplateRun } from "../effects/effects.ts";
import type { AppliedEffects } from "../effects/runner.ts";
import type { RunStore } from "../store/store.ts";
import type { RunStoreError } from "./error.ts";
import {
  type AttemptResult,
  type CiGreenLabels,
  type PickedOutcome,
  discardedSuccess,
  type FinishDecision,
  type OperatorStop,
  operatorStop,
  RejectedCompletion,
  resultStop,
  type StopSuppression,
} from "./lifecycle.ts";
import { retryingStore } from "./store-retry.ts";
import type { Submission } from "./submission.ts";

/** The moment of each operator stop. */
const STOP_MOMENTS = {
  question: "question",
  blocker: "blocked",
} as const satisfies Record<OperatorStop, EffectMoment>;

/** A moment whose effects the driver prepares, with the facts that its effects need. */
type PreparedMoment =
  | {
      readonly moment: "start";
      /** The Attempt that keys the effects and that their templates read. */
      readonly owner: AttemptId;
    }
  | { readonly moment: (typeof STOP_MOMENTS)[OperatorStop] }
  | {
      readonly moment: "outcome";
      readonly outcome: OutcomeName;
      readonly openedIssues: TemplateRun["openedIssues"];
    }
  | {
      readonly moment: "ci_green";
      readonly pullRequest: PullRequestNumber;
      readonly openedIssues: TemplateRun["openedIssues"];
    };

/**
 * Records the result of an Attempt and returns the decision. `suppression` is the rule for a
 * question or blocker.
 */
type Commit = (
  result: AttemptResult,
  suppression: StopSuppression,
) => Effect.Effect<FinishDecision, RunStoreError>;

/**
 * Returns the effects that apply the changes that a Run's Loop declares to the Run's Item when an
 * Attempt starts and when its question or blocker is recorded.
 */
export const effectsFor = (
  writer: LoopEffects["Service"],
  runner: EffectRunner["Service"],
  store: RunStore["Service"],
) => {
  const prepare = Effect.fn("RunDriver.prepareEffects")(function* (
    at: PreparedMoment,
    attempt: Attempt,
    submission: Submission,
  ) {
    const run: TemplateRun = {
      ...submission,
      id: attempt.runId,
      attempt: attempt.id,
      pullRequest: at.moment === "ci_green" ? Option.some(at.pullRequest) : Option.none(),
      handoff: Option.none(),
      // An Attempt that starts or stops has no result to report issues in.
      openedIssues: at.moment === "outcome" || at.moment === "ci_green" ? at.openedIssues : [],
    };
    const context = yield* writer.context(
      at.moment === "start" ? { ...run, attempt: at.owner } : run,
      at.moment,
      at.moment === "outcome" ? Option.some(at.outcome) : Option.none(),
    );
    const declared = yield* writer.declared(run, context, false);
    const entries = Option.getOrElse(declared, () => []);
    const applied: AppliedEffects = [];
    return {
      declared,
      entries,
      run,
      context,
      applied,
      apply: runner.apply(entries, run, context, "driver", applied),
    };
  });
  const start = Effect.fn("RunDriver.startEffects")(function* (
    attempt: Attempt,
    submission: Submission,
    owner: AttemptId,
  ) {
    yield* Effect.annotateCurrentSpan({ runId: attempt.runId, attemptId: attempt.id, owner });
    const prepared = yield* prepare({ moment: "start", owner }, attempt, submission);
    yield* prepared.apply.pipe(
      Effect.mapError((error) =>
        InfraFailure.make({
          message: `Could not apply the loop's start labels or effects, so the agent didn't start: ${error.message}`,
          cause: error,
        }),
      ),
    );
  });

  /**
   * Returns the label changes for when CI passes on the pull request that `completion` pushed.
   * Records and logs each change that can't bind, and marks the loop's labels as missing.
   */
  const greenLabels = Effect.fn("RunDriver.greenLabels")(function* (
    attempt: Attempt,
    completion: Result.Result<StepCompletion, AttemptFailure>,
    submission: Submission,
  ) {
    yield* Effect.annotateCurrentSpan({ runId: attempt.runId, attemptId: attempt.id });
    const inherited = {
      inherited: submission.ciOnGreen,
      inheritedMissing: submission.ciInheritedMissingLabels,
      loop: Option.none(),
    } satisfies CiGreenLabels;
    if (Result.isFailure(completion) || Option.isNone(submission.ciPolicy)) return inherited;
    const { result } = completion.success;
    const pushed = result.facts.find(
      (fact) => fact._tag === "PullRequest" && Option.isSome(fact.head),
    );
    if (pushed?._tag !== "PullRequest") return inherited;
    const prepared = yield* prepare(
      {
        moment: "ci_green",
        pullRequest: PullRequestNumber.make(pushed.number),
        openedIssues: openedIssues(result),
      },
      attempt,
      submission,
    );
    const refusals = prepared.entries.filter((entry) => Option.isSome(entry.refusal));
    for (const entry of refusals)
      yield* runner.apply([entry], prepared.run, prepared.context, "driver").pipe(
        Effect.catch(({ message }) =>
          Effect.logWarning("Could not bind CI effect", {
            runId: attempt.runId,
            effect: entry.bound.effect,
            message,
          }),
        ),
      );
    return {
      inherited: submission.ciOnGreen,
      inheritedMissing:
        refusals.length === 0
          ? submission.ciInheritedMissingLabels
          : Option.some(CiMissingLoopLabels.make({ loop: submission.loop, reason: "unbound" })),
      loop: Option.map(prepared.declared, (effects) =>
        effects.filter((entry) => Option.isNone(entry.refusal)).map((entry) => entry.bound),
      ),
    } satisfies CiGreenLabels;
  });

  /** Reads the Run of `attempt` and returns why it doesn't record the Attempt's result, or `None`. */
  const discarded = (attempt: Attempt, operation: string) =>
    store.snapshot(attempt.runId).pipe(
      retryingStore(attempt.runId, operation),
      Effect.map((current) => discardedSuccess(current, attempt.id)),
    );

  const commitAfter = <A>(
    prepared: Effect.Success<ReturnType<typeof prepare>>,
    attempt: Attempt,
    write: Effect.Effect<A, RunStoreError>,
    recorded: (value: A) => boolean,
  ) =>
    write.pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && recorded(exit.value)
          ? Effect.void
          : Effect.gen(function* () {
              const reason = yield* discarded(
                attempt,
                "check whether the run recorded the attempt",
              );
              if (Option.isNone(reason)) return;
              yield* runner.revert(prepared.applied, prepared.run, prepared.context);
            }).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not revert effects", { runId: attempt.runId, error }),
              ),
            ),
      ),
    );
  /**
   * For a question or blocker, first applies the change that the Run's Loop declares for it, so
   * the suppression that `commit` starts covers the Item's state after the change, unless the Run
   * won't record the result. A refused change is recorded and logged; the Attempt keeps its
   * question or blocker.
   */
  const finishStop = Effect.fn("RunDriver.finishWithStopEffects")(function* (
    stop: OperatorStop,
    attempt: Attempt,
    result: AttemptResult,
    submission: Submission,
    commit: Commit,
  ) {
    const moment = STOP_MOMENTS[stop];
    const prepared = yield* prepare({ moment }, attempt, submission);
    if (prepared.entries.length === 0) return yield* commit(result, "UnlessUnmatched");
    const reason = yield* discarded(
      attempt,
      "read the run before applying the loop's stop effects",
    );
    if (Option.isSome(reason)) {
      yield* Effect.logInfo("Skipped stop effects because the run dropped the result", {
        runId: attempt.runId,
        attemptId: attempt.id,
        loop: submission.loop,
        moment,
        reason: reason.value,
      });
      return yield* commit(result, "UnlessUnmatched");
    }
    return yield* commitAfter(
      prepared,
      attempt,
      prepared.apply.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Stop effect refused", { runId: attempt.runId, error }),
        ),
        Effect.andThen(commit(result, "AfterLoopLabelChange")),
      ),
      (decision) => Option.isSome(operatorStop(decision, result)),
    );
  });

  /**
   * An inline refusal keeps the report and offers the loop's outcomes for an operator pick.
   */
  const finishOutcome = Effect.fn("RunDriver.finishWithOutcomeEffects")(function* (
    picked: PickedOutcome,
    attempt: Attempt,
    result: StepResult,
    submission: Submission,
    commit: Commit,
  ) {
    const fields = {
      runId: attempt.runId,
      attemptId: attempt.id,
      loop: submission.loop,
      itemKey: submission.itemKey,
      outcome: picked.name,
    };
    yield* Effect.annotateCurrentSpan(fields);
    const succeeded = Result.succeed(result);
    const issues = openedIssues(result);
    const reason = yield* discarded(attempt, "read the run before applying the outcome's labels");
    if (Option.isSome(reason)) {
      yield* Effect.logInfo("Skipped outcome effects because the run dropped the result", {
        ...fields,
        reason: reason.value,
      });
      return yield* commit(succeeded, "UnlessUnmatched");
    }
    // The write and the commit share one guard, so a cancel during the write also reverts it.
    const prepared = yield* prepare(
      { moment: "outcome", outcome: picked.name, openedIssues: issues },
      attempt,
      submission,
    );
    const written = yield* commitAfter(
      prepared,
      attempt,
      Effect.gen(function* () {
        const applied = yield* prepared.apply.pipe(Effect.result);
        if (Result.isSuccess(applied)) {
          yield* Effect.logInfo("Applied the outcome effects", fields);
          const decision = yield* commit(succeeded, "UnlessUnmatched");
          return { decision, recorded: decision._tag === "RunSucceeded" };
        }
        yield* Effect.logWarning(
          "An outcome effect failed and the operator can pick the outcome again",
          { ...fields, message: applied.failure.message },
        );
        const failure = yield* failureAfterIssues(
          attempt.id,
          AgentFailure.make({
            message: `usine couldn't apply the labels of outcome ${picked.name}: ${applied.failure.message}`,
          }),
          issues,
        );
        const decision = yield* commit(
          Result.fail(
            new RejectedCompletion({
              failure,
              result: StepResult.make({ ...result, outcome: Option.some(picked.name) }),
              outcomes: picked.outcomes,
            }),
          ),
          "UnlessUnmatched",
        );
        // Keep earlier applications so the operator's next pick skips their keys.
        return { decision, recorded: decision._tag === "RunFailed" };
      }),
      ({ recorded }) => recorded,
    );
    return written.decision;
  });

  /**
   * Apply inline stop or outcome effects before recording the result. A concurrent cancellation
   * can discard the result, in which case the driver reverses those effects.
   */
  const finish = Effect.fn("RunDriver.finishWithEffects")(function* (
    attempt: Attempt,
    result: AttemptResult,
    picked: Option.Option<PickedOutcome>,
    submission: Submission,
    commit: Commit,
  ) {
    const stop = resultStop(result);
    if (Option.isSome(stop))
      return yield* finishStop(stop.value, attempt, result, submission, commit);
    if (Result.isSuccess(result) && Option.isSome(picked))
      return yield* finishOutcome(picked.value, attempt, result.success, submission, commit);
    return yield* commit(result, "UnlessUnmatched");
  });

  return { start, finish, greenLabels } as const;
};
