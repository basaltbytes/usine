// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { catalog, HarnessCatalog } from "@usine/agents/harness";
import { Harnesses, type HarnessRuntime, type ProbeTarget } from "@usine/agents/harness/node";
import { SeatRequest } from "@usine/agents/supervisor";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessReady, HarnessUnavailableError } from "@usine/core/agent/capability";
import { AgentSessionId } from "@usine/core/agent/session";
import { HarnessReport } from "@usine/core/computer";
import {
  ConfigProvider,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Ref,
  Schedule,
  Scope,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { makeComputerSeats } from "../../src/supervisor/supervisor.ts";

const claude = Harness.make("claude");
const brain = BrainSpec.make({
  harness: claude,
  model: ModelId.make("claude-sonnet-5-5"),
  options: { effort: Effort.make("low") },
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

/**
 * A Claude Code runtime that records each target it checks, and prepares its environment with
 * `prepare`. Its preflight fails with `refusal`, if there is one. Its sessions are never opened.
 */
const checking = (
  targets: Array<ProbeTarget>,
  prepare?: HarnessRuntime["computerEnvironment"],
  refusal: Effect.Effect<Option.Option<string>> = Effect.succeedNone,
) => {
  const unused = () => Effect.die("The seat opens no session");
  const runtime: HarnessRuntime = {
    id: claude,
    open: unused,
    complete: unused,
    stop: unused,
    computerEnvironment: prepare,
    preflight: (_brain, target) =>
      Effect.gen(function* () {
        targets.push(target);
        const message = yield* refusal;
        if (Option.isNone(message)) return HarnessReady.make({ harness: claude });
        return HarnessUnavailableError.make({
          harness: claude,
          capability: "login",
          message: message.value,
        });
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
          problem: Option.none(),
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
  prepare?: HarnessRuntime["computerEnvironment"],
  refusal?: Effect.Effect<Option.Option<string>>,
) =>
  makeComputerSeats({ root, binaries }).pipe(
    Effect.provide([
      checking(targets, prepare, refusal),
      ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
    ]),
  );

/** Runs `claude` as a harness does, by its name on `PATH`, and returns what it wrote. */
const run = Effect.fn(function* (
  environment: Readonly<Record<string, string>>,
  ...args: ReadonlyArray<string>
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(
    ChildProcess.make("claude", args, { env: { ...environment }, extendEnv: false }),
  );
});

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
        assert.deepStrictEqual(
          targets.map(({ placement }) => placement),
          ["computer", "computer"],
          "the preflight and the inspection both run confined, as a turn does",
        );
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

  it.live("runs a harness with the environment that it prepared, and never with another", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "computer-" });
      const targets: Array<ProbeTarget> = [];
      const broken = yield* Ref.make(false);
      const seats = yield* seatsWith(
        root,
        { HOME: "/home/ada", SHELL: `${root}/missing-shell`, PATH: "/usr/bin:/bin" },
        targets,
        new Map(),
        ({ directory, environment }) =>
          Effect.flatMap(Ref.get(broken), (fails) =>
            fails
              ? HarnessUnavailableError.make({
                  harness: claude,
                  capability: "login",
                  message: "The folder is gone",
                })
              : Effect.succeed({ ...environment, OWN: directory }),
          ),
      );
      const seat = yield* Effect.scoped(seats.open(request));
      yield* seats.brainUnavailable(brain);
      yield* seats.inspect;
      assert.lengthOf(targets, 2);
      for (const { environment } of [seat, ...targets])
        assert.strictEqual(environment["OWN"], `${root}/harnesses/claude`);
      yield* Ref.set(broken, true);
      const refused = yield* seats.open(request).pipe(Effect.scoped, Effect.flip);
      assert.strictEqual(refused.message, "The folder is gone");
      const reports = yield* seats.inspect;
      assert.lengthOf(reports, 0);
      assert.lengthOf(targets, 2, "no process of the harness starts");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("uses this process's PATH when the login shell hangs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "computer-" });
      const shell = `${root}/shell`;
      yield* fs.writeFileString(shell, `#!/bin/sh\n: > ${root}/started\nexec sleep 600\n`);
      yield* fs.chmod(shell, 0o755);
      const seats = yield* seatsWith(
        root,
        { HOME: "/home/ada", SHELL: shell, PATH: "/usr/bin:/bin" },
        [],
      );
      const opened = yield* Effect.scoped(seats.open(request)).pipe(Effect.forkScoped);
      yield* fs
        .exists(`${root}/started`)
        .pipe(
          Effect.repeat({ until: (started) => started, schedule: Schedule.spaced("10 millis") }),
          TestClock.withLive,
        );
      yield* TestClock.adjust("10 seconds");
      const { environment } = yield* Fiber.join(opened);
      assert.strictEqual(environment["PATH"], "/usr/bin:/bin");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches an agent that the member installed or moved, which stays missing until a restart.
  it.live("uses the PATH that the login shell had at the last inspection", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "computer-" });
      const targets: Array<ProbeTarget> = [];
      const shell = yield* loginShell(root, "/before");
      const seats = yield* seatsWith(
        root,
        { HOME: "/home/ada", SHELL: shell, PATH: "/usr/bin:/bin" },
        targets,
      );
      const turnPath = Effect.scoped(seats.open(request)).pipe(
        Effect.map(({ environment }) => environment["PATH"]),
      );
      yield* seats.inspect;
      yield* seats.brainUnavailable(brain);
      yield* loginShell(root, "/after");
      const unchanged = yield* turnPath;
      assert.strictEqual(unchanged, "/before:/usr/bin:/bin");

      yield* seats.inspect;
      const changed = yield* turnPath;
      assert.strictEqual(changed, "/after:/usr/bin:/bin");
      yield* seats.brainUnavailable(brain);
      assert.deepStrictEqual(
        targets.map(({ environment }) => environment["PATH"]?.split(":")[0]),
        ["/before", "/before", "/after", "/after"],
        "the preflight of a turn runs again after an inspection",
      );

      yield* fs.remove(shell);
      yield* seats.inspect;
      const kept = yield* turnPath;
      assert.strictEqual(kept, changed, "a shell that doesn't answer once loses no agent");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches a turn that a refusal from before the member's sign-in stops after **Check again**.
  it.live("takes a turn right after an inspection, when the harness refused the one before", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "computer-" });
      const refusal = yield* Ref.make(Option.some("Not signed in"));
      const seats = yield* seatsWith(
        root,
        { HOME: "/home/ada", SHELL: `${root}/missing-shell`, PATH: "/usr/bin:/bin" },
        [],
        new Map(),
        undefined,
        Ref.get(refusal),
      );
      const reason = seats
        .brainUnavailable(brain)
        .pipe(Effect.map(Option.map(({ message }) => message)));
      const before = yield* reason;
      assert.deepStrictEqual(before, Option.some("Not signed in"));
      yield* Ref.set(refusal, Option.none());
      const cached = yield* reason;
      assert.deepStrictEqual(cached, before, "a refusal holds until it expires or a check");
      yield* seats.inspect;
      const after = yield* reason;
      assert.deepStrictEqual(after, Option.none());
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs the binary that the member set, and removes only its own launcher", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "computer-" });
      const chosen = `${root}/ada's claude`;
      yield* fs.writeFileString(chosen, '#!/bin/sh\necho "$0: $*"\n');
      yield* fs.chmod(chosen, 0o755);
      yield* fs.makeDirectory(`${root}/bin`);
      yield* fs.writeFileString(`${root}/bin/unrelated`, "#!/bin/sh\n");
      const process = yield* Scope.make();
      const seats = yield* seatsWith(
        root,
        { HOME: "/home/ada", SHELL: `${root}/missing-shell`, PATH: "/usr/bin:/bin" },
        [],
        new Map([[claude, chosen]]),
      ).pipe(Scope.provide(process));
      const { environment } = yield* Effect.scoped(seats.open(request));
      const [directory, ...inherited] = String(environment["PATH"]).split(":");
      assert.deepStrictEqual(inherited, ["/usr/bin", "/bin"]);
      const ran = yield* run(environment, "a b", "c");
      assert.strictEqual(ran, `${chosen}: a b c\n`);
      const kept = yield* fs.exists(String(directory));
      assert.isTrue(kept);
      const shown = yield* seats.binaryOf(claude);
      assert.deepStrictEqual(shown, Option.some(chosen));
      yield* Scope.close(process, Exit.void);
      const left = yield* fs.readDirectory(root);
      assert.sameMembers(left, ["bin", "ada's claude", "conversations"]);
      const program = yield* fs.exists(`${root}/bin/unrelated`);
      assert.isTrue(program, "the member's own programs stay");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches a launcher that the search of PATH passes over, so that it runs another binary.
  it.live("refuses a data folder whose launchers can't run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "computer-" });
      const chosen = `${root}/claude-next`;
      yield* fs.writeFileString(chosen, "#!/bin/sh\n");
      yield* fs.chmod(chosen, 0o755);
      const env = { HOME: "/home/ada", SHELL: `${root}/missing-shell`, PATH: "/usr/bin:/bin" };
      const refusal = (data: string) =>
        seatsWith(data, env, [], new Map([[claude, chosen]])).pipe(
          Effect.flip,
          Effect.map(({ message }) => message),
        );
      const split = yield* refusal(`${root}/data:2026`);
      assert.include(split, `${root}/data:2026 contains ":"`);

      // As on a volume that is mounted without programs.
      const withoutPrograms = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (path, data) => fs.writeFileString(path, data, { mode: 0o600 }),
      });
      const mounted = yield* refusal(`${root}/data`).pipe(
        Effect.provideService(FileSystem.FileSystem, withoutPrograms),
      );
      assert.include(mounted, `Programs can't run from ${root}/data`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches a search of PATH that goes on after the member's own binary can't start.
  it.live("never runs the binary on PATH when the one that the member set can't start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "computer-" });
      const chosen = `${root}/claude-next`;
      yield* fs.writeFileString(chosen, `#!${root}/no-interpreter\n`);
      yield* fs.chmod(chosen, 0o755);
      yield* fs.makeDirectory(`${root}/bin`);
      yield* fs.writeFileString(`${root}/bin/claude`, "#!/bin/sh\necho another\n");
      yield* fs.chmod(`${root}/bin/claude`, 0o755);
      const env = {
        HOME: "/home/ada",
        SHELL: `${root}/missing-shell`,
        PATH: `${root}/bin:/usr/bin:/bin`,
      };
      const seats = yield* seatsWith(root, env, [], new Map([[claude, chosen]]));
      const { environment } = yield* Effect.scoped(seats.open(request));
      const ran = yield* run(environment, "--version");
      assert.strictEqual(ran, "", "the member's binary has no interpreter, so nothing runs");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses a path without a program, instead of running the one on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "computer-" });
      const onPath = `${root}/bin`;
      yield* fs.makeDirectory(onPath);
      yield* fs.writeFileString(`${onPath}/claude`, "#!/bin/sh\n");
      const env = { HOME: "/home/ada", SHELL: `${root}/missing-shell`, PATH: `/missing:${onPath}` };
      const plain = yield* seatsWith(root, env, []);
      const unusable = yield* plain.binaryOf(claude);
      assert.isTrue(Option.isNone(unusable), "a file that can't run is no program");
      yield* fs.chmod(`${onPath}/claude`, 0o755);
      const found = yield* plain.binaryOf(claude);
      assert.deepStrictEqual(found, Option.some(`${onPath}/claude`));

      const missing = `${root}/gone/claude`;
      const refused = yield* seatsWith(root, env, [], new Map([[claude, missing]])).pipe(
        Effect.flip,
      );
      assert.include(refused.message, `${missing} isn't a program`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
