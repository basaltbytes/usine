// @module-tag timing
import { NodeFileSystem } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { ConfigurationEntityView } from "@usine/api/configuration";
import { UpgradeView } from "@usine/api/upgrade";
import { jsonKey } from "@usine/core/json-key";
import { Deferred, Effect, Fiber, FileSystem, Layer, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Exercise the built CLI and signal the running server.
import { spawn, spawnSync } from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Startup probes need fresh connections and a socket idle limit.
import { get } from "node:http";
import { createServer } from "node:net";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The child processes use host paths.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { webRequest } from "../../../tooling/test/http.mts";
import { directoryFixture } from "./support/configuration.ts";

const cli = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const run = (directory: string, args: ReadonlyArray<string>, editor = "") =>
  spawnSync(process.execPath, [cli, "config", ...args], {
    cwd: directory,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      EDITOR: editor,
    },
  });

it.live(
  "prints the first revision when the built CLI runs config log in a fresh instance",
  () =>
    Effect.gen(function* () {
      const directory = yield* directoryFixture;
      const result = run(directory, ["log"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/^1\tlocal admin\t/mu);
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { timeout: 30_000 },
);

/** Returns a port on 127.0.0.1 that was free when its reservation closed. */
const reservePort = Effect.gen(function* () {
  const reservation = createServer();
  yield* Effect.callback<void>((resume) => {
    const resolve = (value: void) => resume(Effect.succeed(value));
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const { port } = yield* Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Int }))(
    reservation.address(),
  );
  yield* Effect.callback<void>((resume) => {
    const resolve = (value: void) => resume(Effect.succeed(value));
    const reject = (error: Error) => resume(Effect.die(error));
    reservation.close((error) => (error !== undefined ? reject(error) : resolve()));
  });
  return port;
});

/**
 * Spawns `usine up` on `port` in `directory`. `output` returns the combined output so far. `stop`
 * sends `SIGTERM`, sends `SIGKILL` if the process is still running 5 seconds later, and waits for
 * the exit.
 */
const spawnUp = (directory: string, port: number) =>
  Effect.sync(() => {
    const child = spawn(
      process.execPath,
      [cli, "up", "--port", String(port), "--allow-volatile-instance"],
      {
        cwd: directory,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += String(chunk);
    });
    const exited = (() => {
      const completion = Deferred.makeUnsafe<void>();
      const resolve = (value: void) => {
        Deferred.doneUnsafe(completion, Effect.succeed(value));
      };
      child.once("exit", () => resolve());
      return Deferred.await(completion);
    })();
    const stop = Effect.gen(function* () {
      child.kill("SIGTERM");
      const kill = yield* Effect.sleep(5000).pipe(
        Effect.andThen(Effect.sync(() => child.kill("SIGKILL"))),
        Effect.forkScoped,
      );
      yield* exited;
      yield* Fiber.interrupt(kill);
    });
    return { output: () => output, stop };
  });

const AgentView = Schema.Struct({
  agents: Schema.Array(Schema.Struct({ harness: Schema.String })),
});

it.live(
  "imports at first server start, follows CLI commits, and ignores later file edits",
  () =>
    Effect.gen(function* () {
      const directory = yield* directoryFixture;
      yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.writeFileString(
          join(directory, "usine.yaml"),
          "version: 1\nrepos: [{ name: acme/project }]\n",
        ),
      );
      const authorization = () =>
        Effect.gen(function* () {
          return {
            authorization: `Bearer ${(yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.readFileString(join(directory, ".usine/admin-token")))).trim()}`,
          };
        });
      const port = yield* reservePort;
      const server = yield* spawnUp(directory, port);
      const origin = `http://127.0.0.1:${port}`;
      const harness = () =>
        Effect.gen(function* () {
          const headers = yield* authorization();
          const response = yield* webRequest(`${origin}/api/configuration`, { headers });
          const body = yield* Effect.promise(() => response.json());
          const configuration = yield* Schema.decodeUnknownEffect(AgentView)(body);
          return configuration.agents[0]?.harness;
        });
      const pollContext = yield* Effect.context<FileSystem.FileSystem | HttpClient.HttpClient>();
      // Bounds each request so a request that never gets a response can't use up the whole poll.
      const pollHarness = () =>
        Effect.runPromiseWith(pollContext)(harness().pipe(Effect.timeout("2 seconds")));
      try {
        yield* Effect.promise(() =>
          expect
            .poll(() => pollHarness().catch(() => server.output()), { timeout: 20_000 })
            .toBe("codex"),
        );
        expect(server.output()).not.toContain("/sign-in#link=");
        expect(server.output()).toContain("Run usine sign-in-link");
        expect(run(directory, ["log"]).stdout).toContain("Imported from the instance folder");
        expect(
          (yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
            fileSystem.stat(join(directory, ".usine/admin-token")),
          )).mode & 0o777,
        ).toBe(0o600);
        expect((yield* webRequest(`${origin}/api/configuration`)).status).toBe(401);
        const linkCommand = spawnSync(process.execPath, [cli, "sign-in-link"], {
          cwd: directory,
          encoding: "utf8",
        });
        expect(linkCommand.status, linkCommand.stderr).toBe(0);
        const link = linkCommand.stdout.match(
          /http:\/\/127\.0\.0\.1:\d+\/sign-in#link=([A-Za-z0-9_-]+)/u,
        );
        expect(link).not.toBeNull();
        const consume = () =>
          webRequest(`${origin}/api/auth/link/consume`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: jsonKey({ token: link?.[1] }),
          });
        expect((yield* consume()).status).toBe(200);
        expect((yield* consume()).status).toBe(401);

        const upgrades = () =>
          Effect.gen(function* () {
            const awaited3 = yield* authorization();
            const awaited4 = yield* webRequest(`${origin}/api/upgrade`, { headers: awaited3 });
            const body = yield* Effect.promise(() => awaited4.json());
            return yield* Schema.decodeUnknownEffect(UpgradeView)(body);
          });
        const actual2 = yield* upgrades();
        expect(actual2).toMatchObject({
          channel: "latest",
          mode: "propose",
        });
        const settingsEditor = join(directory, "settings-editor.mjs");
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(
            settingsEditor,
            `import { readFileSync, writeFileSync } from "node:fs";
const file = process.argv[2];
writeFileSync(file, readFileSync(file, "utf8").replace("upgrade_channel: latest", "upgrade_channel: next").replace("upgrade_mode: propose", "upgrade_mode: automatic"));
`,
          ),
        );
        const settingsEdit = run(
          directory,
          ["edit", "settings", "instance"],
          `${process.execPath} ${settingsEditor}`,
        );
        expect(settingsEdit.status, settingsEdit.stderr).toBe(0);
        yield* Effect.promise(() =>
          expect
            .poll(() => Effect.runPromiseWith(pollContext)(upgrades()), { timeout: 10_000 })
            .toMatchObject({
              channel: "next",
              mode: "automatic",
            }),
        );

        const editor = join(directory, "live-editor.mjs");
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(
            editor,
            `import { readFileSync, writeFileSync } from "node:fs";
const file = process.argv[2];
writeFileSync(file, readFileSync(file, "utf8").replace("harness: codex", "harness: claude"));
`,
          ),
        );
        const edit = run(
          directory,
          ["edit", "agent", "developer"],
          `${process.execPath} ${editor}`,
        );
        expect(edit.status, edit.stderr).toBe(0);
        yield* Effect.promise(() => expect.poll(pollHarness, { timeout: 10_000 }).toBe("claude"));
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(join(directory, "usine.yaml"), "invalid"),
        );
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(join(directory, "agents/developer.md"), "invalid"),
        );
        const actual3 = yield* harness();
        expect(actual3).toBe("claude");
        const awaited4 = yield* authorization();
        const awaited5 = yield* webRequest(`${origin}/api/configuration/entities/agent/developer`, {
          headers: awaited4,
        });
        const body = yield* Effect.promise(() => awaited5.json());
        const entity = yield* Schema.decodeUnknownEffect(ConfigurationEntityView)(body);
        const awaited6 = yield* authorization();
        const saved = yield* webRequest(`${origin}/api/configuration/entities/agent/developer`, {
          method: "PUT",
          headers: { Origin: origin, ...awaited6 },
          body: jsonKey({
            expected: entity.number,
            text: entity.text.replace("harness: claude", "harness: codex"),
          }),
        });
        const actual4 = yield* Effect.promise(() => saved.text());
        expect(saved.status, actual4).toBe(200);
        const actual5 = yield* harness();
        expect(actual5).toBe("codex");
      } finally {
        yield* server.stop;
      }
    }).pipe(Effect.provide(Layer.provideMerge(NodeFileSystem.layer, FetchHttpClient.layer))),
  { timeout: 60_000 },
);

/**
 * Sends `GET path` to `port` on a new connection and describes the answer as `path status
 * retry-after`. A refused connection is `refused`; a request without a response within 10 seconds
 * is `path timed out`.
 */
const probe = (port: number, path: string) =>
  Effect.callback<string>((resume) => {
    const answer = (description: string) => resume(Effect.succeed(description));
    const request = get(
      { host: "127.0.0.1", port, path, agent: false, timeout: 10_000 },
      (response) => {
        response.resume();
        answer(`${path} ${response.statusCode} ${response.headers["retry-after"] ?? "-"}`);
      },
    );
    request.on("timeout", () => {
      answer(`${path} timed out`);
      request.destroy();
    });
    request.on("error", (error: Error & { readonly code?: string }) =>
      answer(error.code === "ECONNREFUSED" ? "refused" : `${path} ${error.code ?? error.message}`),
    );
  });

it.live(
  "answers every request in setup mode from the moment the port accepts connections",
  () =>
    Effect.gen(function* () {
      const directory = yield* directoryFixture;
      const port = yield* reservePort;
      const server = yield* spawnUp(directory, port);
      try {
        const probes: Array<Fiber.Fiber<string>> = [];
        let ready = false;
        yield* Effect.gen(function* () {
          while (!ready) {
            for (const path of ["/api/version", "/api/configuration"]) {
              const probing = probe(port, path).pipe(
                Effect.tap((answer) =>
                  Effect.sync(() => {
                    ready ||= answer === "/api/configuration 401 -";
                  }),
                ),
              );
              const fiber = yield* Effect.forkScoped(probing);
              probes.push(fiber);
            }
            yield* Effect.sleep("2 millis");
          }
        }).pipe(
          Effect.timeoutOrElse({
            duration: "30 seconds",
            orElse: () => Effect.die(new Error(`Setup mode didn't start:\n${server.output()}`)),
          }),
        );
        const answers = yield* Fiber.joinAll(probes).pipe(Effect.map((all) => new Set(all)));
        expect(answers).toContain("/api/configuration 401 -");
        const startup = new Set([
          "/api/version 503 1",
          "/api/version 200 -",
          "/api/configuration 503 1",
        ]);
        const unexpected = [...answers].filter(
          (answer) => answer !== "refused" && !startup.has(answer) && !answer.endsWith(" 401 -"),
        );
        expect(unexpected, server.output()).toEqual([]);
      } finally {
        yield* server.stop;
      }
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { timeout: 60_000 },
);
