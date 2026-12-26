import { OperatorMessageId } from "@usine/core/attempt/channel";
import {
  type AgentSessionEvent,
  AgentSessionId,
  type AgentSession,
  BackgroundWork,
  type BackgroundWorkKind,
  ReasoningOutput,
  TextOutput,
  ToolFinished,
  ToolStarted,
} from "@usine/core/agent/session";
import { Effect, Option, Schema } from "effect";
import {
  AgentCapacityError,
  AgentResultError,
  harnessFailure,
  type InterruptedTool,
} from "../../runtime.ts";
import { Receipt } from "../receipts.ts";

const ClaudeTextBlock = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.NonEmptyString,
});
const ClaudeThinkingBlock = Schema.Struct({
  type: Schema.Literal("thinking"),
  thinking: Schema.String,
});
const ClaudeRedactedThinkingBlock = Schema.Struct({ type: Schema.Literal("redacted_thinking") });
const ClaudeContentMessage = Schema.Struct({
  type: Schema.Literals(["assistant", "user"]),
  message: Schema.Struct({ content: Schema.Array(Schema.Json) }),
});
const ClaudeToolUseBlock = Schema.Struct({
  type: Schema.Literal("tool_use"),
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  input: Schema.Json,
});
const ClaudeToolResultBlock = Schema.Struct({
  type: Schema.Literal("tool_result"),
  tool_use_id: Schema.NonEmptyString,
  content: Schema.Json,
  is_error: Schema.optionalKey(Schema.Boolean),
});
const decodeAssistantError = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("assistant"),
    error: Schema.String,
    message: Schema.Struct({ content: Schema.Array(ClaudeTextBlock) }),
  }),
);

export const decodeMessageAcknowledgement = Schema.decodeUnknownOption(
  Schema.Struct({ user_message_uuids: Schema.Array(OperatorMessageId) }),
);

/**
 * Decodes Claude Code's report about a message: it queues the message, a turn takes it, or Claude
 * dropped it or finished with it.
 */
export const decodeMessageReport = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("command_lifecycle"),
    command_uuid: OperatorMessageId,
    state: Schema.Literals(["queued", "started", "cancelled", "completed"]),
  }),
);

export const ClaudeResultMessage = Schema.Struct({
  type: Schema.Literal("result"),
  subtype: Schema.String,
  result: Schema.optionalKey(Schema.String),
  errors: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  queued_turn_count: Schema.optionalKey(Schema.Finite),
  /** On a `success` result, marks a turn that ended on an API error; `result` is the error text. */
  is_error: Schema.optionalKey(Schema.Boolean),
  /** The HTTP status of the API error that ended the turn, or `null` without a response. */
  api_error_status: Schema.Finite.pipe(Schema.NullOr, Schema.optionalKey),
  /** Why the model stopped, such as `refusal`, or `null` when Claude Code didn't report it. */
  stop_reason: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  /** The value of a turn with an output format, as its `StructuredOutput` tool received it. */
  structured_output: Schema.optionalKey(Schema.Json),
  /** The model turns that the result covers. */
  num_turns: Schema.optionalKey(Schema.Finite),
  /** What started the result's turn, such as `task-notification` for ended background work. */
  origin: Schema.Struct({ kind: Schema.String }).pipe(Schema.NullOr, Schema.optionalKey),
});

/**
 * Returns whether `result` only reports ended background work, without a model turn. Claude Code
 * sends such a result when it resumes a session whose background command its lost process ran.
 */
export const isTurnlessNotification = (result: typeof ClaudeResultMessage.Type): boolean =>
  result.subtype === "success" &&
  result.is_error !== true &&
  result.num_turns === 0 &&
  result.origin?.kind === "task-notification";

const ClaudeBackgroundTasks = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("background_tasks_changed"),
  tasks: Schema.Array(
    Schema.Struct({
      task_id: Schema.NonEmptyString,
      /** Such as `local_bash` for a shell command or `local_agent` for a subagent. */
      task_type: Schema.optionalKey(Schema.String),
      description: Schema.optionalKey(Schema.String),
      /** Whether the task is a watcher or housekeeping rather than work. */
      ambient: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

const backgroundWorkKind = (taskType: string | undefined): BackgroundWorkKind => {
  switch (taskType) {
    case "local_bash":
      return "command";
    case "local_agent":
      return "agent";
    default:
      return "other";
  }
};

/**
 * Returns the background work in a task snapshot, which lists every live task. Ambient watchers
 * are left out because they aren't work that the session waits for.
 */
export const backgroundWork = (
  update: typeof ClaudeBackgroundTasks.Type,
): ReadonlyArray<BackgroundWork> =>
  update.tasks
    .filter((task) => task.ambient !== true)
    .map((task) =>
      BackgroundWork.make({
        id: task.task_id,
        kind: backgroundWorkKind(task.task_type),
        description: task.description ?? "",
      }),
    );
export const ClaudeSessionState = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("session_state_changed"),
  state: Schema.Literals(["idle", "running", "requires_action"]),
});

export const ClaudeCompletionHeader = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literals(["background_tasks_changed", "session_state_changed"]),
});
export const decodeCompletionUpdate = Schema.decodeUnknownEffect(
  Schema.Union([ClaudeBackgroundTasks, ClaudeSessionState]),
);

/** Claude Code's report of a failed API request that it retries; a `null` status means no response was received. */
export const ClaudeApiRetry = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("api_retry"),
  attempt: Schema.Finite,
  max_retries: Schema.Finite,
  retry_delay_ms: Schema.Finite,
  error_status: Schema.NullOr(Schema.Finite),
  error: Schema.String,
});
export const decodeApiRetry = Schema.decodeUnknownOption(ClaudeApiRetry);
export const isAssistantMessage = Schema.is(Schema.Struct({ type: Schema.Literal("assistant") }));

/** A Claude Code message, and what the session knew when it arrived. */
export interface ClaudeSignal {
  readonly message: Schema.Json;
  /**
   * The IDs of the messages that Claude had when it wrote `message`, as far as the session knows:
   * those that it had sent to the process when `message` arrived.
   */
  readonly sent: ReadonlyArray<string>;
  /**
   * The IDs of the restored messages that Claude may not have had when it wrote `message`. A result
   * says that it read none of them, but any of them can be a turn that it counts as queued.
   */
  readonly unconfirmed: ReadonlyArray<OperatorMessageId>;
  /** Whether no turn ran before the message: after a result, until the next assistant message. */
  readonly betweenTurns: boolean;
}

/**
 * Decodes what a Claude Code message says about the operator messages that the session read.
 * Claude names the messages that a frame consumed in `user_message_uuids`: the first assistant
 * frame of a turn names the messages that started it, and a result names every message that the
 * turn folded in. A successful result without names counts the messages still queued in
 * `queued_turn_count`, each of which starts a turn of its own. That count covers only the messages
 * sent before the result arrived. With names or without a count, the other messages sent before the
 * result start no turn, unless the count or a later report queues them. A result without a turn
 * read none. A `command_lifecycle` report tells whether a
 * message can still start a turn.
 */
export const claudeReceipts = ({
  message,
  sent,
  unconfirmed,
  betweenTurns,
}: ClaudeSignal): ReadonlyArray<Receipt> => {
  const report = decodeMessageReport(message);
  if (Option.isSome(report)) {
    const { command_uuid: id, state } = report.value;
    if (state === "queued") return [Receipt.Queued({ ids: [id] })];
    if (state === "cancelled") return [Receipt.Cancelled({ ids: [id] })];
    if (state === "completed") return [Receipt.Completed({ ids: [id] })];
    return [Receipt.Spent({ ids: [id] })];
  }
  const named = Option.map(
    decodeMessageAcknowledgement(message),
    ({ user_message_uuids }) => user_message_uuids,
  );
  if (!Schema.is(ClaudeResultMessage)(message))
    return [
      ...Option.match(named, {
        onNone: () => [],
        onSome: (ids) => [
          Receipt.ById({ ids, at: "now", opensTurn: betweenTurns && isAssistantMessage(message) }),
        ],
      }),
      ...(betweenTurns && isTurnAnswer(message) ? [Receipt.TurnOpened()] : []),
    ];
  if (isTurnlessNotification(message)) return [];
  const reads = Option.match(named, {
    onNone: () => [],
    onSome: (ids) => [Receipt.ById({ ids, at: "turn", opensTurn: false })],
  });
  if (message.subtype !== "success" || message.result === undefined) return reads;
  const queued = message.queued_turn_count;
  return [
    ...reads,
    queued === undefined || Option.isSome(named)
      ? Receipt.Spent({ ids: sent })
      : Receipt.ByCount({ unread: queued, sent }),
    ...(queued === undefined
      ? []
      : [Receipt.TurnsQueued({ turns: queued, sent: [...unconfirmed, ...sent] })]),
  ];
};

/** The model that Claude Code names on an assistant message that it wrote itself. */
const SYNTHETIC_MODEL = "<synthetic>";
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("assistant"),
    error: Schema.optionalKey(Schema.Json),
    message: Schema.Struct({ model: Schema.optionalKey(Schema.String) }),
  }),
);

/**
 * Returns whether `message` is an answer from the model: an assistant message without an `error`
 * that Claude Code didn't write itself, as it writes a usage-limit notice.
 */
export const isModelAnswer = (message: Schema.Json): boolean =>
  Option.exists(
    decodeAnswer(message),
    (answer) => answer.error === undefined && answer.message.model !== SYNTHETIC_MODEL,
  );

const isSubagentMessage = Schema.is(Schema.Struct({ parent_tool_use_id: Schema.String }));

/**
 * Returns whether `message` shows that a model turn of the session runs: a model answer that isn't
 * a subagent's, which can arrive between the session's turns.
 */
export const isTurnAnswer = (message: Schema.Json): boolean =>
  isModelAnswer(message) && !isSubagentMessage(message);

/** Returns an API retry's fields as one sentence, because Claude Code includes no message. */
export const apiRetryMessage = (retry: typeof ClaudeApiRetry.Type): string => {
  const failure =
    retry.error_status === null ? "without a response" : `with HTTP ${retry.error_status}`;
  const delay =
    retry.retry_delay_ms < 1_000
      ? `${retry.retry_delay_ms}ms`
      : `${Math.round(retry.retry_delay_ms / 1_000)}s`;
  return `API request failed ${failure} (${retry.error}); retry ${retry.attempt} of ${retry.max_retries} in ${delay}`;
};

/**
 * The text Claude Code ends a turn with if another Claude process has the login refresh lock, or
 * exited while it had the lock.
 */
const LOGIN_CONTENDED = "Failed to refresh OAuth token: another Claude Code process";

/** Messages that arrive only after an API request was sent with a working login. */
const ClaudeLoginEvidence = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["rate_limit_event", "stream_event"]) }),
  Schema.Struct({
    type: Schema.Literal("system"),
    subtype: Schema.Literals(["api_retry", "thinking_tokens"]),
  }),
]);

const mentionsLoginContention = (text: string): boolean => text.includes(LOGIN_CONTENDED);

/** The login state shown by a launch's messages so far. */
export type LoginCheck = "waiting" | "loggedIn" | "contended";

/**
 * Returns the login state shown by one of a launch's first messages. `init` and other session
 * notices can arrive before the first API request, where Claude refreshes an expired login, so they
 * return `waiting`. A model answer, rate-limit or thinking update, API retry, or result returns
 * `loggedIn`, except a result with the refresh lock error and no tokens used, which returns
 * `contended`. The synthetic answer with the same error returns `waiting` until that result.
 */
export const loginCheck = (message: Schema.Json, spentTokens: boolean): LoginCheck => {
  if (Schema.is(ClaudeResultMessage)(message)) {
    const reported = [
      ...(message.result === undefined ? [] : [message.result]),
      ...(message.errors ?? []),
    ];
    return !spentTokens && reported.some(mentionsLoginContention) ? "contended" : "loggedIn";
  }
  if (Schema.is(ClaudeContentMessage)(message) && message.type === "assistant") {
    const contended = message.message.content.some(
      (block) => Schema.is(ClaudeTextBlock)(block) && mentionsLoginContention(block.text),
    );
    return contended && !spentTokens ? "waiting" : "loggedIn";
  }
  return Schema.is(ClaudeLoginEvidence)(message) ? "loggedIn" : "waiting";
};

/**
 * Returns the transcript events in `message`. `tools` are the tool calls in flight before it, which
 * name the calls that it finishes, and `toolName` maps the name that Claude Code reports to the
 * name that events carry.
 */
export const sessionEventsFrom = Effect.fnUntraced(function* (
  message: Schema.Json,
  session: AgentSession,
  tools: ReadonlyArray<InterruptedTool>,
  toolName: (reported: string) => string,
) {
  const events: Array<AgentSessionEvent> = [];
  const open = new Map(tools.map(({ callId, tool }) => [callId, tool]));
  if (Schema.is(ClaudeContentMessage)(message))
    for (const block of message.message.content) {
      if (message.type === "assistant" && Schema.is(ClaudeTextBlock)(block)) {
        events.push(TextOutput.make({ session, text: block.text }));
      } else if (message.type === "assistant" && Schema.is(ClaudeThinkingBlock)(block)) {
        const reasoning = ReasoningOutput.makeOption({ session, text: block.thinking });
        if (Option.isSome(reasoning)) events.push(reasoning.value);
        else
          yield* Effect.logInfo("Skipping a Claude thinking block", {
            sessionId: session.id,
            reason: "no text",
          });
      } else if (message.type === "assistant" && Schema.is(ClaudeRedactedThinkingBlock)(block)) {
        yield* Effect.logInfo("Skipping a Claude thinking block", {
          sessionId: session.id,
          reason: "redacted",
        });
      } else if (Schema.is(ClaudeToolUseBlock)(block)) {
        const tool = toolName(block.name);
        open.set(block.id, tool);
        events.push(
          ToolStarted.make({
            session,
            callId: block.id,
            tool,
            input: block.input,
          }),
        );
      } else if (Schema.is(ClaudeToolResultBlock)(block)) {
        events.push(
          ToolFinished.make({
            session,
            callId: block.tool_use_id,
            tool: open.get(block.tool_use_id) ?? "unknown",
            output: block.content,
            isError: block.is_error === true,
          }),
        );
        open.delete(block.tool_use_id);
      }
    }
  return events;
});

/** The HTTP status of a rate-limited request, including a request over the usage limit. */
const RATE_LIMITED = 429;
/** The HTTP status of a request that the overloaded provider refused. */
const OVERLOADED = 529;

/** Returns the capacity failure of a retry that exposes an overload or rate-limit code or HTTP status. */
export const apiRetryFailure = (sessionId: AgentSessionId, retry: typeof ClaudeApiRetry.Type) =>
  retry.error_status === RATE_LIMITED ||
  retry.error === "rate_limit" ||
  retry.error_status === OVERLOADED ||
  retry.error === "overloaded_error" ||
  (retry.error_status === 503 && retry.retry_delay_ms > 0)
    ? Option.some(
        AgentCapacityError.make({
          sessionId: Option.some(sessionId),
          message: apiRetryMessage(retry),
        }),
      )
    : Option.none<AgentCapacityError>();

/**
 * Uses the assistant's error code, retaining the last HTTP status for a generic server error. An
 * overload or rate-limit error, including a usage limit, is a capacity failure.
 */
export const assistantFailure = (
  sessionId: AgentSessionId,
  message: Schema.Json,
  previous: Option.Option<AgentCapacityError | AgentResultError>,
): Option.Option<AgentCapacityError | AgentResultError> =>
  Option.map(decodeAssistantError(message), (error) => {
    const fields = {
      sessionId: Option.some(sessionId),
      message:
        error.message.content.map(({ text }) => text).join("\n") || "Claude API request failed.",
    };
    if (error.error === "overloaded" || error.error === "rate_limit")
      return AgentCapacityError.make(fields);
    if (error.error === "server_error" || error.error === "unknown") {
      return Option.exists(previous, (failure) => Schema.is(AgentCapacityError)(failure))
        ? AgentCapacityError.make(fields)
        : harnessFailure(fields.sessionId, fields.message);
    }
    return AgentResultError.make(fields);
  });

/** Keeps task limits terminal even if the turn previously retried a provider request. */
export const resultFailure = (
  sessionId: AgentSessionId,
  result: typeof ClaudeResultMessage.Type,
  providerFailure: Option.Option<AgentCapacityError | AgentResultError>,
): AgentCapacityError | AgentResultError => {
  const message = result.errors?.join("; ") || "Claude returned an unsuccessful result";
  return result.subtype === "error_during_execution"
    ? Option.getOrElse(providerFailure, () => harnessFailure(Option.some(sessionId), message))
    : AgentResultError.make({ sessionId: Option.some(sessionId), message });
};

/**
 * Returns the capacity refusal or usage limit that ended a turn whose `success` result has
 * `is_error`: the turn's capacity failure, or else one for the result's HTTP 429 or 529 status or
 * for capacity error text that `harnessFailure` recognizes. Returns `None` for other API errors,
 * whose text stays the session's answer.
 */
export const apiErrorRefusal = (
  sessionId: AgentSessionId,
  result: typeof ClaudeResultMessage.Type,
  providerFailure: Option.Option<AgentCapacityError | AgentResultError>,
): Option.Option<AgentCapacityError> => {
  if (result.is_error !== true) return Option.none();
  const refusal = Option.filter(providerFailure, Schema.is(AgentCapacityError));
  if (Option.isSome(refusal)) return refusal;
  const text = result.result?.trim();
  if (result.api_error_status === RATE_LIMITED || result.api_error_status === OVERLOADED)
    return Option.some(
      AgentCapacityError.make({
        sessionId: Option.some(sessionId),
        message:
          text ||
          (result.api_error_status === RATE_LIMITED
            ? "Claude reached its usage limit."
            : "Claude's provider is overloaded."),
      }),
    );
  if (text === undefined || text === "") return Option.none();
  return Option.filter(
    Option.some(harnessFailure(Option.some(sessionId), text)),
    Schema.is(AgentCapacityError),
  );
};
