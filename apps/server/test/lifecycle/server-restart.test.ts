// @module-tag git
// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schedule, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { execPath } from "node:process";
import { fileURLToPath } from "node:url";
import { makeRemote, output } from "../../../../packages/orchestrator/test/local-worker/support.ts";
import { AgentLogEntry, RestartPhase, RestartPlan, RestartResult } from "../support/restart.ts";

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

/** How the test stops the server: a second signal skips the handover. */
type Stop = "two signals" | "SIGKILL";

/** Allows for a CI machine under load. */
const TEST_TIMEOUT = 240_000;
const STEP_TIMEOUT = "60 seconds";

/**
 * Makes an instance whose one SSH Worker is this machine, with the scripted agent as its `claude`
 * and, if the plan has Docker, a stand-in for the docker CLI, and an origin repository.
 */
const makeInstance = Effect.fn("test.makeInstance")(function* (plan: RestartPlan) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-server-restart-" });
  const bin = path.join(directory, "bin");
  yield* fs.makeDirectory(bin);
  yield* fs.makeDirectory(path.join(directory, "home"));
  yield* fs.makeDirectory(path.join(directory, "worker"));
  const planText = yield* Schema.encodeEffect(Schema.fromJsonString(RestartPlan))(plan);
  yield* fs.writeFileString(path.join(directory, "plan.json"), planText);
  yield* makeRemote(directory);
  const script = (name: string, body: string) =>
    fs
      .writeFileString(path.join(bin, name), `#!/bin/sh\n${body}\n`)
      .pipe(Effect.andThen(fs.chmod(path.join(bin, name), 0o755)));
  yield* script("node", `exec '${execPath}' "$@"`);
  yield* script("claude", `exec '${execPath}' '${fixture("restart-agent.mjs")}' "$@"`);
  yield* script("gh", "echo '[]'");
  if (plan.docker)
    yield* script("docker", `exec '${execPath}' '${fixture("restart-docker.mjs")}' "$@"`);
  // As sshd does, runs the command line in a shell with an environment of its own.
  yield* script(
    "ssh",
    `while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
# The executor asks for a container runtime with this probe, whose exit status 3 means none. The
# answer is the plan's, not that of the runtimes on this machine.
case "$1" in *'command -v docker'*) ${plan.docker ? "echo docker; echo 27.0.0; exit 0" : "exit 3"} ;; esac
exec env -i PATH='${bin}:/usr/local/bin:/usr/bin:/bin' HOME='${directory}/home' USINE_RESTART_TEST='${directory}' sh -c "$1"`,
  );
  return directory;
});

const startServer = Effect.fn("test.startServer")(function* (directory: string, start: number) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const log = `${directory}/server-${start}.log`;
  yield* fs.writeFileString(log, "");
  return yield* spawner.spawn(
    ChildProcess.make(
      "/bin/sh",
      [
        "-c",
        `exec '${execPath}' --experimental-strip-types --no-warnings '${fixture("restart-server.ts")}' ${start} >'${log}' 2>&1`,
      ],
      {
        cwd: directory,
        env: { PATH: `${directory}/bin:/usr/local/bin:/usr/bin:/bin`, HOME: `${directory}/home` },
        stdin: "ignore",
      },
    ),
  );
});

/** Waits until the server that `start` numbers writes `file`; fails with its log if it exits first. */
const written = Effect.fn("test.written")(function* (
  directory: string,
  start: number,
  file: string,
  server: ChildProcessSpawner.ChildProcessHandle,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.exists(`${directory}/${file}`).pipe(
    Effect.repeat({ until: (exists) => exists, schedule: Schedule.spaced("20 millis") }),
    Effect.raceFirst(
      server.exitCode.pipe(Effect.flatMap((code) => Effect.die(`the server exited with ${code}`))),
    ),
    Effect.timeout(STEP_TIMEOUT),
    Effect.tapCause(() =>
      fs
        .readFileString(`${directory}/server-${start}.log`)
        .pipe(Effect.flatMap((log) => Effect.logError(`Log of start ${start}`, log))),
    ),
  );
});

const signal = (server: ChildProcessSpawner.ChildProcessHandle, name: NodeJS.Signals) =>
  Effect.sync(() => void process.kill(server.pid, name));

/** The exit code of a Node runtime that ends its program on SIGTERM. */
const INTERRUPTED = 130;

/** Waits for the exit that SIGTERM causes, and fails if the server crashed instead. */
const interrupted = Effect.fn("test.interrupted")(function* (
  server: ChildProcessSpawner.ChildProcessHandle,
) {
  const code = yield* server.exitCode.pipe(Effect.timeout(STEP_TIMEOUT));
  assert.strictEqual(code, INTERRUPTED, "the server ends its shutdown without a crash");
});

/** Waits until SIGKILL ends the server, and fails if it exited by itself. */
const killed = Effect.fn("test.killed")(function* (server: ChildProcessSpawner.ChildProcessHandle) {
  const exit = yield* server.exitCode.pipe(Effect.timeout(STEP_TIMEOUT), Effect.flip);
  assert(exit._tag === "PlatformError", exit.message);
  assert.include(String(exit.reason.cause), "SIGKILL");
});

const stopServer = Effect.fn("test.stopServer")(function* (
  server: ChildProcessSpawner.ChildProcessHandle,
  stop: Stop,
) {
  if (stop === "SIGKILL") {
    yield* signal(server, "SIGKILL");
    return yield* killed(server);
  }
  yield* signal(server, "SIGTERM");
  // The kernel merges two pending signals of one kind.
  yield* Effect.sleep("200 millis");
  yield* signal(server, "SIGTERM");
  yield* interrupted(server);
});

const agentLog = Effect.fn("test.agentLog")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(`${directory}/agent.jsonl`);
  return yield* Schema.decodeEffect(AgentLogEntry.pipe(Schema.fromJsonString, Schema.Array))(
    text.trim().split("\n"),
  );
});

/** Runs the plan, and stops the server with `stop` and starts it again at each of its restarts. */
const runPlan = Effect.fn("test.runPlan")(function* (plan: RestartPlan, stop: Stop) {
  const directory = yield* makeInstance(plan);
  const fs = yield* FileSystem.FileSystem;
  for (let start = 1; start <= plan.restarts; start += 1) {
    const server = yield* startServer(directory, start);
    yield* written(directory, start, `ready-${start}`, server);
    yield* stopServer(server, stop);
  }
  const last = plan.restarts + 1;
  const server = yield* startServer(directory, last);
  yield* written(directory, last, "result.json", server);
  // No Attempt runs any more, so the first signal ends the server.
  yield* signal(server, "SIGTERM");
  yield* interrupted(server);
  const result = yield* fs
    .readFileString(`${directory}/result.json`)
    .pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(RestartResult))));
  const log = yield* agentLog(directory);
  const pushed = yield* output(
    "git",
    ["show", "refs/heads/restart-test:work.txt"],
    `${directory}/origin.git`,
  );
  return { result, log, pushed };
});

const restartNotice = (docker: boolean) =>
  docker
    ? "The server restarted. Your background commands stopped and `/tmp` is empty."
    : "The server restarted. Your background commands stopped.";

const assertKept = (
  { result, log, pushed }: Effect.Success<ReturnType<typeof runPlan>>,
  { phase, restarts, tokenFailures, docker, cleanupFailures }: RestartPlan,
) => {
  assert.strictEqual(pushed, "written before the restart\n", "the agent's work is on its branch");
  assert.deepStrictEqual(result, {
    state: "Succeeded",
    attempts: [{ number: 1, outcome: "Succeeded" }],
    restartsMarked: restarts,
    reconnectErrors: [
      ...Array.from({ length: cleanupFailures }, () => "ssh exited with code 1"),
      ...Array.from(
        { length: tokenFailures },
        (_, index) => `GitHub didn't answer; ${tokenFailures - index} more to come`,
      ),
    ],
    reconnectingOnceResumed: false,
  });
  const starts = log.flatMap((entry) => ("started" in entry ? [entry] : []));
  assert.deepStrictEqual(
    starts.map(({ resumed }) => resumed),
    [false, ...Array.from({ length: restarts }, () => true)],
  );
  assert.lengthOf(new Set(starts.map(({ started }) => started)), 1, "one conversation");
  const resumedAt = log.findIndex((entry) => "started" in entry && entry.resumed);
  const messages = log.slice(resumedAt).flatMap((entry) => ("message" in entry ? [entry] : []));
  if (phase === "between turns") assert.deepStrictEqual(messages, [{ message: "Push the work." }]);
  else {
    assert.lengthOf(messages, restarts);
    for (const { message } of messages) assert.include(message, restartNotice(docker));
  }
};

const PLAN = RestartPlan.make({
  phase: "a model turn",
  restarts: 1,
  tokenFailures: 0,
  docker: false,
  cleanupFailures: 0,
});

// Concurrent, because a server with a running Attempt takes 10 seconds to stop after its second signal.
describe.skipIf(process.platform !== "linux").concurrent("A forced server restart", () => {
  for (const stop of ["two signals", "SIGKILL"] as const)
    it.live.each(RestartPhase.literals)(
      `keeps the Attempt, its conversation, and its work after ${stop} during %s`,
      (phase) =>
        Effect.gen(function* () {
          const plan = { ...PLAN, phase };
          const run = yield* runPlan(plan, stop);
          assertKept(run, plan);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      TEST_TIMEOUT,
    );

  it.live(
    "keeps the conversation when GitHub doesn't answer twice, and shows the errors until it resumes",
    () =>
      Effect.gen(function* () {
        const plan = { ...PLAN, tokenFailures: 2 };
        const run = yield* runPlan(plan, "SIGKILL");
        assertKept(run, plan);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    TEST_TIMEOUT,
  );

  it.live(
    "keeps the conversation in a container when the first cleanup of the old containers fails",
    () =>
      Effect.gen(function* () {
        const plan = { ...PLAN, docker: true, cleanupFailures: 1 };
        const run = yield* runPlan(plan, "SIGKILL");
        assertKept(run, plan);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    TEST_TIMEOUT,
  );

  it.live(
    "keeps the conversation after four restarts within 10 minutes",
    () =>
      Effect.gen(function* () {
        const plan = { ...PLAN, restarts: 4 };
        const run = yield* runPlan(plan, "SIGKILL");
        assertKept(run, plan);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    TEST_TIMEOUT,
  );
});
