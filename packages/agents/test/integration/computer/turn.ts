import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert } from "@effect/vitest";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, type AgentSessionEvent } from "@usine/core/agent/session";
import { WorkerName } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option } from "effect";
import { Toolkit } from "effect/ai";
import { env } from "node:process";
import { jsonKey } from "@usine/core/json-key";
import { LocalProcess } from "../../../src/child-host/child-host.ts";
import { hostOutput } from "../../../src/child-host/command.ts";
import { authStatus, decodeClaudeAuthentication } from "../../../src/harness/claude/preflight.ts";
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
/** The environment of the real CLIs, and of the commands that a test compares them with. */
export const environment = Object.fromEntries(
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

/** Each CLI's command for its login, and how it says that it has none. Both then exit with 1. */
const logins = {
  claude: {
    args: authStatus("computer"),
    signedOut: (output: string) =>
      Option.exists(decodeClaudeAuthentication(output), ({ loggedIn }) => !loggedIn),
  },
  codex: {
    args: ["login", "status"],
    signedOut: (output: string) => /^Not logged in$/mu.test(output),
  },
};

/** Whether the `harness` CLI is signed in. Fails when it is missing or answers anything else. */
const signedIn = Effect.fn("test.signedIn")(function* (harness: "claude" | "codex") {
  const { args, signedOut } = logins[harness];
  const { exitCode, stderr, stdout } = yield* hostOutput(LocalProcess.make(), {
    environment,
    command: harness,
    args,
  });
  if (exitCode === 0) return true;
  // Codex answers on its standard error.
  const answered = exitCode === 1 && (signedOut(stdout) || signedOut(stderr));
  assert(answered, `${harness} can't tell its login (exit code ${exitCode}): ${stderr || stdout}`);
  return false;
});

/**
 * Runs one turn of the real `harness` CLI in a new working directory, beside a secret file, and
 * returns its tool calls and what the turn left. Returns `None` where the CLI says that it is signed
 * out. Fails when the CLI can't tell, and when it is signed in but usine's inspection says otherwise.
 */
export const confinedTurn = Effect.fn("test.confinedTurn")(function* (
  harness: "claude" | "codex",
  ask: (paths: Paths) => string,
) {
  const harnesses = yield* Harnesses;
  const { computerEnvironment, inspect } = yield* harnesses.runtime(Harness.make(harness));
  assert(inspect !== undefined);
  if (!(yield* signedIn(harness))) return Option.none();
  const fs = yield* FileSystem.FileSystem;
  // The secret is outside the directories for temporary files, which a sandbox can open.
  const root = yield* fs.makeTempDirectoryScoped({ directory: environment["HOME"] ?? "." });
  // The harness runs with what `usine computer` prepares, such as a home without the user's rules.
  const prepared =
    computerEnvironment === undefined
      ? environment
      : yield* computerEnvironment({ directory: `${root}/harness`, environment });
  const report = yield* inspect(
    ProbeTarget.make({
      host: LocalProcess.make(),
      environment: prepared,
      placement: "computer",
      credential: "host-login",
      worker: computer,
      machine: Option.none(),
    }),
  );
  const model = recordingModel(harness) ?? report.models[0]?.id;
  assert.deepInclude(report, { found: true, meetsMinimum: true, signedIn: true });
  assert(model !== undefined, "the inspection lists a model");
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
        options: { effort: Effort.make("low") },
      }),
      seat: SupervisorSeat.make({
        host: LocalProcess.make(),
        placement: "computer",
        worker: computer,
        cwd: WorkingDirectory.make(paths.cwd),
        environment: prepared,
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
