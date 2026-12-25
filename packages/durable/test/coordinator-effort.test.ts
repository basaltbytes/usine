import { assert, it } from "@effect/vitest";
import {
  type ChildRequest,
  HarnessRefusedError,
  SessionOperationError,
} from "@usine/agents/runtime";
import { AgentFailure } from "@usine/core/attempt/failure";
import { Deferred, Effect, Fiber, Option } from "effect";
import type { StubChild } from "../src/testing.ts";
import {
  coordinated,
  coordinator,
  coordinatorOver,
  launchingAfter,
  nativeSession,
  orchestrator,
} from "./coordinator-support.ts";
import { recordingSink, sqliteJournal, temporaryDatabase } from "./support.ts";

const message = "Unsupported value: 'persistent' is not supported with this model.";

/** The refusal of the first request of `child`'s session. */
const refusalOf = (child: ChildRequest) =>
  HarnessRefusedError.make({
    sessionId: Option.some(child.session.id),
    message,
    cause: SessionOperationError.make({
      operation: "launch",
      sessionId: Option.some(child.session.id),
      message: `OpenCode refused POST /api/session (status 400: ${message})`,
      cause: new Error("status 400"),
    }),
  });

it.live("fails with the harness's message when the harness rejects the session's effort", () =>
  Effect.gen(function* () {
    const database = yield* temporaryDatabase;
    const process = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
    const rejections = {
      turn: (child: StubChild) => child.fail(message),
      request: (child: StubChild) => child.refuse(refusalOf(child.request)),
    };
    for (const [name, reject] of Object.entries(rejections)) {
      const request = coordinated(`coordinator/fails/effort/${name}`);
      const execution = yield* process.execute(request, recordingSink().sink);
      const child = yield* process.nextChild;
      yield* reject(child);
      const failure = yield* Fiber.join(execution).pipe(Effect.flip);
      assert.deepStrictEqual(failure, AgentFailure.make({ message }), name);
    }
    yield* process.stop;
  }).pipe(Effect.scoped),
);

// The process stops after the child saved its conversation and before its first turn started.
for (const maxChildren of [1, 2])
  it.live(`fails when the harness refuses a resumed child's effort (budget ${maxChildren})`, () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = coordinated(`coordinator/fails/effort/resumed-${maxChildren}`, maxChildren);
      const recording = recordingSink();
      const saved = yield* Deferred.make<void>();
      const launches: Array<ChildRequest> = [];
      const backend = launchingAfter((child, journal) =>
        Effect.gen(function* () {
          launches.push(child);
          if (Option.isSome(child.resume)) return yield* refusalOf(child);
          yield* journal.started(nativeSession(request));
          yield* Deferred.succeed(saved, undefined);
          return yield* Effect.never;
        }),
      );
      const first = yield* orchestrator(sqliteJournal(database).pipe(coordinatorOver(backend)));
      yield* first.execute(request, recording.sink);
      yield* Deferred.await(saved);
      yield* first.stop;

      const second = yield* orchestrator(sqliteJournal(database).pipe(coordinatorOver(backend)));
      const execution = yield* second.execute(request, recording.sink);
      const failure = yield* Fiber.join(execution).pipe(Effect.flip);
      yield* second.stop;

      assert.deepStrictEqual(failure, AgentFailure.make({ message }));
      assert.deepStrictEqual(
        launches.map(({ resume }) => resume),
        [Option.none(), Option.some(nativeSession(request))],
        "no replacement child starts",
      );
      const failures = recording.outbound().filter(({ payload }) => payload._tag === "Failed");
      assert.lengthOf(failures, 1);
    }).pipe(Effect.scoped),
  );
