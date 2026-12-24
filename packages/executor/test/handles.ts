// @stub-spawner
import { STDIN_ENVIRONMENT_PREFIX } from "@usine/agents/child-host";
import { Deferred, Effect, Predicate, Schema, Sink, Stream } from "effect";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";

const encoder = new TextEncoder();

/** Returns the handle of a process that printed `stdout` and exited. */
export const oneShotHandle = (stdout: string, exitCode: number, stderr = "") => {
  const stdoutBytes = encoder.encode(stdout);
  const stderrBytes = encoder.encode(stderr);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    stdin: Sink.drain,
    stdout: stdout.length === 0 ? Stream.empty : Stream.make(stdoutBytes),
    stderr: stderr.length === 0 ? Stream.empty : Stream.make(stderrBytes),
    all: Stream.make(stdoutBytes, stderrBytes),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

/** An SSH client handle that never outputs or exits, like one waiting for a banner. */
export const stalledHandle = ChildProcessSpawner.makeHandle({
  pid: ChildProcessSpawner.ProcessId(1),
  stdin: Sink.drain,
  stdout: Stream.never,
  stderr: Stream.never,
  all: Stream.never,
  exitCode: Effect.never,
  isRunning: Effect.succeed(true),
  kill: () => Effect.void,
  getInputFd: () => Sink.drain,
  getOutputFd: () => Stream.empty,
  unref: Effect.succeed(Effect.void),
});

/** Matches the remote line of a harness that stays open to answer requests for its models. */
const MODEL_LIST = /exec 'claude' .*'stream-json'|exec 'codex' .*'app-server'/u;

/** Returns whether the remote `line` starts a harness that a preflight asks for its models. */
export const startsModelList = (line: string): boolean => MODEL_LIST.test(line);

const InitializeRequest = Schema.fromJsonString(
  Schema.Struct({
    request_id: Schema.String,
    request: Schema.Struct({ subtype: Schema.Literal("initialize") }),
  }),
);
const Json = Schema.fromJsonString(Schema.Json);

/** Returns the reply of Claude Code to the SDK's `initialize` request in `line`, with `models`. */
const claudeReply = Effect.fn("FakeClaude.initialize")(
  function* (line: string, models: ReadonlyArray<string>) {
    const { request_id } = yield* Schema.decodeEffect(InitializeRequest)(line);
    const reply = yield* Schema.encodeEffect(Json)({
      type: "control_response",
      response: {
        subtype: "success",
        request_id,
        response: {
          commands: [],
          models: models.map((value) => ({ value, displayName: value, description: value })),
          account: {},
        },
      },
    });
    return `${reply}\n`;
  },
  (effect) => Effect.orElseSucceed(effect, () => ""),
);

/**
 * Returns the handle of a harness that `command` starts with the remote `line` to read its models. It lists `models` as
 * Claude Code does, until it is stopped. Without `models`, or as Codex, it exits on its first
 * request. `started` gets the process's stdin environment block, or `""` if it has none.
 */
export const modelListHandle = Effect.fn("FakeHarness.listModels")(function* (
  command: ChildProcess.StandardCommand,
  line: string,
  models: ReadonlyArray<string> | undefined,
  started: (environment: string) => void,
) {
  const configured = command.options.stdin;
  const stdin = Predicate.hasProperty(configured, "stream") ? configured.stream : configured;
  if (!Stream.isStream(stdin)) return yield* Effect.die("the harness has no input stream");
  const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const stop = (code: number) =>
    Deferred.succeed(exit, ChildProcessSpawner.ExitCode(code)).pipe(Effect.asVoid);
  let awaitsEnvironment = line.startsWith(STDIN_ENVIRONMENT_PREFIX);
  if (!awaitsEnvironment) started("");
  const stdout = stdin.pipe(
    Stream.map((chunk) => (chunk instanceof Uint8Array ? chunk : new Uint8Array())),
    Stream.decodeText(),
    Stream.splitLines,
    Stream.mapEffect((input) => {
      if (awaitsEnvironment) {
        awaitsEnvironment = false;
        return Effect.sync(() => started(input)).pipe(Effect.as(""));
      }
      return models === undefined || !line.includes("'claude'")
        ? stop(1).pipe(Effect.as(""))
        : claudeReply(input, models);
    }),
    Stream.filter((output) => output !== ""),
    Stream.map((output) => encoder.encode(output)),
    Stream.interruptWhen(Deferred.await(exit)),
    Stream.orDie,
  );
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(4),
    stdin: Sink.drain,
    stdout,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Deferred.await(exit),
    isRunning: Effect.map(Deferred.isDone(exit), (done) => !done),
    kill: () => stop(143),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
});
