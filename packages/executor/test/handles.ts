// @stub-spawner
import { STDIN_ENVIRONMENT_PREFIX } from "@usine/agents/child-host";
import { Deferred, Effect, Option, Predicate, Schema, Sink, Stream } from "effect";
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
const MODEL_LIST =
  /exec 'claude' .*'stream-json'|exec 'codex' .*'app-server'|exec 'agy' 'acp'|exec 'node' '-e' .*opencode "\$@"/su;

/** Returns whether the remote `line` starts a harness that a preflight asks for its models. */
export const startsModelList = (line: string): boolean => MODEL_LIST.test(line);

/** The models that the harnesses of a fake machine list. A harness without an entry lists none. */
export interface ListedModels {
  readonly claude?: ReadonlyArray<string>;
  readonly codex?: ReadonlyArray<string>;
  readonly antigravity?: ReadonlyArray<string>;
  readonly opencode?: ReadonlyArray<{
    readonly id: string;
    readonly providerID: string;
    readonly enabled: boolean;
    readonly variants: ReadonlyArray<{ readonly id: string }>;
  }>;
}

const Json = Schema.fromJsonString(Schema.Json);
const ClaudeRequest = Schema.fromJsonString(
  Schema.Struct({
    request_id: Schema.String,
    request: Schema.Struct({ subtype: Schema.Literal("initialize") }),
  }),
);
const CodexRequest = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Int,
    method: Schema.Literals(["initialize", "account/read", "model/list"]),
  }),
);
const AcpRequest = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Int,
    method: Schema.Literals(["initialize", "session/new", "session/close"]),
  }),
);
const BridgeRequest = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Union([Schema.Int, Schema.String]),
    method: Schema.Literal("GET"),
    path: Schema.Literal("/api/model"),
  }),
);

/** Returns the reply of Claude Code to the SDK's `initialize` request. */
const claudeReply = (input: string, models: ReadonlyArray<string>) =>
  Schema.decodeEffect(ClaudeRequest)(input).pipe(
    Effect.map(({ request_id }) => ({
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
    })),
  );

/** Returns the reply of the Codex app server, which has a ChatGPT login, to a preflight's request. */
const codexReply = (input: string, models: ReadonlyArray<string>) =>
  Schema.decodeEffect(CodexRequest)(input).pipe(
    Effect.map(({ id, method }) => ({
      id,
      result:
        method !== "model/list"
          ? { requiresOpenaiAuth: true, account: { type: "chatgpt", email: "dev@example.com" } }
          : {
              data: models.map((model) => ({
                id: model,
                model,
                displayName: model,
                description: model,
                hidden: false,
                isDefault: false,
                defaultReasoningEffort: "medium",
                supportedReasoningEfforts: [],
              })),
              nextCursor: null,
            },
    })),
  );

/** Returns the reply of `agy acp` to a preflight's request. */
const antigravityReply = (input: string, models: ReadonlyArray<string>) =>
  Schema.decodeEffect(AcpRequest)(input).pipe(
    Effect.map(({ id, method }) => ({
      jsonrpc: "2.0",
      id,
      result:
        method === "initialize"
          ? { protocolVersion: 1 }
          : method === "session/new"
            ? {
                sessionId: "preflight",
                models: { availableModels: models.map((modelId) => ({ modelId, name: modelId })) },
              }
            : {},
    })),
  );

/** Returns the answer of the OpenCode bridge to a request for the model list. */
const openCodeReply = (input: string, models: NonNullable<ListedModels["opencode"]>) =>
  Schema.decodeEffect(BridgeRequest)(input).pipe(
    Effect.map(({ id }) => ({ id, status: 200, body: { data: models } })),
  );

/** Returns `reply` as an output line, or `""` if the request wasn't one that it answers. */
const outputLine = (reply: Effect.Effect<Schema.Json, Schema.SchemaError>) =>
  reply.pipe(
    Effect.flatMap((json) => Schema.encodeEffect(Json)(json)),
    Effect.map((text) => `${text}\n`),
    Effect.orElseSucceed(() => ""),
  );

/**
 * Returns what a harness that the remote `line` starts prints for the input line `input`: its
 * models from `models`, or `""` for another input. `None` if the harness has no models there.
 */
export const modelListReply = (
  line: string,
  { claude, codex, antigravity, opencode }: ListedModels,
  input: string,
): Option.Option<Effect.Effect<string>> => {
  if (line.includes("exec 'claude'"))
    return Option.map(Option.fromUndefinedOr(claude), (models) =>
      outputLine(claudeReply(input, models)),
    );
  if (line.includes("exec 'codex'"))
    return Option.map(Option.fromUndefinedOr(codex), (models) =>
      outputLine(codexReply(input, models)),
    );
  if (line.includes("exec 'agy'"))
    return Option.map(Option.fromUndefinedOr(antigravity), (models) =>
      outputLine(antigravityReply(input, models)),
    );
  return Option.map(Option.fromUndefinedOr(opencode), (models) =>
    outputLine(openCodeReply(input, models)),
  );
};

/** What a harness prints before its first request: the ready line of the OpenCode bridge. */
export const modelListGreeting = (line: string): string =>
  line.includes("exec 'node'") ? '{"ready":true}\n' : "";

/**
 * Returns the handle of a harness that `command` starts with the remote `line` to read its models,
 * which it lists from `models` until its input ends or it is stopped. A harness that has no models
 * there exits on its first request. `started` gets the process's stdin environment block, or `""`
 * if it has none, and runs before the first reply.
 */
export const modelListHandle = Effect.fn("FakeHarness.listModels")(function* (
  command: ChildProcess.StandardCommand,
  line: string,
  models: ListedModels,
  started: (environment: string) => Effect.Effect<void> = () => Effect.void,
) {
  const configured = command.options.stdin;
  const stdin = Predicate.hasProperty(configured, "stream") ? configured.stream : configured;
  if (!Stream.isStream(stdin)) return yield* Effect.die("the harness has no input stream");
  const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const stop = (code: number) =>
    Deferred.succeed(exit, ChildProcessSpawner.ExitCode(code)).pipe(Effect.asVoid);
  let awaitsEnvironment = line.startsWith(STDIN_ENVIRONMENT_PREFIX);
  if (!awaitsEnvironment) yield* started("");
  const replies = stdin.pipe(
    Stream.map((chunk) => (chunk instanceof Uint8Array ? chunk : new Uint8Array())),
    Stream.decodeText(),
    Stream.splitLines,
    Stream.mapEffect((input) => {
      if (awaitsEnvironment) {
        awaitsEnvironment = false;
        return started(input).pipe(Effect.as(""));
      }
      return Option.getOrElse(modelListReply(line, models, input), () =>
        stop(1).pipe(Effect.as("")),
      );
    }),
  );
  const stdout = Stream.make(modelListGreeting(line)).pipe(
    Stream.concat(replies),
    Stream.filter((output) => output !== ""),
    Stream.map((output) => encoder.encode(output)),
    Stream.ensuring(stop(0)),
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
