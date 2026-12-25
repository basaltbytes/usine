import { assert, it } from "@effect/vitest";
import { HarnessRefusedError, SessionOperationError } from "@usine/agents/runtime";
import { AgentFailure } from "@usine/core/attempt/failure";
import { Effect, Fiber, Option } from "effect";
import type { StubChild } from "../src/testing.ts";
import { coordinated, coordinator, orchestrator } from "./coordinator-support.ts";
import { recordingSink, sqliteJournal, temporaryDatabase } from "./support.ts";

it.live("fails with the harness's message when the harness rejects the session's effort", () =>
  Effect.gen(function* () {
    const database = yield* temporaryDatabase;
    const process = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
    const message = "Unsupported value: 'persistent' is not supported with this model.";
    const rejections = {
      turn: (child: StubChild) => child.fail(message),
      request: (child: StubChild) =>
        child.refuse(
          HarnessRefusedError.make({
            sessionId: Option.some(child.request.session.id),
            message,
            cause: SessionOperationError.make({
              operation: "launch",
              sessionId: Option.some(child.request.session.id),
              message: `OpenCode refused POST /api/session (status 400: ${message})`,
              cause: new Error("status 400"),
            }),
          }),
        ),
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
