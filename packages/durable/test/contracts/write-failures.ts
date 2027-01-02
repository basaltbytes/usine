import { assert, describe, it } from "@effect/vitest";
import { AgentSessionId, ChildSessionCount } from "@usine/core/agent/session";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { Effect, Option } from "effect";

import {
  EncodedIntervention,
  QueuedInput,
  Supervision,
  ToolStarted,
} from "../../src/coordinator/journal.ts";
import {
  type FailingJournalFixture,
  type JournalAdapter,
  journal,
  storedRequest,
  using,
} from "./adapter.ts";
import { delegate, envelope, revision, step } from "./records.ts";

/** Registers the atomicity contract for an adapter that can fail a write mid-transaction. */
export const attemptJournalWriteFailureContract = (
  adapter: JournalAdapter<FailingJournalFixture>,
) =>
  describe(`${adapter.name} attempt journal write failures`, () => {
    it.effect("leaves no partial transition after a write fails", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const request = storedRequest("attempt-write-failure");
        const attemptId = request.spec.attemptId;
        const opened = yield* using(
          fixture,
          journal.pipe(Effect.flatMap((journal) => journal.open(request))),
        );
        const restore = yield* fixture.rejectOutboxInsert;
        const failed = yield* using(
          fixture,
          journal.pipe(
            Effect.flatMap((journal) =>
              journal.transition(
                attemptId,
                revision(0),
                step("AttemptStarted", {
                  intents: [delegate(1)],
                  outbound: [envelope(attemptId, 1)],
                }),
              ),
            ),
            Effect.flip,
          ),
        );
        const unchanged = yield* using(
          fixture,
          journal.pipe(Effect.flatMap((journal) => journal.load(attemptId))),
        );
        yield* restore;
        const retried = yield* using(
          fixture,
          journal.pipe(
            Effect.flatMap((journal) =>
              journal.transition(
                attemptId,
                revision(0),
                step("AttemptStarted", {
                  intents: [delegate(1)],
                  outbound: [envelope(attemptId, 1)],
                }),
              ),
            ),
          ),
        );

        assert.strictEqual(failed._tag, "JournalError");
        assert.deepStrictEqual(unchanged, Option.some(opened));
        assert.strictEqual(retried.revision, 1);
        assert.strictEqual(retried.delegations.length, 1);
        assert.strictEqual(retried.outbox.length, 1);
      }).pipe(Effect.scoped),
    );

    it.effect("leaves a delegation's progress unchanged when its envelopes fail to reserve", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const request = storedRequest("attempt-progress-write-failure");
        const attemptId = request.spec.attemptId;
        const first = ChildSessionCount.make(1);
        const started = yield* using(
          fixture,
          Effect.gen(function* () {
            const store = yield* journal;
            yield* store.open(request);
            yield* store.transition(
              attemptId,
              revision(0),
              step("AttemptStarted", { intents: [delegate(1)] }),
            );
            yield* store.startDelegation(attemptId, first);
            return yield* store.load(attemptId);
          }),
        );
        const restore = yield* fixture.rejectOutboxInsert;
        const failed = yield* using(
          fixture,
          journal.pipe(
            Effect.flatMap((store) =>
              store.reserveWithProgress(
                attemptId,
                [envelope(attemptId, 1)],
                first,
                ToolStarted.make({ callId: "call-1", tool: "bash" }),
              ),
            ),
            Effect.flip,
          ),
        );
        const unchanged = yield* using(
          fixture,
          journal.pipe(Effect.flatMap((store) => store.load(attemptId))),
        );
        yield* restore;

        assert.strictEqual(failed._tag, "JournalError");
        assert.deepStrictEqual(unchanged, started);
      }).pipe(Effect.scoped),
    );

    // Catches a restart that finds the end of a Hold without the message that ended it.
    it.effect("keeps a Hold when the input that ends it fails to store", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const request = storedRequest("attempt-input-write-failure");
        const attemptId = request.spec.attemptId;
        const sessionId = AgentSessionId.make(`${attemptId}/child/1`);
        const held = Supervision.make({ sessionId, held: true, paused: false });
        const { failed, after } = yield* using(
          fixture,
          Effect.gen(function* () {
            const store = yield* journal;
            yield* store.open(request);
            yield* store.supervise(attemptId, held);
            yield* fixture.rejectInputInsert;
            const failed = yield* store
              .queueInput(
                attemptId,
                QueuedInput.make({
                  inputSequence: AttemptChannel.Sequence.make(1),
                  sessionId,
                  intervention: EncodedIntervention.make({}),
                }),
                Supervision.make({ sessionId, held: false, paused: false }),
              )
              .pipe(Effect.flip);
            return { failed, after: yield* store.load(attemptId) };
          }),
        );

        assert.strictEqual(failed._tag, "JournalError");
        assert.deepStrictEqual(
          Option.map(after, ({ supervision }) => supervision),
          Option.some([held]),
        );
      }).pipe(Effect.scoped),
    );
  });
