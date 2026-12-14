import { NodeCrypto } from "@effect/platform-node";
import { Effect, Layer, Redacted, Semaphore, Sink, Stream } from "effect";
import { ChildProcessSpawner, type CommandLine } from "effect/process";
import { claudeChildLayer } from "../../../src/harness/claude/claude.ts";
import { ChildSessionJournal, HostLoginLock } from "../../../src/runtime.ts";

/** Returns the command's arguments with any `Redacted` value revealed. */
const plainArgs = (command: { readonly args: ReadonlyArray<CommandLine.Word> }): Array<string> =>
  command.args.map((arg) => (Redacted.isRedacted(arg) ? Redacted.value(arg) : arg));

/** A single login lock for all Workers, since each test launches its children on one Worker. */
export const loginLock = Layer.effect(
  HostLoginLock,
  Effect.map(Semaphore.make(1), (mutex) =>
    HostLoginLock.of({ withLock: () => (effect) => mutex.withPermit(effect) }),
  ),
);

const encoder = new TextEncoder();

/**
 * Returns a process spawner for the backend's commands on Workers, which records each command line
 * and answers it with `exitCode` and `stdout`.
 */
export const workerCommands = (exitCode: number, stdout = "") => {
  const commands: Array<ReadonlyArray<string>> = [];
  const layer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") return yield* Effect.die("unexpected pipeline");
        commands.push([command.command, ...plainArgs(command)]);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.make(encoder.encode(stdout)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    ),
  );
  return { commands, layer };
};

/**
 * The Claude backend, with a login lock that the test can also acquire, `commands` on Workers, and
 * `journal` for its children's checkpoints.
 */
export const claudeChildWith = (
  commands: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>,
  journal: Layer.Layer<ChildSessionJournal> = ChildSessionJournal.layerNoop,
) =>
  claudeChildLayer.pipe(
    Layer.provideMerge(loginLock),
    Layer.provideMerge(journal),
    Layer.provide(commands),
    Layer.provide(NodeCrypto.layer),
  );

export const claudeChild = claudeChildWith(workerCommands(0).layer);
