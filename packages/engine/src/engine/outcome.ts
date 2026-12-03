import type { Attempt } from "@usine/core/attempt";
import { AgentFailure, type AttemptFailure } from "@usine/core/attempt/failure";
import {
  type LoopOutcome,
  type LoopOutcomes,
  markedOutcome,
  type OutcomeName,
  outcomeLabelChange,
  outcomeMarker,
  outcomeNames,
} from "@usine/core/loop";
import { type StepCompletion, StepResult } from "@usine/core/step/result";
import { Array as Arr, Effect, Option, Result } from "effect";
import type { LoopLabelWriter } from "../loop-labels/loop-labels.ts";
import { type AttemptResult, RejectedCompletion } from "./lifecycle.ts";
import type { PickedOutcome } from "./loop-labels.ts";
import type { Submission } from "./submission.ts";

/** The outcome of a Loop that a successful report ends with, and how usine read it. */
interface ReportedOutcome {
  readonly name: OutcomeName;
  readonly outcome: LoopOutcome;
  /** `marker` for the report's outcome marker, `only-outcome` for a Loop with one outcome. */
  readonly by: "marker" | "only-outcome";
}

/** Why a successful report has no outcome of its Loop, with the failure the Attempt ends with. */
interface MissingOutcome {
  /** `unmarked` without an outcome marker, `undeclared` for a name the Loop doesn't declare. */
  readonly reason: "unmarked" | "undeclared";
  readonly failure: AgentFailure;
}

/** The outcomes of a Loop and the one that a successful report picked, if any. */
export interface OutcomeDecision {
  readonly outcomes: readonly [OutcomeName, ...Array<OutcomeName>];
  readonly picked: Result.Result<ReportedOutcome, MissingOutcome>;
}

const listed = (names: ReadonlyArray<string>): string =>
  names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;

/**
 * Returns the outcome that `report` ends a run of a Loop with `outcomes` with, or `None` when the
 * Loop declares none. The report's outcome marker picks it; a Loop with one outcome needs no
 * marker. Without a marker, or with a name the Loop doesn't declare, no outcome is picked: usine
 * applies no default and doesn't guess.
 */
export const decideOutcome = (
  outcomes: LoopOutcomes,
  report: string,
): Option.Option<OutcomeDecision> => {
  const names = outcomeNames(outcomes);
  if (!Arr.isReadonlyArrayNonEmpty(names)) return Option.none();
  const outcomeOf = (name: OutcomeName) => outcomes[name];
  const [first] = names;
  const only = outcomeOf(first);
  if (names.length === 1 && only !== undefined)
    return Option.some({
      outcomes: names,
      picked: Result.succeed({ name: first, outcome: only, by: "only-outcome" }),
    });
  const missing = (reason: MissingOutcome["reason"], message: string) =>
    Option.some<OutcomeDecision>({
      outcomes: names,
      picked: Result.fail({ reason, failure: AgentFailure.make({ message }) }),
    });
  const marked = markedOutcome(report);
  if (Option.isNone(marked))
    return missing(
      "unmarked",
      `The final report has no outcome marker, so usine applied no outcome. The loop's outcomes are ${listed(names)}; the report starts with one of ${listed(names.map(outcomeMarker))}.`,
    );
  const name = names.find((candidate) => candidate === marked.value);
  const outcome = name === undefined ? undefined : outcomeOf(name);
  if (name === undefined || outcome === undefined)
    return missing(
      "undeclared",
      `The final report names the outcome "${marked.value}", which the loop doesn't declare, so usine applied no outcome. The loop's outcomes are ${listed(names)}.`,
    );
  return Option.some({
    outcomes: names,
    picked: Result.succeed({ name, outcome, by: "marker" }),
  });
};

/**
 * Returns the effect that returns the result to record for an Attempt and the outcome of a
 * successful report, which `loopLabels.finish` applies. For a Loop that declares outcomes in its
 * current definition, a report without a declared outcome becomes a failure that keeps the report
 * and offers the outcomes to the operator.
 */
export const outcomeResultFor = (labelWriter: LoopLabelWriter["Service"]) =>
  Effect.fn("RunDriver.outcomeResult")(function* (
    attempt: Attempt,
    completion: Result.Result<StepCompletion, AttemptFailure>,
    submission: Submission,
  ) {
    const result: AttemptResult = Result.map(completion, (value) => value.result);
    const unpicked = { result, picked: Option.none<PickedOutcome>() };
    if (Result.isFailure(completion)) return unpicked;
    const declared = yield* labelWriter.outcomes(submission.loop);
    if (Option.isNone(declared)) return unpicked;
    const decision = decideOutcome(declared.value, completion.success.result.message);
    if (Option.isNone(decision)) return unpicked;
    const decided = decision.value;
    const fields = {
      runId: attempt.runId,
      attemptId: attempt.id,
      loop: submission.loop,
      outcomes: decided.outcomes,
    };
    if (Result.isFailure(decided.picked)) {
      yield* Effect.logWarning(
        "The Attempt fails: its report names no outcome of the Loop; the operator can pick one",
        { ...fields, reason: decided.picked.failure.reason },
      );
      return {
        result: Result.fail(
          new RejectedCompletion({
            failure: decided.picked.failure.failure,
            result: completion.success.result,
            outcomes: decided.outcomes,
          }),
        ),
        picked: Option.none<PickedOutcome>(),
      };
    }
    const { name, outcome, by } = decided.picked.success;
    yield* Effect.logInfo("The Attempt's report picked an outcome of the Loop", {
      ...fields,
      outcome: name,
      by,
    });
    return {
      result: Result.succeed(
        StepResult.make({ ...completion.success.result, outcome: Option.some(name) }),
      ),
      picked: Option.some<PickedOutcome>({
        name,
        change: outcomeLabelChange(outcome),
        outcomes: decided.outcomes,
      }),
    };
  });
