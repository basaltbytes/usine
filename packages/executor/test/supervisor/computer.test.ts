// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { catalog, HarnessCatalog } from "@usine/agents/harness";
import { Harnesses, type HarnessRuntime, type ProbeTarget } from "@usine/agents/harness/node";
import { SeatRequest } from "@usine/agents/supervisor";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessReady } from "@usine/core/agent/capability";
import { AgentSessionId } from "@usine/core/agent/session";
import { HarnessReport } from "@usine/core/computer";
import { ConfigProvider, Effect, FileSystem, Option } from "effect";
import { makeComputerSeats } from "../../src/supervisor/supervisor.ts";

const claude = Harness.make("claude");
const brain = BrainSpec.make({
  harness: claude,
  model: ModelId.make("claude-sonnet-5-5"),
  effort: "low",
});
const request = SeatRequest.make({
  conversation: AgentSessionId.make("conversation-1"),
  harness: claude,
  model: brain.model,
  sources: [],
});

/** The model keys and base URLs that a member's shell can hold. */
const billed = {
  ANTHROPIC_API_KEY: "sk-ant-billed",
  ANTHROPIC_AUTH_TOKEN: "billed",
  ANTHROPIC_BASE_URL: "https://billed.example",
  OPENAI_API_KEY: "sk-billed",
  OPENAI_BASE_URL: "https://billed.example/v1",
  CLAUDE_CODE_OAUTH_TOKEN: "billed",
};

/** A Claude Code runtime that records each target it checks. Its sessions are never opened. */
const checking = (targets: Array<ProbeTarget>) => {
  const unused = () => Effect.die("The seat opens no session");
  const runtime: HarnessRuntime = {
    id: claude,
    open: unused,
    complete: unused,
    stop: unused,
    preflight: (_brain, target) =>
      Effect.sync(() => {
        targets.push(target);
        return HarnessReady.make({ harness: claude });
      }),
    inspect: (target) =>
      Effect.sync(() => {
        targets.push(target);
        return HarnessReport.make({
          harness: claude,
          found: true,
          version: Option.some("9.0.0"),
          minimumVersion: "2.0.0",
          meetsMinimum: true,
          signedIn: false,
          signIn: Option.none(),
          models: [],
        });
      }),
  };
  return Harnesses.layerFrom(
    HarnessCatalog.make({ descriptors: catalog.descriptors.filter(({ id }) => id === claude) }),
    [runtime],
  );
};

/** Writes a login shell whose profile prints `noise` and sets `PATH`. */
const loginShell = Effect.fn(function* (directory: string, path: string) {
  const fs = yield* FileSystem.FileSystem;
  const shell = `${directory}/shell`;
  yield* fs.writeFileString(
    shell,
    `#!/bin/sh\necho "Welcome back"\nfor command; do :; done\nPATH='${path}:/usr/bin:/bin' exec /bin/sh -c "$command"\n`,
  );
  yield* fs.chmod(shell, 0o755);
  return shell;
});

const seatsWith = (
  root: string,
  env: Record<string, string>,
  targets: Array<ProbeTarget>,
  binaries: ReadonlyMap<Harness, string> = new Map(),
) =>
  makeComputerSeats({ root, binaries }).pipe(
    Effect.provide([checking(targets), ConfigProvider.layer(ConfigProvider.fromEnv({ env }))]),
  );

describe("the supervisor on a member's computer", () => {
  it.live(
    "gives the harness none of the model keys of the member's shell, and lets it only read",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "computer-" });
        const shell = yield* loginShell(root, "/home/ada/.local/bin");
        const targets: Array<ProbeTarget> = [];
        const seats = yield* seatsWith(
          root,
          { ...billed, HOME: "/home/ada", SHELL: shell, PATH: "/usr/bin:/bin" },
          targets,
        );
        const seat = yield* Effect.scoped(seats.open(request));
        const unavailable = yield* seats.brainUnavailable(brain);
        assert.isTrue(Option.isNone(unavailable));
        const reports = yield* seats.inspect;
        assert.deepStrictEqual(
          reports.map(({ harness }) => harness),
          [claude],
        );
        assert.strictEqual(targets.length, 2);
        for (const environment of [
          seat.environment,
          ...targets.map((target) => target.environment),
        ]) {
          assert.doesNotHaveAnyKeys(environment, Object.keys(billed));
          assert.strictEqual(environment["HOME"], "/home/ada");
          assert.strictEqual(
            environment["PATH"],
            "/home/ada/.local/bin:/usr/bin:/bin",
            "an app started outside a terminal finds what the login shell finds",
          );
        }
        assert.deepStrictEqual(
          [seat.placement, seat.credential, seat.tools],
          ["computer", "host-login", "read"],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "runs the binary that the member set, and this process's PATH without a login shell",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "computer-" });
        const chosen = `${root}/claude-next`;
        yield* fs.writeFileString(chosen, "#!/bin/sh\n");
        const seats = yield* seatsWith(
          root,
          { HOME: "/home/ada", SHELL: `${root}/missing-shell`, PATH: "/usr/bin:/bin" },
          [],
          new Map([[claude, chosen]]),
        );
        const { environment } = yield* Effect.scoped(seats.open(request));
        assert.strictEqual(environment["PATH"], `${root}/bin:/usr/bin:/bin`);
        const linked = yield* fs.readLink(`${root}/bin/claude`);
        assert.strictEqual(linked, chosen);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
