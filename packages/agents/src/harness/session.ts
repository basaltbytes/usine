import {
  AgentSession,
  AgentSessionEvent,
  AgentSessionId,
  ProviderAnswered,
  ProviderRecovered,
  ProviderRetries,
  ProviderRetrying,
  SessionFinished,
  SessionTokensUpdated,
  TokenCount,
  ReasoningOutput,
  TextOutput,
  ToolFinished,
  ToolStarted,
} from "@usine/core/agent/session";
import { Cause, Deferred, Effect, MutableRef, Option, Queue, Ref, Result, Schema } from "effect";
import { addUsage, piContext, piMessageUsage, type SessionUsage } from "./usage.ts";
import {
  type AgentSessionError,
  ChildSessionLifecycle,
  type InterruptedTool,
  reportedOutcome,
  SessionResult,
} from "../runtime.ts";
import type { PiMessage, PiSession, PiSessionEvent } from "./pi/sdk.ts";

// Pi tool-event callbacks synchronously normalize arbitrary SDK tool values before emitting session events.
// @effect-diagnostics-next-line schemaSync:off
const serializeVendorValue = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface SessionChannelOptions {
  /** The adapter name in log lines. */
  readonly label: string;
  readonly sessionId: AgentSessionId;
}

/**
 * The state of one session: an event queue, a result, and a latch that allows one terminal
 * transition. Cleanups registered with `onTerminal` run on that transition.
 */
export interface SessionChannel {
  readonly events: Queue.Queue<AgentSessionEvent, AgentSessionError | Cause.Done>;
  readonly result: Deferred.Deferred<SessionResult, AgentSessionError>;
  readonly isTerminal: Effect.Effect<boolean>;
  readonly onTerminal: (cleanup: () => void) => void;
  /** Queues an event; after the terminal transition, logs and drops it. */
  readonly emit: (event: AgentSessionEvent) => Effect.Effect<void>;
  /**
   * Queues an event synchronously, for vendor callbacks. Returns false after the terminal
   * transition, when the event is dropped.
   */
  readonly emitUnsafe: (event: AgentSessionEvent) => boolean;
  /** The number of tool calls that the session started, counted from the queued events. */
  readonly toolCalls: Effect.Effect<number>;
  /** Returns `toolCalls` synchronously, for vendor callbacks. */
  readonly toolCallsUnsafe: () => number;
  /** The number of tool calls that the session finished, counted from the queued events. */
  readonly toolResults: Effect.Effect<number>;
  /**
   * The `toolCalls` count when tool call number `results + 1` finished, in finish order, or `None`
   * if no more than `results` tool calls have finished.
   */
  readonly toolCallsAtResult: (results: number) => Effect.Effect<Option.Option<number>>;
  /** The tool calls that started and haven't finished, in start order. */
  readonly toolsInFlight: Effect.Effect<ReadonlyArray<InterruptedTool>>;
  /**
   * Records `calls` as in flight without `ToolStarted` events, for calls that a reattached turn
   * already runs.
   */
  readonly restoreToolsInFlight: (calls: ReadonlyArray<InterruptedTool>) => Effect.Effect<void>;
  /** Records that the calls in flight are over, without events, and returns them. */
  readonly endToolsInFlight: Effect.Effect<ReadonlyArray<InterruptedTool>>;
  readonly fail: (error: AgentSessionError) => Effect.Effect<void>;
  /**
   * Ends the session with `message`, or fails it with the report that `message` marks.
   * `answeredOperator` becomes the result's `answeredOperator`, and `backgroundWaitLimitPassed`
   * the `SessionFinished` field of the same name.
   */
  readonly finish: (
    session: AgentSession,
    message: string,
    answeredOperator?: boolean,
    backgroundWaitLimitPassed?: boolean,
  ) => Effect.Effect<void>;
}

/**
 * The tool calls that a session started, the `started` count when each one finished, and the calls
 * in flight.
 */
interface ToolCounts {
  readonly started: number;
  readonly finishedAt: ReadonlyArray<number>;
  readonly inFlight: ReadonlyArray<InterruptedTool>;
}

/** Adds `call` to `inFlight`, or renames the call with the same ID in place. */
const startCall = (
  inFlight: ReadonlyArray<InterruptedTool>,
  call: InterruptedTool,
): ReadonlyArray<InterruptedTool> =>
  inFlight.some(({ callId }) => callId === call.callId)
    ? inFlight.map((running) => (running.callId === call.callId ? call : running))
    : [...inFlight, call];

export const sessionChannel = Effect.fn("SessionChannel.make")(function* (
  options: SessionChannelOptions,
) {
  const lifecycle = yield* ChildSessionLifecycle.current;
  const events = yield* Queue.make<AgentSessionEvent, AgentSessionError | Cause.Done>();
  const result = yield* Deferred.make<SessionResult, AgentSessionError>();
  const terminal = yield* Ref.make(false);
  const cleanups: Array<() => void> = [];
  const runCleanups = Effect.sync(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });
  const tools = yield* Ref.make<ToolCounts>({ started: 0, finishedAt: [], inFlight: [] });
  const count =
    (event: AgentSessionEvent) =>
    (current: ToolCounts): ToolCounts =>
      event._tag === "ToolStarted"
        ? {
            ...current,
            started: current.started + 1,
            inFlight: startCall(current.inFlight, { callId: event.callId, tool: event.tool }),
          }
        : event._tag === "ToolFinished"
          ? {
              ...current,
              finishedAt: [...current.finishedAt, current.started],
              inFlight: current.inFlight.filter(({ callId }) => callId !== event.callId),
            }
          : current;

  const emitUnsafe = (event: AgentSessionEvent) => {
    MutableRef.update(tools.ref, count(event));
    return Queue.offerUnsafe(events, event);
  };

  const emit = (event: AgentSessionEvent) =>
    Ref.update(tools, count(event)).pipe(
      Effect.andThen(Queue.offer(events, event)),
      Effect.flatMap((accepted) =>
        accepted
          ? Effect.void
          : Effect.logWarning(`${options.label} dropped an event after the terminal transition`, {
              event: event._tag,
              sessionId: options.sessionId,
            }),
      ),
    );

  const fail = Effect.fn("SessionChannel.fail")(function* (error: AgentSessionError) {
    yield* Effect.annotateCurrentSpan({ sessionId: options.sessionId });
    if (yield* lifecycle.isStopping) {
      yield* Effect.logInfo(`${options.label} stopped with its attempt`, {
        sessionId: options.sessionId,
        errorTag: error._tag,
      });
      return;
    }
    if (yield* Ref.getAndSet(terminal, true)) return;
    if (error._tag === "AgentBlockedError" || error._tag === "AgentQuestionError") {
      yield* Effect.logInfo(`${options.label} returned a reserved report`, {
        kind: error._tag === "AgentBlockedError" ? "blocked" : "question",
        message: error.message,
        sessionId: options.sessionId,
      });
    } else {
      yield* Effect.logError(`${options.label} failed`, {
        errorTag: error._tag,
        message: error.message,
        sessionId: options.sessionId,
      });
    }
    yield* Deferred.fail(result, error);
    yield* Queue.fail(events, error);
    yield* runCleanups;
  });

  const finish = Effect.fn("SessionChannel.finish")(function* (
    session: AgentSession,
    message: string,
    answeredOperator = false,
    backgroundWaitLimitPassed = false,
  ) {
    yield* Effect.annotateCurrentSpan({ sessionId: session.id });
    const own = reportedOutcome(Option.some(session.id), message);
    if (Option.isSome(own)) return yield* fail(own.value);
    if (yield* Ref.getAndSet(terminal, true)) return;
    yield* Queue.offer(events, SessionFinished.make({ session, backgroundWaitLimitPassed }));
    yield* Deferred.succeed(result, SessionResult.make({ message, answeredOperator }));
    yield* Queue.end(events);
    yield* runCleanups;
    yield* Effect.logInfo(`${options.label} finished`, {
      sessionId: options.sessionId,
      answeredOperator,
      backgroundWaitLimitPassed,
    });
  });

  return {
    events,
    result,
    isTerminal: Ref.get(terminal),
    onTerminal: (cleanup: () => void) => {
      cleanups.push(cleanup);
    },
    emit,
    emitUnsafe,
    toolCalls: Effect.map(Ref.get(tools), ({ started }) => started),
    toolCallsUnsafe: () => Ref.getUnsafe(tools).started,
    toolResults: Effect.map(Ref.get(tools), ({ finishedAt }) => finishedAt.length),
    toolCallsAtResult: (results) =>
      Effect.map(Ref.get(tools), ({ finishedAt }) => Option.fromUndefinedOr(finishedAt[results])),
    toolsInFlight: Effect.map(Ref.get(tools), ({ inFlight }) => inFlight),
    restoreToolsInFlight: (calls) =>
      Ref.update(tools, (current) => ({
        ...current,
        inFlight: calls.reduce(startCall, current.inFlight),
      })),
    endToolsInFlight: Ref.modify(tools, (current) => [
      current.inFlight,
      { ...current, inFlight: [] },
    ]),
    fail,
    finish,
  } satisfies SessionChannel;
});

const PiAssistantMessage = Schema.Struct({
  role: Schema.Literal("assistant"),
  content: Schema.Union([Schema.String, Schema.Array(Schema.Json)]),
});
const PiTextBlock = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});
const decodeSerializedJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json));
type PiToolStartedEvent = Extract<PiSessionEvent, { readonly type: "tool_execution_start" }>;
type PiToolFinishedEvent = Extract<PiSessionEvent, { readonly type: "tool_execution_end" }>;

const toolInputJson = (event: PiToolStartedEvent): Schema.Json => {
  try {
    return Result.getOrElse(decodeSerializedJson(serializeVendorValue(event.args ?? null)), () =>
      String(event.args),
    );
  } catch {
    return String(event.args);
  }
};

const toolOutputJson = (event: PiToolFinishedEvent): Schema.Json => {
  try {
    return Result.getOrElse(decodeSerializedJson(serializeVendorValue(event.result ?? null)), () =>
      String(event.result),
    );
  } catch {
    return String(event.result);
  }
};

const messageText = (message: PiMessage): string | undefined => {
  if (!Schema.is(PiAssistantMessage)(message)) return undefined;
  if (Schema.is(Schema.String)(message.content)) return message.content.trim() || undefined;
  const text = message.content
    .filter(Schema.is(PiTextBlock))
    .map(({ text }) => text)
    .join("")
    .trim();
  return text || undefined;
};

const PiUserMessage = Schema.Struct({
  role: Schema.Literal("user"),
  content: Schema.Union([Schema.String, Schema.Array(Schema.Json)]),
});

/** Returns the text of a user message as Pi compares it with its queued messages, or `None` for other messages. */
export const piUserMessageText = (message: PiMessage): Option.Option<string> => {
  if (!Schema.is(PiUserMessage)(message)) return Option.none();
  if (Schema.is(Schema.String)(message.content)) return Option.some(message.content);
  return Option.some(
    message.content
      .filter(Schema.is(PiTextBlock))
      .map(({ text }) => text)
      .join(""),
  );
};

export const lastPiMessageText = (messages: ReadonlyArray<PiMessage>): string | undefined => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    const text = messageText(message);
    if (text !== undefined) return text;
  }
  return undefined;
};

const sessionEventFrom = (
  event: PiSessionEvent,
  session: AgentSession,
  toolName: (reported: string) => string,
): AgentSessionEvent | undefined => {
  if (event.type === "message_end") {
    const text = messageText(event.message);
    return text === undefined ? undefined : TextOutput.make({ session, text });
  }
  if (event.type === "tool_execution_start") {
    return ToolStarted.make({
      session,
      callId: event.toolCallId,
      tool: toolName(event.toolName),
      input: toolInputJson(event),
    });
  }
  if (event.type === "tool_execution_end") {
    return ToolFinished.make({
      session,
      callId: event.toolCallId,
      tool: toolName(event.toolName),
      output: toolOutputJson(event),
      isError: event.isError,
    });
  }
  return undefined;
};

/**
 * Subscribes to `piSession` and queues normalized events synchronously, so none arrive after the
 * prompt resolves. Provider retries are counted per turn and reset on `agent_settled`. The first
 * assistant message that doesn't end with an error or an abort is the provider's first answer.
 * `toolName` maps the name that Pi reports for a tool to the name that events carry.
 */
export const subscribePiSession = (
  piSession: PiSession,
  session: AgentSession,
  channel: SessionChannel,
  seed: Option.Option<SessionUsage> = Option.none(),
  toolName: (reported: string) => string = (reported) => reported,
) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    const log = Effect.runForkWith(context);
    let lastText: string | undefined;
    let total: SessionUsage = Option.getOrElse(seed, () => ({
      totalTokens: TokenCount.make(0),
      costUsd: Option.none(),
    }));
    // Provider retries reported in the current turn, and whether the last retry is unresolved.
    let retries = 0;
    let retrying = false;
    let answered = false;
    const offer = (sessionEvent: AgentSessionEvent) => {
      if (!channel.emitUnsafe(sessionEvent)) {
        log(
          Effect.logWarning("Dropped a Pi session event after the terminal transition", {
            event: sessionEvent._tag,
            sessionId: session.id,
          }),
        );
      }
    };
    const unsubscribe = piSession.subscribe((event) => {
      if (event.type === "message_end") {
        const message = event.message;
        const modelAnswer =
          message.role === "assistant" &&
          message.stopReason !== "error" &&
          message.stopReason !== "aborted";
        const usage = piMessageUsage(message);
        if (Option.isSome(usage)) {
          total = addUsage(total, usage.value);
          offer(
            SessionTokensUpdated.make({
              session,
              ...total,
              context: modelAnswer ? piContext(message.usage, piSession) : Option.none(),
            }),
          );
        }
        if (!answered && modelAnswer) {
          answered = true;
          log(
            Effect.logInfo("Pi session got its provider's first answer", {
              sessionId: session.id,
              stopReason: message.stopReason,
            }),
          );
          offer(ProviderAnswered.make({ session }));
        }
        if (message.role === "assistant") {
          for (const block of message.content) {
            if (block.type !== "thinking") continue;
            const reasoning =
              block.redacted === true
                ? Option.none()
                : ReasoningOutput.makeOption({ session, text: block.thinking });
            if (Option.isSome(reasoning)) offer(reasoning.value);
            else
              log(
                Effect.logInfo("Skipping a Pi thinking block", {
                  sessionId: session.id,
                  reason: block.redacted === true ? "redacted" : "no text",
                }),
              );
          }
        }
      }
      if (event.type === "auto_retry_start") {
        retries += 1;
        retrying = true;
        const message = event.errorMessage || "Unknown error";
        log(
          Effect.logWarning("Pi session cannot reach its provider and will retry", {
            attempt: event.attempt,
            delayMillis: event.delayMs,
            maxAttempts: event.maxAttempts,
            message,
            retries,
            sessionId: session.id,
          }),
        );
        offer(ProviderRetrying.make({ session, message, retries: ProviderRetries.make(retries) }));
        return;
      }
      if (event.type === "auto_retry_end") {
        if (event.success && retrying) {
          retrying = false;
          log(
            Effect.logInfo("Pi session reached its provider again", {
              retries,
              sessionId: session.id,
            }),
          );
          offer(ProviderRecovered.make({ session, retries: ProviderRetries.make(retries) }));
          return;
        }
        log(
          Effect.logInfo("Pi session stopped retrying its provider", {
            attempt: event.attempt,
            finalError: event.finalError,
            sessionId: session.id,
            success: event.success,
          }),
        );
        return;
      }
      if (event.type === "agent_settled") {
        retries = 0;
        retrying = false;
        return;
      }
      if (event.type === "compaction_start" || event.type === "compaction_end") {
        log(
          Effect.logInfo("Pi session context compaction", {
            phase: event.type,
            reason: event.reason,
            sessionId: session.id,
          }),
        );
        return;
      }
      const sessionEvent = sessionEventFrom(event, session, toolName);
      if (sessionEvent === undefined) return;
      if (sessionEvent._tag === "TextOutput") lastText = sessionEvent.text;
      offer(sessionEvent);
    });
    channel.onTerminal(unsubscribe);
    return { lastText: () => lastText, unsubscribe };
  });
