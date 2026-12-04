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
import { CommitSha } from "@usine/core/repository";
import { type StepCompletion, StepResult } from "@usine/core/step/result";
import { Array as Arr, Effect, Option, Result, Schema } from "effect";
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
 * marker unless `markerRequired`. Without a marker, or with a name the Loop doesn't declare, no
 * outcome is picked: usine applies no default and doesn't guess.
 */
export const decideOutcome = (
  outcomes: LoopOutcomes,
  report: string,
  markerRequired = false,
): Option.Option<OutcomeDecision> => {
  const names = outcomeNames(outcomes);
  if (!Arr.isReadonlyArrayNonEmpty(names)) return Option.none();
  const outcomeOf = (name: OutcomeName) => outcomes[name];
  const [first] = names;
  const only = outcomeOf(first);
  if (names.length === 1 && only !== undefined && !markerRequired)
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

const decodeStartingHead = Schema.decodeUnknownOption(Schema.Struct({ headRefOid: CommitSha }));

/**
 * Returns the head of the pull request that started the Run, from its trigger `payload`, or `None`
 * for a Run that a pull request didn't start.
 */
const startingHead = (payload: Schema.Json): Option.Option<CommitSha> =>
  Option.map(decodeStartingHead(payload), ({ headRefOid }) => headRefOid);

/**
 * Returns the head that `result` ended at: the head of the pull request that harvesting verified,
 * or else the checkout's HEAD that the failed verification read. `None` when neither is known.
 */
const endingHead = (result: StepResult): Option.Option<CommitSha> => {
  const verified = result.facts.find(
    (fact) => fact._tag === "PullRequest" && Option.isSome(fact.head),
  );
  if (verified?._tag === "PullRequest") return verified.head;
  return Option.flatMap(result.unverifiedHandoff, (reason) =>
    reason._tag === "PullRequestNotFound" || reason._tag === "BranchNotAtHead"
      ? Option.some(reason.head)
      : Option.none(),
  );
};

/**
 * Returns the effect that returns the result to record for an Attempt and the outcome of a
 * successful report, which `loopLabels.finish` applies. For a Loop that declares outcomes in its
 * current definition, a report without a declared outcome becomes a failure that keeps the report
 * and offers the outcomes to the operator.
 *
 * On a Loop with a CI policy, CI decides the Run unless the Attempt left the head of the pull
 * request that started the Run unmoved: then the report must name a declared outcome, even for a
 * Loop with one outcome, and the result fails without one. An outcome marker on a report that
 * pushed a new head, or that a pull request didn't start, is ignored.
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
    const report = completion.success.result;
    const run = { runId: attempt.runId, attemptId: attempt.id, loop: submission.loop };
    const unmoved = Option.filter(
      startingHead(submission.event.payload),
      (start) => Option.isSome(submission.ciPolicy) && Option.contains(endingHead(report), start),
    );
    if (Option.isSome(submission.ciPolicy) && Option.isNone(unmoved)) {
      const marked = markedOutcome(report.message);
      if (Option.isSome(marked))
        yield* Effect.logInfo(
          "Ignored the report's outcome marker: the Attempt pushed a new head, so CI decides the Run",
          { ...run, outcome: marked.value, head: Option.getOrNull(endingHead(report)) },
        );
      return unpicked;
    }
    // The prefix of the failure of an Attempt that left the head unmoved without an outcome.
    const noCommit = Option.map(
      unmoved,
      (head) =>
        `The attempt pushed no commit: the pull request's head is still ${head}, so no CI wait started.`,
    );
    if (Option.isSome(unmoved))
      yield* Effect.logInfo(
        "The Attempt left the pull request's head unmoved; no CI wait starts, and the report's outcome decides the Run",
        { ...run, head: unmoved.value },
      );
    const declared = yield* labelWriter.outcomes(submission.loop);
    if (Option.isNone(declared)) {
      if (Option.isNone(noCommit)) return unpicked;
      yield* Effect.logWarning(
        "The Attempt fails: it pushed no commit, and the Loop declares no outcome to end the Run with",
        run,
      );
      return {
        result: Result.fail(
          AgentFailure.make({
            message: `${noCommit.value} The loop declares no outcome that could end the run without CI.`,
          }),
        ),
        picked: Option.none<PickedOutcome>(),
      };
    }
    const decision = decideOutcome(declared.value, report.message, Option.isSome(noCommit));
    if (Option.isNone(decision)) return unpicked;
    const decided = decision.value;
    const fields = { ...run, outcomes: decided.outcomes };
    if (Result.isFailure(decided.picked)) {
      yield* Effect.logWarning(
        "The Attempt fails: its report names no outcome of the Loop; the operator can pick one",
        { ...fields, reason: decided.picked.failure.reason },
      );
      const { message } = decided.picked.failure.failure;
      return {
        result: Result.fail(
          new RejectedCompletion({
            failure: AgentFailure.make({
              message: Option.match(noCommit, {
                onNone: () => message,
                onSome: (prefix) => `${prefix} ${message}`,
              }),
            }),
            result: report,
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
      result: Result.succeed(StepResult.make({ ...report, outcome: Option.some(name) })),
      picked: Option.some<PickedOutcome>({
        name,
        change: outcomeLabelChange(outcome),
        outcomes: decided.outcomes,
      }),
    };
  });
