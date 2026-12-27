import { assert, describe, it } from "@effect/vitest";
import type { AttemptId } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { InfraFailure } from "@usine/core/attempt/failure";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { DateTime, Effect, Option } from "effect";
import { plainRetry } from "../../src/engine/retry.ts";
import { RunStore } from "../../src/store/store.ts";
import { lifecycleSubmission } from "../store/fixtures.ts";
import { type PersistenceAdapter, withPersistence } from "./adapter.ts";

/** Records the first message of the parent task of `attemptId`. */
const sendsFirst = (
  store: RunStore["Service"],
  attemptId: AttemptId,
  payload: AttemptChannel.OutboundPayload,
) =>
  store.appendTranscript(
    "outbound",
    AttemptChannel.OutboundEnvelope.make({
      version: AttemptChannel.PROTOCOL_VERSION,
      attemptId,
      sequence: AttemptChannel.Sequence.make(1),
      sentAt: DateTime.makeUnsafe("2026-08-24T12:00:00Z"),
      payload,
    }),
  );
const agentStarts = (store: RunStore["Service"], attemptId: AttemptId) =>
  sendsFirst(store, attemptId, AttemptChannel.Started.make({}));

export const interruptedAttemptsContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} RunStore contract for interrupted Attempts`, () => {
    it.live(
      "caps Attempts interrupted after their agent started, and cancels an operator retry before another Attempt starts",
      () =>
        withPersistence(
          adapter,
          Effect.gen(function* () {
            const store = yield* RunStore;
            const runId = RunId.make("interrupted-cap");
            yield* store.recordAndClaim(lifecycleSubmission, runId);
            for (let number = 1; number <= 3; number += 1) {
              const started = yield* store.beginAttempt(
                runId,
                WorkerName.make("local"),
                "local",
                Option.none(),
              );
              assert(started._tag === "AttemptStarted");
              assert.strictEqual(started.execution.attempt.number, number);
              yield* agentStarts(store, started.execution.attempt.id);
            }
            const exhausted = yield* store.beginAttempt(
              runId,
              WorkerName.make("local"),
              "local",
              Option.none(),
            );
            assert.strictEqual(exhausted._tag, "AttemptRecoveryFailed");
            const failed = yield* store.snapshot(runId);
            assert.strictEqual(failed.run.state._tag, "Failed");
            assert.strictEqual(failed.attempts.length, 3);
            for (const attempt of failed.attempts) {
              assert(Option.isSome(attempt.outcome) && attempt.outcome.value._tag === "Failed");
              assert.strictEqual(attempt.outcome.value.failure._tag, "InfraFailure");
            }
            yield* store.retry(runId, plainRetry, Option.none());
            const canceled = yield* store.cancel(runId);
            assert(canceled._tag === "Canceled" && Option.isNone(canceled.openAttempt));
            assert.strictEqual(
              (yield* store.beginAttempt(runId, WorkerName.make("local"), "local", Option.none()))
                ._tag,
              "RunClosed",
            );
            assert.deepStrictEqual((yield* store.snapshot(runId)).attempts, failed.attempts);
          }),
        ),
    );
    it.live(
      "doesn't count Attempts that a restart cut before their agent started, also while the Run holds",
      () =>
        withPersistence(
          adapter,
          Effect.gen(function* () {
            const store = yield* RunStore;
            const runId = RunId.make("cut-preparation");
            yield* store.recordAndClaim(lifecycleSubmission, runId);
            const begin = Effect.gen(function* () {
              const started = yield* store.beginAttempt(
                runId,
                WorkerName.make("local"),
                "local",
                Option.none(),
              );
              assert(started._tag === "AttemptStarted");
              return started;
            });
            const first = yield* begin;
            for (let restart = 1; restart <= 2; restart += 1) yield* begin;
            // A paused Loop closes the cut Attempt without starting the next one.
            for (let restart = 1; restart <= 3; restart += 1) {
              const cut = yield* begin;
              assert.strictEqual(cut.startEffectsOwner, first.execution.attempt.id);
              const decision = yield* store.interruptAttempt(runId, cut.execution.attempt.id);
              assert.strictEqual(decision, "RetryAttempt");
            }
            let owner = Option.some(first.execution.attempt.id);
            for (const expected of ["RetryAttempt", "RetryAttempt", "RunFailed"] as const) {
              const next = yield* begin;
              // An Attempt after one whose agent started has start effects of its own.
              const attemptId = next.execution.attempt.id;
              assert.strictEqual(
                next.startEffectsOwner,
                Option.getOrElse(owner, () => attemptId),
              );
              owner = Option.none();
              yield* agentStarts(store, attemptId);
              const decision = yield* store.interruptAttempt(runId, attemptId);
              assert.strictEqual(decision, expected);
            }
          }),
        ),
    );
    const unprepared = AttemptChannel.Failed.make({
      failure: InfraFailure.make({ message: "No machine", cause: "test" }),
    });
    // The first message of the parent task of each Attempt, if it sent one.
    const transcripts: ReadonlyArray<{
      readonly name: string;
      readonly first: ReadonlyArray<AttemptChannel.OutboundPayload | undefined>;
    }> = [
      {
        name: "the agent of an earlier Attempt started",
        first: [AttemptChannel.Started.make({}), undefined, undefined],
      },
      {
        name: "each preparation reported its failure",
        first: [unprepared, unprepared, unprepared],
      },
    ];
    it.live.each(transcripts)("doesn't count Attempts that a restart cut when $name", ({ first }) =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const runId = RunId.make("cut-transcripts");
          yield* store.recordAndClaim(lifecycleSubmission, runId);
          const begin = store.beginAttempt(runId, WorkerName.make("local"), "local", Option.none());
          for (const payload of first) {
            const started = yield* begin;
            assert(started._tag === "AttemptStarted");
            if (payload !== undefined)
              yield* sendsFirst(store, started.execution.attempt.id, payload);
          }
          const fourth = yield* begin;
          assert.strictEqual(fourth._tag, "AttemptStarted");
        }),
      ),
    );
  });
};
