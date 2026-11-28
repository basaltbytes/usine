import { assert, describe, it } from "@effect/vitest";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { WorkerName } from "@usine/core/worker";
import { DateTime, Deferred, Effect, Fiber, Layer, Option } from "effect";
import { AttemptRuntime } from "../src/attempt-runtime.ts";
import { AttemptJournal } from "../src/coordinator/journal.ts";
import { layer as coordinatorLayer } from "../src/coordinator/runtime.ts";
import { WakeUp } from "../src/coordinator/wake-up.ts";
import { stubChildBackendLayer, StubChildren } from "../src/testing.ts";
import {
  attemptRequest,
  recordingSink,
  sqliteJournal,
  temporaryDatabase,
  trace,
} from "./support.ts";

/** The coordinator with stub children on `journal`. Each layer built is one orchestrator process. */
const coordinator = (journal: Layer.Layer<AttemptJournal>) =>
  coordinatorLayer.pipe(
    Layer.provide(WakeUp.rules),
    Layer.provideMerge(journal),
    Layer.provideMerge(stubChildBackendLayer),
  );

/** Holds each `open` of `journal` until `release` completes, after completing `opening`. */
const holdingOpen =
  (opening: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  (journal: Layer.Layer<AttemptJournal>) =>
    Layer.effect(
      AttemptJournal,
      Effect.gen(function* () {
        const inner = yield* AttemptJournal;
        return AttemptJournal.of({
          ...inner,
          open: (request) =>
            Deferred.succeed(opening, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(inner.open(request)),
            ),
        });
      }),
    ).pipe(Layer.provide(journal));

const unresponsive = (reason: string) =>
  AttemptChannel.WorkerUnresponsive.make({
    worker: WorkerName.make("local"),
    lastAnsweredAt: DateTime.makeUnsafe("2026-11-11T08:59:00Z"),
    reason,
  });

describe("event-driven coordinator Worker notices", () => {
  it.live("gives a Worker notice that came before execute to the Attempt's coordinator", () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = attemptRequest("notice/early");
      const recording = recordingSink();
      const attachedBeforeExecute = yield* Effect.gen(function* () {
        const attempts = yield* AttemptRuntime;
        const attached = yield* Effect.forkChild(attempts.attached(request.spec.attemptId));
        yield* attempts.notify(request.spec.attemptId, unresponsive("probe timed out"));
        const execution = yield* Effect.forkChild(attempts.execute(request, recording.sink));
        const child = yield* (yield* StubChildren).next;
        const attachedExit = yield* Fiber.join(attached).pipe(Effect.timeoutOption("1 second"));
        yield* child.reply("Done.");
        yield* Fiber.join(execution);
        return attachedExit;
      }).pipe(Effect.provide(coordinator(sqliteJournal(database))));

      assert.isTrue(Option.isSome(attachedBeforeExecute));
      assert.deepStrictEqual(trace(recording.outbound()).slice(0, 2), [
        "Started",
        "WorkerUnresponsive",
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("relays a Worker notice that arrives while the coordinator opens the Attempt", () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = attemptRequest("notice/opening");
      const recording = recordingSink();
      const opening = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const attempts = yield* AttemptRuntime;
        const execution = yield* Effect.forkChild(attempts.execute(request, recording.sink));
        yield* Deferred.await(opening);
        yield* attempts.notify(request.spec.attemptId, unresponsive("while opening"));
        yield* Deferred.succeed(release, undefined);
        const child = yield* (yield* StubChildren).next;
        yield* child.reply("Done.");
        yield* Fiber.join(execution);
      }).pipe(
        Effect.provide(coordinator(sqliteJournal(database).pipe(holdingOpen(opening, release)))),
      );

      assert.deepStrictEqual(trace(recording.outbound()).slice(0, 2), [
        "Started",
        "WorkerUnresponsive",
      ]);
    }).pipe(Effect.scoped),
  );
});
