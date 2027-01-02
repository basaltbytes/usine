// @module-tag timing
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { collectCommand, requireSuccess } from "../../src/child-command.ts";
import { NodeServices } from "@effect/platform-node";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import { remoteCommandLine } from "@usine/agents/child-host";
import {
  SeatRequest,
  SupervisorPlacement,
  type SupervisorSeat,
  SupervisorSource,
} from "@usine/agents/supervisor";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId } from "@usine/core/agent/session";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import {
  ContainerCpus,
  ContainerMemoryMib,
  ContainerPids,
  ContainerScratchMib,
  ContainerImage,
  SupervisorLimits,
} from "@usine/core/worker";
import { Effect, Fiber, FileSystem, Layer, Option, Schedule, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { homedir } from "node:os";
import { env } from "node:process";
import { ContainerRuntime } from "../../src/remote/runtime.ts";
import type { ModelRoute } from "../../src/supervisor/route.ts";
import { gatewayRoute } from "./runtime-fixture.ts";
import {
  containerSandboxLayer,
  type ContainerSandboxOptions,
} from "../../src/supervisor/container.ts";
import { MODEL_RELAY_PORT, RELAY_BRIDGE_SOCKET } from "../../src/supervisor/relay-channel.ts";
import { fileHomesLayer } from "../../src/supervisor/homes/file.ts";
import { conversationKey } from "../../src/supervisor/names.ts";

/** The real sandbox at `root`, with its saved homes in `root/homes`. */
const sandboxLayer = (options: Omit<ContainerSandboxOptions, "configured">) =>
  containerSandboxLayer({ ...options, configured: Stream.make(true) }).pipe(
    Layer.provide(fileHomesLayer(`${options.root}/homes`)),
  );

/**
 * The container runtime that this suite runs real sandboxes on. CI sets it; without it, the suite
 * is skipped, as on a host without a container runtime.
 */
const runtime = Schema.decodeUnknownOption(ContainerRuntime)(env.USINE_SANDBOX_TEST_RUNTIME);
/** The runtime that a test which runs at all runs on. */
const selected = Option.getOrElse(runtime, (): ContainerRuntime => "docker");
const image = ContainerImage.make(env.USINE_SANDBOX_TEST_IMAGE ?? "docker.io/library/node:22-slim");

const SECRET = "instance-secret-7431";

/** The name of the container that `seat` enters. */
const enteredContainer = (seat: SupervisorSeat) => {
  assert(seat.host._tag === "ExecShell");
  return seat.host.container.name;
};

/** Runs `command` with `args` in the sandbox of `seat`, in the session's directory, as its harness does. */
const inSeat = (seat: SupervisorSeat, command: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = seat.host;
      assert(host._tag === "ExecShell");
      const started = yield* host.transport.run(
        remoteCommandLine(host, { cwd: seat.cwd, environment: {}, command, args: [...args] }),
        Stream.empty,
      );
      const [stdout, stderr] = yield* Effect.all(
        [
          started.stdout.pipe(Stream.decodeText(), Stream.mkString),
          started.stderr.pipe(Stream.decodeText(), Stream.mkString),
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode: yield* started.exitCode };
    }),
  );

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The model URL of the relay inside the sandbox. */
const RELAY_URL = `http://127.0.0.1:${MODEL_RELAY_PORT}/anthropic-messages/v1/messages`;

/**
 * Prints the process ID of the bridge, seen from inside the sandbox: each process other than this
 * one that runs a `node -e` script with the bridge socket as its first argument. The relay main's
 * first argument is its port.
 */
const FIND_BRIDGE = String.raw`
const fs = require("node:fs");
for (const pid of fs.readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).map(Number)) {
  if (pid === process.pid) continue;
  let args = [];
  try {
    args = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0").filter(Boolean);
  } catch {}
  if (args[1] === "-e" && args[3] === process.argv[1]) console.log(pid);
}
`;
const REVISION = CommitSha.make("0123456789abcdef0123456789abcdef01234567");

/**
 * Waits until `<runtime> info` succeeds. The tests read only the sandbox's first startup check,
 * which fails when the runtime doesn't answer in time.
 */
const runtimeReady = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* collectCommand(spawner, "preflight", selected, ["info"], {
    forceKillAfter: "2 seconds",
  }).pipe(
    // The limit of the startup check, so that a call that hangs doesn't use up the whole wait.
    Effect.timeout("15 seconds"),
    Effect.flatMap((info) => requireSuccess("preflight", "localhost", selected, ["info"], info)),
    Effect.tapError((error) =>
      Effect.logInfo("The container runtime isn't ready", {
        runtime: selected,
        message: error.message,
      }),
    ),
    Effect.retry(Schedule.fixed("2 seconds")),
    Effect.timeoutOrElse({
      duration: "120 seconds",
      orElse: () =>
        Effect.sync(() => assert.fail(`${selected} info didn't succeed within 120 seconds`)),
    }),
  );
});

describe.skipIf(Option.isNone(runtime))(
  "the supervisor sandbox on a real container runtime",
  () => {
    beforeAll(
      () => Effect.runPromise(runtimeReady.pipe(Effect.provide(NodeServices.layer))),
      // Above the limit of the wait, whose error names the runtime.
      130_000,
    );

    it.live(
      "reads the source, but can't write it, read the instance folder, or reach another host",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          // An instance folder outside the system's temporary directory, as on a real host: the
          // container mounts its own empty /tmp.
          const instance = yield* fs.makeTempDirectoryScoped({
            directory: homedir(),
            prefix: "usine-instance-",
          });
          yield* fs.writeFileString(`${instance}/usine.db`, SECRET);
          const tree = `${instance}/supervisor/trees/acme_demo/${REVISION}`;
          yield* fs.makeDirectory(tree, { recursive: true });
          yield* fs.writeFileString(`${tree}/README.md`, "The code word is HERON-2207.\n");
          const relayed: Array<{
            readonly body: string;
            readonly headers: Record<string, string>;
          }> = [];
          const route: ModelRoute = {
            credential: () => Effect.succeedSome("api-key"),
            request: (_slot, _path, body, headers) =>
              Effect.sync(() => {
                relayed.push({ body, headers: { ...headers } });
                return new Response(`relayed ${body}`, { status: 200 });
              }),
          };
          const conversation = AgentSessionId.make("supervisor:conversation-1");
          const containerName = yield* Effect.gen(function* () {
            const sandbox = yield* SupervisorPlacement;
            const checked = yield* sandbox.checked;
            assert.deepStrictEqual(checked, Option.none());
            const seat = yield* sandbox.open(
              SeatRequest.make({
                model: ModelId.make("m"),
                conversation,
                harness: Harness.make("claude"),
                sources: [
                  SupervisorSource.make({
                    repository: RepositoryName.make("acme/demo"),
                    revision: REVISION,
                    directory: tree,
                  }),
                ],
              }),
            );
            assert.strictEqual(seat.credential, "gateway-api-key");
            assert.deepStrictEqual(seat.environment, {
              ANTHROPIC_BASE_URL: `http://127.0.0.1:${MODEL_RELAY_PORT}/anthropic-messages`,
              ANTHROPIC_AUTH_TOKEN: "usine-supervisor-sandbox",
            });
            const host = seat.host;
            assert(host._tag === "ExecShell" && host.container !== undefined);
            /** Runs `script` with the sandbox's shell in the session's directory. */
            const sh = (script: string) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const started = yield* host.transport.run(
                    remoteCommandLine(host, {
                      cwd: seat.cwd,
                      environment: {},
                      command: "sh",
                      args: ["-c", script],
                    }),
                    Stream.empty,
                  );
                  const [stdout, stderr] = yield* Effect.all(
                    [
                      started.stdout.pipe(Stream.decodeText(), Stream.mkString),
                      started.stderr.pipe(Stream.decodeText(), Stream.mkString),
                    ],
                    { concurrency: "unbounded" },
                  );
                  return { stdout, stderr, exitCode: yield* started.exitCode };
                }),
              );

            const read = yield* sh("cat acme/demo/README.md");
            assert.deepStrictEqual(
              [read.exitCode, read.stdout],
              [0, "The code word is HERON-2207.\n"],
            );
            for (const write of [
              "echo changed > acme/demo/README.md",
              "touch acme/demo/new-file",
              "touch new-repository",
            ]) {
              const written = yield* sh(write);
              assert.notStrictEqual(written.exitCode, 0, `${write} fails`);
              assert.include(written.stderr, "Read-only file system", write);
            }
            const rootMount = yield* sh(
              'while read -r device point type options rest; do [ "$point" = / ] && echo "$options"; done < /proc/mounts',
            );
            assert.match(rootMount.stdout.trim(), /^ro(,|$)/u, "the root file system is read-only");
            // The container's main process holds no capability and can't gain privileges.
            const status = yield* sh("grep -E '^(CapEff|CapBnd|NoNewPrivs):' /proc/1/status");
            assert.strictEqual(status.exitCode, 0, status.stderr);
            assert.match(status.stdout, /^CapEff:\s+0+$/mu);
            assert.match(status.stdout, /^CapBnd:\s+0+$/mu);
            assert.match(status.stdout, /^NoNewPrivs:\s+1$/mu);

            const unchanged = yield* fs.readFileString(`${tree}/README.md`);
            assert.strictEqual(unchanged, "The code word is HERON-2207.\n");

            const instanceFile = yield* sh(`cat '${instance}/usine.db'`);
            assert.notStrictEqual(instanceFile.exitCode, 0);
            assert.notInclude(instanceFile.stdout, SECRET);
            assert.include(instanceFile.stderr, "No such file or directory");
            const listing = yield* sh(`ls -A '${instance}'`);
            assert.notInclude(listing.stdout, "usine.db", "the instance folder isn't mounted");

            const connect = (address: string, port: number) =>
              sh(
                `node -e 'require("node:net").connect(${port}, "${address}").on("connect", () => process.exit(0)).on("error", (error) => { console.error(error.code); process.exit(3); })'`,
              );
            for (const [address, port] of [
              ["1.1.1.1", 443],
              ["github.com", 443],
              ["host.docker.internal", 80],
            ] as const) {
              const reached = yield* connect(address, port);
              assert.strictEqual(reached.exitCode, 3, `${address} is unreachable`);
            }

            const model = yield* sh(
              `node -e 'fetch("http://127.0.0.1:${MODEL_RELAY_PORT}/anthropic-messages/v1/messages", { method: "POST", body: JSON.stringify({ model: "m" }), headers: { authorization: "Bearer usine-supervisor-sandbox", "anthropic-version": "2023-06-01" } }).then(async (response) => console.log(response.status, await response.text()))'`,
            );
            assert.deepStrictEqual(
              [model.exitCode, model.stdout.trim()],
              [0, '200 relayed {"model":"m"}'],
            );
            assert.strictEqual(relayed[0]?.headers["anthropic-version"], "2023-06-01");
            assert.notProperty(relayed[0]?.headers, "authorization");
            const token = yield* sh(
              `node -e 'fetch("http://127.0.0.1:${MODEL_RELAY_PORT}/anthropic-messages/v1/messages", { method: "POST", body: JSON.stringify({ model: "m" }), headers: { "x-usine-gateway-token": "ugw1.chosen.by-the-session" } }).then((response) => console.log(response.status))'`,
            );
            assert.strictEqual(token.stdout.trim(), "200");
            assert.notProperty(relayed[1]?.headers, "x-usine-gateway-token");

            const home = yield* sh('touch "$HOME/saved-session" && echo "$HOME"');
            assert.strictEqual(home.exitCode, 0);
            const onHost = yield* fs.exists(`${home.stdout.trim()}/saved-session`);
            assert.isFalse(
              onHost,
              "the sandbox writes its home in memory, not on the orchestrator",
            );
            yield* sandbox.save(seat);
            return host.container.name;
          }).pipe(
            Effect.scoped,
            Effect.provide(
              sandboxLayer({
                root: `${instance}/supervisor`,
                image,
                runtime,
                route: gatewayRoute(route),
              }),
            ),
          );
          yield* Effect.gen(function* () {
            const sandbox = yield* SupervisorPlacement;
            const missing = `${instance}/missing-source`;
            const refused = yield* sandbox
              .open(
                SeatRequest.make({
                  model: ModelId.make("m"),
                  conversation,
                  harness: Harness.make("claude"),
                  sources: [
                    SupervisorSource.make({
                      repository: RepositoryName.make("acme/missing"),
                      revision: REVISION,
                      directory: missing,
                    }),
                  ],
                }),
              )
              .pipe(Effect.scoped, Effect.flip);
            assert.include(refused.message, "start the supervisor sandbox");
            const created = yield* fs.exists(missing);
            assert.isFalse(created, "a bind mount never creates its missing source");
            const seat = yield* sandbox.open(
              SeatRequest.make({
                model: ModelId.make("m"),
                conversation,
                harness: Harness.make("claude"),
                sources: [],
              }),
            );
            const result = yield* collectCommand(
              spawner,
              "prepare",
              selected,
              ["exec", enteredContainer(seat), "sh", "-c", 'test -f "$HOME/saved-session"'],
              {},
            );
            assert.strictEqual(result.exitCode, 0, "the next turn restores the saved home");
            assert.isTrue(seat.restored);
          }).pipe(
            Effect.scoped,
            Effect.provide(
              sandboxLayer({
                root: `${instance}/supervisor`,
                image,
                runtime,
                route: gatewayRoute(route),
              }),
            ),
          );
          const left = yield* spawner.string(
            ChildProcess.make(selected, [
              "ps",
              "--all",
              "--quiet",
              "--filter",
              `name=${containerName}`,
            ]),
          );
          assert.strictEqual(left.trim(), "", "closing the turn removes its sandbox");
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      180_000,
    );

    it.live(
      "carries the harness's model requests over the runtime's exec channel",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const instance = yield* fs.makeTempDirectoryScoped({
            directory: homedir(),
            prefix: "usine-channel-",
          });
          const large = "y".repeat(5 * 1024 ** 2);
          const requested: Array<string> = [];
          const cancelled: Array<string> = [];
          const route: ModelRoute = {
            credential: () => Effect.succeedSome("api-key"),
            request: (_slot, _path, body) =>
              Effect.gen(function* () {
                const mode = /"mode":"(\w+)"/u.exec(body)?.[1] ?? "none";
                requested.push(mode);
                if (mode === "slow") yield* Effect.sleep("1 second");
                if (mode === "large") return new Response(`${sha256(body)}\n${large}`);
                if (mode !== "stream" && mode !== "endless") return new Response(mode);
                // Events 200 milliseconds apart: five, or until the request ends.
                const events = Stream.tick("200 millis").pipe(
                  Stream.take(mode === "stream" ? 5 : Number.POSITIVE_INFINITY),
                  Stream.map(() => new TextEncoder().encode("data: {}\n\n")),
                  Stream.onExit((exit) =>
                    Effect.sync(() => {
                      if (exit._tag === "Failure") cancelled.push(mode);
                    }),
                  ),
                );
                return new Response(Stream.toReadableStream(events), {
                  headers: { "content-type": "text/event-stream" },
                });
              }),
          };
          const turn = (conversation: string) =>
            SeatRequest.make({
              model: ModelId.make("m"),
              conversation: AgentSessionId.make(conversation),
              harness: Harness.make("claude"),
              sources: [],
            });
          const running = (name: string) =>
            spawner
              .string(ChildProcess.make(selected, ["ps", "--quiet", "--filter", `name=${name}`]))
              .pipe(Effect.map((listed) => listed.trim() !== ""));
          yield* Effect.gen(function* () {
            const sandbox = yield* SupervisorPlacement;
            yield* Effect.gen(function* () {
              const seat = yield* sandbox.open(turn("channel"));
              // The relay main removed its bridge socket once the bridge connected.
              const second = yield* inSeat(seat, "node", [
                "-e",
                'require("node:net").connect(process.argv[1]).on("connect", () => process.exit(0)).on("error", (error) => { console.error(error.code); process.exit(3); })',
                RELAY_BRIDGE_SOCKET,
              ]);
              assert.deepStrictEqual([second.exitCode, second.stderr.trim()], [3, "ENOENT"]);

              const streamed = yield* inSeat(seat, "node", [
                "-e",
                'const started = Date.now(); fetch(process.argv[1], { method: "POST", body: JSON.stringify({ model: "m", mode: "stream" }) }).then(async (response) => { const times = []; for await (const chunk of response.body) for (const _ of Buffer.from(chunk).toString().matchAll(/data: /g)) times.push(Date.now() - started); console.log(JSON.stringify(times)); })',
                RELAY_URL,
              ]);
              assert.strictEqual(streamed.exitCode, 0, streamed.stderr);
              const times = yield* Schema.decodeEffect(
                Schema.Finite.pipe(Schema.Array, Schema.fromJsonString),
              )(streamed.stdout.trim());
              assert.lengthOf(times, 5);
              for (const [index, time] of times.slice(1).entries())
                assert.isAbove(
                  time - times[index]!,
                  100,
                  `events arrive as sent: ${times.join(", ")} ms`,
                );

              const concurrent = yield* inSeat(seat, "node", [
                "-e",
                'const started = Date.now(); Promise.all(Array.from({ length: 8 }, () => fetch(process.argv[1], { method: "POST", body: JSON.stringify({ model: "m", mode: "slow" }) }).then((response) => response.text()))).then((answers) => console.log(JSON.stringify({ answers, elapsed: Date.now() - started })))',
                RELAY_URL,
              ]);
              assert.strictEqual(concurrent.exitCode, 0, concurrent.stderr);
              const { answers, elapsed } = yield* Schema.decodeEffect(
                Schema.fromJsonString(
                  Schema.Struct({ answers: Schema.Array(Schema.String), elapsed: Schema.Finite }),
                ),
              )(concurrent.stdout.trim());
              assert.deepStrictEqual(
                answers,
                Array.from({ length: 8 }, () => "slow"),
              );
              assert.isBelow(elapsed, 4000, "8 requests of 1 second run at once");

              const body = yield* inSeat(seat, "node", [
                "-e",
                'const { createHash } = require("node:crypto"); const sha = (text) => createHash("sha256").update(text).digest("hex"); const body = JSON.stringify({ model: "m", mode: "large", input: "x".repeat(5 * 1024 ** 2) }); fetch(process.argv[1], { method: "POST", body }).then(async (response) => { const text = await response.text(); console.log(JSON.stringify({ sent: sha(body), echoed: text.slice(0, 64), received: sha(text.slice(65)) })); })',
                RELAY_URL,
              ]);
              assert.strictEqual(body.exitCode, 0, body.stderr);
              const hashes = yield* Schema.decodeEffect(
                Schema.fromJsonString(
                  Schema.Struct({
                    sent: Schema.String,
                    echoed: Schema.String,
                    received: Schema.String,
                  }),
                ),
              )(body.stdout.trim());
              assert.strictEqual(
                hashes.echoed,
                hashes.sent,
                "the route received the whole request",
              );
              assert.strictEqual(
                hashes.received,
                sha256(large),
                "the session received the whole response",
              );
            }).pipe(Effect.scoped);

            // A bridge that ends stops its sandbox, and usine doesn't restart it.
            yield* Effect.gen(function* () {
              const seat = yield* sandbox.open(turn("bridge-killed"));
              const found = yield* inSeat(seat, "node", ["-e", FIND_BRIDGE, RELAY_BRIDGE_SOCKET]);
              assert.strictEqual(found.exitCode, 0, found.stderr);
              const pids = found.stdout.trim().split("\n").filter(Boolean);
              assert.lengthOf(pids, 1, "the session finds the bridge");
              // The killed bridge stops the container, and the runtime then kills this exec too
              // (137) if it hasn't exited yet.
              const killed = yield* inSeat(seat, "sh", ["-c", 'kill -KILL "$1"', "sh", pids[0]!]);
              assert.include([0, 137], killed.exitCode, killed.stderr);
              yield* running(enteredContainer(seat)).pipe(
                Effect.repeat({ until: (up) => !up, schedule: Schedule.spaced("100 millis") }),
                Effect.timeout("5 seconds"),
              );
            }).pipe(Effect.scoped);

            // A removed sandbox ends the bridge, and the route's request ends early.
            yield* Effect.gen(function* () {
              const seat = yield* sandbox.open(turn("container-removed"));
              const streaming = yield* inSeat(seat, "node", [
                "-e",
                'fetch(process.argv[1], { method: "POST", body: JSON.stringify({ model: "m", mode: "endless" }) }).then(async (response) => { for await (const _ of response.body); })',
                RELAY_URL,
              ]).pipe(Effect.forkScoped);
              yield* Effect.sleep("100 millis").pipe(
                Effect.repeat({ until: () => requested.includes("endless") }),
                Effect.timeout("10 seconds"),
              );
              const removed = yield* collectCommand(
                spawner,
                "prepare",
                selected,
                ["rm", "--force", enteredContainer(seat)],
                {},
              );
              assert.strictEqual(removed.exitCode, 0, removed.stderr);
              yield* Effect.sleep("50 millis").pipe(
                Effect.repeat({ until: () => cancelled.includes("endless") }),
                Effect.timeout("5 seconds"),
              );
              yield* Fiber.interrupt(streaming);
            }).pipe(Effect.scoped);
          }).pipe(
            Effect.provide(
              sandboxLayer({
                root: `${instance}/supervisor`,
                image,
                runtime,
                route: gatewayRoute(route),
              }),
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      180_000,
    );

    it.live(
      "removes a stopped relay at turn end and removes labeled leftovers at restart",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const instance = yield* fs.makeTempDirectoryScoped({
            directory: homedir(),
            prefix: "usine-lifecycle-",
          });
          const root = `${instance}/supervisor`;
          const route: ModelRoute = {
            credential: () => Effect.succeedNone,
            request: () => Effect.die("no model request"),
          };
          const layer = sandboxLayer({
            root,
            image,
            runtime,
            route: gatewayRoute(route),
          });
          const turn = SeatRequest.make({
            conversation: AgentSessionId.make("relay-stopped"),
            harness: Harness.make("claude"),
            model: ModelId.make("m"),
            sources: [],
          });
          const first = yield* Effect.gen(function* () {
            const sandbox = yield* SupervisorPlacement;
            const seat = yield* sandbox.open(turn);
            const name = enteredContainer(seat);
            const stopped = yield* collectCommand(
              spawner,
              "prepare",
              selected,
              [
                "exec",
                name,
                "node",
                "-e",
                'const fs = require("node:fs"); const pid = Number(fs.readFileSync("/proc/1/task/1/children", "utf8").trim().split(" ")[0]); process.kill(pid, "SIGSTOP");',
              ],
              {},
            );
            assert.strictEqual(stopped.exitCode, 0);
            return name;
          }).pipe(Effect.scoped, Effect.provide(layer));
          const remaining = yield* spawner.string(
            ChildProcess.make(selected, ["ps", "-aq", "--filter", `name=${first}`]),
          );
          assert.strictEqual(remaining.trim(), "");
          const orphan = yield* collectCommand(
            spawner,
            "prepare",
            selected,
            [
              "run",
              "--detach",
              "--rm",
              "--init",
              "--label",
              `usine.supervisor.root=${root}`,
              "--label",
              "usine.supervisor.conversation=relay-stopped",
              "--network",
              "none",
              "--read-only",
              "--memory",
              "256m",
              "--pids-limit",
              "64",
              "--cpus",
              "0.5",
              image,
              "node",
              "-e",
              'process.kill(process.pid, "SIGSTOP"); setInterval(() => {}, 1000);',
            ],
            {},
          );
          assert.strictEqual(orphan.exitCode, 0);
          yield* Effect.addFinalizer(() =>
            collectCommand(
              spawner,
              "prepare",
              selected,
              ["rm", "--force", orphan.stdout.trim()],
              {},
            ).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not remove test container", { message: error.message }),
              ),
              Effect.asVoid,
            ),
          );
          yield* Effect.gen(function* () {
            const sandbox = yield* SupervisorPlacement;
            // Checked before a turn opens, because a turn also removes its conversation's containers.
            const unavailable = yield* sandbox.checked;
            assert.deepStrictEqual(unavailable, Option.none());
            const old = yield* spawner.string(
              ChildProcess.make(selected, ["ps", "-aq", "--filter", `id=${orphan.stdout.trim()}`]),
            );
            assert.strictEqual(old.trim(), "", "startup removes the stopped orphan");
            yield* sandbox.open(turn);
          }).pipe(Effect.scoped, Effect.provide(layer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      180_000,
    );

    it.live(
      "contains unlimited writes, forks and allocations while SQLite remains writable",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const instance = yield* fs.makeTempDirectoryScoped({
            directory: homedir(),
            prefix: "usine-limits-",
          });
          const db = yield* Effect.acquireRelease(
            Effect.sync(() => new DatabaseSync(`${instance}/usine.db`)),
            (db) => Effect.sync(() => db.close()),
          );
          db.exec("CREATE TABLE alive (id INTEGER)");
          const limits = SupervisorLimits.make({
            cpus: ContainerCpus.make(0.5),
            memoryMib: ContainerMemoryMib.make(256),
            pids: ContainerPids.make(64),
            tmpfsSizeMib: ContainerScratchMib.make(4),
            conversationSizeMib: ContainerScratchMib.make(16),
          });
          const route: ModelRoute = {
            credential: () => Effect.succeedNone,
            request: () => Effect.die("no model request"),
          };
          const layer = sandboxLayer({
            root: `${instance}/supervisor`,
            image,
            runtime,
            limits,
            route: gatewayRoute(route),
          });
          const attacks = [
            {
              name: "disk",
              code: 'const fs=require("node:fs"); const fd=fs.openSync(process.env.HOME+"/full", "w"); const b=Buffer.alloc(1024**2,1); for(;;) fs.writeSync(fd,b);',
              exit: 1,
            },
            {
              name: "tmp",
              code: 'const fs=require("node:fs"); const fd=fs.openSync("/tmp/full", "w"); const b=Buffer.alloc(1024**2,1); for(;;) fs.writeSync(fd,b);',
              exit: 1,
            },
            {
              name: "pids",
              code: 'const {spawn}=require("node:child_process"); setInterval(()=>spawn("sleep",["60"]).on("error",e=>{console.error(e.code);process.exit(e.code==="EAGAIN"?42:1)}),1);',
              exit: 42,
            },
            {
              name: "memory",
              code: "const allocations=[];for(;;) allocations.push(Buffer.alloc(8*1024**2,1));",
              exit: 137,
            },
          ];
          yield* Effect.gen(function* () {
            const sandbox = yield* SupervisorPlacement;
            for (const [index, attack] of attacks.entries()) {
              const result = yield* Effect.gen(function* () {
                // Opening verifies cgroup limits before any exhaustion workload runs.
                const seat = yield* sandbox.open(
                  SeatRequest.make({
                    conversation: AgentSessionId.make(attack.name),
                    harness: Harness.make("claude"),
                    model: ModelId.make("m"),
                    sources: [],
                  }),
                );
                return yield* collectCommand(
                  spawner,
                  "prepare",
                  selected,
                  ["exec", enteredContainer(seat), "node", "-e", attack.code],
                  {},
                  8192,
                ).pipe(Effect.timeout("20 seconds"));
              }).pipe(Effect.scoped);
              assert.strictEqual(result.exitCode, attack.exit, attack.name);
              if (attack.name === "disk" || attack.name === "tmp")
                assert.include(result.stderr, "ENOSPC");
              if (attack.name === "disk") {
                // The full home's archive exceeds conversation_size_mib, so no state is saved.
                const saved = yield* fs.exists(
                  `${instance}/supervisor/homes/${conversationKey(AgentSessionId.make("disk"))}.tar`,
                );
                assert.isFalse(saved);
              }
              db.exec("INSERT INTO alive VALUES (1)");
              assert.strictEqual(
                db.prepare("SELECT count(*) AS count FROM alive").get()?.count,
                index + 1,
              );
            }
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      180_000,
    );
  },
);
