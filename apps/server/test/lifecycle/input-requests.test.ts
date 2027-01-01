// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Option } from "effect";
import { createServer } from "node:net";
import { instanceFiles } from "../../src/instance/record.ts";
import { probeInstance } from "../../src/instance/state.ts";
import { readUnfinished } from "../../src/instance/unfinished.ts";
import { freePort } from "../support/port.ts";
import {
  CLI,
  FIXTURE,
  handingOver,
  instanceFolder,
  registerLifecycleCleanup,
  SCENARIO_TIMEOUT_MS,
  services,
  started,
  startWithInput,
} from "./support.ts";

registerLifecycleCleanup();

describe("stop requests on standard input", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.live("hands over on the first request, and skips the rest on the second", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const files = yield* FileSystem.FileSystem;
      const handover = `${directory}/fixture-handover`;
      yield* files.writeFileString(handover, "never");
      const port = yield* freePort;
      const server = yield* startWithInput(directory, FIXTURE, ["--port", String(port)]);
      yield* started(directory, server);
      yield* server.write("something else\n");
      yield* server.write("stop\n");
      yield* handingOver(directory);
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
      yield* started(directory, server);
      yield* server.write("stop\n");
      yield* handingOver(directory);
      yield* files.remove(handover);
      yield* server.exited;
    }).pipe(Effect.provide(services)),
  );

  it.live.each([
    { title: "stops the running CLI on a request", requests: undefined, stops: true },
    { title: "ignores the input of a CLI that wasn't told to read it", requests: {}, stops: false },
    {
      title: "ignores the input of a CLI that was told to read something else",
      requests: { USINE_STOP_REQUESTS: "other" },
      stops: false,
    },
    {
      title: "ignores the input of a CLI whose variable is empty",
      requests: { USINE_STOP_REQUESTS: "" },
      stops: false,
    },
  ])("$title", ({ requests, stops }) =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const port = yield* freePort;
      const args = ["--port", String(port), "--no-web", "--allow-volatile-instance"];
      const server = yield* startWithInput(directory, CLI, args, requests);
      yield* started(directory, server);
      yield* server.write("stop\n");
      if (stops) {
        const code = yield* server.exited;
        assert.strictEqual(code, 130);
        // A server that is killed leaves no count.
        const count = yield* readUnfinished(instanceFiles(directory), server.pid);
        assert.deepStrictEqual(count, Option.some([]));
        return;
      }
      yield* Effect.sleep("2 seconds");
      assert.isTrue(server.isAlive());
      const state = yield* probeInstance(directory);
      assert(state._tag === "Running");
      assert.isUndefined(state.record.stoppingSince);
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
