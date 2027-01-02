// @stub-spawner
import { NodeCrypto } from "@effect/platform-node";
import { AgentName } from "@usine/core/agent";
import { type BrainOptions, BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ChildSession } from "@usine/core/agent/session";
import { jsonKey } from "@usine/core/json-key";
import { WorkerName } from "@usine/core/worker";
import {
  type Cause,
  Effect,
  Layer,
  Logger,
  Option,
  Queue,
  Redacted,
  type Schema,
  Semaphore,
  Sink,
  Stream,
} from "effect";
import { ChildProcessSpawner, type CommandLine } from "effect/process";
import { type ChildHost, LocalProcess } from "../../../src/child-host/child-host.ts";
import {
  claudeChildLayer,
  type ClaudeModelInfo,
  type ClaudeQuery,
  ClaudeSdk,
} from "../../../src/harness/claude/claude.ts";
import type { ClaudeUserMessage } from "../../../src/harness/claude/sdk.ts";
import { CONTINUATION_MESSAGE } from "../../../src/harness/continuation.ts";
import {
  ChildRequest,
  ChildSessionJournal,
  HostLoginLock,
  WorkingDirectory,
} from "../../../src/runtime.ts";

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

/** The event that shows Claude's first API request succeeded with a working login. */
export const rateLimitEvent = { type: "rate_limit_event", rate_limit_info: { status: "allowed" } };

export const request = (
  model = "claude-sonnet-4-6",
  {
    harness = Harness.make("claude"),
    options = { effort: Effort.make("high") },
  }: {
    readonly harness?: Harness;
    readonly options?: BrainOptions;
  } = {},
  host: ChildHost = LocalProcess.make(),
) =>
  ChildRequest.make({
    worker: WorkerName.make("worker-1"),
    machine: Option.none(),
    environment: { HOME: "/home/worker", PATH: "/usr/bin:/bin" },
    host,
    session: ChildSession.make({
      id: AgentSessionId.make("parent:attempt-1:child:1"),
      parentId: AgentSessionId.make("parent:attempt-1"),
      agent: AgentName.make("developer"),
      brain: BrainSpec.make({
        harness,
        model: ModelId.make(model),
        options,
      }),
    }),
    cwd: WorkingDirectory.make("/workspace/repo"),
    prompt: "Implement the focused task.",
  });

export const scripted = (
  messages: ReadonlyArray<Schema.Json>,
  models: ReadonlyArray<ClaudeModelInfo> = [
    { value: "sonnet", resolvedModel: "claude-sonnet-4-6" },
  ],
  sessionId = "claude-session-1",
): ClaudeQuery => ({
  close: () => undefined,
  interrupt: () => Promise.resolve(),
  usesApiKey: () => Promise.resolve(false),
  supportedModels: () => Promise.resolve(models),
  ...Stream.toAsyncIterable(
    Stream.fromIterable([{ type: "system", subtype: "init", session_id: sessionId }, ...messages]),
  ),
});

/** Collects the messages logged at `levels`. */
export const logLines = (levels: ReadonlyArray<string>) => {
  const lines: Array<string> = [];
  // The level of each entry in `lines`, at the same index.
  const lineLevels: Array<string> = [];
  const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
    if (!levels.includes(logLevel)) return;
    lines.push(jsonKey(message));
    lineLevels.push(logLevel);
  });
  return { lines, lineLevels, layer: Logger.layer([logger]) };
};

export const infoLines = () => logLines(["Info"]);

/**
 * A Claude SDK whose output stays open, after the login check, until the test offers more.
 * `query.closed` is whether the session closed the query, and `query.reads` how many messages it
 * asked for: it asks for the next message once it queued the previous one. `inputs` holds the user
 * messages that the session sent.
 */
export const openOutput = (messages: ReadonlyArray<Schema.Json>) =>
  Effect.gen(function* () {
    const output = yield* Queue.make<Schema.Json, Cause.Done>();
    yield* Queue.offerAll(output, [rateLimitEvent, ...messages]);
    const query = { closed: false, reads: 0 };
    const inputs = yield* Queue.make<ClaudeUserMessage>();
    const context = yield* Effect.context<never>();
    const sdk = Layer.succeed(ClaudeSdk)({
      open: (input) => {
        Stream.fromAsyncIterable(input, (cause) => cause).pipe(
          Stream.runForEach((message) => Queue.offer(inputs, message)),
          Effect.ignore,
          Effect.runForkWith(context),
        );
        return {
          ...scripted([]),
          close: () => {
            query.closed = true;
            Queue.endUnsafe(output);
          },
          [Symbol.asyncIterator]: () => {
            const messages = Stream.toAsyncIterable(Stream.fromQueue(output))[
              Symbol.asyncIterator
            ]();
            const next = messages.next.bind(messages);
            messages.next = () => {
              query.reads += 1;
              return next();
            };
            return messages;
          },
        };
      },
    });
    return { inputs, output, query, sdk };
  });

/** Records `running`'s event tags, and writes tool rounds to `output` once the harness handled them. */
export const turnDriver = (
  running: { readonly events: Stream.Stream<{ readonly _tag: string }, unknown> },
  output: () => Queue.Queue<Schema.Json, Cause.Done>,
) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<string>();
    // The tags of the events that `until` took, in order.
    const taken: Array<string> = [];
    yield* Effect.forkScoped(
      running.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event._tag)),
        Effect.ignore,
      ),
    );
    const until = (tag: string): Effect.Effect<void> =>
      Queue.take(events).pipe(
        Effect.tap((next) => Effect.sync(() => taken.push(next))),
        Effect.flatMap((next) => (next === tag ? Effect.void : until(tag))),
      );
    const toolRound = (id: string) =>
      Effect.gen(function* () {
        yield* Queue.offer(output(), {
          type: "assistant",
          message: {
            content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }],
          },
        });
        yield* until("ToolStarted");
        yield* Queue.offer(output(), {
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
        });
        yield* until("ToolFinished");
      });
    return { until, toolRound, taken };
  });

/** Claude's report that the session runs a turn or is idle. */
export const state = (state: "running" | "idle") => ({
  type: "system",
  subtype: "session_state_changed",
  state,
});
/** Claude's snapshot of the background commands that run. */
export const tasks = (...ids: ReadonlyArray<string>) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks: ids.map((id) => ({ task_id: id, task_type: "local_bash", description: id })),
});
/** Claude's report of the message `id`. */
export const lifecycle = (id: string, state: "queued" | "started" | "completed" | "cancelled") => ({
  type: "command_lifecycle",
  command_uuid: id,
  state,
});
/** The result of a turn that no queued user turn follows. */
export const answered = (result: string) => ({
  type: "result",
  subtype: "success",
  result,
  queued_turn_count: 0,
});
/** Claude's report that background work ended, which no model turn answers. */
export const turnlessNotification = {
  ...answered(""),
  num_turns: 0,
  origin: { kind: "task-notification" },
};
export const assistant = (text: string) => ({
  type: "assistant",
  message: { model: "claude-sonnet-4-6", content: [{ type: "text", text }] },
});

/** Takes Claude's input up to the message `content`, and returns the UUID of that message. */
export const inputOf = (inputs: Queue.Dequeue<ClaudeUserMessage>, content: string) =>
  Effect.gen(function* () {
    let sent = yield* Queue.take(inputs);
    while (sent.message.content !== content) sent = yield* Queue.take(inputs);
    return sent.uuid;
  });

/**
 * Waits until Claude gets the input that goes on with the task after an answer that only replies to
 * the operator, and answers it with a turn whose answer is `Task done`.
 */
export const goesOn = (
  inputs: Queue.Dequeue<ClaudeUserMessage>,
  output: Queue.Queue<Schema.Json, Cause.Done>,
) =>
  Effect.gen(function* () {
    yield* inputOf(inputs, CONTINUATION_MESSAGE);
    yield* Queue.offerAll(output, [
      state("running"),
      assistant("Task done"),
      answered("Task done"),
      state("idle"),
    ]);
  });

/** A turn that answers while a background command runs. */
export const answeredWithWork = [
  state("running"),
  tasks("ci-watch"),
  assistant("Waiting for CI"),
  answered("Waiting for CI"),
  state("idle"),
];

/** Whether the child logged that its answer waits for background work. */
export const waiting = (lines: ReadonlyArray<string>) =>
  lines.some((line) => line.includes("Session is waiting for its background work"));
/** The number of background task snapshots that the child logged. */
export const snapshots = (lines: ReadonlyArray<string>) =>
  lines.filter((line) => line.includes("Session reported its background work")).length;
