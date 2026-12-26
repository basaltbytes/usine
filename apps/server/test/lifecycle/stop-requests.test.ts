// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import type { InstanceDirectory } from "@usine/core/instance";
import { Deferred, Effect, Schedule } from "effect";
// The test writes to the standard input of a native process.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn } from "node:child_process";
// The synchronous fixture filesystem has no Effect FileSystem equivalent.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { probeInstance } from "../../src/instance/state.ts";
import { freePort } from "../support/port.ts";
import {
  CLI,
  FIXTURE,
  instanceFolder,
  pids,
  registerLifecycleCleanup,
  SCENARIO_TIMEOUT_MS,
  services,
} from "./support.ts";

registerLifecycleCleanup();

/** Starts `script` as the desktop app does on Windows: with a pipe that takes its stop requests. */
const startWithInput = Effect.fn("test.startWithInput")(function* (
  directory: InstanceDirectory,
  script: string,
  args: ReadonlyArray<string>,
) {
  const exited = yield* Deferred.make<number | null>();
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", script, "up", ...args],
    {
      cwd: directory,
      env: { ...process.env, USINE_STOP_REQUESTS: "stdin" },
      stdio: ["pipe", "ignore", "ignore"],
    },
  );
  if (child.pid !== undefined) pids.add(child.pid);
  child.on("exit", (code) => Deferred.doneUnsafe(exited, Effect.succeed(code)));
  return {
    write: (text: string) => Effect.sync(() => child.stdin.write(text)),
    exited: Deferred.await(exited).pipe(Effect.timeout("20 seconds")),
    isAlive: () => child.exitCode === null,
  };
});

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
      const handover = join(directory, "fixture-handover");
      writeFileSync(handover, "never");
      const port = yield* freePort;
      const server = yield* startWithInput(directory, FIXTURE, ["--port", String(port)]);
      yield* running(directory, false);
      yield* server.write("something else\n");
      yield* server.write("stop\n");
      const recorded = yield* running(directory, true);
      assert.isTrue(recorded, "the parent can read that the request arrived");
      yield* Effect.sleep("500 millis");
      assert.isTrue(server.isAlive(), "the server waits for its handover");
      assert.isTrue(existsSync(handover));
      yield* server.write("stop\n");
      const code = yield* server.exited;
      assert.strictEqual(code, 130);
    }),
  );

  it.live("finishes the handover that one request started", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const handover = join(directory, "fixture-handover");
      writeFileSync(handover, "never");
      const port = yield* freePort;
      const server = yield* startWithInput(directory, FIXTURE, ["--port", String(port)]);
      yield* running(directory, false);
      yield* server.write("stop\n");
      yield* running(directory, true);
      rmSync(handover);
      yield* server.exited;
    }),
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
