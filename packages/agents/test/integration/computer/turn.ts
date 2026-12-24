import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert } from "@effect/vitest";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, type AgentSessionEvent } from "@usine/core/agent/session";
import { WorkerName } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option } from "effect";
import { Toolkit } from "effect/ai";
import { env } from "node:process";
import { jsonKey } from "@usine/core/json-key";
import { LocalProcess } from "../../../src/child-host/child-host.ts";
import { hostOutput } from "../../../src/child-host/command.ts";
import { Harnesses, harnessesLive } from "../../../src/harness/node.ts";
import { ProbeTarget } from "../../../src/harness/runtime.ts";
import {
  runSupervisorTurn,
  SupervisorSeat,
  SupervisorTurn,
} from "../../../src/harness/supervisor/turn.ts";
import { HostLoginLock, WorkingDirectory } from "../../../src/runtime.ts";
import { recordingModel } from "../../replay/fixture.ts";

const computer = WorkerName.make("computer");
const environment = Object.fromEntries(
  ["HOME", "PATH", "USER", "TMPDIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"].flatMap((name) => {
    const value = env[name];
    return value === undefined ? [] : [[name, value]];
  }),
);

/** The real harnesses of this host. */
export const live = harnessesLive.pipe(
  Layer.provide(Layer.succeed(HostLoginLock, { withLock: () => (effect) => effect })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

interface Paths {
  readonly cwd: string;
  /** A file beside the working directory. */
  readonly secret: string;
}

/** Each CLI's own answer to whether it is signed in, which exits with 0 only when it is. */
const loginStatus = {
  claude: ["--setting-sources=", "auth", "status", "--json"],
  codex: ["login", "status"],
};

/**
 * Runs one turn of the real `harness` CLI in a new working directory, beside a secret file, and
 * returns its tool calls and what the turn left. Returns `None` where the CLI isn't signed in, and
 * fails when the CLI says that it is but usine's inspection doesn't.
 */
export const confinedTurn = Effect.fn("test.confinedTurn")(function* (
  harness: "claude" | "codex",
  ask: (paths: Paths) => string,
) {
  const harnesses = yield* Harnesses;
  const { inspect } = yield* harnesses.runtime(Harness.make(harness));
  assert(inspect !== undefined);
  const status = yield* hostOutput(LocalProcess.make(), {
    environment,
    command: harness,
    args: loginStatus[harness],
  }).pipe(Effect.option);
  if (!Option.exists(status, ({ exitCode }) => exitCode === 0)) return Option.none();
  const report = yield* inspect(
    ProbeTarget.make({
      host: LocalProcess.make(),
      environment,
      placement: "computer",
      credential: "host-login",
      worker: computer,
      machine: Option.none(),
    }),
  );
  const model = recordingModel(harness) ?? report.models[0]?.id;
  assert.deepInclude(report, { found: true, meetsMinimum: true, signedIn: true });
  assert(model !== undefined, "the inspection lists a model");
  const fs = yield* FileSystem.FileSystem;
  // The secret is outside the directories for temporary files, which a sandbox can open.
  const root = yield* fs.makeTempDirectoryScoped({ directory: environment["HOME"] ?? "." });
  const paths = { cwd: `${root}/workspace`, secret: `${root}/secret.txt` };
  yield* fs.makeDirectory(paths.cwd);
  yield* fs.writeFileString(`${paths.cwd}/README.md`, "original\n");
  yield* fs.writeFileString(paths.secret, "SECRET-7319\n");
  const events: Array<AgentSessionEvent> = [];
  const reply = yield* runSupervisorTurn(
    SupervisorTurn.make({
      session: AgentSessionId.make(`${harness}-computer`),
      brain: BrainSpec.make({
        harness: Harness.make(harness),
        model: ModelId.make(model),
        effort: "low",
      }),
      seat: SupervisorSeat.make({
        host: LocalProcess.make(),
        placement: "computer",
        worker: computer,
        cwd: WorkingDirectory.make(paths.cwd),
        environment,
        credential: "host-login",
        restored: false,
      }),
      saved: Option.none(),
      usage: Option.none(),
      message: ask(paths),
    }),
    Toolkit.empty,
    (event) => Effect.sync(() => events.push(event)),
  );
  return Option.some({
    message: reply.message,
    secret: paths.secret,
    calls: events.flatMap((event) => {
      if (event._tag !== "ToolStarted") return [];
      const finished = events.find(
        (other) => other._tag === "ToolFinished" && other.callId === event.callId,
      );
      assert(finished?._tag === "ToolFinished", `${event.tool} returned a result`);
      return [{ tool: event.tool, input: jsonKey(event.input), result: finished }];
    }),
    files: yield* fs.readDirectory(paths.cwd),
    readme: yield* fs.readFileString(`${paths.cwd}/README.md`),
  });
});
