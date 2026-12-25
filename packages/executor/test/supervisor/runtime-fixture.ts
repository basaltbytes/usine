// @stub-spawner
// The fake command boundary synchronously checks mount sources.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { existsSync } from "node:fs";
import { type Duration, Effect, Layer, PlatformError, Redacted, Sink, Stream } from "effect";
import { ChildProcessSpawner, type CommandLine } from "effect/process";
import { TestClock } from "effect/testing";
import { memoryHomesLayer } from "../../src/supervisor/homes/memory.ts";
import type { ModelRoute, SupervisorRoute } from "../../src/supervisor/route.ts";

/** Returns the command's arguments with any `Redacted` value revealed. */
export const plainArgs = (command: {
  readonly args: ReadonlyArray<CommandLine.Word>;
}): Array<string> =>
  command.args.map((arg) => (Redacted.isRedacted(arg) ? Redacted.value(arg) : arg));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * What a fake command prints and its exit code, and where its stdin goes, or `hang` for one that
 * never exits.
 */
export type Answer =
  | {
      readonly stdout: string | Stream.Stream<Uint8Array>;
      readonly stderr?: string | Stream.Stream<Uint8Array>;
      readonly exitCode: number;
      readonly duration?: Duration.Input;
      /** Takes the command's stdin instead of `inputs`. */
      readonly stdin?: Sink.Sink<void, Uint8Array>;
    }
  | "hang";

/** A command line and the text that the command read from its stdin. */
export interface Input {
  readonly command: ReadonlyArray<string>;
  readonly text: string;
}

/**
 * A spawner that answers each command with `answer`, and on which a command that `answer` leaves
 * `undefined` is missing, as on a host without it. Records every command line in `calls`, each
 * released command in `releases`, and what each command read from its stdin in `inputs`.
 */
export const spawning = (
  answer: (command: string, args: ReadonlyArray<string>) => Answer | undefined,
  calls: Array<ReadonlyArray<string>> = [],
  releases: Array<ReadonlyArray<string>> = [],
  inputs: Array<Input> = [],
) =>
  Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") return yield* Effect.die("unexpected pipeline");
        const line = [command.command, ...plainArgs(command)];
        calls.push(line);
        const answered = answer(command.command, plainArgs(command));
        if (answered === undefined)
          return yield* PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            description: `spawn ${command.command} ENOENT`,
          });
        const output = (value: string | Stream.Stream<Uint8Array>) =>
          Stream.isStream(value) ? value : Stream.make(encoder.encode(value));
        let read = "";
        const handle = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode:
            answered === "hang"
              ? Effect.never
              : Effect.succeed(ChildProcessSpawner.ExitCode(answered.exitCode)).pipe(
                  Effect.delay(answered.duration ?? 0),
                ),
          isRunning: Effect.succeed(answered === "hang"),
          kill: () => Effect.void,
          stdin:
            answered !== "hang" && answered.stdin !== undefined
              ? answered.stdin
              : Sink.forEach((chunk: Uint8Array) =>
                  Effect.sync(() => {
                    read += decoder.decode(chunk);
                  }),
                ),
          stdout: answered === "hang" ? Stream.never : output(answered.stdout),
          stderr: answered === "hang" ? Stream.never : output(answered.stderr ?? ""),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
        return yield* Effect.acquireRelease(Effect.succeed(handle), () =>
          Effect.sync(() => {
            releases.push(line);
            if (read !== "") inputs.push({ command: line, text: read });
          }),
        );
      }),
    ),
  );

export interface RuntimeState {
  /** Whether the host doesn't have the runtime; `podmanAndDocker` reads it. */
  missing?: boolean;
  /** Whether the model relay of a turn's sandbox, but not of the startup check's, accepts connections. */
  starts: boolean;
  /** Whether the model relay of the startup check's sandbox accepts connections; by default it does. */
  checkStarts?: boolean;
  /**
   * How the startup check's request through the model relay answers; by default it gets the
   * relay's refusal and exits with 0.
   */
  relayCheck?: Answer;
  /**
   * How the bridge of the model relay of a sandbox for `conversation` answers; by default it
   * stays open until its scope closes, as a bridge that carries no request.
   */
  bridge?: (conversation: string) => Answer;
  /** Whether `run` of a turn's sandbox, but not of the startup check's, never exits. */
  hangStart?: boolean;
  /** Whose sandbox, the startup check's or a turn's, runs without its resource limits. */
  rejectLimits?: "check" | "turn";
  /** Whose containers `rm` fails to remove: a conversation's, or `""` for those in `left`. */
  keeps?: string;
  /** How `info` answers; by default Podman runs without root. */
  info?: Answer;
  /** How `ps` answers; by default it lists the containers that the runtime still runs. */
  list?: Answer;
  image?: Answer;
  pull?: Answer;
  /** How `tar -c` in a sandbox answers; by default it prints `archive` and exits with 0. */
  archive?: Answer;
  /** How `tar -x` in a sandbox answers; by default it exits with 0. */
  restore?: Answer;
}

/** The conversation label of the startup check's container. */
export const CHECK_CONVERSATION = "usine-startup-check";

/**
 * Waits in real time until `calls` holds a command that `matches`, for less than the package's
 * 30-second test timeout.
 */
export const untilCalled = (
  calls: ReadonlyArray<ReadonlyArray<string>>,
  matches: (args: ReadonlyArray<string>) => boolean,
) =>
  TestClock.withLive(
    Effect.sleep("10 millis").pipe(
      Effect.repeat({ until: () => calls.some(matches) }),
      Effect.timeout("25 seconds"),
    ),
  );

/** The arguments of a `podman exec` after its options: the container and the command. */
const execCommand = (args: ReadonlyArray<string>) => {
  const command = args.slice(1).filter((arg) => arg !== "--interactive");
  return command[0] === "--detach-keys" ? command.slice(2) : command;
};

/**
 * How a container runtime answers that runs every command, and lists `left` as the containers that
 * it still runs. As Podman does, `run` refuses a `--mount` whose host path doesn't exist.
 * `relay.starts` says whether a turn's model relay accepts connections, `relay.relayCheck` how the
 * startup check's request through its relay answers, `relay.bridge` how each relay's bridge
 * answers, and `removes` whether `rm` succeeds.
 */
const runtimeAnswers = (left: ReadonlyArray<string>, relay: RuntimeState, removes = true) => {
  const containers = new Map(left.map((name) => [name, ""]));
  return (args: ReadonlyArray<string>): Answer => {
    if (args[0] === "image") return relay.image ?? { stdout: "", exitCode: 1 };
    if (args[0] === "pull") return relay.pull ?? { stdout: "", exitCode: 0 };
    if (args[0] === "info") return relay.info ?? { stdout: "true", exitCode: 0 };
    if (args[0] === "ps") {
      if (relay.list !== undefined) return relay.list;
      const filter = args.find((arg) => arg.startsWith("label=usine.supervisor.conversation="));
      return {
        stdout: [...containers]
          .filter(
            ([, conversation]) =>
              filter === undefined ||
              filter === `label=usine.supervisor.conversation=${conversation}`,
          )
          .map(([name]) => name)
          .join("\n"),
        exitCode: 0,
      };
    }
    if (args[0] === "exec") {
      const [name, program, flag, , ...rest] = execCommand(args);
      if (program === "node" && args.includes("--interactive"))
        return relay.bridge?.(containers.get(name!) ?? "") ?? "hang";
      if (program === "node" && rest.length > 1)
        return relay.relayCheck ?? { stdout: "", exitCode: 0 };
      if (program === "node")
        return {
          stdout: "",
          exitCode: (
            containers.get(name!) === CHECK_CONVERSATION
              ? (relay.checkStarts ?? true)
              : relay.starts
          )
            ? 0
            : 1,
        };
      if (program === "sh" && flag === "-ec") {
        const sandbox = containers.get(name!) === CHECK_CONVERSATION ? "check" : "turn";
        return { stdout: "", exitCode: relay.rejectLimits === sandbox ? 1 : 0 };
      }
      if (program === "tar" && flag === "-c")
        return relay.archive ?? { stdout: "archive", exitCode: 0 };
      if (program === "tar" && flag === "-x") return relay.restore ?? { stdout: "", exitCode: 0 };
      return { stdout: "", exitCode: 0 };
    }
    if (args[0] === "rm") {
      if (!removes || (relay.keeps !== undefined && relay.keeps === containers.get(args[2]!)))
        return { stdout: "", stderr: "Error: cannot remove container", exitCode: 125 };
      containers.delete(args[2]!);
    }
    if (args[0] === "run") {
      const sources = args.flatMap((arg, index) =>
        args[index - 1] === "--mount" && arg.startsWith("type=bind")
          ? [arg.match(/"source=((?:[^"]|"")*)"/u)?.[1]?.replaceAll('""', '"')]
          : [],
      );
      const missing = sources.find((source) => source !== undefined && !existsSync(source));
      if (missing !== undefined)
        return {
          stdout: "",
          stderr: `Error: statfs ${missing}: no such file or directory`,
          exitCode: 125,
        };
      const name = args[args.indexOf("--name") + 1]!;
      const conversation = args
        .find((arg) => arg.startsWith("usine.supervisor.conversation="))!
        .slice("usine.supervisor.conversation=".length);
      containers.set(name, conversation);
      if (relay.hangStart === true && conversation !== CHECK_CONVERSATION) return "hang";
    }
    return { stdout: "", exitCode: 0 };
  };
};

/** A host with only Podman, which answers as `runtimeAnswers`. Provides saved homes in memory too. */
export const podman = (
  calls: Array<ReadonlyArray<string>>,
  left: ReadonlyArray<string> = [],
  relay: RuntimeState = { starts: true },
  removes = true,
  releases: Array<ReadonlyArray<string>> = [],
  inputs: Array<Input> = [],
) => {
  const answer = runtimeAnswers(left, relay, removes);
  return Layer.merge(
    spawning(
      (command, args) => (command === "podman" ? answer(args) : undefined),
      calls,
      releases,
      inputs,
    ),
    memoryHomesLayer,
  );
};

/** The state of one runtime of `podmanAndDocker`, and the containers that it still runs. */
export interface HostRuntime {
  readonly state: RuntimeState;
  readonly left?: ReadonlyArray<string>;
}

/** A host with Podman and Docker, each with its own containers. Provides saved homes in memory too. */
export const podmanAndDocker = (
  calls: Array<ReadonlyArray<string>>,
  hosts: { readonly podman: HostRuntime; readonly docker: HostRuntime },
) => {
  const answers = new Map(
    Object.entries(hosts).map(([runtime, { state, left = [] }]) => {
      const answer = runtimeAnswers(left, state);
      return [
        runtime,
        (args: ReadonlyArray<string>) => (state.missing === true ? undefined : answer(args)),
      ];
    }),
  );
  return Layer.merge(
    spawning((command, args) => answers.get(command)?.(args), calls),
    memoryHomesLayer,
  );
};

/** The `run` calls of turns in `calls`, without the startup check's. */
export const turnRuns = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(
    (args) =>
      args[1] === "run" && !args.includes(`usine.supervisor.conversation=${CHECK_CONVERSATION}`),
  );

/** A route through a worker gateway that opens as `route` and can't tell which credentials it holds. */
export const gatewayRoute = (route: ModelRoute): SupervisorRoute => ({
  kind: "gateway",
  open: Effect.succeed(route),
  missing: () => Effect.succeedNone,
});
