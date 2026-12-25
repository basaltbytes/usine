import { assert, describe, it } from "@effect/vitest";
import { InfraFailure } from "@usine/core/attempt/failure";
import { IssueNumber } from "@usine/core/item";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import { Duration, Effect, Option, Schema } from "effect";

import { StoredRequest } from "../../src/attempt-runtime.ts";
import { AttemptJournal } from "../../src/coordinator/journal.ts";
import { attemptRequest } from "../support.ts";
import type { JournalAdapter, JournalFixture } from "./adapter.ts";

const storedRequest = (attemptId: string) => {
  const { spec, worker, cwd } = attemptRequest(attemptId);
  return StoredRequest.make({ spec, worker, cwd });
};

const using = <A, E>(fixture: JournalFixture, work: Effect.Effect<A, E, AttemptJournal>) =>
  work.pipe(Effect.provide(fixture.open));
const journal = Effect.service(AttemptJournal);

/** Registers the contract of what harvesting a finished Attempt stores, for `adapter`. */
export const harvestedOutcomeContract = (adapter: JournalAdapter) =>
  describe(`${adapter.name} attempt journal harvested outcomes`, () => {
    it.effect("keeps a failure recorded as the harvested outcome across a reopen", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const request = storedRequest("attempt-harvest-failure");
        const attemptId = request.spec.attemptId;
        const failure = InfraFailure.make({
          message: "The agent session ended without pushing its branch.",
          cause: "branch issue-42 isn't on origin",
          reportedIssues: Option.some([IssueNumber.make(7)]),
          branchUnpushed: true,
        });
        yield* using(
          fixture,
          Effect.gen(function* () {
            const store = yield* journal;
            yield* store.open(request);
            yield* store.recordResult(attemptId, failure);
          }),
        );
        const reopened = yield* using(
          fixture,
          journal.pipe(Effect.flatMap((journal) => journal.load(attemptId))),
        );
        const recorded = Option.flatMap(reopened, ({ result }) => result);
        assert(Option.isSome(recorded) && Schema.is(InfraFailure)(recorded.value));
        const { message, cause, reportedIssues, branchUnpushed } = recorded.value;
        assert.deepStrictEqual(
          { message, cause, reportedIssues, branchUnpushed },
          {
            message: failure.message,
            cause: failure.cause,
            reportedIssues: failure.reportedIssues,
            branchUnpushed: true,
          },
        );
      }).pipe(Effect.scoped),
    );

    it.effect("records the result and keeps the longest unsupervised time across a reopen", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const request = storedRequest("attempt-result");
        const attemptId = request.spec.attemptId;
        const result = StepCompletion.fromResult(
          StepResult.make({ message: "Opened #1.", facts: [] }),
        );
        yield* using(
          fixture,
          Effect.gen(function* () {
            const store = yield* journal;
            yield* store.open(request);
            yield* store.recordUnsupervised(attemptId, Duration.minutes(5));
            yield* store.recordUnsupervised(attemptId, Duration.minutes(2));
            yield* store.recordResult(attemptId, result);
          }),
        );
        const reopened = yield* using(
          fixture,
          journal.pipe(Effect.flatMap((journal) => journal.load(attemptId))),
        );

        assert.deepStrictEqual(
          Option.map(reopened, ({ result, unsupervised }) => ({ result, unsupervised })),
          Option.some({
            result: Option.some(result),
            unsupervised: Option.some(Duration.minutes(5)),
          }),
        );
      }).pipe(Effect.scoped),
    );
  });
