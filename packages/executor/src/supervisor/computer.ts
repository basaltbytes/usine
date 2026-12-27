// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's FileSystem can't check whether this process can run a file.
import { access, constants } from "node:fs/promises";
import { LocalProcess } from "@usine/agents/child-host";
import { Harnesses, ProbeTarget } from "@usine/agents/harness/node";
import { SupervisorUnavailable } from "@usine/agents/supervisor";
import type { Harness } from "@usine/core/agent/brain";
import { WorkerName } from "@usine/core/worker";
import { Array as Arr, Duration, Effect, FileSystem, Option, Path, Ref } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { allowlistedEnvironment, collectOutput } from "../child-command.ts";
import { HOST_ENVIRONMENT_ALLOWLIST, harnessDefaults } from "../child-environment.ts";
import { processSeats } from "./process.ts";

/** The worker name of a member's computer in login locks and logs. */
const COMPUTER_WORKER = WorkerName.make("computer");

/** Where the supervisor's harness runs on a member's computer. */
export interface ComputerSeatOptions {
  /** The data directory of the computer's usine process. */
  readonly root: string;
  /** The binary that the member set for a harness, instead of the one on their `PATH`. */
  readonly binaries: ReadonlyMap<Harness, string>;
}

const PATH_START = "__USINE_PATH_START__";
const PATH_END = "__USINE_PATH_END__";
const LOGIN_SHELL_TIMEOUT = Duration.seconds(10);

/**
 * Returns the `PATH` of the member's login shell, which an app started outside a terminal doesn't
 * have, or `fallback` when the shell doesn't answer. The shell's profile can print anything around
 * it.
 */
const loginShellPath = Effect.fn("SupervisorComputer.loginShellPath")(function* (
  environment: Readonly<Record<string, string>>,
  fallback: string,
) {
  const shell = environment["SHELL"];
  if (shell === undefined || shell === "") return fallback;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const printed = yield* collectOutput(
    "preflight",
    shell,
    spawner.spawn(
      ChildProcess.make(
        shell,
        ["-l", "-i", "-c", `printf '${PATH_START}%s${PATH_END}' "$(printenv PATH)"`],
        { env: environment, extendEnv: false, stdin: "ignore" },
      ),
    ),
    1024 * 1024,
  ).pipe(Effect.timeout(LOGIN_SHELL_TIMEOUT), Effect.option);
  const path = Option.flatMap(printed, ({ stdout }) => {
    const start = stdout.lastIndexOf(PATH_START);
    const end = stdout.indexOf(PATH_END, start);
    const found = start < 0 || end < 0 ? "" : stdout.slice(start + PATH_START.length, end);
    return found === "" ? Option.none() : Option.some(found);
  });
  if (Option.isNone(path))
    yield* Effect.logWarning("Could not read PATH from the login shell; using the one before", {
      shell,
      path: fallback,
    });
  return Option.getOrElse(path, () => fallback);
});

/** What separates the folders of a `PATH`. */
const pathDelimiter = Effect.map(Path.Path, ({ sep }) => (sep === "\\" ? ";" : ":"));

/** Whether `file` is a program that this process can run. Logs why a file can't be read. */
const isProgram = Effect.fn("SupervisorComputer.isProgram")(function* (file: string) {
  yield* Effect.annotateCurrentSpan({ file });
  const fs = yield* FileSystem.FileSystem;
  const isFile = yield* fs.stat(file).pipe(
    Effect.map(({ type }) => type === "File"),
    Effect.catchTag("PlatformError", ({ reason }) =>
      reason._tag === "NotFound"
        ? Effect.succeed(false)
        : Effect.logWarning("Can't tell whether a file is a program", {
            file,
            reason: reason._tag,
          }).pipe(Effect.as(false)),
    ),
  );
  if (!isFile) return false;
  return yield* Effect.tryPromise({
    try: () => access(file, constants.X_OK),
    catch: (cause) => ({ reason: cause instanceof Error ? cause.message : String(cause) }),
  }).pipe(
    Effect.as(true),
    Effect.catch(({ reason }) =>
      Effect.logInfo("Passed over a file that this process can't run", { file, reason }).pipe(
        Effect.as(false),
      ),
    ),
  );
});

/** Refuses a path that the member set and that has no program, instead of running another one. */
const requirePrograms = Effect.fn("SupervisorComputer.requirePrograms")(function* (
  binaries: ReadonlyMap<Harness, string>,
) {
  for (const [harness, binary] of binaries) {
    if (yield* isProgram(binary)) continue;
    yield* Effect.logWarning("The path that the member set for a harness has no program", {
      harness,
      binary,
    });
    return yield* SupervisorUnavailable.make({
      message: `${binary} isn't a program. Correct the path of ${harness}, or remove it`,
    });
  }
});

/** Returns a shell script that becomes `binary`, so that no other program runs when it can't. */
const launcherOf = (binary: string) =>
  `#!/bin/sh\nexec '${binary.replaceAll("'", `'\\''`)}' "$@"\n`;

/**
 * Writes a launcher for each binary that the member set, under its harness's name, in a new
 * directory under `root` that the scope removes, and returns that directory. A search of `PATH`
 * goes on after a program that can't start, such as a script without its interpreter, and would run
 * another binary of the harness. It ends at a launcher, which always starts. It fails when `PATH`
 * can't name a folder under `root`, or when no program can run from there.
 */
const launchBinaries = Effect.fn("SupervisorComputer.launchBinaries")(function* (
  root: string,
  binaries: ReadonlyMap<Harness, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const { sep } = yield* Path.Path;
  const delimiter = yield* pathDelimiter;
  if (root.includes(delimiter)) {
    yield* Effect.logWarning("PATH can't name the data folder, so its launchers wouldn't run", {
      root,
      delimiter,
    });
    return yield* SupervisorUnavailable.make({
      message: `The path of the data folder ${root} contains "${delimiter}", so your own binaries can't run from it. Choose another data folder`,
    });
  }
  yield* fs.makeDirectory(root, { recursive: true });
  // The member can choose a `root` that has other files, so only this new directory is usine's.
  const directory = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: "binaries-" });
  for (const [harness, binary] of binaries) {
    // Windows finds only an `.exe` by its name, and doesn't search on after it.
    if (sep === "\\") yield* fs.symlink(binary, `${directory}/${harness}.exe`);
    else {
      const launcher = `${directory}/${harness}`;
      yield* fs.writeFileString(launcher, launcherOf(binary), { mode: 0o700 });
      if (!(yield* isProgram(launcher)))
        return yield* SupervisorUnavailable.make({
          message: `Programs can't run from ${root}. Choose another data folder`,
        });
    }
    yield* Effect.logInfo("Using the harness binary that the member set", { harness, binary });
  }
  return directory;
});

/**
 * Prepares the environment of a harness on a member's computer, which `read` returns: the variables
 * that every harness session gets, without the model keys and base URLs that the member's shell can
 * hold, so the harness uses its stored sign-in. `PATH` is the one that the login shell has at that
 * time, after the launchers of the binaries that the member set, which last until the scope closes.
 * It fails when a path that the member set has no program.
 */
const memberEnvironment = Effect.fn("SupervisorComputer.memberEnvironment")(function* ({
  root,
  binaries,
}: ComputerSeatOptions) {
  const inherited = yield* allowlistedEnvironment(HOST_ENVIRONMENT_ALLOWLIST);
  const lastPath = yield* Ref.make(inherited["PATH"] ?? "/usr/local/bin:/usr/bin:/bin");
  let launchers = "";
  if (binaries.size > 0) {
    yield* requirePrograms(binaries);
    launchers = `${yield* launchBinaries(root, binaries)}${yield* pathDelimiter}`;
  }
  const read = Effect.gen(function* () {
    const fallback = yield* Ref.get(lastPath);
    const path = yield* loginShellPath(inherited, fallback);
    yield* Ref.set(lastPath, path);
    return { ...inherited, PATH: `${launchers}${path}` };
  });
  return { read };
});

/** The environment of a harness on a member's computer, as `memberEnvironment` reads it now. */
export const computerEnvironment = Effect.fn("SupervisorComputer.environment")(
  (options: ComputerSeatOptions) => Effect.flatMap(memberEnvironment(options), ({ read }) => read),
);

/**
 * Supervisor seats on a member's computer, on which the harness gets only the `read` tools. They
 * last until the scope closes. `inspect` reports each harness that can run there, without a model
 * call, and `binaryOf` returns the path of the program that a harness runs. Each `inspect` reads the
 * login shell's `PATH` again, which the seats use until the next one.
 */
export const makeComputerSeats = Effect.fn("SupervisorComputer.make")(function* (
  options: ComputerSeatOptions,
) {
  const harnesses = yield* Harnesses;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { read } = yield* memberEnvironment(options);
  const last = yield* Ref.make(Option.none<Effect.Success<typeof read>>());
  const readAgain = read.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.tap((environment) => Ref.set(last, Option.some(environment))),
  );
  /** The environment of the last `inspect`, or a new one before the first. */
  const current = Effect.flatMap(
    Ref.get(last),
    Option.match({ onNone: () => readAgain, onSome: Effect.succeed }),
  );
  /**
   * Returns the environment of `harness` here. A harness that keeps its own folder on a computer
   * prepares it each time, so that a sign-in that changed meanwhile applies.
   */
  const environmentOf = Effect.fn("SupervisorComputer.environmentOf")(function* (harness: Harness) {
    const runtime = yield* harnesses.runtime(harness);
    const member = yield* current;
    const environment =
      runtime.computerEnvironment === undefined
        ? member
        : yield* runtime
            .computerEnvironment({
              directory: `${options.root}/harnesses/${harness}`,
              environment: member,
            })
            .pipe(Effect.provideService(FileSystem.FileSystem, fs));
    return environment;
  });
  const { forgetChecks, ...seats } = yield* processSeats({
    worker: COMPUTER_WORKER,
    root: `${options.root}/conversations`,
    environment: (harness) =>
      environmentOf(harness).pipe(
        Effect.mapError(({ message }) => SupervisorUnavailable.make({ message })),
      ),
    placement: "computer",
    tools: "read",
  });
  const inspectOne = Effect.fn("SupervisorComputer.inspectOne")(
    function* (harness: Harness) {
      const { inspect } = yield* harnesses.runtime(harness);
      if (inspect === undefined) return Option.none();
      const environment = yield* environmentOf(harness);
      const target = ProbeTarget.make({
        host: LocalProcess.make(),
        environment: { ...environment, ...harnessDefaults },
        placement: "computer",
        credential: "host-login",
        worker: COMPUTER_WORKER,
        machine: Option.none(),
      });
      return yield* Effect.asSome(inspect(target));
    },
    // The instance can't choose a harness that the report leaves out.
    (effect, harness) =>
      effect.pipe(
        Effect.catch(({ message }) =>
          Effect.logWarning("Left a harness out of the computer's report", {
            harness,
            reason: message,
          }).pipe(Effect.as(Option.none())),
        ),
      ),
  );
  const inspect = Effect.fn("SupervisorComputer.inspect")(function* () {
    yield* readAgain;
    // A refusal from before the member installed or signed in to a harness must not outlive this.
    yield* forgetChecks;
    yield* Effect.logInfo("Forgot the preflights of the harnesses: a new check of them starts", {
      worker: COMPUTER_WORKER,
    });
    const reports = yield* Effect.forEach(harnesses.catalog.ids, inspectOne, {
      concurrency: "unbounded",
    });
    return Arr.getSomes(reports);
  });
  const delimiter = yield* pathDelimiter;
  const path = yield* Path.Path;
  const names = (harness: Harness) =>
    delimiter === ";" ? [`${harness}.exe`, `${harness}.cmd`] : [harness];
  const binaryOf = Effect.fn("SupervisorComputer.binaryOf")(function* (harness: Harness) {
    const set = options.binaries.get(harness);
    if (set !== undefined) return Option.some(set);
    const member = yield* current;
    for (const folder of member.PATH.split(delimiter))
      for (const name of names(harness))
        if (folder !== "" && (yield* isProgram(path.join(folder, name))))
          return Option.some(path.join(folder, name));
    return Option.none<string>();
  });
  return { ...seats, inspect: inspect(), binaryOf };
});
