import { assert } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import type { BrainSpec } from "@usine/core/agent/brain";
import { AgentSessionId, ChildSession, type AgentSessionEvent } from "@usine/core/agent/session";
import { WorkerName } from "@usine/core/worker";
import {
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  type PlatformError,
  Result,
  Schedule,
  Scope,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import {
  type ChildHost,
  childPidFile,
  LocalProcess,
  RemoteShell,
} from "../../src/child-host/child-host.ts";
import {
  ChildRequest,
  type ChildBackendService,
  type RunningSession,
  WorkingDirectory,
} from "../../src/runtime.ts";
import { Steer } from "@usine/core/attempt/channel";

// The command exits when the test creates `release`, so model and network latency cannot race a
// fixed sleep. The PID file shows that the tool spawned the command; the script exits after two
// minutes if never released.
const waitScript = `import { existsSync, renameSync, writeFileSync } from 'node:fs';
writeFileSync('command.marker', process.env.USINE_CONTRACT_MARKER ?? '');
writeFileSync('command.pid.tmp', String(process.pid));
renameSync('command.pid.tmp', 'command.pid');
const timer = setInterval(() => {
  if (existsSync('release')) { clearInterval(timer); process.exit(0); }
}, 25);
setTimeout(() => process.exit(1), 120000).unref();
`;

/** The host a contract child runs on, and its environment. */
export interface ContractHost {
  readonly host: ChildHost;
  readonly environment: Readonly<Record<string, string>>;
}

const MARKER = "exported-to-the-child";

const processEnvironment = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

/** The local machine; the child's environment is exactly this process's environment. */
export const localHost: ContractHost = {
  host: LocalProcess.make(),
  environment: { ...processEnvironment(), USINE_CONTRACT_MARKER: MARKER },
};

/** A remote host whose SSH client is the test shim; the remote command runs locally on top of the shim's environment, as on a Worker VM. */
export const shimHost: ContractHost = {
  host: RemoteShell.make({
    ssh: {
      command: fileURLToPath(new URL("../fixtures/ssh-shim.sh", import.meta.url)),
      args: ["-o", "BatchMode=yes"],
    },
    sshEnvironment: processEnvironment(),
    destination: "worker.example",
  }),
  environment: { USINE_CONTRACT_MARKER: MARKER },
};

const isRunning = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
      throw error;
    }
  });

const controlledChild = <A, E, R>(
  backend: ChildBackendService,
  brain: BrainSpec,
  child: ContractHost,
  use: (
    running: RunningSession,
    release: Effect.Effect<void, PlatformError.PlatformError>,
    stopped: Effect.Effect<void>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: `usine-${brain.harness}-live-` });
      yield* fs.writeFileString(path.join(cwd, "wait-for-release.mjs"), waitScript);
      const session = AgentSessionId.make(`parent:${brain.harness}-live:child:1`);
      const childPid = childPidFile(cwd, session);
      yield* Effect.addFinalizer(() => fs.remove(childPid, { force: true }).pipe(Effect.ignore));
      const currentScope = yield* Effect.scope;
      const launch = yield* Scope.fork(currentScope);
      const running = yield* backend
        .launch(
          ChildRequest.make({
            worker: WorkerName.make("worker-1"),
            machine: Option.none(),
            cwd: WorkingDirectory.make(cwd),
            environment: child.environment,
            host: child.host,
            session: ChildSession.make({
              id: session,
              parentId: AgentSessionId.make(`parent:${brain.harness}-live`),
              agent: AgentName.make("contract-tester"),
              brain,
            }),
            prompt: `Run exactly \`node ./wait-for-release.mjs\` in ${cwd} using your command tool. The test controls when this command exits; keep waiting until it does. Then reply with exactly ORIGINAL_INSTRUCTION. Do not run any other commands or edit files yourself.`,
          }),
        )
        .pipe(Scope.provide(launch));
      const events: Array<AgentSessionEvent> = [];
      const collected = yield* running.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ),
        Effect.result,
        Effect.forkChild,
      );
      const pidFile = path.join(cwd, "command.pid");
      yield* Effect.raceFirst(
        fs
          .exists(pidFile)
          .pipe(
            Effect.repeat({ while: (exists) => !exists, schedule: Schedule.spaced("25 millis") }),
          ),
        running.result.pipe(
          Effect.flatMap(({ message }) =>
            Effect.die(
              new Error(`child settled before starting the command: ${message}`, {
                cause: events.filter((event) => event._tag === "ToolFinished"),
              }),
            ),
          ),
        ),
      ).pipe(Effect.timeout("90 seconds"));
      const contents = yield* fs.readFileString(pidFile);
      const pid = Number(contents);
      assert(Number.isSafeInteger(pid) && pid > 0);
      const currentRunning = yield* isRunning(pid);
      assert(currentRunning, "the command must still be running before steer or interrupt");
      const currentContents = yield* fs.readFileString(path.join(cwd, "command.marker"));
      assert.strictEqual(
        currentContents,
        MARKER,
        "the child's commands must see the environment it was given",
      );
      if (child.host._tag === "RemoteShell") {
        const nextContents = yield* fs.readFileString(childPid);
        const recorded = Number(nextContents);
        assert(
          Number.isSafeInteger(recorded) && (yield* isRunning(recorded)),
          "a running remote child must record its live pid beside the worktree",
        );
      }
      const stopped = isRunning(pid).pipe(
        Effect.repeat({ while: (alive) => alive, schedule: Schedule.spaced("25 millis") }),
        Effect.asVoid,
      );
      const result = yield* use(
        running,
        fs.writeFileString(path.join(cwd, "release"), "ready"),
        stopped,
      );
      const stream = yield* Fiber.join(collected).pipe(Effect.timeout("15 seconds"));
      assert.strictEqual(events.at(0)?._tag, "SessionStarted");
      yield* Scope.close(launch, Exit.void);
      if (child.host._tag === "RemoteShell") {
        yield* fs
          .exists(childPid)
          .pipe(
            Effect.repeat({ while: (exists) => exists, schedule: Schedule.spaced("50 millis") }),
            Effect.timeout("30 seconds"),
          );
      }
      return { result, events, stream };
    }),
  );

export const steeringContract = (
  backend: ChildBackendService,
  brain: BrainSpec,
  child: ContractHost = localHost,
) =>
  controlledChild(backend, brain, child, (running, release) =>
    Effect.gen(function* () {
      const uuid1 = yield* (yield* SecureRandom.SecureRandom).uuidV4();
      const marker = `STEER_${uuid1.replaceAll("-", "")}`;
      yield* running.intervene(
        Steer.make({
          message: `Change the final reply: after the command exits, reply with exactly ${marker}.`,
        }),
        () => Effect.void,
      );
      yield* release;
      const result = yield* running.result.pipe(Effect.timeout("90 seconds"));
      assert(
        result.message.includes(marker),
        "the child must follow guidance sent during the active turn",
      );
    }),
  ).pipe(
    Effect.map(({ events, stream }) => {
      assert(Result.isSuccess(stream), "successful work must close the event stream successfully");
      assert.strictEqual(events.at(-1)?._tag, "SessionFinished");
      assert(events.some((event) => event._tag === "TextOutput"));
      if (brain.harness === "codex") {
        const snapshots = events.filter((event) => event._tag === "PoolRateLimitsUpdated");
        assert(
          snapshots.some(
            (event) =>
              event.pool === "chatgptPlan" &&
              (Option.isSome(event.rateLimits.primary) ||
                Option.isSome(event.rateLimits.secondary)),
          ),
          "the real Codex CLI must provide at least one rate window",
        );
      }
    }),
  );

export const interruptionContract = (
  backend: ChildBackendService,
  brain: BrainSpec,
  child: ContractHost = localHost,
) =>
  controlledChild(backend, brain, child, (running, _release, stopped) =>
    Effect.gen(function* () {
      yield* running.interrupt.pipe(Effect.timeout("15 seconds"));
      const result = yield* running.result.pipe(Effect.result, Effect.timeout("15 seconds"));
      // Checked before the session scope closes, so scope cleanup cannot hide an interrupt that
      // leaves the tool running.
      yield* stopped.pipe(Effect.timeout("10 seconds"));
      if (Result.isFailure(result)) assert.strictEqual(result.failure._tag, "AgentResultError");
      else
        assert(
          !result.success.message.includes("ORIGINAL_INSTRUCTION"),
          "the waiting command must not complete normally after interrupt",
        );
      return result;
    }),
  ).pipe(
    Effect.map(({ result, events, stream }) => {
      assert.strictEqual(
        stream._tag,
        result._tag,
        "result and event stream must agree on interruption",
      );
      assert(
        !events.some(
          (event) => event._tag === "TextOutput" && event.text.includes("ORIGINAL_INSTRUCTION"),
        ),
      );
    }),
  );
