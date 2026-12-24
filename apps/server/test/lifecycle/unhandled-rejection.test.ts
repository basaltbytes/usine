// @module-tag timing
import { Duration, Effect, Option, Schedule } from "effect";
// The synchronous fixture filesystem has no Effect FileSystem equivalent.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { readFileSync } from "node:fs";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type InstanceDirectory } from "@usine/core/instance";
import { HttpClient } from "effect/http";
import { assert, describe, it } from "@effect/vitest";
import { type Port, SERVER_HOST } from "../../src/cli.ts";
import { startDetached } from "../../src/detach.ts";
import { InstanceLaunch, instanceFiles } from "../../src/instance/record.ts";
import { stop } from "../../src/stop.ts";
import {
  alive,
  instanceFolder,
  options,
  pids,
  registerLifecycleCleanup,
  run,
  SCENARIO_TIMEOUT_MS,
  services,
} from "./support.ts";
import { freePort } from "../support/port.ts";

registerLifecycleCleanup();

const CLI = fileURLToPath(new URL("../../src/main.ts", import.meta.url));
const STRAY_REJECTION = pathToFileURL(
  fileURLToPath(new URL("../fixtures/stray-rejection.mjs", import.meta.url)),
).href;
const LOGGED = "A promise was rejected without a handler; the server keeps running";

/** Returns the status of `GET path` on `port` with the instance's admin token. */
const statusOf = (directory: InstanceDirectory, port: Port, path: string) =>
  Effect.flatMap(HttpClient.HttpClient, (client) =>
    client.get(`http://${SERVER_HOST}:${port}${path}`, {
      headers: {
        authorization: `Bearer ${readFileSync(join(directory, ".usine/admin-token"), "utf8").trim()}`,
      },
    }),
  ).pipe(Effect.map(({ status }) => status));

describe("usine up", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  // The rejection happens in a child process: vitest fails the run on an unhandled rejection in
  // its own process, whatever other listeners do with it.
  it.live("logs a promise rejected without a handler and keeps answering requests", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const log = instanceFiles(directory).log;
      const launch = InstanceLaunch.make({
        node: process.execPath,
        nodeOptions: ["--experimental-strip-types", "--no-warnings", "--import", STRAY_REJECTION],
        script: CLI,
        port: yield* freePort,
        origin: Option.none(),
        logLevel: "Info",
        allowVolatileInstance: true,
      });
      const { pid, port } = yield* run(startDetached(directory, launch, Duration.seconds(30)));
      pids.add(pid);
      const before = yield* run(statusOf(directory, port, "/api/setup"));
      assert.strictEqual(before, 200);

      process.kill(pid, "SIGUSR2");
      // Without the listener, Node ends the process on the rejection instead of logging it.
      const text = yield* Effect.sync(() => readFileSync(log, "utf8")).pipe(
        Effect.repeat({
          until: (current) => current.includes(LOGGED) || !alive(pid),
          schedule: Schedule.spaced("50 millis"),
        }),
        Effect.timeout(Duration.seconds(20)),
      );
      assert.isTrue(alive(pid), `usine up ended on the rejection:\n${text}`);
      assert.include(text, LOGGED);
      assert.include(text, "stray plugin promise");

      const after = yield* run(
        Effect.all([
          statusOf(directory, port, "/api/version"),
          statusOf(directory, port, "/api/setup"),
        ]),
      );
      assert.deepStrictEqual(after, [200, 200]);
      yield* stop(directory, options(20)).pipe(Effect.provide(services));
    }),
  );
});
