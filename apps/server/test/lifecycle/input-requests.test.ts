// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import type { InstanceDirectory } from "@usine/core/instance";
import { Effect, FileSystem, Schedule } from "effect";
import { createServer } from "node:net";
import { probeInstance } from "../../src/instance/state.ts";
import { freePort } from "../support/port.ts";
import {
  CLI,
  FIXTURE,
  instanceFolder,
  registerLifecycleCleanup,
  SCENARIO_TIMEOUT_MS,
  services,
  startWithInput,
} from "./support.ts";

registerLifecycleCleanup();

/** Waits until the instance runs, and says whether it recorded a stop request. */
const running = (directory: InstanceDirectory, stopping: boolean) =>
  probeInstance(directory).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "20 seconds" })),
      until: (state) =>
        state._tag === "Running" && (state.record.stoppingSince !== undefined) === stopping,
    }),
    Effect.provide(services),
    Effect.map((state) => state._tag === "Running" && state.record.stoppingSince !== undefined),
  );

describe("stop requests on standard input", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.live("hands over on the first request, and skips the rest on the second", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const files = yield* FileSystem.FileSystem;
      const handover = `${directory}/fixture-handover`;
      yield* files.writeFileString(handover, "never");
      const port = yield* freePort;
      const server = yield* startWithInput(directory, FIXTURE, ["--port", String(port)]);
      yield* running(directory, false);
      yield* server.write("something else\n");
      yield* server.write("stop\n");
      const recorded = yield* running(directory, true);
      assert.isTrue(recorded, "the parent can read that the request arrived");
      yield* Effect.sleep("500 millis");
      assert.isTrue(server.isAlive(), "the server waits for its handover");
      yield* server.write("stop\n");
      const code = yield* server.exited;
      assert.strictEqual(code, 130);
    }).pipe(Effect.provide(services)),
  );

  it.live("finishes the handover that one request started", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const files = yield* FileSystem.FileSystem;
      const handover = `${directory}/fixture-handover`;
      yield* files.writeFileString(handover, "never");
      const port = yield* freePort;
      const server = yield* startWithInput(directory, FIXTURE, ["--port", String(port)]);
      yield* running(directory, false);
      yield* server.write("stop\n");
      yield* running(directory, true);
      yield* files.remove(handover);
      yield* server.exited;
    }).pipe(Effect.provide(services)),
  );

  it.live("lets a server exit whose startup failed while the parent keeps the pipe open", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const port = yield* freePort;
      yield* Effect.acquireRelease(
        Effect.callback<ReturnType<typeof createServer>>((resume) => {
          const taken = createServer();
          taken.listen(port, "127.0.0.1", () => resume(Effect.succeed(taken)));
        }),
        (taken) => Effect.sync(() => taken.close()),
      );
      const server = yield* startWithInput(directory, CLI, [
        "--port",
        String(port),
        "--no-web",
        "--allow-volatile-instance",
      ]);
      const code = yield* server.exited;
      assert.strictEqual(code, 1);
    }).pipe(Effect.scoped),
  );
});
