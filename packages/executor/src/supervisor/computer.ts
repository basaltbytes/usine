import { LocalProcess } from "@usine/agents/child-host";
import { Harnesses, ProbeTarget } from "@usine/agents/harness/node";
import type { Harness } from "@usine/core/agent/brain";
import { WorkerName } from "@usine/core/worker";
import { Array as Arr, Duration, Effect, FileSystem, Option } from "effect";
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
 * have, or this process's `PATH` when the shell doesn't answer. The shell's profile can print
 * anything around it.
 */
const loginShellPath = Effect.fn("SupervisorComputer.loginShellPath")(function* (
  environment: Readonly<Record<string, string>>,
) {
  const inherited = environment["PATH"] ?? "/usr/local/bin:/usr/bin:/bin";
  const shell = environment["SHELL"];
  if (shell === undefined || shell === "") return inherited;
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
    yield* Effect.logWarning("Could not read PATH from the login shell; using this process's", {
      shell,
    });
  return Option.getOrElse(path, () => inherited);
});

/**
 * Links each binary that the member set under its harness's name, in a new directory under `root`
 * that the scope removes, and returns that directory.
 */
const linkBinaries = Effect.fn("SupervisorComputer.linkBinaries")(function* (
  root: string,
  binaries: ReadonlyMap<Harness, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(root, { recursive: true });
  // The member can choose a `root` that has other files, so only this new directory is usine's.
  const directory = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: "binaries-" });
  yield* Effect.forEach(
    binaries,
    ([harness, binary]) =>
      fs
        .symlink(binary, `${directory}/${harness}`)
        .pipe(
          Effect.andThen(
            Effect.logInfo("Using the harness binary that the member set", { harness, binary }),
          ),
        ),
    { discard: true },
  );
  return directory;
});

/**
 * The environment of a harness on a member's computer: the variables that every harness session
 * gets, without the model keys and base URLs that the member's shell can hold, so the harness uses
 * its stored sign-in. `PATH` is the login shell's, after the binaries that the member set, whose
 * links last until the scope closes.
 */
export const computerEnvironment = Effect.fn("SupervisorComputer.environment")(function* ({
  root,
  binaries,
}: ComputerSeatOptions) {
  const environment = yield* allowlistedEnvironment(HOST_ENVIRONMENT_ALLOWLIST);
  const path = yield* loginShellPath(environment);
  if (binaries.size === 0) return { ...environment, PATH: path };
  const directory = yield* linkBinaries(root, binaries);
  return { ...environment, PATH: `${directory}:${path}` };
});

/**
 * Supervisor seats on a member's computer, on which the harness gets only the `read` tools. They
 * last until the scope closes. `inspect` reports each harness that can run there, without a model call.
 */
export const makeComputerSeats = Effect.fn("SupervisorComputer.make")(function* (
  options: ComputerSeatOptions,
) {
  const harnesses = yield* Harnesses;
  const environment = yield* computerEnvironment(options);
  const seats = yield* processSeats({
    worker: COMPUTER_WORKER,
    root: `${options.root}/conversations`,
    environment,
    placement: "computer",
    tools: "read",
  });
  const target = ProbeTarget.make({
    host: LocalProcess.make(),
    environment: { ...environment, ...harnessDefaults },
    placement: "computer",
    credential: "host-login",
    worker: COMPUTER_WORKER,
    machine: Option.none(),
  });
  const inspect = Effect.fn("SupervisorComputer.inspect")(function* () {
    const reports = yield* Effect.forEach(
      harnesses.catalog.ids,
      (id) =>
        Effect.flatMap(harnesses.runtime(id), (runtime) =>
          runtime.inspect === undefined
            ? Effect.succeedNone
            : Effect.asSome(runtime.inspect(target)),
        ),
      { concurrency: "unbounded" },
      // Every harness of the catalog has a runtime.
    ).pipe(Effect.orDie);
    return Arr.getSomes(reports);
  });
  return { ...seats, inspect: inspect() };
});
